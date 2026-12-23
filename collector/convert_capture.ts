#!/usr/bin/env node
/**
 * collector/convert_capture.ts — 把设备上的 jhcap/ 原始捕获转成网站世界数据（jh-world-v1）。
 *
 * 用法（两种运行方式等价）：
 *   npx tsx collector/convert_capture.ts <jhcap目录> -o world_bundle.json
 *   node --disable-warning=ExperimentalWarning collector/convert_capture.ts <jhcap目录> -o world_bundle.json
 *
 * 数据流（docs/CONTRACT.md §1 / §6）：
 *   EnterRoomRsp_*.json      masterroleid / roomid / roomtype / world.tiles（必需）
 *   WorldEntsInfoNtf_*.json  dWorlddata（必需）
 *   ChangeWorld_*.json       roomtype / roomid / masterroleid（可选，仅补全）
 *   TileNtf_*.json           只记入 source（可选）
 *
 *   world.tiles  : base64 -> zlib inflate -> "VRSN" + uint16LE width + uint16LE height
 *                  + width*height 个 2 字节地块（低字节=地块 ID，高字节=随机变体，丢弃）
 *                  + 尾部附加数据（忽略）。数组按 z 从低到高存，翻转后 rows[0] 为最北。
 *   dWorlddata   : base64 -> zlib inflate -> UTF-8 JSON -> { prefab: 实体[] }。
 *
 * 本文件对输出保持确定性：不读取当前时间（Date.now）、不依赖目录遍历顺序与 mtime
 * （仅在文件名没有可比较的时间戳时用 mtime 兜底）。同一批输入重复运行会得到逐字节一致的 JSON。
 *
 * 重要约定 / 假设：
 *   - 只保留 src/render.ts 的 CATALOG 中已登记、`exist` 不为假、x/z 为有限数值的实体；
 *     未登记 prefab、exist=false、坐标非法的实体只计数写进 source，不进入 entities。
 *     越界实体不在这里裁剪（服务端 render/normalize 会统计 out_of_bounds_entities）。
 *   - 捕获文件是 `tostring(ev.Data)` 文本，末尾可能带 `: <hash>` 后缀；解析时取
 *     第一个 `{` 到最后一个 `}` 之间的内容，其余原样丢弃（不校验 hash）。
 *   - `captured_at` 优先取 EnterRoomRsp 顶层的 `captured_at`（需为可解析的 ISO 时间），
 *     其次由 EnterRoomRsp 文件名里的时间戳推导；都不存在时省略该字段，绝不伪造当前时间。
 *   - `world_name` 优先取 EnterRoomRsp 的 `world_name`，缺失时按 roomtype 固定映射。
 *   - WATER（201–207、230）的名称、颜色必须与 src/tiles.ts 的 WATER_TILE_DEFS 保持一致，
 *     因此把映射显式写在本文件里（不导入 tiles.ts，避免采集端被渲染模块牵连）。
 *
 * 本文件未在真实游戏捕获上验证（仓库内 captures/ 是程序化生成的演示数据，见 README）；
 * 字段名与格式以 docs/CONTRACT.md 为准。
 */
import { readdir, readFile, stat, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { gunzipSync, inflateRawSync, inflateSync } from "node:zlib";
import { CATALOG } from "../src/render.ts";

// ─────────────────────────────────────────────────────────────────────────────
// 常量与契约
// ─────────────────────────────────────────────────────────────────────────────

export const SCHEMA_VERSION = "jh-world-v1" as const;
/** 每格地块对应的世界单位数（CONTRACT §1：默认 4）。 */
export const TILE_SIZE = 4;
/** 每格地块对应的像素数（CONTRACT §1：默认 5）。 */
export const PIXEL_PER_TILE = 5;
/** 与 src/render.ts 的 MAX_TILES_PER_SIDE 对齐：服务端拒绝超过该边长的世界。 */
const MAX_TILE_SIDE = 1024;
/** 与 src/render.ts 的 MAX_ENTITIES 对齐：服务端拒绝超过该数量的实体数组。 */
const MAX_ENTITIES = 20_000;
/** 陆地地块 ID 范围：1–150（见 src/tiles.ts LAND_TILES）。 */
const LAND_TILE_MIN = 1;
const LAND_TILE_MAX = 150;

/**
 * 水域地块映射，必须与 src/tiles.ts 的 WATER_TILE_DEFS 完全一致：
 *   201 浅湾 / 202 近海 / 203 远海 / 204 深海 / 205 暗礁 / 206 潮汐池 / 207 月光水域 / 230 虚空水域。
 * 采集端只用来写 source.water_types 统计与 tile_stats，渲染颜色仍由服务端 src/tiles.ts 决定。
 */
export const WATER = [
  { id: 201, name: "浅湾", color: "#6aa4a2" },
  { id: 202, name: "近海", color: "#4b8997" },
  { id: 203, name: "远海", color: "#367486" },
  { id: 204, name: "深海", color: "#275d72" },
  { id: 205, name: "暗礁", color: "#426c78" },
  { id: 206, name: "潮汐池", color: "#7eb5b0" },
  { id: 207, name: "月光水域", color: "#638ea7" },
  { id: 230, name: "虚空水域", color: "#18364a" },
] as const;

const WATER_BY_ID: ReadonlyMap<number, (typeof WATER)[number]> = new Map(WATER.map((entry) => [entry.id, entry]));

/** roomtype → 固定且有设计感的世界名（确定性；只有在捕获自身没有 world_name 时才使用）。 */
const WORLD_NAME_BY_ROOMTYPE: Readonly<Record<string, string>> = {
  World_Personal: "翠屿沙盒",
  World_Home: "归篱家园",
  World_Cave: "幽窟地底",
};
const DEFAULT_WORLD_NAME = "无垠荒野";

/** 采集端写出的捕获前缀（CONTRACT §6）。其它前缀的文件会被忽略（例如以后扩展的监听）。 */
export const CAPTURE_PREFIXES = ["EnterRoomRsp", "WorldEntsInfoNtf", "ChangeWorld", "TileNtf"] as const;
export type CapturePrefix = (typeof CAPTURE_PREFIXES)[number];

// ─────────────────────────────────────────────────────────────────────────────
// 错误类型与小工具
// ─────────────────────────────────────────────────────────────────────────────

/** 可预期的转换失败：消息是给用户看的中文说明，不打印堆栈。 */
export class ConvertError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConvertError";
  }
}

/** 命令行用法错误（退出码 2，与转换失败区分）。 */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 描述一个未知值的 JSON 友好类型，用于报错时说明“实际收到什么”。 */
function describeValue(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (Array.isArray(value)) return `array(length=${value.length})`;
  if (typeof value === "string") return `string(length=${value.length})`;
  return typeof value;
}

/** 把字符串/有限数字 ID 统一成去空白字符串；其它类型返回 null。 */
function toIdString(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

/** 取非空字符串（去空白）；否则 null。 */
function toStringValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** 把数值或非空数字字符串转成有限 number；否则 null。 */
function toFiniteNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * 归一化 exist 字段。
 * 契约是 `exist !== false`；游戏 protobuf 的 JSON 视图通常是布尔值，但为了稳健也接受
 * 0/1 与 "0"/"1"/"false"/"true"（统一输出为布尔值，因为 src/render.ts 只接受布尔 exist）。
 * 返回 "invalid" 表示值无法判断，调用方会按“存在”处理且不输出 exist 字段。
 */
function normalizeExist(value: unknown): boolean | undefined | "invalid" {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "boolean") return value;
  if (value === 0 || value === "0" || value === "false" || value === "False" || value === "FALSE") return false;
  if (value === 1 || value === "1" || value === "true" || value === "True" || value === "TRUE") return true;
  return "invalid";
}

// ─────────────────────────────────────────────────────────────────────────────
// 命令行解析
// ─────────────────────────────────────────────────────────────────────────────

export interface CliOptions {
  dir: string;
  output: string;
  help: boolean;
}

export const HELP_TEXT = `饥困荒野地图查询 · 采集转换器（jhcap → jh-world-v1）

用法:
  npx tsx collector/convert_capture.ts <jhcap目录> [-o <输出文件>]
  node --disable-warning=ExperimentalWarning collector/convert_capture.ts <jhcap目录> [-o <输出文件>]

参数:
  <jhcap目录>             adb pull 下来的 jhcap 目录（含 EnterRoomRsp_*.json 等）
  -o, --output <文件>     输出 JSON 路径；缺省 world_bundle.json（相对当前目录）
  -h, --help              显示本帮助
  --                      其后的参数一律当作位置参数

读取与选择规则:
  * EnterRoomRsp_*.json（必需）与 WorldEntsInfoNtf_*.json（必需）各取“最新”一个；
    ChangeWorld_*.json / TileNtf_*.json 可选，分别用于补全房间字段与记入 source。
  * “最新”先比较文件名里的时间戳数字（如 EnterRoomRsp_20261220_093008_1.json →
    20261220093008），没有时间戳时才用文件修改时间兜底；同时间戳再比序号/文件名。
  * 文件内容是 tostring(ev.Data)，末尾可能带 ": <hash>"；解析时取第一个 "{" 到最后一个 "}"。
  * world.tiles / dWorlddata 都是 base64 → zlib 解压；world.tiles 校验 "VRSN" 魔数、
    uint16LE 宽高与字节长度，丢弃高字节随机变体，翻转行序使 rows[0] 为最北。
  * 只保留 src/render.ts CATALOG 中已登记且 exist 不为假、x/z 为有限数值的实体；
    未登记 prefab 等只计入 source 统计。

示例:
  npx tsx collector/convert_capture.ts captures/sandbox_jhcap -o build/sandbox_411444463.json
  npx tsx collector/convert_capture.ts .\\jhcap
`;

/**
 * 解析 CLI 参数。支持 `-o out`、`-o=out`、`--output out`、`--output=out`、`-h`、`--help`。
 * 不引入第三方参数库，保证在 npm 依赖未装齐时 --help 也可用。
 */
export function parseCliArgs(argv: readonly string[]): CliOptions {
  let dir: string | null = null;
  let output = "world_bundle.json";
  let help = false;
  let positionalOnly = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (positionalOnly) {
      if (dir !== null) throw new UsageError(`只能指定一个 jhcap 目录（多余参数：${arg}）`);
      dir = arg;
      continue;
    }
    if (arg === "--") {
      positionalOnly = true;
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      help = true;
      continue;
    }
    if (arg === "-o" || arg === "--output") {
      const next = argv[i + 1];
      if (next === undefined || next.length === 0) throw new UsageError(`${arg} 需要一个输出文件路径`);
      output = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--output=")) {
      const value = arg.slice("--output=".length);
      if (value.length === 0) throw new UsageError("--output= 后面需要输出文件路径");
      output = value;
      continue;
    }
    if (arg.startsWith("-o=")) {
      const value = arg.slice("-o=".length);
      if (value.length === 0) throw new UsageError("-o= 后面需要输出文件路径");
      output = value;
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") {
      throw new UsageError(`未知选项：${arg}（用 --help 查看用法）`);
    }
    if (dir !== null) throw new UsageError(`只能指定一个 jhcap 目录（多余参数：${arg}）`);
    dir = arg;
  }

  if (help) return { dir: dir ?? "", output, help: true };
  if (dir === null || dir.trim().length === 0) throw new UsageError("缺少 <jhcap目录> 参数");
  if (output.trim().length === 0) throw new UsageError("输出文件路径不能为空");
  return { dir, output, help: false };
}

// ─────────────────────────────────────────────────────────────────────────────
// 捕获文件发现与“最新”选择
// ─────────────────────────────────────────────────────────────────────────────

export interface CaptureFile {
  prefix: CapturePrefix;
  /** 文件名（不含目录），写入 source。 */
  name: string;
  fullPath: string;
  size: number;
  mtimeMs: number;
  /** 文件名里的时间戳数字（去掉非数字后转 BigInt）；没有则 null。 */
  timestampKey: bigint | null;
  /** 原始时间戳片段（如 20261220_093008），仅用于诊断/推导 captured_at。 */
  timestampToken: string;
  /** 文件名末尾的序号（纯数字）；没有则 null。 */
  seqKey: bigint | null;
}

interface ParsedCaptureName {
  timestampKey: bigint | null;
  timestampToken: string;
  seqKey: bigint | null;
}

/**
 * 解析 `<prefix>_<timestamp>_<seq>.json`。
 * 兼容两种时间戳写法：
 *   - `20261220_093008`（日期_时间，含下划线）：末尾的 `_1` 才是序号；
 *   - `1766215200` / `1766215200000`（epoch 秒/毫秒）：`_0001` 是序号。
 * 判定规则：最后一段是长度 ≤ 4 的纯数字、且（总段数 ≥ 3 或首段 ≥ 8 位）时视为序号；
 * 其余段拼成时间戳，抽取其中所有数字作为排序键（同一前缀下格式一致时单调）。
 */
export function parseCaptureFilename(name: string, prefix: CapturePrefix): ParsedCaptureName | null {
  if (!name.startsWith(`${prefix}_`)) return null;
  if (!name.toLowerCase().endsWith(".json")) return null;
  const stem = name.slice(prefix.length + 1, name.length - ".json".length);
  if (stem.length === 0) return null;
  const tokens = stem.split("_").filter((token) => token.length > 0);
  if (tokens.length === 0) return null;

  let seqKey: bigint | null = null;
  let timestampTokens = tokens;
  const last = tokens[tokens.length - 1]!;
  const first = tokens[0]!;
  if (
    tokens.length >= 2 &&
    /^\d+$/.test(last) &&
    (tokens.length >= 3 || (last.length <= 4 && /^\d{8,}$/.test(first)))
  ) {
    seqKey = BigInt(last);
    timestampTokens = tokens.slice(0, -1);
  }
  const timestampToken = timestampTokens.join("_");
  const digits = timestampToken.replace(/\D/g, "");
  const timestampKey = digits.length > 0 ? BigInt(digits) : null;
  return { timestampKey, timestampToken, seqKey };
}

/** 比较两个候选文件：时间戳（文件名数字）→ 序号 → 修改时间 → 文件名；返回 >0 表示 a 更新。 */
export function compareCaptureFiles(a: CaptureFile, b: CaptureFile): number {
  if (a.timestampKey !== null && b.timestampKey !== null) {
    if (a.timestampKey !== b.timestampKey) return a.timestampKey < b.timestampKey ? -1 : 1;
    if (a.seqKey !== null && b.seqKey !== null && a.seqKey !== b.seqKey) return a.seqKey < b.seqKey ? -1 : 1;
  } else if (a.mtimeMs !== b.mtimeMs) {
    return a.mtimeMs < b.mtimeMs ? -1 : 1;
  }
  if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs < b.mtimeMs ? -1 : 1;
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  return 0;
}

export interface ScannedCaptures {
  dir: string;
  /** 每个前缀的候选文件，按从旧到新排序。 */
  byPrefix: Record<CapturePrefix, CaptureFile[]>;
  /** 目录里不适合作为捕获的条目提示（非 .json、空文件等），仅用于诊断。 */
  ignored: string[];
}

/** 扫描 jhcap 目录并按前缀分桶；不读取文件内容。目录不存在 / 不是目录时给出中文错误。 */
export async function scanCaptureDir(dir: string): Promise<ScannedCaptures> {
  const resolved = path.resolve(dir);
  let dirStat;
  try {
    dirStat = await stat(resolved);
  } catch {
    throw new ConvertError(`找不到 jhcap 目录：${resolved}\n请确认已执行 adb pull，并把目录路径作为第一个参数传入。`);
  }
  if (!dirStat.isDirectory()) {
    throw new ConvertError(`jhcap 路径不是目录：${resolved}`);
  }

  let names: string[];
  try {
    names = await readdir(resolved);
  } catch (error) {
    throw new ConvertError(`无法读取 jhcap 目录 ${resolved}：${errorMessage(error)}`);
  }

  const byPrefix: Record<CapturePrefix, CaptureFile[]> = {
    EnterRoomRsp: [],
    WorldEntsInfoNtf: [],
    ChangeWorld: [],
    TileNtf: [],
  };
  const ignored: string[] = [];

  // 目录项顺序不保证稳定：先排序再处理，保证诊断信息与并列时的结果可重复。
  names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const name of names) {
    let matched: { prefix: CapturePrefix; parsed: ParsedCaptureName } | null = null;
    for (const prefix of CAPTURE_PREFIXES) {
      const parsed = parseCaptureFilename(name, prefix);
      if (parsed) {
        matched = { prefix, parsed };
        break;
      }
    }
    if (!matched) continue;
    const fullPath = path.join(resolved, name);
    let fileStat;
    try {
      fileStat = await stat(fullPath);
    } catch {
      ignored.push(`${name}（无法读取文件信息）`);
      continue;
    }
    if (!fileStat.isFile()) {
      ignored.push(`${name}（不是普通文件）`);
      continue;
    }
    if (fileStat.size === 0) {
      ignored.push(`${name}（空文件）`);
      continue;
    }
    byPrefix[matched.prefix].push({
      prefix: matched.prefix,
      name,
      fullPath,
      size: fileStat.size,
      mtimeMs: fileStat.mtimeMs,
      timestampKey: matched.parsed.timestampKey,
      timestampToken: matched.parsed.timestampToken,
      seqKey: matched.parsed.seqKey,
    });
  }
  for (const prefix of CAPTURE_PREFIXES) {
    byPrefix[prefix].sort(compareCaptureFiles);
  }
  return { dir: resolved, byPrefix, ignored };
}

// ─────────────────────────────────────────────────────────────────────────────
// 读取 tostring(ev.Data) 文本
// ─────────────────────────────────────────────────────────────────────────────

export interface ParsedCaptureText {
  payload: Record<string, unknown>;
  /** 文本长度（字符数），用于诊断。 */
  textLength: number;
  /** 最后一个 `}` 之后的后缀（通常为 `: <hash>`），只记录在内存里，不写进输出。 */
  suffix: string;
}

/**
 * 从 `tostring(ev.Data)` 文本里截取第一个 `{` 到最后一个 `}` 并 JSON.parse。
 * 兼容 UTF-8 BOM、前后空白以及末尾的 `: <hash>` 后缀；不尝试修复截断的 JSON。
 */
export function extractCapturePayload(text: string, fileLabel: string): ParsedCaptureText {
  const cleaned = text.replace(/^\uFEFF/, "");
  const first = cleaned.indexOf("{");
  const last = cleaned.lastIndexOf("}");
  if (first === -1 || last === -1 || last <= first) {
    throw new ConvertError(
      `${fileLabel}: 没有找到 JSON 对象（期望 tostring(ev.Data) 文本，第一个 "{" 到最后一个 "}"）。` +
        `文件开头：${JSON.stringify(cleaned.slice(0, 60))}`,
    );
  }
  const body = cleaned.slice(first, last + 1);
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (error) {
    throw new ConvertError(
      `${fileLabel}: JSON 解析失败（已截取第一个 "{" 到最后一个 "}"，共 ${body.length} 字符）：${errorMessage(error)}`,
    );
  }
  if (!isRecord(parsed)) {
    throw new ConvertError(`${fileLabel}: JSON 顶层应为对象（实际为 ${describeValue(parsed)}）`);
  }
  const suffix = cleaned.slice(last + 1).trim();
  return { payload: parsed, textLength: cleaned.length, suffix };
}

/** 读取并解析一个捕获文件；读文件失败 / 解析失败都转成带文件名的中文 ConvertError。 */
export async function readCaptureFile(file: CaptureFile): Promise<ParsedCaptureText> {
  let text: string;
  try {
    text = await readFile(file.fullPath, "utf8");
  } catch (error) {
    throw new ConvertError(`读取捕获文件失败：${file.fullPath}：${errorMessage(error)}`);
  }
  return extractCapturePayload(text, file.name);
}

// ─────────────────────────────────────────────────────────────────────────────
// base64 / zlib / 时间戳
// ─────────────────────────────────────────────────────────────────────────────

/** 严格 base64 解码（允许空白和缺失的尾部 padding）；非法字符/长度给出中文报错。 */
export function decodeBase64Strict(value: unknown, label: string): Buffer {
  if (typeof value !== "string") {
    throw new ConvertError(`${label} 缺失或不是 base64 字符串（实际为 ${describeValue(value)}）`);
  }
  const compact = value.replace(/\s+/g, "");
  if (compact.length === 0) throw new ConvertError(`${label} 是空字符串，无法解码 base64`);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    throw new ConvertError(`${label} 不是合法的 base64（含非 base64 字符或 "=" 位置不对）`);
  }
  if (compact.length % 4 === 1) {
    throw new ConvertError(`${label} base64 长度非法（${compact.length} 字符，长度 mod 4 不能为 1）`);
  }
  const buffer = Buffer.from(compact, "base64");
  if (buffer.length === 0) throw new ConvertError(`${label} base64 解码后为空`);
  return buffer;
}

/** 解压：优先 zlib（deflateSync 默认格式），失败再尝试 raw deflate / gzip 兜底。 */
export function inflateBuffer(data: Buffer, label: string): Buffer {
  const attempts: Array<[string, (input: Buffer) => Buffer]> = [
    ["zlib", (input) => inflateSync(input)],
    ["raw-deflate", (input) => inflateRawSync(input)],
    ["gzip", (input) => gunzipSync(input)],
  ];
  const failures: string[] = [];
  for (const [name, fn] of attempts) {
    try {
      return fn(data);
    } catch (error) {
      failures.push(`${name}: ${errorMessage(error)}`);
    }
  }
  throw new ConvertError(
    `${label} 解压失败（依次尝试 zlib / raw-deflate / gzip 均失败）。` +
      `请确认采集端编码为 zlib.deflate + base64。详情：${failures.join("；")}`,
  );
}

/**
 * 把 EnterRoomRsp 顶层 captured_at 规范化为 ISO 字符串。
 * - 带时区（Z / ±HH:MM）的 ISO 字符串按显式时区解析；
 * - 不带时区的 `YYYY-MM-DD[ T]HH:mm:ss[.SSS]` 一律按 UTC 解析（避免受本机时区影响，保持确定性）；
 * - 无法解析返回 null。
 */
export function normalizeIsoTimestamp(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  // 先抽出公历字段做日历校验：new Date 会把 2 月 30 日滚到 3 月，不能只依赖 Date.parse。
  const match =
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})?$/i.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  const fraction = match[7] ?? "";
  const zone = match[8] ?? null;
  if (month < 1 || month > 12) return null;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day < 1 || day > daysInMonth) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  const millis = Number((fraction + "000").slice(0, 3));
  if (zone !== null) {
    // 带明确时区：按显式偏移解析（Date.parse 对显式时区是确定性的）。先把小数秒规范到 3 位。
    const paddedSeconds = match[6] ?? "00";
    const canonical = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${paddedSeconds}.${String(millis).padStart(3, "0")}${zone.toUpperCase()}`;
    const parsed = new Date(canonical);
    if (Number.isNaN(parsed.getTime())) return null;
    return parsed.toISOString();
  }
  // 无时区：一律按 UTC 解析，避免受本机时区影响（输出保持确定性）。
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second, millis));
  return date.toISOString();
}

/**
 * 由 EnterRoomRsp 文件名里的时间戳 Token 推导 captured_at（仅在载荷没有 captured_at 时兜底）。
 * 支持：14 位 `YYYYMMDDHHMMSS`（按 UTC）、10 位 epoch 秒、13 位 epoch 毫秒。
 * 无法识别则返回 null（调用方会省略 captured_at，不伪造时间）。
 */
export function capturedAtFromToken(token: string): string | null {
  const digits = token.replace(/\D/g, "");
  if (digits.length === 14) {
    const year = Number(digits.slice(0, 4));
    const month = Number(digits.slice(4, 6));
    const day = Number(digits.slice(6, 8));
    const hour = Number(digits.slice(8, 10));
    const minute = Number(digits.slice(10, 12));
    const second = Number(digits.slice(12, 14));
    if (year < 2000 || year > 2100) return null;
    const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
    if (
      date.getUTCFullYear() !== year ||
      date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day ||
      date.getUTCHours() !== hour ||
      date.getUTCMinutes() !== minute ||
      date.getUTCSeconds() !== second
    ) {
      return null;
    }
    return date.toISOString();
  }
  if (digits.length === 10 || digits.length === 13) {
    const millis = digits.length === 10 ? Number(digits) * 1000 : Number(digits);
    if (!Number.isFinite(millis)) return null;
    const date = new Date(millis);
    const year = date.getUTCFullYear();
    if (Number.isNaN(date.getTime()) || year < 2000 || year > 2100) return null;
    return date.toISOString();
  }
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// world.tiles 解码
// ─────────────────────────────────────────────────────────────────────────────

export interface ParsedTiles {
  width: number;
  height: number;
  /** rows[0] 为最北一行（最大 z），每行 width 个 0–255 整数。 */
  rows: number[][];
  /** zlib 解压后的全部字节数（含尾部附加数据）。 */
  rawBytes: number;
  /** 头部声明的网格字节数：8 + width*height*2。 */
  gridBytes: number;
  /** 尾部附加数据字节数（坐标对等，渲染忽略）。 */
  tailBytes: number;
  landTiles: number;
  waterTiles: number;
  unknownTiles: number;
  unknownIds: number[];
  /** 各水域 ID 的出现次数（WATER 中每一项都有键，未出现为 0）。 */
  waterCounts: Record<number, number>;
}

/**
 * 解出 world.tiles：base64 → zlib → 校验 VRSN / 宽高 / 字节长度 → 取低字节、翻转行序。
 * 任何结构问题都抛 ConvertError（中文、带定位信息）。
 */
export function decodeWorldTiles(tilesBase64: unknown, label = "EnterRoomRsp.world.tiles"): ParsedTiles {
  const compressed = decodeBase64Strict(tilesBase64, label);
  const raw = inflateBuffer(compressed, label);

  if (raw.length < 8) {
    throw new ConvertError(`${label}: 解压后只有 ${raw.length} 字节，不足 8 字节的 VRSN 头`);
  }
  const magic = raw.subarray(0, 4).toString("latin1");
  if (magic !== "VRSN") {
    throw new ConvertError(
      `${label}: 魔数错误，应为 "VRSN"，实际为 ${JSON.stringify(magic)}（hex ${raw.subarray(0, 4).toString("hex")}）。` +
        `请确认 world.tiles 是 base64 → zlib 的 VRSN 地形流，且未被二次编码。`,
    );
  }
  const width = raw.readUInt16LE(4);
  const height = raw.readUInt16LE(6);
  if (width === 0 || height === 0) {
    throw new ConvertError(`${label}: 头部宽高非法（width=${width}, height=${height}）`);
  }
  if (width > MAX_TILE_SIDE || height > MAX_TILE_SIDE) {
    throw new ConvertError(
      `${label}: 地形 ${width}×${height} 超过网站单边上限 ${MAX_TILE_SIDE} 格（src/render.ts MAX_TILES_PER_SIDE）；` +
        `无法被当前服务端渲染，请先确认捕获是否来自预期世界。`,
    );
  }
  const gridBytes = 8 + width * height * 2;
  if (raw.length < gridBytes) {
    throw new ConvertError(
      `${label}: 地形字节长度不足——头部声明 ${width}×${height}，需要 8 + ${width}×${height}×2 = ${gridBytes} 字节，` +
        `实际只有 ${raw.length} 字节（缺 ${gridBytes - raw.length} 字节）。`,
    );
  }
  const tailBytes = raw.length - gridBytes;

  const waterCounts: Record<number, number> = {};
  for (const entry of WATER) waterCounts[entry.id] = 0;
  const unknownIdSet = new Set<number>();
  let landTiles = 0;
  let waterTiles = 0;
  let unknownTiles = 0;

  // 数组按 z 从低到高（南 → 北）存放；逐行读出后整体翻转，rows[0] = 最北（最大 z）。
  const rowsSouthFirst: number[][] = [];
  let offset = 8;
  for (let z = 0; z < height; z += 1) {
    const row = new Array<number>(width);
    for (let col = 0; col < width; col += 1) {
      // 每格 2 字节：低字节 = 地块 ID；高字节 = 随机变体，直接跳过（丢弃）。
      const id = raw[offset]!;
      offset += 2;
      row[col] = id;
      if (WATER_BY_ID.has(id)) {
        waterTiles += 1;
        waterCounts[id] = (waterCounts[id] ?? 0) + 1;
      } else if (id >= LAND_TILE_MIN && id <= LAND_TILE_MAX) {
        landTiles += 1;
      } else {
        unknownTiles += 1;
        unknownIdSet.add(id);
      }
    }
    rowsSouthFirst.push(row);
  }
  const rows = rowsSouthFirst.reverse();

  return {
    width,
    height,
    rows,
    rawBytes: raw.length,
    gridBytes,
    tailBytes,
    landTiles,
    waterTiles,
    unknownTiles,
    unknownIds: [...unknownIdSet].sort((a, b) => a - b),
    waterCounts,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// dWorlddata 解码与实体过滤
// ─────────────────────────────────────────────────────────────────────────────

export interface EntityOut {
  prefab: string;
  x: number;
  z: number;
  id?: string | number;
  exist?: boolean;
  build?: unknown;
  data?: unknown;
}

export interface EntityStats {
  rawEntities: number;
  keptEntities: number;
  droppedUnregistered: number;
  droppedExistFalse: number;
  droppedInvalidCoordinates: number;
  droppedMalformed: number;
  /** 未登记 prefab → 原始实体数量（含 exist=false 等；按数量降序、再按名字升序）。 */
  unregisteredPrefabs: Record<string, number>;
  /** dWorlddata 顶层不是数组的值（如元数据键），只计数不报错。 */
  skippedNonArrayKeys: string[];
  /** exist 既非布尔也非 0/1/"true"/"false" 的实体数（按“存在”处理，输出省略 exist）。 */
  existValuesUnclear: number;
  catalogPrefabsTotal: number;
  catalogPrefabsPresent: number;
  /** CATALOG 中在本次捕获里完全没有实体的 prefab（保持 CATALOG 顺序）。 */
  catalogPrefabsAbsent: string[];
}

export interface ParsedWorldEntities {
  entities: EntityOut[];
  stats: EntityStats;
  /** dWorlddata 解压后的字节数；若捕获直接给了对象则为 0。 */
  decodedBytes: number;
  decodedEncoding: "base64+zlib" | "object";
}

function buildUnregisteredStats(counts: Map<string, number>): Record<string, number> {
  const sorted = [...counts.entries()].sort((a, b) => {
    if (a[1] !== b[1]) return b[1] - a[1];
    return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
  });
  const result: Record<string, number> = {};
  for (const [prefab, count] of sorted) result[prefab] = count;
  return result;
}

/**
 * 把已解开的 `{ prefab: 实体[] }` 过滤成网站实体数组。
 * 过滤顺序：结构非法 → 未登记 prefab → exist=false → 坐标非法 → 保留。
 */
export function filterWorldEntities(worldData: Record<string, unknown>): { entities: EntityOut[]; stats: EntityStats } {
  const entities: EntityOut[] = [];
  const unregisteredCounts = new Map<string, number>();
  const nonArrayKeys: string[] = [];
  const presentPrefabs = new Set<string>();
  let rawEntities = 0;
  let droppedUnregistered = 0;
  let droppedExistFalse = 0;
  let droppedInvalidCoordinates = 0;
  let droppedMalformed = 0;
  let existValuesUnclear = 0;

  for (const [rawKey, value] of Object.entries(worldData)) {
    if (!Array.isArray(value)) {
      nonArrayKeys.push(rawKey);
      continue;
    }
    const prefab = rawKey.trim();
    const registered = prefab.length > 0 && Object.hasOwn(CATALOG, prefab);
    for (const item of value) {
      rawEntities += 1;
      if (!isRecord(item)) {
        droppedMalformed += 1;
        continue;
      }
      if (prefab.length === 0) {
        droppedMalformed += 1;
        continue;
      }
      if (!registered) {
        droppedUnregistered += 1;
        unregisteredCounts.set(prefab, (unregisteredCounts.get(prefab) ?? 0) + 1);
        continue;
      }
      const existValue = normalizeExist(item.exist);
      if (existValue === false) {
        droppedExistFalse += 1;
        continue;
      }
      if (existValue === "invalid") existValuesUnclear += 1;
      const x = toFiniteNumber(item.x);
      const z = toFiniteNumber(item.z);
      if (x === null || z === null) {
        droppedInvalidCoordinates += 1;
        continue;
      }
      const entity: EntityOut = { prefab, x, z };
      if (Object.hasOwn(item, "id") && item.id !== undefined && item.id !== null) {
        const id = item.id;
        if (typeof id === "string" || (typeof id === "number" && Number.isFinite(id))) entity.id = id;
      }
      if (existValue === true) entity.exist = true;
      if (Object.hasOwn(item, "build") && item.build !== undefined && item.build !== null) entity.build = item.build;
      if (Object.hasOwn(item, "data") && item.data !== undefined) entity.data = item.data;
      entities.push(entity);
      presentPrefabs.add(prefab);
    }
  }

  if (entities.length > MAX_ENTITIES) {
    throw new ConvertError(
      `过滤后的实体数 ${entities.length} 超过网站上限 ${MAX_ENTITIES}（src/render.ts MAX_ENTITIES）；` +
        `请确认捕获是否混入了其它来源的数据。`,
    );
  }

  const catalogKeys = Object.keys(CATALOG);
  const stats: EntityStats = {
    rawEntities,
    keptEntities: entities.length,
    droppedUnregistered,
    droppedExistFalse,
    droppedInvalidCoordinates,
    droppedMalformed,
    unregisteredPrefabs: buildUnregisteredStats(unregisteredCounts),
    skippedNonArrayKeys: nonArrayKeys,
    existValuesUnclear,
    catalogPrefabsTotal: catalogKeys.length,
    catalogPrefabsPresent: presentPrefabs.size,
    catalogPrefabsAbsent: catalogKeys.filter((prefab) => !presentPrefabs.has(prefab)),
  };
  return { entities, stats };
}

/**
 * 解出 WorldEntsInfoNtf 的 dWorlddata：base64 → zlib → UTF-8 JSON → 过滤实体。
 * 兼容 dWorlddata 已经是对象的情况（便于离线调试）；字符串则严格按 base64+zlib 解。
 */
export function decodeWorldEntities(payload: Record<string, unknown>): ParsedWorldEntities {
  let rawWorldData: unknown = payload.dWorlddata;
  let containerLabel = "WorldEntsInfoNtf.dWorlddata";
  if (rawWorldData === undefined && isRecord(payload.data) && payload.data.dWorlddata !== undefined) {
    rawWorldData = payload.data.dWorlddata;
    containerLabel = "WorldEntsInfoNtf.data.dWorlddata";
  }
  if (rawWorldData === undefined) {
    const keys = Object.keys(payload);
    throw new ConvertError(
      `WorldEntsInfoNtf 缺少 dWorlddata 字段（实际顶层字段：${keys.length > 0 ? keys.join(", ") : "（空对象）"}）。` +
        `请确认选中的是 WorldEntsInfoNtf_*.json 且内容为 tostring(ev.Data)。`,
    );
  }

  let worldData: unknown;
  let decodedBytes = 0;
  let decodedEncoding: "base64+zlib" | "object" = "object";
  if (typeof rawWorldData === "string") {
    const compressed = decodeBase64Strict(rawWorldData, containerLabel);
    const inflated = inflateBuffer(compressed, containerLabel);
    decodedBytes = inflated.length;
    decodedEncoding = "base64+zlib";
    const text = inflated.toString("utf8").replace(/^\uFEFF/, "");
    try {
      worldData = JSON.parse(text);
    } catch (error) {
      throw new ConvertError(
        `${containerLabel}: 解压后的 UTF-8 不是合法 JSON（${decodedBytes} 字节）：${errorMessage(error)}。` +
          `开头：${JSON.stringify(text.slice(0, 80))}`,
      );
    }
  } else {
    worldData = rawWorldData;
  }

  if (!isRecord(worldData)) {
    throw new ConvertError(
      `${containerLabel}: 顶层应为 { prefab: 实体[] } 对象（实际为 ${describeValue(worldData)}）`,
    );
  }
  const arrayKeys = Object.values(worldData).filter((value) => Array.isArray(value)).length;
  if (arrayKeys === 0) {
    throw new ConvertError(
      `${containerLabel}: 顶层没有任何 prefab→实体数组（实际键：${Object.keys(worldData).slice(0, 12).join(", ") || "（空对象）"}）`,
    );
  }
  const filtered = filterWorldEntities(worldData);
  return { entities: filtered.entities, stats: filtered.stats, decodedBytes, decodedEncoding };
}

// ─────────────────────────────────────────────────────────────────────────────
// 组装世界数据
// ─────────────────────────────────────────────────────────────────────────────

export interface ConvertedBundle {
  schema: typeof SCHEMA_VERSION;
  room_id: string;
  masterroleid: string;
  roomid?: string;
  roomtype?: string;
  world_name: string;
  captured_at?: string;
  world: {
    width: number;
    height: number;
    tile_size: number;
    pixel_per_tile: number;
    rows: number[][];
  };
  entities: EntityOut[];
  source: Record<string, unknown>;
}

export interface ConvertResult {
  bundle: ConvertedBundle;
  /** 给人看的摘要行（中文），由 CLI 打印。 */
  summary: string[];
  /** 选中的文件与统计，供调用方/测试使用。 */
  files: {
    enterRoomRsp: CaptureFile;
    worldEntsInfoNtf: CaptureFile;
    changeWorld: CaptureFile | null;
    tileNtf: CaptureFile | null;
  };
}

interface RoomFields {
  masterroleid: string | null;
  roomid: string | null;
  roomtype: string | null;
}

function pickRoomFields(payload: Record<string, unknown>): RoomFields {
  return {
    masterroleid: toIdString(payload.masterroleid) ?? toIdString(payload.room_id),
    roomid: toIdString(payload.roomid),
    roomtype: toStringValue(payload.roomtype),
  };
}

/**
 * 纯函数核心：给定四个前缀各自选中的文件内容，产出 jh-world-v1 bundle。
 * 与文件系统无关（CLI 负责扫描/选最新/写文件），方便单测。
 */
export function buildBundle(input: {
  enterRoomRsp: { file: CaptureFile | null; payload: Record<string, unknown> };
  worldEntsInfoNtf: { file: CaptureFile | null; payload: Record<string, unknown> };
  changeWorld: { file: CaptureFile | null; payload: Record<string, unknown> } | null;
  tileNtf: { file: CaptureFile | null; payload: Record<string, unknown> } | null;
  ignoredFiles?: string[];
}): ConvertResult {
  const { enterRoomRsp, worldEntsInfoNtf, changeWorld, tileNtf } = input;
  const enterFile = enterRoomRsp.file;
  if (enterFile === null) throw new ConvertError("内部错误：buildBundle 缺少 EnterRoomRsp 文件信息");
  const enter = enterRoomRsp.payload;
  const entsFile = worldEntsInfoNtf.file;
  if (entsFile === null) throw new ConvertError("内部错误：buildBundle 缺少 WorldEntsInfoNtf 文件信息");
  const ents = worldEntsInfoNtf.payload;
  const change = changeWorld?.payload ?? null;
  const changeFile = changeWorld?.file ?? null;
  const tileFile = tileNtf?.file ?? null;

  const warnings: string[] = [];

  // ── 房间字段：EnterRoomRsp 优先，ChangeWorld 只补缺 ──────────────────────
  const enterRoom = pickRoomFields(enter);
  const changeRoom: RoomFields = change
    ? pickRoomFields(change)
    : { masterroleid: null, roomid: null, roomtype: null };

  const masterroleid = enterRoom.masterroleid ?? changeRoom.masterroleid;
  if (masterroleid === null) {
    throw new ConvertError(
      `无法确定房间号：${enterFile.name} 缺少 masterroleid（或 room_id）` +
        `${change ? `，${changeFile?.name ?? "ChangeWorld"} 也没有可用的 masterroleid` : "，且没有可用的 ChangeWorld_*.json 可补全"}。` +
        `请确认捕获里是 EnterRoomRsp 的 tostring(ev.Data) 文本。`,
    );
  }
  const roomId = masterroleid; // CONTRACT §1/§6：用 masterroleid 作 room_id，统一字符串。
  const roomid = enterRoom.roomid ?? changeRoom.roomid;
  const roomtype = enterRoom.roomtype ?? changeRoom.roomtype;

  if (change !== null) {
    if (enterRoom.masterroleid !== null && changeRoom.masterroleid !== null && enterRoom.masterroleid !== changeRoom.masterroleid) {
      warnings.push(
        `EnterRoomRsp.masterroleid=${enterRoom.masterroleid} 与 ChangeWorld.masterroleid=${changeRoom.masterroleid} 不一致，以 EnterRoomRsp 为准`,
      );
    }
    if (enterRoom.roomid !== null && changeRoom.roomid !== null && enterRoom.roomid !== changeRoom.roomid) {
      warnings.push(`EnterRoomRsp.roomid=${enterRoom.roomid} 与 ChangeWorld.roomid=${changeRoom.roomid} 不一致，以 EnterRoomRsp 为准`);
    }
    if (enterRoom.roomtype !== null && changeRoom.roomtype !== null && enterRoom.roomtype !== changeRoom.roomtype) {
      warnings.push(
        `EnterRoomRsp.roomtype=${enterRoom.roomtype} 与 ChangeWorld.roomtype=${changeRoom.roomtype} 不一致，以 EnterRoomRsp 为准`,
      );
    }
  } else {
    const missing: string[] = [];
    if (roomid === null) missing.push("roomid");
    if (roomtype === null) missing.push("roomtype");
    if (missing.length > 0) {
      warnings.push(
        `目录里没有 ChangeWorld_*.json，且 EnterRoomRsp 缺少 ${missing.join(" / ")}；输出将省略这些字段，由服务端按未知世界处理`,
      );
    }
  }
  if (roomid === null) {
    warnings.push("未能从 EnterRoomRsp/ChangeWorld 取到 roomid；输出省略 roomid（服务端按 room_id + roomtype 去重）");
  }
  if (roomtype === null) {
    warnings.push("未能从 EnterRoomRsp/ChangeWorld 取到 roomtype；输出省略 roomtype（服务端按未知世界处理）");
  }

  // ── world_name：优先载荷，其次 roomtype 固定映射 ─────────────────────────
  let worldName: string;
  let worldNameFrom: string;
  const rawWorldName = enter.world_name;
  if (rawWorldName !== undefined && rawWorldName !== null) {
    if (typeof rawWorldName !== "string") {
      warnings.push(`EnterRoomRsp.world_name 不是字符串（${describeValue(rawWorldName)}），已忽略并按 roomtype 生成`);
      worldName = (roomtype !== null ? WORLD_NAME_BY_ROOMTYPE[roomtype] : undefined) ?? DEFAULT_WORLD_NAME;
      worldNameFrom = "roomtype";
    } else {
      const trimmed = rawWorldName.trim();
      if (trimmed.length === 0) {
        worldName = (roomtype !== null ? WORLD_NAME_BY_ROOMTYPE[roomtype] : undefined) ?? DEFAULT_WORLD_NAME;
        worldNameFrom = "roomtype";
      } else if (trimmed.length > 80) {
        worldName = trimmed.slice(0, 80);
        worldNameFrom = "EnterRoomRsp.world_name(truncated)";
        warnings.push(`EnterRoomRsp.world_name 超过 80 字符，已截断到 80 字符（与服务端校验一致）`);
      } else {
        worldName = trimmed;
        worldNameFrom = "EnterRoomRsp.world_name";
      }
    }
  } else {
    worldName = (roomtype !== null ? WORLD_NAME_BY_ROOMTYPE[roomtype] : undefined) ?? DEFAULT_WORLD_NAME;
    worldNameFrom = "roomtype";
  }

  // ── captured_at：优先载荷；其次文件名时间戳；都没有就省略（不读当前时间） ──
  let capturedAt: string | null = null;
  let capturedAtFrom: string | null = null;
  const rawCapturedAt = enter.captured_at;
  if (rawCapturedAt !== undefined && rawCapturedAt !== null && rawCapturedAt !== "") {
    const normalized = normalizeIsoTimestamp(rawCapturedAt);
    if (normalized !== null) {
      capturedAt = normalized;
      capturedAtFrom = "EnterRoomRsp.captured_at";
    } else {
      warnings.push(
        `EnterRoomRsp.captured_at 不是可解析的 ISO 时间（${JSON.stringify(rawCapturedAt)}），已尝试改用文件名时间戳`,
      );
    }
  }
  if (capturedAt === null) {
    const fromName = capturedAtFromToken(enterFile.timestampToken);
    if (fromName !== null) {
      capturedAt = fromName;
      capturedAtFrom = `filename:${enterFile.timestampToken}`;
    }
  }
  if (capturedAt === null) {
    warnings.push("EnterRoomRsp 无 captured_at 且文件名时间戳无法识别；输出省略 captured_at（不会用当前时间伪造）");
  }

  // ── 地形 ────────────────────────────────────────────────────────────────
  let worldField: unknown = enter.world;
  if (typeof worldField === "string") {
    // 少数 tostring 实现会把嵌套消息再序列化成字符串；兼容之。
    try {
      worldField = JSON.parse(worldField);
    } catch (error) {
      throw new ConvertError(`${enterFile.name}: world 字段是字符串但不是合法 JSON：${errorMessage(error)}`);
    }
  }
  if (!isRecord(worldField)) {
    const keys = Object.keys(enter);
    throw new ConvertError(
      `${enterFile.name}: 缺少 world 对象（实际顶层字段：${keys.length > 0 ? keys.join(", ") : "（空对象）"}）。` +
        `EnterRoomRsp 应包含 world.tiles。`,
    );
  }
  if (worldField.tiles === undefined) {
    throw new ConvertError(
      `${enterFile.name}: world 中缺少 tiles 字段（实际 world 字段：${Object.keys(worldField).join(", ") || "（空对象）"}）`,
    );
  }
  const tiles = decodeWorldTiles(worldField.tiles, `${enterFile.name} → world.tiles`);

  // ── 实体 ────────────────────────────────────────────────────────────────
  const parsedEntities = decodeWorldEntities(ents);

  // ── warnings for data anomalies ─────────────────────────────────────────
  if (tiles.unknownTiles > 0) {
    warnings.push(`地形中有 ${tiles.unknownTiles} 格未登记地块 ID（${tiles.unknownIds.join(", ")}），渲染时按未知道地块色处理`);
  }
  if (parsedEntities.stats.skippedNonArrayKeys.length > 0) {
    warnings.push(`dWorlddata 顶层有非数组值已跳过：${parsedEntities.stats.skippedNonArrayKeys.slice(0, 12).join(", ")}`);
  }
  if (parsedEntities.stats.existValuesUnclear > 0) {
    warnings.push(`有 ${parsedEntities.stats.existValuesUnclear} 个实体的 exist 不是布尔/0/1/"true"/"false"，已按“存在”处理并省略 exist`);
  }

  // ── source（可追溯 + 统计；全部确定性） ─────────────────────────────────
  const waterTypes = WATER.map((entry) => ({
    id: entry.id,
    name: entry.name,
    color: entry.color,
    count: tiles.waterCounts[entry.id] ?? 0,
  }));
  const unregisteredEntryCount = parsedEntities.stats.droppedUnregistered;

  const source: Record<string, unknown> = {
    capture: enterFile.name,
    captures: {
      enter_room_rsp: enterFile.name,
      world_ents_info_ntf: entsFile.name,
      change_world: changeFile?.name ?? null,
      tile_ntf: tileFile?.name ?? null,
    },
    converter: "collector/convert_capture.ts",
    format: "jhcap tostring(ev.Data) → jh-world-v1",
    world_name_from: worldNameFrom,
    captured_at_from: capturedAtFrom,
    world: {
      width: tiles.width,
      height: tiles.height,
      tile_size: TILE_SIZE,
      pixel_per_tile: PIXEL_PER_TILE,
      rows_order: "rows[0] = north (max z); source array stored south→north and was reversed",
      tiles_encoding: "base64 + zlib (VRSN header)",
      tiles_raw_bytes: tiles.rawBytes,
      tiles_grid_bytes: tiles.gridBytes,
      tiles_tail_bytes: tiles.tailBytes,
      tiles_high_byte_variant: "discarded: low byte is tile id, high byte is random variant",
    },
    tile_stats: {
      total_tiles: tiles.width * tiles.height,
      land_tiles: tiles.landTiles,
      water_tiles: tiles.waterTiles,
      unknown_tiles: tiles.unknownTiles,
      unknown_ids: tiles.unknownIds,
    },
    water_types: waterTypes,
    raw_entities: parsedEntities.stats.rawEntities,
    kept_entities: parsedEntities.stats.keptEntities,
    dropped_entities: {
      unregistered_prefab: parsedEntities.stats.droppedUnregistered,
      exist_false: parsedEntities.stats.droppedExistFalse,
      invalid_coordinates: parsedEntities.stats.droppedInvalidCoordinates,
      malformed_entities: parsedEntities.stats.droppedMalformed,
    },
    unregistered_prefabs: parsedEntities.stats.unregisteredPrefabs,
    catalog_prefabs: {
      total: parsedEntities.stats.catalogPrefabsTotal,
      present: parsedEntities.stats.catalogPrefabsPresent,
      absent: parsedEntities.stats.catalogPrefabsAbsent,
    },
    d_worlddata: {
      encoding: parsedEntities.decodedEncoding,
      decoded_bytes: parsedEntities.decodedBytes,
    },
    warnings,
  };
  if (input.ignoredFiles && input.ignoredFiles.length > 0) source.ignored_files = input.ignoredFiles;
  if (tileFile !== null) source.tile_ntf_bytes = tileFile.size;

  const bundle: ConvertedBundle = {
    schema: SCHEMA_VERSION,
    room_id: roomId,
    masterroleid,
    ...(roomid !== null ? { roomid } : {}),
    ...(roomtype !== null ? { roomtype } : {}),
    world_name: worldName,
    ...(capturedAt !== null ? { captured_at: capturedAt } : {}),
    world: {
      width: tiles.width,
      height: tiles.height,
      tile_size: TILE_SIZE,
      pixel_per_tile: PIXEL_PER_TILE,
      rows: tiles.rows,
    },
    entities: parsedEntities.entities,
    source,
  };

  // ── 摘要（打印给人看） ──────────────────────────────────────────────────
  const summary: string[] = [];
  summary.push(`捕获目录：${path.dirname(enterFile.fullPath)}`);
  summary.push(`EnterRoomRsp      ：${enterFile.name}`);
  summary.push(`WorldEntsInfoNtf  ：${entsFile.name}`);
  summary.push(`ChangeWorld       ：${changeFile ? changeFile.name : "（无，跳过；房间字段仅取自 EnterRoomRsp）"}`);
  summary.push(`TileNtf           ：${tileFile ? `${tileFile.name}（仅记入 source）` : "（无，跳过）"}`);
  summary.push(
    `地形：${tiles.width}×${tiles.height} = ${tiles.width * tiles.height} 格（陆地 ${tiles.landTiles} / 水域 ${tiles.waterTiles} / 未知 ${tiles.unknownTiles}）；` +
      `VRSN 校验通过，网格字节 ${tiles.gridBytes}，尾部附加 ${tiles.tailBytes} 字节已忽略；行序已翻转为 rows[0]=北`,
  );
  const waterSummary = waterTypes
    .filter((entry) => entry.count > 0)
    .map((entry) => `${entry.name}(${entry.id})×${entry.count}`)
    .join("、");
  summary.push(`水域构成：${waterSummary.length > 0 ? waterSummary : "无水域地块"}${tiles.waterTiles > 0 ? `；合计 ${tiles.waterTiles}` : ""}`);
  summary.push(
    `实体：原始 ${parsedEntities.stats.rawEntities} 个 → 保留 ${parsedEntities.stats.keptEntities} 个（CATALOG 已登记且 exist≠false）；` +
      `丢弃 未登记 ${parsedEntities.stats.droppedUnregistered} / exist=false ${parsedEntities.stats.droppedExistFalse} / 坐标非法 ${parsedEntities.stats.droppedInvalidCoordinates} / 结构非法 ${parsedEntities.stats.droppedMalformed}`,
  );
  const unregisteredNames = Object.keys(parsedEntities.stats.unregisteredPrefabs);
  summary.push(
    `未登记 prefab：${unregisteredNames.length} 种 / ${unregisteredEntryCount} 个实体` +
      `${unregisteredNames.length > 0 ? `（${unregisteredNames.slice(0, 8).join(", ")}${unregisteredNames.length > 8 ? ", …" : ""}）` : ""}；` +
      `CATALOG 覆盖 ${parsedEntities.stats.catalogPrefabsPresent}/${parsedEntities.stats.catalogPrefabsTotal}` +
      `${parsedEntities.stats.catalogPrefabsAbsent.length > 0 ? `，缺席：${parsedEntities.stats.catalogPrefabsAbsent.join(", ")}` : ""}`,
  );
  summary.push(
    `房间：room_id=${roomId}${roomid !== null ? `, roomid=${roomid}` : ""}${roomtype !== null ? `, roomtype=${roomtype}` : ""}, world_name=${worldName}` +
      `${capturedAt !== null ? `, captured_at=${capturedAt}（来源：${capturedAtFrom}）` : "（无 captured_at）"}`,
  );
  for (const warning of warnings) summary.push(`提示：${warning}`);

  return {
    bundle,
    summary,
    files: {
      enterRoomRsp: enterFile,
      worldEntsInfoNtf: entsFile,
      changeWorld: changeFile,
      tileNtf: tileFile,
    },
  };
}

/** 端到端：扫描目录 → 选最新 → 读取 → buildBundle。 */
export async function convertCaptureDir(dir: string): Promise<ConvertResult> {
  const scanned = await scanCaptureDir(dir);
  const pick = (prefix: CapturePrefix): CaptureFile | null => {
    const candidates = scanned.byPrefix[prefix];
    return candidates.length > 0 ? candidates[candidates.length - 1]! : null;
  };
  const enterFile = pick("EnterRoomRsp");
  const entsFile = pick("WorldEntsInfoNtf");
  const changeFile = pick("ChangeWorld");
  const tileFile = pick("TileNtf");

  const missing: string[] = [];
  if (enterFile === null) missing.push("EnterRoomRsp_*.json（必需，含 world.tiles）");
  if (entsFile === null) missing.push("WorldEntsInfoNtf_*.json（必需，含 dWorlddata）");
  if (missing.length > 0) {
    const available = Object.entries(scanned.byPrefix)
      .map(([prefix, files]) => `${prefix}×${files.length}`)
      .join("、");
    const { readdir: listNames } = await import("node:fs/promises");
    let sample: string[] = [];
    try {
      sample = (await listNames(scanned.dir)).slice(0, 12);
    } catch {
      /* 诊断列表失败不影响主错误 */
    }
    throw new ConvertError(
      `在 ${scanned.dir} 中找不到必需的捕获文件：${missing.join("、")}。\n` +
        `当前识别到：${available}${sample.length > 0 ? `；目录内文件：${sample.join(", ")}${sample.length >= 12 ? "…" : ""}` : "（目录为空）"}。\n` +
        `请确认已重进世界、adb pull 到了正确的 jhcap 目录，且文件名为 <前缀>_<timestamp>_<seq>.json。`,
    );
  }

  const enterParsed = await readCaptureFile(enterFile!);
  const entsParsed = await readCaptureFile(entsFile!);
  const changeParsed = changeFile !== null ? await readCaptureFile(changeFile) : null;
  let tilePayload: Record<string, unknown> | null = null;
  if (tileFile !== null) {
    try {
      tilePayload = (await readCaptureFile(tileFile)).payload;
    } catch (error) {
      // TileNtf 是可选的：解析失败只记录提示，不让整个转换失败。
      tilePayload = { __parse_error: errorMessage(error) };
    }
  }

  const result = buildBundle({
    enterRoomRsp: { file: enterFile, payload: enterParsed.payload },
    worldEntsInfoNtf: { file: entsFile, payload: entsParsed.payload },
    changeWorld: changeFile !== null && changeParsed !== null ? { file: changeFile, payload: changeParsed.payload } : null,
    tileNtf: tileFile !== null ? { file: tileFile, payload: tilePayload ?? {} } : null,
    ignoredFiles: scanned.ignored,
  });

  // 额外把“事实上选了哪些候选里的最新”记录进摘要；source 只记录最终选中的文件名。
  const newerHint: string[] = [];
  for (const prefix of CAPTURE_PREFIXES) {
    const list = scanned.byPrefix[prefix];
    if (list.length > 1) newerHint.push(`${prefix} 有 ${list.length} 个候选，已选最新 ${list[list.length - 1]!.name}`);
  }
  if (newerHint.length > 0) result.summary.push(`选择说明：${newerHint.join("；")}`);
  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// CLI 入口
// ─────────────────────────────────────────────────────────────────────────────

/** 执行 CLI，返回退出码：0 成功 / 2 用法错误 / 1 转换失败。 */
export async function runCli(argv: readonly string[]): Promise<number> {
  let options: CliOptions;
  try {
    options = parseCliArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`[参数错误] ${error.message}\n`);
      console.error("用法：npx tsx collector/convert_capture.ts <jhcap目录> [-o <输出文件>]\n用 --help 查看完整说明。");
      return 2;
    }
    throw error;
  }
  if (options.help) {
    console.log(HELP_TEXT);
    return 0;
  }

  try {
    const result = await convertCaptureDir(options.dir);
    const outputAbs = path.resolve(process.cwd(), options.output);
    const json = `${JSON.stringify(result.bundle, null, 2)}\n`;
    try {
      await mkdir(path.dirname(outputAbs), { recursive: true });
      await writeFile(outputAbs, json, "utf8");
    } catch (error) {
      throw new ConvertError(`写入输出文件失败：${outputAbs}：${errorMessage(error)}`);
    }

    for (const line of result.summary) console.log(`[convert] ${line}`);
    const sizeKb = (Buffer.byteLength(json, "utf8") / 1024).toFixed(1);
    console.log(
      `[convert] 已写入：${outputAbs}（${sizeKb} KB，2 空格缩进；实体 ${result.bundle.entities.length} 个，` +
        `地形 ${result.bundle.world.width}×${result.bundle.world.height}，room_id=${result.bundle.room_id}）`,
    );
    return 0;
  } catch (error) {
    if (error instanceof ConvertError) {
      console.error(`[转换失败] ${error.message}`);
      return 1;
    }
    console.error(`[转换失败] 未预期的错误：${errorMessage(error)}`);
    if (process.env.JH_DEBUG === "1" && error instanceof Error && error.stack) console.error(error.stack);
    return 1;
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined || entry.length === 0) return false;
  const normalize = (value: string): string => {
    const resolved = path.resolve(value);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  try {
    return normalize(entry) === normalize(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(`[转换失败] ${errorMessage(error)}`);
      process.exitCode = 1;
    },
  );
}

