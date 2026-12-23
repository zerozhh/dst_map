/**
 * collector/live_capture.ts — 一键读取「当前正在游玩的沙盒世界」。
 *
 * 网页上的「查询当前地图」按钮由服务端启动本脚本；也可以单独在终端执行：
 *   npm run capture:live
 *
 * 流程（2026-12-20 在本机雷电 14 实机验证）：
 *   1. ADB 找游戏进程 → 确认 root → 读取 /proc/<pid>/maps
 *   2. 只读导出匿名可写内存（约 2 GB）：设备端 dd 的同时用 gzip -1 实时压缩
 *      （通常压到 100–250 MB），再 adb pull 压缩包到电脑临时目录；无 gzip 时退回原始导出
 *   3. 电脑端解压并离线扫描 zlib 流与原始 JSON：提取 dWorlddata 与 VRSN tiles
 *   4. 用 collector/live_catalog.json 剪枝/补充目录，调用 build_live_bundle.ts 生成导入包
 *   5. 清理设备/电脑临时内存快照；输出结果行（--json 时为 NDJSON，供服务端追加导入）
 *
 * 本脚本只读游戏内存；不修改游戏存档、物品或网络状态。需要雷电模拟器已开启 ROOT。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import {
  DEFAULT_PREFAB_ALIASES,
  buildLiveCatalog,
  chooseBestTiles,
  chooseBestWorld,
  deriveLiveWorldName,
  isPlausibleTileGrid,
  parseLiveOrigin,
  parseProcMaps,
  planHintWindow,
  scanMemoryBuffer,
  selectDumpRegions,
  tileWorldAlignment,
  type HintWindow,
  type LiveCatalogTuple,
  type LiveOriginHint,
  type MemoryRegion,
  type ParsedWorldData,
  type TileCandidate,
  type WorldCandidate,
} from "./live_capture_core.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const DEFAULT_ROOM_ID = "live-sandbox-20261220";
const DEFAULT_ROOM_INSTANCE_ID = "live-sandbox-20261220-2000";
const DEFAULT_ROOMTYPE = "World_Personal";
const CAVE_ROOM_ID = "live-underground-20261221";
const CAVE_ROOM_INSTANCE_ID = "live-underground-20261221-2000";
const CAVE_ROOMTYPE = "World_Cave";
const CAVE_WORLD_NAME = "地下洞穴 · 实机勘察";
const SURFACE_RAW_DIR = path.join(ROOT, "captures", "live_current");
const SURFACE_OUT = path.join(ROOT, "build", "live_current.json");
const CAVE_RAW_DIR = path.join(ROOT, "captures", "live_underground");
const CAVE_OUT = path.join(ROOT, "build", "live_underground.json");
/** 上一次确认的活跃维度与内存布局；用于维度切换后从多份世界副本中选出当前那一份。 */
const LIVE_STATE_PATH = path.join(ROOT, "captures", "live_state.json");
const DEFAULT_PACKAGE = "com.tencent.dontstarve";
const DEFAULT_DEVICE = "emulator-5554";
const DEFAULT_ADB = "D:\\leidian\\LDPlayer14\\adb.exe";
const PAGE_SIZE = 4096;

interface Options {
  json: boolean;
  rawDir: string;
  out: string;
  catalog: string;
  roomId: string;
  roomid: string;
  roomtype: string;
  keepTemp: boolean;
  /** 查询目标：当前正在看的是地上图还是地下图；缺省时按默认地上处理。 */
  target?: "surface" | "underground";
}

function usage(): string {
  return [
    "用法: npm run capture:live 或 node --disable-warning=ExperimentalWarning collector/live_capture.ts [选项]",
    "",
    "  --json                 以 NDJSON 输出进度/结果（供服务端调用；默认人类可读）",
    "  --raw-dir <dir>        原始提取物保存目录（默认 captures/live_current）",
    "  --out <file>           生成的 jh-world-v1 导入包（默认 build/live_current.json）",
    "  --catalog <file>       实机基础目录（默认 collector/live_catalog.json）",
    "  --room-id <id>         网站房间号（默认 live-sandbox-20261220）",
    "  --roomid <id>          游戏实例定位 ID（默认 live-sandbox-20261220-2000）",
    "  --roomtype <type>      默认 World_Personal",
    "  --keep-temp            保留电脑端临时内存快照（调试用）",
    "  --target surface|underground  当前查看的图幅类型；地下自动写入地下图 #5（独立于地表）",
    "",
    "环境变量: ADB_PATH（默认 D:\\leidian\\LDPlayer14\\adb.exe）、ADB_DEVICE（默认 emulator-5554）、GAME_PACKAGE。",
  ].join("\n");
}

function parseArgs(argv: string[]): Options {
  const opts: Options = {
    json: false,
    rawDir: path.join(ROOT, "captures", "live_current"),
    out: path.join(ROOT, "build", "live_current.json"),
    catalog: path.join(ROOT, "collector", "live_catalog.json"),
    roomId: process.env.LIVE_ROOM_ID ?? DEFAULT_ROOM_ID,
    roomid: process.env.LIVE_ROOM_INSTANCE_ID ?? DEFAULT_ROOM_INSTANCE_ID,
    roomtype: process.env.LIVE_ROOMTYPE ?? DEFAULT_ROOMTYPE,
    keepTemp: false,
    target: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const next = (): string => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} 需要一个值`);
      return value;
    };
    switch (arg) {
      case "-h": case "--help": console.log(usage()); process.exit(0); break;
      case "--json": opts.json = true; break;
      case "--keep-temp": opts.keepTemp = true; break;
      case "--target": {
        const value = next();
        if (value !== "surface" && value !== "underground") throw new Error(`--target 只能是 surface 或 underground，收到：${value}`);
        opts.target = value;
        break;
      }
      case "--raw-dir": opts.rawDir = path.resolve(next()); break;
      case "--out": case "-o": opts.out = path.resolve(next()); break;
      case "--catalog": opts.catalog = path.resolve(next()); break;
      case "--room-id": opts.roomId = next(); break;
      case "--roomid": opts.roomid = next(); break;
      case "--roomtype": opts.roomtype = next(); break;
      default: throw new Error(`未知参数：${arg}`);
    }
  }
  return opts;
}

class CaptureError extends Error {
  readonly code: string;
  readonly details: string[];
  constructor(code: string, message: string, details: string[] = []) {
    super(message);
    this.name = "CaptureError";
    this.code = code;
    this.details = details;
  }
}

let jsonMode = false;
let captureStartedAt = Date.now();
/** 仅用于异常退出时兜底清理电脑端内存快照（正常路径在扫描结束的 finally 清理）。 */
let pendingTempDir: string | null = null;

function emitProgress(stage: string, message: string, extra: Record<string, unknown> = {}): void {
  if (jsonMode) {
    process.stdout.write(`${JSON.stringify({ type: "progress", stage, message, elapsed_ms: Date.now() - captureStartedAt, ...extra })}\n`);
  } else {
    const percent = typeof extra.percent === "number" ? ` ${String(extra.percent).padStart(3)}%` : "";
    console.log(`[live${percent}] ${message}`);
  }
}

function emitResult(payload: Record<string, unknown>): void {
  if (jsonMode) process.stdout.write(`${JSON.stringify({ type: "result", ok: true, ...payload })}\n`);
  else console.log(JSON.stringify({ ok: true, ...payload }, null, 2));
}

function errorOf(error: unknown): CaptureError {
  if (error instanceof CaptureError) return error;
  const err = error as NodeJS.ErrnoException;
  return new CaptureError("CAPTURE_FAILED", err?.message ? `采集失败：${err.message}` : "采集失败", []);
}

async function fileExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

interface ProcessResult {
  code: number;
  stdout: Buffer;
  stderr: string;
  timedOut: boolean;
}

function runProcess(
  command: string,
  args: string[],
  options: { timeoutMs?: number; cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<ProcessResult> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  return new Promise<ProcessResult>((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(command, args, {
        cwd: options.cwd ?? ROOT,
        env: options.env ?? process.env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      reject(error);
      return;
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* ignore */ }
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stderr = Buffer.concat(err).toString("utf8");
      resolve({
        code: code ?? (timedOut ? -1 : signal ? 1 : 0),
        stdout: Buffer.concat(out),
        stderr,
        timedOut,
      });
    });
  });
}

interface AdbContext {
  adbPath: string;
  device: string;
  pkg: string;
}

async function resolveAdbContext(): Promise<AdbContext> {
  const envPath = process.env.ADB_PATH?.trim();
  const candidates: string[] = [];
  if (envPath) candidates.push(envPath);
  candidates.push(DEFAULT_ADB, "adb");
  let adbPath: string | null = null;
  for (const candidate of candidates) {
    if (candidate !== "adb" && !(await fileExists(candidate))) continue;
    try {
      const result = await runProcess(candidate, ["version"], { timeoutMs: 10_000 });
      if (result.code === 0 && result.stdout.toString("utf8").includes("Android Debug Bridge")) {
        adbPath = candidate;
        break;
      }
    } catch {
      // try next
    }
  }
  if (!adbPath) {
    throw new CaptureError(
      "ADB_NOT_FOUND",
      "找不到可用的 adb。请确认雷电模拟器已安装，或用环境变量 ADB_PATH 指定 adb.exe 的完整路径。",
      [`已尝试：${candidates.join(" ; ")}`],
    );
  }

  let device = process.env.ADB_DEVICE?.trim() || DEFAULT_DEVICE;
  let state = await runProcess(adbPath, ["-s", device, "get-state"], { timeoutMs: 15_000 }).catch(() => null);
  if (!state || state.code !== 0 || state.stdout.toString("utf8").trim() !== "device") {
    // 允许只有一台在线设备时自动选中（不改变用户指定的默认值）。
    const listed = await runProcess(adbPath, ["devices"], { timeoutMs: 15_000 }).catch(() => null);
    const online = (listed?.stdout.toString("utf8") ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /\tdevice$/.test(line))
      .map((line) => line.split(/\s+/)[0]!)
      .filter(Boolean);
    const envDevice = process.env.ADB_DEVICE?.trim();
    if (!envDevice && online.length === 1) {
      device = online[0]!;
    } else {
      throw new CaptureError(
        "NO_DEVICE",
        `未连接可用的模拟器设备 ${device}。请启动雷电模拟器并确认 ADB 调试已开启。`,
        [
          state?.stderr?.trim() ? `adb: ${state.stderr.trim().slice(0, 220)}` : "",
          online.length > 0 ? `当前在线设备：${online.join(", ")}` : "adb devices 未列出在线设备",
        ].filter(Boolean),
      );
    }
  }

  const pkg = process.env.GAME_PACKAGE?.trim() || DEFAULT_PACKAGE;
  return { adbPath, device, pkg };
}

async function rootShell(ctx: AdbContext, command: string, timeoutMs = 45_000): Promise<ProcessResult> {
  return runProcess(ctx.adbPath, ["-s", ctx.device, "shell", `su -c '${command}'`], { timeoutMs });
}

async function findGamePid(ctx: AdbContext): Promise<number> {
  const result = await runProcess(ctx.adbPath, ["-s", ctx.device, "shell", `pidof ${ctx.pkg}`], { timeoutMs: 15_000 });
  const pid = Number.parseInt((result.stdout.toString("utf8").match(/\d+/) ?? [""])[0]!, 10);
  if (!Number.isFinite(pid) || pid <= 0) {
    throw new CaptureError(
      "NO_GAME",
      "没有找到正在运行的游戏进程。请先打开《饥困荒野》并进入沙盒世界，再点击查询。",
      [result.stderr.trim().slice(0, 240)].filter(Boolean),
    );
  }
  return pid;
}

interface DumpFile {
  file: string;
  path: string;
  size: number;
  /** 设备端 gzip -1 压缩的 `.bin.gz`；扫描前在电脑端解压。 */
  gz: boolean;
  /** 逻辑区域文件名（去掉 .gz），用于还原 origin 与校验区域大小。 */
  memoryName: string;
}

async function collectFiles(dir: string): Promise<DumpFile[]> {
  const result: DumpFile[] = [];
  async function walk(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() && (entry.name.endsWith(".bin") || entry.name.endsWith(".bin.gz"))) {
        const info = await stat(full);
        result.push({
          file: entry.name,
          path: full,
          size: info.size,
          gz: entry.name.endsWith(".gz"),
          memoryName: entry.name.replace(/\.gz$/, ""),
        });
      }
    }
  }
  await walk(dir);
  return result.sort((a, b) => a.memoryName.localeCompare(b.memoryName));
}

type LiveDimension = "surface" | "underground";

interface FastHint {
  dimension: LiveDimension;
  rawDir: string;
  pid: number;
  capturedAt: string;
  world: LiveOriginHint;
  tiles: LiveOriginHint;
}

/**
 * 当前进程的大块匿名可写区“起始地址集合”的指纹，仅用于诊断/状态记录。
 * 2026-12-22 实测：游戏运行中分配器会每几秒增删数个区（83→84→83 等），不能作为
 * 暖路径的硬门控；热地址是否仍有效必须以窗口读回 + 偏移/结构/维度校验为准。
 */
function layoutFingerprint(regions: MemoryRegion[]): string {
  const starts = regions.map((region) => region.start.toString(16)).sort();
  return createHash("sha1").update(starts.join(",")).digest("hex").slice(0, 16);
}

interface LiveActiveState {
  pid: number;
  layoutKey: string;
  dimension: LiveDimension;
  updatedAt: string;
  /** 上次确认的当前世界 JSON 内容哈希；新开地图时旧快照仍留在内存里，靠它区分新旧。 */
  worldHash?: string;
  /** 曾经确认过、后来被新地图替代的旧世界哈希（避免把旧候选误当成“刚出现的新地图”）。 */
  retiredHashes: string[];
}

async function readLiveState(): Promise<LiveActiveState | null> {
  try {
    const raw = JSON.parse(await readFile(LIVE_STATE_PATH, "utf8")) as Record<string, unknown>;
    const pid = Number(raw.pid);
    const layoutKey = typeof raw.layout_key === "string" ? raw.layout_key : "";
    const dimension = raw.dimension === "underground" ? "underground" : raw.dimension === "surface" ? "surface" : null;
    if (!Number.isInteger(pid) || !layoutKey || !dimension) return null;
    const retiredHashes = Array.isArray(raw.retired_hashes)
      ? raw.retired_hashes.filter((item): item is string => typeof item === "string")
      : [];
    return {
      pid,
      layoutKey,
      dimension,
      updatedAt: typeof raw.updated_at === "string" ? raw.updated_at : "",
      ...(typeof raw.world_hash === "string" ? { worldHash: raw.world_hash } : {}),
      retiredHashes,
    };
  } catch {
    return null;
  }
}

async function writeLiveState(pid: number, layoutKey: string, dimension: LiveDimension, worldHash: string): Promise<void> {
  try {
    await mkdir(path.dirname(LIVE_STATE_PATH), { recursive: true });
    const previous = await readLiveState();
    const retiredHashes = new Set<string>(previous && previous.pid === pid ? previous.retiredHashes : []);
    if (previous && previous.pid === pid && previous.worldHash && previous.worldHash !== worldHash) {
      retiredHashes.add(previous.worldHash);
    }
    retiredHashes.delete(worldHash);
    await writeFile(
      LIVE_STATE_PATH,
      `${JSON.stringify({
        pid,
        layout_key: layoutKey,
        dimension,
        world_hash: worldHash,
        retired_hashes: [...retiredHashes],
        updated_at: new Date().toISOString(),
      }, null, 2)}\n`,
    );
  } catch {
    // 活跃状态只是加速/判维提示；写失败时下一次走全量扫描即可。
  }
}

/**
 * 没有可用热地址、或内存布局刚发生变化时的全量候选判定。
 *  - 布局与上次活跃一致：优先同一维度（地址漂移但维度未变）。
 *  - 布局改变：优先另一维度（实际发生地表↔地下切换时，两份世界副本会同时在内存里，
 *    chooseBestWorld 只按实体数会永远偏向更大的地表，必须用“上次活跃 + 布局变化”纠正）。
 *  - 没有上次状态（重启/首次）：沿用原有 chooseBestWorld。
 */
function chooseWorldForActiveState(
  candidates: WorldCandidate[],
  state: LiveActiveState | null,
  pid: number,
  layoutKey: string,
): WorldCandidate | null {
  const fallback = chooseBestWorld(candidates);
  if (!state || state.pid !== pid) return fallback;
  if (state.worldHash) {
    const stillActive = candidates.find((candidate) => candidate.hash === state.worldHash);
    if (stillActive) return stillActive;
  }
  const dimensionOf = (candidate: WorldCandidate): LiveDimension =>
    isUndergroundWorld(candidate.data.prefabs) ? "underground" : "surface";
  if (state.layoutKey === layoutKey) {
    const sameLayoutSameDimension = candidates.filter((candidate) => dimensionOf(candidate) === state.dimension);
    return sameLayoutSameDimension.length > 0 ? chooseBestWorld(sameLayoutSameDimension) : fallback;
  }
  const switched = candidates.filter((candidate) => dimensionOf(candidate) !== state.dimension);
  return switched.length > 0 ? chooseBestWorld(switched) : fallback;
}

/**
 * 世界 JSON 与 tiles 必须成对：不能独立选“实体最多的世界”和“面积最大的地形”。
 * 先按世界元数据宽高（若有）过滤，再用锚点落点一致率 / 越界实体数 / 尺寸贴合度排序。
 */
function chooseBestTileForWorld(world: ParsedWorldData, candidates: TileCandidate[]): TileCandidate | null {
  const plausible = candidates.filter((candidate) => isPlausibleTileGrid(candidate));
  if (plausible.length === 0) return null;
  let pool = plausible;
  if (world.width && world.height) {
    const dimsMatch = plausible.filter((candidate) => candidate.width === world.width && candidate.height === world.height);
    if (dimsMatch.length > 0) pool = dimsMatch;
  }
  const scored = pool.map((tile) => ({ tile, alignment: tileWorldAlignment(world, tile) }));
  scored.sort((a, b) => {
    const aFits = a.alignment.outOfBounds === 0 ? 1 : 0;
    const bFits = b.alignment.outOfBounds === 0 ? 1 : 0;
    if (aFits !== bFits) return bFits - aFits;
    if (a.alignment.score !== b.alignment.score) return b.alignment.score - a.alignment.score;
    const aExcess = Math.max(0, a.tile.width - a.alignment.maxAbsCoord / 2);
    const bExcess = Math.max(0, b.tile.width - b.alignment.maxAbsCoord / 2);
    if (aExcess !== bExcess) return aExcess - bExcess;
    return b.tile.width * b.tile.height - a.tile.width * a.tile.height;
  });
  return scored[0]?.tile ?? null;
}

/**
 * 读取某个维度上一次成功采集留下的热地址。地表、地下分别存在各自的 rawDir/capture.json，
 * 互不覆盖；是否仍有效由 probeWarmHints 实际读回并校验，不能只看 TTL 或 PID。
 */
async function readFastHints(
  rawDir: string,
  dimension: LiveDimension,
  pid: number,
  layoutKey: string,
): Promise<FastHint | null> {
  try {
    const raw = JSON.parse(await readFile(path.join(rawDir, "capture.json"), "utf8")) as {
      pid?: unknown;
      captured_at?: unknown;
      layout_key?: unknown;
      origins?: { world?: unknown; tiles?: unknown };
    };
    const hintPid = Number(raw.pid);
    if (!Number.isInteger(hintPid) || hintPid !== pid) return null;
    // layout_key 只记录，不做硬性相等要求：游戏分配器每几秒就会增删几个区。
    void layoutKey;
    const world = typeof raw.origins?.world === "string" ? parseLiveOrigin(raw.origins.world) : null;
    const tiles = typeof raw.origins?.tiles === "string" ? parseLiveOrigin(raw.origins.tiles) : null;
    if (!world || !tiles) return null;
    // 同进程的旧快照仍可能是该维度“最后一次看到的状态”，因此 TTL 放宽到 12 小时；
    // 但实际采用还必须通过窗口读取、结构和维度校验（失败即全量回退）。
    const capturedMs = typeof raw.captured_at === "string" ? Date.parse(raw.captured_at) : NaN;
    const ageMs = Date.now() - capturedMs;
    if (!Number.isFinite(ageMs) || ageMs < -5 * 60_000 || ageMs > 12 * 60 * 60_000) return null;
    return {
      dimension,
      rawDir,
      pid: hintPid,
      capturedAt: typeof raw.captured_at === "string" ? raw.captured_at : "",
      world,
      tiles,
    };
  } catch {
    return null;
  }
}

/** 从原始 prefab 表识别地下洞穴：洞穴蕨/蘑菇树/石笋/中庭围栏数量显著。 */
function isUndergroundWorld(rawWorld: Record<string, unknown>): boolean {
  const count = (prefab: string): number => {
    const list = rawWorld[prefab];
    return Array.isArray(list) ? list.length : 0;
  };
  return (
    count("cave_fern") +
      count("mushtree_small") +
      count("mushtree_medium") +
      count("mushtree_tall") +
      count("stalagmite") +
      count("atrium_fence") >=
    50
  );
}

/** 按“当前查看地上/地下 + 实际世界类型”把默认目标切到对应图幅，避免地下数据覆盖地表图。 */
function routeWorldTarget(opts: Options, underground: boolean): void {
  if (underground) {
    if (opts.rawDir === SURFACE_RAW_DIR) opts.rawDir = CAVE_RAW_DIR;
    if (opts.out === SURFACE_OUT) opts.out = CAVE_OUT;
    if (opts.roomId === DEFAULT_ROOM_ID) {
      opts.roomId = CAVE_ROOM_ID;
      opts.roomid = CAVE_ROOM_INSTANCE_ID;
      opts.roomtype = CAVE_ROOMTYPE;
    }
  } else {
    if (opts.rawDir === CAVE_RAW_DIR) opts.rawDir = SURFACE_RAW_DIR;
    if (opts.out === CAVE_OUT) opts.out = SURFACE_OUT;
    if (opts.roomId === CAVE_ROOM_ID) {
      opts.roomId = DEFAULT_ROOM_ID;
      opts.roomid = DEFAULT_ROOM_INSTANCE_ID;
      opts.roomtype = DEFAULT_ROOMTYPE;
    }
  }
}

/** 每个命中点最多需要覆盖的后续字节数：现有扫描器假定 zlib 流 / 原始 JSON 在命中点后 4 MiB 内。 */
const WARM_HINT_MAX_STREAM_BYTES = 4 * 1024 * 1024;

interface WarmWindow {
  hint: FastHint;
  kind: "world" | "tiles";
  region: MemoryRegion;
  plan: HintWindow;
  /** collectFiles 去掉 .gz 后的逻辑文件名。 */
  baseName: string;
}

interface WarmHit {
  dimension: LiveDimension;
  hint: FastHint;
  world: WorldCandidate;
  tiles: TileCandidate;
  rawBytes: number;
  wireBytes: number;
  windowCount: number;
  regionCount: number;
}

function candidateOriginOffset(origin: string): number | null {
  const match = /@0x([0-9a-f]+)/i.exec(origin);
  if (!match) return null;
  const value = Number.parseInt(match[1]!, 16);
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * 窗口扫描时传入的只是临时文件名 h_<dim>_<kind>.bin；写回 capture.json 前必须还原成
 * 真实区域名 + 区域内绝对偏移，否则下一次读到的热地址无法解析（会退化为每次全量）。
 */
function canonicalHintOrigin(windowOrigin: string, region: MemoryRegion, absoluteOffset: number): string {
  const suffix = windowOrigin.endsWith(" zlib") ? " zlib" : windowOrigin.endsWith(" raw") ? " raw" : "";
  return `r_${region.start.toString(16)}.bin@0x${absoluteOffset.toString(16)}${suffix}`;
}

/**
 * 2026-12-22 修正后的热地址快路径：
 *  - 地表、地下各自的历史 capture.json 都给一次机会，不按当前页面猜维度；
 *  - 只读命中点所在页开始的一小段窗口（≤4 MiB/流），不是整块匿名内存；
 *  - 必须恰好在记录的偏移读回、解压/解析通过、世界类型与记录维度一致才算命中；
 *  - 任一环节不满足都返回空数组，由调用方全量扫描兜底。全程只读。
 */
async function probeWarmHints(
  ctx: AdbContext,
  pid: number,
  maps: MemoryRegion[],
  hints: FastHint[],
): Promise<WarmHit[]> {
  const regionByStart = new Map<number, MemoryRegion>();
  for (const region of maps) regionByStart.set(region.start, region);
  const windows: WarmWindow[] = [];
  const usableHints: FastHint[] = [];
  for (const hint of hints) {
    if (hint.pid !== pid) continue;
    const pending: WarmWindow[] = [];
    let usable = true;
    for (const kind of ["world", "tiles"] as const) {
      const origin = kind === "world" ? hint.world : hint.tiles;
      const region = regionByStart.get(origin.regionStart);
      if (!region || !region.perms.startsWith("rw")) {
        usable = false;
        break;
      }
      const plan = planHintWindow(region.start, region.end, origin.offset, WARM_HINT_MAX_STREAM_BYTES);
      if (!plan) {
        usable = false;
        break;
      }
      pending.push({ hint, kind, region, plan, baseName: `h_${hint.dimension}_${kind}.bin` });
    }
    if (!usable) continue;
    usableHints.push(hint);
    windows.push(...pending);
  }
  if (usableHints.length === 0 || windows.length === 0) return [];

  const stamp = Date.now();
  const remoteDir = `/data/local/tmp/jh-live-warm-${pid}-${stamp}`;
  let tempDir: string | null = null;
  try {
    const commands = windows.map((win) => {
      const skip = win.plan.pageStart / PAGE_SIZE;
      return `toybox dd if=/proc/${pid}/mem bs=${PAGE_SIZE} skip=${skip} count=${win.plan.pageCount} 2>/dev/null | toybox gzip -1 > ${remoteDir}/${win.baseName}.gz`;
    });
    const dump = await rootShell(
      ctx,
      `rm -rf ${remoteDir}; mkdir -p ${remoteDir}; ${commands.join("; ")}; chmod -R a+rX ${remoteDir}`,
      60_000,
    ).catch(() => null);
    if (!dump || dump.code !== 0) return [];
    tempDir = await mkdtemp(path.join(ROOT, ".tmp-live-warm-"));
    const pull = await runProcess(
      ctx.adbPath,
      ["-s", ctx.device, "pull", remoteDir, path.relative(ROOT, tempDir)],
      { timeoutMs: 60_000, cwd: ROOT },
    );
    if (pull.code !== 0) return [];
    const files = await collectFiles(tempDir);
    const byName = new Map(files.map((file) => [file.memoryName, file]));

    interface ProbeState {
      world?: WorldCandidate;
      tiles?: TileCandidate;
      rawBytes: number;
      wireBytes: number;
      regions: Set<number>;
      windowCount: number;
    }
    const states = new Map<LiveDimension, ProbeState>();
    for (const win of windows) {
      const state = states.get(win.hint.dimension) ?? {
        rawBytes: 0,
        wireBytes: 0,
        regions: new Set<number>(),
        windowCount: 0,
      };
      states.set(win.hint.dimension, state);
      const file = byName.get(win.baseName);
      if (!file || !file.gz) continue;
      let gz: Buffer;
      try {
        gz = await readFile(file.path);
      } catch {
        continue;
      }
      state.wireBytes += gz.length;
      let buffer: Buffer;
      try {
        buffer = gunzipSync(gz);
      } catch {
        continue;
      }
      if (buffer.length < win.plan.localOffset) continue;
      state.rawBytes += buffer.length;
      state.regions.add(win.region.start);
      state.windowCount += 1;
      const found = scanMemoryBuffer(buffer, win.baseName);
      if (process.env.LIVE_WARM_DEBUG === "1") {
        console.error(
          `[warm-debug] ${win.baseName} region=${win.region.start.toString(16)}+0x${win.hint[win.kind].offset.toString(16)} local=0x${win.plan.localOffset.toString(16)} pages=${win.plan.pageCount} buffer=${buffer.length} foundWorlds=${found.worlds.length} foundTiles=${found.tiles.length} worldOffsets=${found.worlds.map((item) => candidateOriginOffset(item.origin)).join(",")} tileOffsets=${found.tiles.map((item) => candidateOriginOffset(item.origin)).join(",")}`,
        );
      }
      if (win.kind === "world") {
        const atOffset = found.worlds.filter((candidate) => candidateOriginOffset(candidate.origin) === win.plan.localOffset);
        const best = chooseBestWorld(atOffset);
        if (best) state.world = { ...best, origin: canonicalHintOrigin(best.origin, win.region, win.hint.world.offset) };
      } else {
        const atOffset = found.tiles.filter(
          (candidate) => candidateOriginOffset(candidate.origin) === win.plan.localOffset && isPlausibleTileGrid(candidate),
        );
        const best = state.world ? chooseBestTileForWorld(state.world.data, atOffset) : null;
        if (best) state.tiles = { ...best, origin: canonicalHintOrigin(best.origin, win.region, win.hint.tiles.offset) };
      }
    }

    const hits: WarmHit[] = [];
    for (const hint of usableHints) {
      const state = states.get(hint.dimension);
      if (process.env.LIVE_WARM_DEBUG === "1") {
        console.error(
          `[warm-debug] hit-check ${hint.dimension} hasWorld=${Boolean(state?.world)} hasTiles=${Boolean(state?.tiles)} worldDims=${state?.world?.data.width}x${state?.world?.data.height} tileDims=${state?.tiles?.width}x${state?.tiles?.height} underground=${state?.world ? isUndergroundWorld(state.world.data.prefabs) : "?"}`,
        );
      }
      if (!state?.world || !state.tiles) continue;
      const underground = isUndergroundWorld(state.world.data.prefabs);
      if (underground !== (hint.dimension === "underground")) continue;
      if (state.world.data.width && state.world.data.height) {
        const dimsMatch = state.tiles.width === state.world.data.width && state.tiles.height === state.world.data.height;
        if (!dimsMatch) continue;
      }
      // 热地址里世界与地形也可能来自一次错误的旧配对；成对一致性不通过就不采用。
      const alignment = tileWorldAlignment(state.world.data, state.tiles);
      if (alignment.outOfBounds > 0 || (alignment.anchorsTotal > 0 && alignment.score < 0.65)) continue;
      hits.push({
        dimension: hint.dimension,
        hint,
        world: state.world,
        tiles: state.tiles,
        rawBytes: state.rawBytes,
        wireBytes: state.wireBytes,
        windowCount: state.windowCount,
        regionCount: state.regions.size,
      });
    }
    return hits;
  } catch {
    return [];
  } finally {
    await rootShell(ctx, `rm -rf ${remoteDir}`, 20_000).catch(() => undefined);
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * 2026-12-22：困难地图的实体 JSON 会被放在 32 KB–4 MB 的小匿名可写区里（旧的大区只有残片）。
 * 直接导出全部 2000+ 小区域太慢，先在设备端用一次 shell 循环按内容筛选，只回传命中的区域。
 * 筛选包含世界 JSON 前缀、常见实体首字段与 VRSN；随后仍交给离线扫描器完整校验。
 */
async function discoverSmallWorldRegions(
  ctx: AdbContext,
  pid: number,
  maps: MemoryRegion[],
  selected: MemoryRegion[],
): Promise<MemoryRegion[]> {
  const selectedStarts = new Set(selected.map((region) => region.start));
  const small = maps.filter((region) => {
    if (region.perms !== "rw-p") return false;
    const anonymous = region.path === "" || region.path.startsWith("[anon:") || region.path === "[heap]";
    if (!anonymous || selectedStarts.has(region.start)) return false;
    return region.size >= 32 * 1024 && region.size < 4 * 1024 * 1024;
  });
  if (small.length === 0) return [];
  const stamp = `${pid}-${Date.now()}`;
  const localList = path.join(ROOT, `.tmp-jh-small-${stamp}.txt`);
  const localScript = path.join(ROOT, `.tmp-jh-small-${stamp}.sh`);
  const remoteList = `/data/local/tmp/jh-small-${stamp}.txt`;
  const remoteScript = `/data/local/tmp/jh-small-${stamp}.sh`;
  const lines = small.map((region) => `${region.start / PAGE_SIZE} ${region.size / PAGE_SIZE}`).join("\n");
  const script = [
    "#!/system/bin/sh",
    "while read -r skip count; do",
    `  if toybox dd if=/proc/${pid}/mem bs=${PAGE_SIZE} skip=$skip count=$count 2>/dev/null | toybox grep -q -F -e '{"":[{"type":"' -e '":[{"x":' -e '":[{"z":' -e '":[{"id":' -e '":[{"type":' -e '":[{"data":' -e 'VRSN'; then`,
    '    echo "HIT $skip $count"',
    "  fi",
    `done < ${remoteList}`,
    "echo SMALL_SCAN_DONE",
  ].join("\n") + "\n";
  try {
    await writeFile(localList, `${lines}\n`, "utf8");
    await writeFile(localScript, script, "utf8");
    const pushList = await runProcess(ctx.adbPath, ["-s", ctx.device, "push", localList, remoteList], { timeoutMs: 30_000, cwd: ROOT }).catch(() => null);
    const pushScript = await runProcess(ctx.adbPath, ["-s", ctx.device, "push", localScript, remoteScript], { timeoutMs: 30_000, cwd: ROOT }).catch(() => null);
    if (!pushList || pushList.code !== 0 || !pushScript || pushScript.code !== 0) return [];
    const result = await rootShell(ctx, `sh ${remoteScript}`, 120_000).catch(() => null);
    if (!result || result.code !== 0) return [];
    const byKey = new Map(small.map((region) => [`${region.start / PAGE_SIZE}:${region.size / PAGE_SIZE}`, region]));
    const hits: MemoryRegion[] = [];
    for (const line of result.stdout.toString("utf8").split(/\r?\n/)) {
      const match = /^HIT\s+(\d+)\s+(\d+)\s*$/.exec(line.trim());
      if (!match) continue;
      const region = byKey.get(`${match[1]}:${match[2]}`);
      if (region && !hits.some((item) => item.start === region.start)) hits.push(region);
    }
    return hits;
  } finally {
    await rm(localList, { force: true }).catch(() => undefined);
    await rm(localScript, { force: true }).catch(() => undefined);
    await rootShell(ctx, `rm -f ${remoteList} ${remoteScript}`, 10_000).catch(() => undefined);
  }
}

interface DimensionBuildStats {
  fastPath: boolean;
  coverage: string;
  /** 采集时进程的大块匿名区起始地址指纹；下一次热地址命中前必须与当前 maps 一致。 */
  layoutKey: string;
  regionsTotal: number;
  regionsUsed: number;
  windowCount?: number;
  dumpedBytes: number;
  wireBytes: number;
  skippedRegions: number;
  worldCandidates: number;
  tileCandidates: number;
  /** capture.json memory.transfer：gzip-1 / raw。 */
  transfer: string;
  /** 结果里的 compression：gzip-1 / none。 */
  compression: string;
}

/**
 * 把已经定位好的世界 JSON + tiles 写成一个维度的原始文件、bundle 与 capture.json（下一次热地址）。
 * 热地址窗口命中与全量扫描都汇入这里，保证两条路的导入格式和校验完全一致。
 */
async function finalizeDimension(
  opts: Options,
  ctx: AdbContext,
  pid: number,
  target: { rawDir: string; out: string; roomId: string; roomid: string; roomtype: string },
  bestWorld: WorldCandidate,
  bestTiles: TileCandidate,
  stats: DimensionBuildStats,
  baseCatalog: Record<string, LiveCatalogTuple>,
  startedAt: number,
): Promise<Record<string, unknown>> {
  const detectedUnderground = isUndergroundWorld(bestWorld.data.prefabs);
  if (!isPlausibleTileGrid(bestTiles)) {
    throw new CaptureError(
      "NO_TILES",
      "找到的地形数据特征异常（疑似误识别为 VRSN 的缓冲区），已拒绝写入以保护旧图。请回到世界主画面等待地图加载完成后重试。",
      [`候选 ${bestTiles.width}×${bestTiles.height}，${bestTiles.raw.length} 字节，不同地块取值过多。`],
    );
  }
  const liveCatalog = buildLiveCatalog(baseCatalog, bestWorld.data, DEFAULT_PREFAB_ALIASES);
  if (liveCatalog.selectedPrefabCount === 0 || liveCatalog.selectedEntityCount === 0) {
    throw new CaptureError(
      "NO_RECOGNIZED_ENTITIES",
      "找到了世界数据，但当前世界没有匹配到可展示的实体目录。可以扩充 collector/live_catalog.json 后重试。",
      [`原始世界：${bestWorld.data.prefabCount} 类 / ${bestWorld.data.entityCount} 个实体；基础目录：${Object.keys(baseCatalog).length} 项。`],
    );
  }
  const derived = deriveLiveWorldName(bestWorld.data);
  const capturedAt = new Date().toISOString();
  const worldName = detectedUnderground ? CAVE_WORLD_NAME : derived.worldName;

  // 与上一份本地地形比较：完全一致时服务端只更新图层/重点，不重绘 PNG。
  let previousTiles: Buffer | null = null;
  try {
    previousTiles = await readFile(path.join(target.rawDir, "tiles_inflated.bin"));
  } catch {
    previousTiles = null;
  }
  // 2026-12-22：全量扫描偶尔只拿到尺寸不匹配的 tiles 候选（如世界 364×364，当时只找到
  // 界面用的 308×308 VRSN）。绝不能把不匹配的地形写入图幅/覆盖热地址：复用上次同尺寸缓存，
  // 没有可用缓存就报错保留旧图，下一次查询再重新定位。
  if (
    bestWorld.data.width &&
    bestWorld.data.height &&
    (bestTiles.width !== bestWorld.data.width || bestTiles.height !== bestWorld.data.height)
  ) {
    const width = bestWorld.data.width;
    const height = bestWorld.data.height;
    const needed = 8 + width * height * 2;
    const previousLooksMatching =
      previousTiles !== null &&
      previousTiles.length >= needed &&
      previousTiles.subarray(0, 4).toString("latin1") === "VRSN" &&
      previousTiles.readUInt16LE(4) === width &&
      previousTiles.readUInt16LE(6) === height;
    if (!previousLooksMatching || previousTiles === null) {
      throw new CaptureError(
        "NO_TILES",
        "找到的实时地形尺寸与世界不一致，且没有可复用的旧地形缓存。请回到世界主画面（关闭地图/加载界面）停留几秒后重试。",
        [`世界 ${width}×${height}；最新 tiles 候选 ${bestTiles.width}×${bestTiles.height}。`],
      );
    }
    let cachedOrigin = "cached-local-tiles";
    try {
      const oldMeta = JSON.parse(await readFile(path.join(target.rawDir, "capture.json"), "utf8")) as {
        origins?: { tiles?: unknown };
      };
      if (typeof oldMeta.origins?.tiles === "string" && parseLiveOrigin(oldMeta.origins.tiles)) {
        cachedOrigin = oldMeta.origins.tiles;
      }
    } catch {
      // 没有旧 origin 时只保留本地缓存即可（下次会回退全量重建热地址）。
    }
    emitProgress(
      "assemble",
      `提示：最新 tiles 候选 ${bestTiles.width}×${bestTiles.height} 与世界 ${width}×${height} 不一致，已复用上次同尺寸地形（不重绘）。`,
      { percent: 90 },
    );
    bestTiles = {
      width,
      height,
      raw: previousTiles,
      origin: cachedOrigin,
      trailingBytes: Math.max(0, previousTiles.length - needed),
      hash: "",
    };
  }
  const tilesUnchanged = previousTiles !== null && previousTiles.equals(bestTiles.raw);

  await mkdir(target.rawDir, { recursive: true });
  await writeFile(path.join(target.rawDir, "tiles_inflated.bin"), bestTiles.raw);
  await writeFile(path.join(target.rawDir, "dWorlddata.json"), JSON.stringify(bestWorld.data.prefabs));
  await writeFile(path.join(target.rawDir, "catalog.json"), `${JSON.stringify(liveCatalog.catalog, null, 2)}\n`);
  const captureMeta = {
    captured_at: capturedAt,
    game_package: ctx.pkg,
    device: ctx.device,
    pid,
    raw_prefab_count: bestWorld.data.prefabCount,
    raw_entity_count: bestWorld.data.entityCount,
    selected_prefab_count: liveCatalog.selectedPrefabCount,
    selected_entity_count: liveCatalog.selectedEntityCount,
    auto_added_prefabs: liveCatalog.autoAddedPrefabs,
    present_base_prefabs: liveCatalog.presentBasePrefabs,
    world_dimensions: bestWorld.data.width && bestWorld.data.height ? { width: bestWorld.data.width, height: bestWorld.data.height } : null,
    season: derived.season,
    tiles: { width: bestTiles.width, height: bestTiles.height, raw_bytes: bestTiles.raw.length, trailing_bytes: bestTiles.trailingBytes },
    origins: { world: bestWorld.origin, tiles: bestTiles.origin },
    layout_key: stats.layoutKey,
    fast_path: stats.fastPath,
    tiles_unchanged: tilesUnchanged,
    memory: {
      regions: stats.regionsTotal,
      regions_used: stats.regionsUsed,
      coverage: stats.coverage,
      dumped_bytes: stats.dumpedBytes,
      scan_world_candidates: stats.worldCandidates,
      scan_tile_candidates: stats.tileCandidates,
      transfer: stats.transfer,
      wire_bytes: stats.wireBytes,
      skipped_regions: stats.skippedRegions,
      ...(stats.windowCount !== undefined ? { windows_read: stats.windowCount } : {}),
    },
  };
  await writeFile(path.join(target.rawDir, "capture.json"), `${JSON.stringify(captureMeta, null, 2)}\n`);
  // 成功写入并校验过维度后，才把“当前活跃维度 + 布局”记下来供下一次选维/热地址判定。
  await writeLiveState(pid, stats.layoutKey, detectedUnderground ? "underground" : "surface", bestWorld.hash);

  emitProgress("assemble", "正在渲染净地形与烘焙标注图…", { percent: 93 });
  const builderResult = await runProcess(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      path.join(ROOT, "collector", "build_live_bundle.ts"),
      "--tiles", path.join(target.rawDir, "tiles_inflated.bin"),
      "--ents", path.join(target.rawDir, "dWorlddata.json"),
      "--catalog", path.join(target.rawDir, "catalog.json"),
      "--out", target.out,
      "--room-id", target.roomId,
      "--roomid", target.roomid,
      "--roomtype", target.roomtype,
      "--world-name", worldName,
      "--captured-at", capturedAt,
      "--theme", detectedUnderground ? "cave" : "surface",
    ],
    { timeoutMs: 120_000, cwd: ROOT },
  );
  if (builderResult.code !== 0 || !(await fileExists(target.out))) {
    throw new CaptureError("BUILD_FAILED", "生成世界图幅数据失败。", [
      (builderResult.stderr || builderResult.stdout.toString("utf8")).trim().slice(-500),
    ]);
  }

  // 把本次真机提取的元数据附到导入包 source（不包含玩家昵称、角色 ID 等原始字段）。
  try {
    const bundle = JSON.parse(await readFile(target.out, "utf8")) as Record<string, unknown>;
    const source = typeof bundle.source === "object" && bundle.source !== null ? (bundle.source as Record<string, unknown>) : {};
    source.capture = {
      method: stats.fastPath
        ? "root /proc/<pid>/mem read-only hint-window read + offline zlib/JSON scan"
        : "root /proc/<pid>/mem read-only dump + offline zlib/JSON scan",
      captured_at: capturedAt,
      device: ctx.device,
      game_package: ctx.pkg,
      pid,
      memory_regions: stats.regionsTotal,
      dumped_bytes: stats.dumpedBytes,
      memory_transfer: stats.transfer,
      memory_wire_bytes: stats.wireBytes,
      world_origin: bestWorld.origin,
      tiles_origin: bestTiles.origin,
      fast_path: stats.fastPath,
      coverage: stats.coverage,
      tiles_unchanged: tilesUnchanged,
      auto_added_prefabs: liveCatalog.autoAddedPrefabs,
      season: derived.season,
    };
    await writeFile(target.out, `${JSON.stringify(bundle)}\n`);
  } catch {
    // 元数据附加是增强项；失败不阻止导入。
  }

  const durationMs = Date.now() - startedAt;
  return {
    bundle_path: target.out,
    raw_dir: target.rawDir,
    room_id: target.roomId,
    roomid: target.roomid,
    roomtype: target.roomtype,
    world_name: worldName,
    captured_at: capturedAt,
    width: bestTiles.width * 5,
    height: bestTiles.height * 5,
    tile_width: bestTiles.width,
    tile_height: bestTiles.height,
    raw_prefab_count: bestWorld.data.prefabCount,
    raw_entity_count: bestWorld.data.entityCount,
    selected_prefab_count: liveCatalog.selectedPrefabCount,
    selected_entity_count: liveCatalog.selectedEntityCount,
    auto_catalog_extras: liveCatalog.autoAddedPrefabs,
    season: derived.season,
    compression: stats.compression,
    memory_regions: stats.regionsTotal,
    memory_bytes: stats.dumpedBytes,
    wire_bytes: stats.wireBytes,
    skipped_regions: stats.skippedRegions,
    fast_path: stats.fastPath,
    tiles_unchanged: tilesUnchanged,
    coverage: stats.coverage,
    regions_used: stats.regionsUsed,
    underground: detectedUnderground,
    dimension: detectedUnderground ? "underground" : "surface",
    duration_ms: durationMs,
  };
}

async function readBaseCatalog(catalogPath: string): Promise<Record<string, LiveCatalogTuple>> {
  try {
    return JSON.parse((await readFile(catalogPath, "utf8")).replace(/^\uFEFF/, "")) as Record<string, LiveCatalogTuple>;
  } catch (error) {
    throw new CaptureError("CATALOG_FAILED", "读取实机基础展示目录失败。", [
      `${catalogPath}：${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
}

/** 热地址可用的前提：输出目录仍是默认的地表/地下两套路径，避免自定义 --raw-dir 时两个维度互相覆盖。 */
function warmPathsSupported(opts: Options): boolean {
  const rawDefault = opts.rawDir === SURFACE_RAW_DIR || opts.rawDir === CAVE_RAW_DIR;
  const outDefault = opts.out === SURFACE_OUT || opts.out === CAVE_OUT;
  const roomsDefault =
    (opts.roomId === DEFAULT_ROOM_ID || opts.roomId === CAVE_ROOM_ID) &&
    (opts.roomtype === DEFAULT_ROOMTYPE || opts.roomtype === CAVE_ROOMTYPE);
  return rawDefault && outDefault && roomsDefault;
}

function dimensionTargetFor(
  opts: Options,
  dimension: LiveDimension,
): { rawDir: string; out: string; roomId: string; roomid: string; roomtype: string } {
  if (dimension === "underground") {
    return { rawDir: CAVE_RAW_DIR, out: CAVE_OUT, roomId: CAVE_ROOM_ID, roomid: CAVE_ROOM_INSTANCE_ID, roomtype: CAVE_ROOMTYPE };
  }
  return { rawDir: SURFACE_RAW_DIR, out: SURFACE_OUT, roomId: DEFAULT_ROOM_ID, roomid: DEFAULT_ROOM_INSTANCE_ID, roomtype: DEFAULT_ROOMTYPE };
}

/**
 * 同时命中地表与地下时选谁作为“当前”：优先看哪一个世界 JSON 相对上次保存的 dWorlddata.json
 * 发生了变化（活跃世界会继续更新 worldstate 等字段，离开后的旧维度停在最后一次快照）；
 * 若两者都没变/无法判断，退回到页面 target 选择（只会影响自动打开哪张图，两张图都会被刷新）。
 */
async function choosePrimaryWarmHit(hits: WarmHit[], opts: Options): Promise<WarmHit> {
  if (hits.length === 1) return hits[0]!;
  const changed: boolean[] = [];
  for (const hit of hits) {
    let differs = false;
    try {
      const previous = await readFile(path.join(hit.hint.rawDir, "dWorlddata.json"), "utf8");
      differs = JSON.stringify(hit.world.data.prefabs) !== previous.trimEnd();
    } catch {
      differs = false;
    }
    changed.push(differs);
  }
  const changedHits = hits.filter((_, index) => changed[index]);
  if (changedHits.length === 1) return changedHits[0]!;
  const target = opts.target ?? "surface";
  return hits.find((hit) => hit.dimension === target) ?? hits[0]!;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  // opts.target 只用于“地上/地下同时命中时的自动打开优先级”，不再决定写哪张图或读哪个热地址。
  jsonMode = opts.json;
  const startedAt = Date.now();
  captureStartedAt = startedAt;
  const ctx = await resolveAdbContext();

  emitProgress("checking", "正在检查模拟器与游戏进程…", { percent: 2 });
  const rootCheck = await rootShell(ctx, "id", 15_000);
  if (rootCheck.code !== 0 || !/\buid=0\b/.test(rootCheck.stdout.toString("utf8"))) {
    throw new CaptureError(
      "NO_ROOT",
      "当前模拟器没有可用的 root 权限。请在雷电模拟器设置中开启 ROOT，重启模拟器并进入世界后重试。",
      [rootCheck.stderr.trim().slice(0, 240)].filter(Boolean),
    );
  }
  const pid = await findGamePid(ctx);

  emitProgress("maps", `已连接 ${ctx.device} · 游戏 PID ${pid}，正在读取内存布局…`, { percent: 5, pid });
  const mapsResult = await rootShell(ctx, `cat /proc/${pid}/maps`, 30_000);
  if (mapsResult.code !== 0 || mapsResult.stdout.length === 0) {
    throw new CaptureError(
      "MAPS_FAILED",
      "无法读取游戏进程的内存布局。游戏可能刚好退出或正在重启，请回到世界后重试。",
      [mapsResult.stderr.trim().slice(0, 240)].filter(Boolean),
    );
  }
  const maps = parseProcMaps(mapsResult.stdout.toString("utf8"));
  const regions = selectDumpRegions(maps);
  if (regions.length === 0) {
    throw new CaptureError("NO_MEMORY_REGIONS", "没有找到可读取的游戏内存区域，请确认游戏已进入世界。");
  }
  const layoutKey = layoutFingerprint(regions);
  let totalBytes = regions.reduce((sum, item) => sum + item.size, 0);
  let totalMB = Math.round(totalBytes / 1048576);
  const regionByName = new Map(regions.map((region) => [`r_${region.start.toString(16)}.bin`, region]));
  let useGzip = false;
  let worldCandidates: WorldCandidate[] = [];
  let tileCandidates: TileCandidate[] = [];
  let dumpedBytes = 0;
  let pullWireBytes = 0;
  let dumpFailures = 0;
  let actualScannedBytes = 0;
  let scanFileCount = 0;

  // 2026-12-22 修订：只有“游戏 PID + 上次确认的活跃维度”与当前一致时，才尝试该维度
  // capture.json 里的热地址；只读命中点附近 ≤4 MiB/流的小窗口并严格校验（偏移/结构/维度/
  // 地形合理性）。任一项失败就回退全量扫描，由活跃状态 + 全量候选判定当前世界。
  if (warmPathsSupported(opts) && process.env.LIVE_CAPTURE_FULL !== "1") {
    const activeState = await readLiveState();
    let warmHints: FastHint[] = [];
    if (activeState && activeState.pid === pid) {
      const hint =
        activeState.dimension === "surface"
          ? await readFastHints(SURFACE_RAW_DIR, "surface", pid, layoutKey)
          : await readFastHints(CAVE_RAW_DIR, "underground", pid, layoutKey);
      if (hint) warmHints = [hint];
    }
    if (warmHints.length > 0) {
      emitProgress("fast", "检测到上次采集的内存位置，正在只读校验小窗口…", { percent: 8, fast: true });
      const warmHits = await probeWarmHints(ctx, pid, maps, warmHints).catch(() => []);
      if (warmHits.length > 0) {
        const primary = await choosePrimaryWarmHit(warmHits, opts);
        const ordered = [primary, ...warmHits.filter((hit) => hit !== primary)];
        const baseCatalog = await readBaseCatalog(opts.catalog);
        const totalRaw = warmHits.reduce((sum, hit) => sum + hit.rawBytes, 0);
        const totalWire = warmHits.reduce((sum, hit) => sum + hit.wireBytes, 0);
        const dimLabel = (dimension: LiveDimension): string => (dimension === "underground" ? "地下" : "地表");
        emitProgress(
          "fast",
          `热地址命中 ${warmHits.map((hit) => dimLabel(hit.dimension)).join(" + ")}：只读 ${warmHits.reduce((sum, hit) => sum + hit.windowCount, 0)} 个小窗口（${(totalRaw / 1048576).toFixed(1)} MB → ${(totalWire / 1048576).toFixed(2)} MB 压缩），正在整理图幅…`,
          { percent: 86, fast: true, dimensions: warmHits.map((hit) => hit.dimension) },
        );
        const results: Array<Record<string, unknown>> = [];
        for (const hit of ordered) {
          const result = await finalizeDimension(
            opts,
            ctx,
            pid,
            dimensionTargetFor(opts, hit.dimension),
            hit.world,
            hit.tiles,
            {
              fastPath: true,
              coverage: "warm-windows",
              layoutKey,
              regionsTotal: regions.length,
              regionsUsed: hit.regionCount,
              windowCount: hit.windowCount,
              dumpedBytes: hit.rawBytes,
              wireBytes: hit.wireBytes,
              skippedRegions: 0,
              worldCandidates: 1,
              tileCandidates: 1,
              transfer: "gzip-1",
              compression: "gzip-1",
            },
            baseCatalog,
            startedAt,
          );
          results.push({ ...result, ...(hit === primary ? { primary: true } : {}) });
        }
        emitProgress(
          "done",
          warmHits.length > 1 ? "已刷新地表与地下图幅，等待写入图志…" : "当前世界数据已提取，等待写入图志…",
          { percent: 98 },
        );
        emitResult({
          ...(results[0] ?? {}),
          fast_path: true,
          locate_mode: "hint-windows",
          results,
        });
        return;
      }
      emitProgress("fast", "热地址未命中或已失效，回退全量扫描…", { percent: 8 });
    }
  }

  // 以下为全量扫描兜底路径。
  // 2026-12-22：困难地图的世界实体 JSON 落在小匿名区（32KB–4MB）时，大区里只有截断残片。
  // 先做一次设备端内容筛选（约 10 秒），把命中的小区域加入本轮导出；失败不阻断原流程。
  try {
    emitProgress("maps", "正在定位小内存区里的世界数据（困难地图兼容）…", { percent: 7 });
    const extraRegions = await discoverSmallWorldRegions(ctx, pid, maps, regions);
    if (extraRegions.length > 0) {
      let added = 0;
      for (const region of extraRegions) {
        if (!regions.some((item) => item.start === region.start)) {
          regions.push(region);
          added += 1;
        }
      }
      if (added > 0) {
        regions.sort((a, b) => a.start - b.start);
        regionByName.clear();
        for (const region of regions) regionByName.set(`r_${region.start.toString(16)}.bin`, region);
        totalBytes = regions.reduce((sum, item) => sum + item.size, 0);
        totalMB = Math.round(totalBytes / 1048576);
        emitProgress("maps", `已额外定位 ${added} 个小内存区域（含世界数据/地形候选），本轮共导出 ${regions.length} 个区域。`, { percent: 7 });
      }
    }
  } catch {
    // 小区域筛选只是兼容增强；失败时继续按原有大区域流程。
  }
  // 运行内存里大量是零页 / 重复页，gzip -1 可以把 2 GB 压到约 100–200 MB。
  // 在设备端随 dd 一起压缩，再传压缩包，能省掉绝大部分 adb 传输时间；无 gzip 时退回原始导出。
  const gzipProbe = await rootShell(ctx, "toybox gzip --help >/dev/null 2>&1 && echo jh-gzip-ok || echo jh-gzip-missing", 10_000).catch(() => null);
  useGzip = !!gzipProbe && gzipProbe.code === 0 && gzipProbe.stdout.toString("utf8").includes("jh-gzip-ok");
  emitProgress(
    "dump",
    useGzip
      ? `正在只读导出运行内存并实时压缩（${regions.length} 个区域，约 ${totalMB} MB）…`
      : `正在导出运行内存（${regions.length} 个区域，约 ${totalMB} MB）… 此过程只读，不改动游戏`,
    { percent: 8, current: 0, total: regions.length, compression: useGzip ? "gzip-1" : "none" },
  );

  const stamp = Date.now();
  const remoteDir = `/data/local/tmp/jh-live-${pid}-${stamp}`;
  let tempDir: string | null = null;
  let files: DumpFile[] = [];
  try {
    const prep = await rootShell(ctx, `rm -rf ${remoteDir}; mkdir -p ${remoteDir}`, 15_000);
    if (prep.code !== 0) {
      throw new CaptureError("DUMP_PREP_FAILED", "无法在模拟器上创建临时导出目录。", [prep.stderr.trim().slice(0, 240)]);
    }
    let dumpedOk = 0;
    if (useGzip) {
      // 每批 8 个区域共用一次 adb shell + su，避免 61 次进程往返；同时保留可感知的进度。
      const batchSize = 8;
      let processed = 0;
      let batchCount = 0;
      let failedBatches = 0;
      for (let start = 0; start < regions.length; start += batchSize) {
        const batch = regions.slice(start, start + batchSize);
        batchCount += 1;
        const commands: string[] = [];
        for (const region of batch) {
          const name = `r_${region.start.toString(16)}.bin`;
          const skip = region.start / PAGE_SIZE;
          const count = region.size / PAGE_SIZE;
          if (!Number.isInteger(skip) || !Number.isInteger(count)) continue;
          commands.push(
            `toybox dd if=/proc/${pid}/mem bs=${PAGE_SIZE} skip=${skip} count=${count} 2>/dev/null | toybox gzip -1 > ${remoteDir}/${name}.gz`,
          );
        }
        if (commands.length > 0) {
          const result = await rootShell(ctx, commands.join("; "), 180_000).catch(() => null);
          if (!result || result.code !== 0) failedBatches += 1;
        }
        processed += batch.length;
        emitProgress(
          "dump",
          `正在只读导出并压缩运行内存 ${processed}/${regions.length} 个区域（约 ${totalMB} MB）…`,
          { percent: 8 + Math.round((processed / regions.length) * 34), current: processed, total: regions.length },
        );
      }
      if (failedBatches >= batchCount) {
        throw new CaptureError("DUMP_FAILED", "读取游戏内存失败（没有成功导出任何区域）。请确认 ROOT 正常、游戏未退出后重试。");
      }
    } else {
      for (let i = 0; i < regions.length; i += 1) {
        const region = regions[i]!;
        const name = `r_${region.start.toString(16)}.bin`;
        const skip = region.start / PAGE_SIZE;
        const count = region.size / PAGE_SIZE;
        if (!Number.isInteger(skip) || !Number.isInteger(count)) {
          dumpFailures += 1;
          continue;
        }
        const result = await rootShell(
          ctx,
          `toybox dd if=/proc/${pid}/mem of=${remoteDir}/${name} bs=${PAGE_SIZE} skip=${skip} count=${count}`,
          60_000,
        ).catch(() => null);
        if (result && result.code === 0) dumpedOk += 1;
        else dumpFailures += 1;
        if (i === 0 || (i + 1) % 6 === 0 || i === regions.length - 1) {
          const percent = 8 + Math.round(((i + 1) / regions.length) * 34);
          emitProgress("dump", `正在导出运行内存 ${i + 1}/${regions.length} 个区域（${Math.round(totalBytes / 1048576)} MB）…`, {
            percent,
            current: i + 1,
            total: regions.length,
          });
        }
      }
      if (dumpedOk === 0) {
        throw new CaptureError("DUMP_FAILED", "读取游戏内存失败（没有成功导出任何区域）。请确认 ROOT 正常、游戏未退出后重试。");
      }
    }
    await rootShell(ctx, `chmod -R a+rX ${remoteDir}`, 20_000);

    emitProgress(
      "pull",
      useGzip
        ? `正在把压缩后的内存快照传回电脑（${regions.length} 个区域，压缩前约 ${totalMB} MB）…`
        : `正在把内存快照传回电脑（${dumpedOk} 个区域，约 ${Math.round(totalBytes / 1048576)} MB）…`,
      { percent: 45 },
    );
    // 注意：Windows 下 adb pull 对含中文的绝对目标路径会报错（本机用户名/临时目录含中文），
    // 因此把电脑端快照放在仓库相对路径 .tmp-live-*（ASCII）下，并传相对路径给 adb。
    tempDir = await mkdtemp(path.join(ROOT, ".tmp-live-"));
    if (!opts.keepTemp) pendingTempDir = tempDir;
    const pullDestination = path.relative(ROOT, tempDir);
    const pull = await runProcess(ctx.adbPath, ["-s", ctx.device, "pull", remoteDir, pullDestination], {
      timeoutMs: 240_000,
      cwd: ROOT,
    });
    if (pull.code !== 0) {
      throw new CaptureError("PULL_FAILED", "把内存快照传回电脑失败。可重试；若磁盘空间不足请先清理。", [
        pull.stderr.trim().slice(-320),
      ]);
    }
    files = await collectFiles(tempDir);
    if (files.length === 0) {
      throw new CaptureError("PULL_FAILED", "内存快照已拉取，但没有找到数据文件。");
    }
    scanFileCount = files.length;
    pullWireBytes = files.reduce((sum, item) => sum + item.size, 0);
    if (useGzip) {
      dumpedOk = files.length;
      const present = new Set(files.map((item) => item.memoryName));
      dumpFailures = regions.reduce(
        (count, region) => count + (present.has(`r_${region.start.toString(16)}.bin`) ? 0 : 1),
        0,
      );
      dumpedBytes = files.reduce((sum, item) => sum + (regionByName.get(item.memoryName)?.size ?? 0), 0);
      if (dumpedOk === 0) {
        throw new CaptureError("DUMP_FAILED", "读取游戏内存失败（没有成功导出任何区域）。请确认 ROOT 正常、游戏未退出后重试。");
      }
      emitProgress(
        "pull",
        `压缩快照已传回（${files.length} 个区域 / 压缩包 ${Math.round(pullWireBytes / 1048576)} MB，解压后约 ${Math.round(dumpedBytes / 1048576)} MB${dumpFailures > 0 ? `；${dumpFailures} 个区域跳过` : ""}）`,
        { percent: 62 },
      );
    } else {
      dumpedBytes = files.reduce((sum, item) => sum + item.size, 0);
      pullWireBytes = dumpedBytes;
      if (dumpFailures > 0) {
        emitProgress("pull", `内存快照已传回（${files.length} 个区域 / ${Math.round(dumpedBytes / 1048576)} MB；${dumpFailures} 个区域跳过）`, { percent: 62 });
      } else {
        emitProgress("pull", `内存快照已传回（${files.length} 个区域 / ${Math.round(dumpedBytes / 1048576)} MB）`, { percent: 62 });
      }
    }
  } finally {
    // 设备端临时目录立即清理；电脑端快照供接下来的离线扫描使用，扫描结束后再删。
    await rootShell(ctx, `rm -rf ${remoteDir}`, 20_000).catch(() => undefined);
  }
  if (tempDir) {
    files = await collectFiles(tempDir);
    scanFileCount = files.length;
  }

  emitProgress(
    "scan",
    useGzip
      ? `正在解压并离线扫描实时世界数据（${files.length} 个区域 / 约 ${Math.round(dumpedBytes / 1048576)} MB）…`
      : `正在离线扫描实时世界数据（${files.length} 个区域 / ${Math.round(dumpedBytes / 1048576)} MB）…`,
    { percent: 64 },
  );
  const seenWorld = new Set<string>();
  const seenTile = new Set<string>();
  try {
    for (let i = 0; i < files.length; i += 1) {
      const item = files[i]!;
      let buffer: Buffer;
      if (item.gz) {
        try {
          buffer = gunzipSync(await readFile(item.path));
        } catch {
          dumpFailures += 1;
          continue;
        }
        const expected = regionByName.get(item.memoryName)?.size;
        if (expected !== undefined && buffer.length !== expected) dumpFailures += 1;
      } else {
        buffer = await readFile(item.path);
      }
      actualScannedBytes += buffer.length;
      const found = scanMemoryBuffer(buffer, item.memoryName);
      for (const candidate of found.worlds) {
        if (seenWorld.has(candidate.hash)) continue;
        seenWorld.add(candidate.hash);
        worldCandidates.push(candidate);
      }
      for (const candidate of found.tiles) {
        if (seenTile.has(candidate.hash)) continue;
        seenTile.add(candidate.hash);
        tileCandidates.push(candidate);
      }
      if (i === 0 || (i + 1) % 5 === 0 || i === files.length - 1) {
        const percent = 64 + Math.round(((i + 1) / files.length) * 22);
        emitProgress("scan", `${useGzip ? "正在解压并扫描" : "正在扫描"}内存快照 ${i + 1}/${files.length} 个区域…`, {
          percent,
          current: i + 1,
          total: files.length,
          worlds: worldCandidates.length,
          tiles: tileCandidates.length,
        });
      }
    }
  } finally {
    if (tempDir && !opts.keepTemp) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      if (pendingTempDir === tempDir) pendingTempDir = null;
      tempDir = null;
    }
  }
  if (opts.keepTemp && tempDir) {
    emitProgress("scan", `按 --keep-temp 保留了电脑端${useGzip ? "压缩" : ""}内存快照：${tempDir}`, { percent: 86 });
  }
  if (actualScannedBytes === 0) {
    throw new CaptureError(
      "DUMP_FAILED",
      "读取游戏内存失败（内存快照解压后没有可用数据）。请确认 ROOT 正常、游戏未退出后重试。",
      [`已拉取 ${files.length} 个文件，解压 / 读取失败或为空。`],
    );
  }
  dumpedBytes = actualScannedBytes;

  const plausibleTileCandidates = tileCandidates.filter((candidate) => isPlausibleTileGrid(candidate));
  // 2026-12-22：世界 JSON 和地形 tiles 必须成对选，不能各自独立按“最大”挑。
  // 新地图的 world 元数据经常没有 m_width/m_height，旧的全量扫描会选“实体最多的世界 + 最大的地形”；
  // 内存里同时残留旧地图的候选时就会出现“地形是 A、图标坐标来自 B”→ 偶尔位置对不上。
  // 现在对每个世界候选找出对齐分数最高的地形，只保留锚点落点一致、无越界实体的成对候选。
  const paired: Array<{ world: WorldCandidate; tiles: TileCandidate; alignment: ReturnType<typeof tileWorldAlignment> }> = [];
  for (const world of worldCandidates) {
    const tiles = chooseBestTileForWorld(world.data, plausibleTileCandidates);
    if (!tiles) continue;
    paired.push({ world, tiles, alignment: tileWorldAlignment(world.data, tiles) });
  }
  const coherentPairs = paired.filter(
    (pair) =>
      pair.alignment.outOfBounds === 0 &&
      (pair.alignment.anchorsTotal === 0 || pair.alignment.score >= 0.65),
  );
  if (process.env.LIVE_WARM_DEBUG === "1") {
    for (const pair of paired) {
      process.stdout.write(`${JSON.stringify({
        type: "debug-pair",
        world: pair.world.origin,
        worldHash: pair.world.hash,
        tiles: pair.tiles.origin,
        tileSize: `${pair.tiles.width}x${pair.tiles.height}`,
        score: Number(pair.alignment.score.toFixed(4)),
        anchors: `${pair.alignment.anchorsOk}/${pair.alignment.anchorsTotal}`,
        outOfBounds: pair.alignment.outOfBounds,
        coherent: coherentPairs.includes(pair),
      })}\n`);
    }
  }
  // 多个成对候选（不同维度/旧地图同时残留）才用上次活跃状态选世界。
  const previousActiveState = await readLiveState();
  let chosenWorld: WorldCandidate | null = null;
  if (previousActiveState?.worldHash) {
    const retired = new Set(previousActiveState.retiredHashes);
    const novel = coherentPairs
      .map((pair) => pair.world)
      .filter((world) => world.hash !== previousActiveState.worldHash && !retired.has(world.hash));
    if (novel.length === 1) chosenWorld = novel[0]!;
    else if (novel.length > 1) chosenWorld = chooseBestWorld(novel);
  }
  if (!chosenWorld) {
    chosenWorld = coherentPairs.length > 0
      ? chooseWorldForActiveState(coherentPairs.map((pair) => pair.world), previousActiveState, pid, layoutKey)
      : null;
  }
  const chosenPair = coherentPairs.find((pair) => pair.world === chosenWorld) ?? coherentPairs[0] ?? null;
  const bestWorld = chosenPair?.world ?? null;
  const bestTiles = chosenPair?.tiles ?? null;
  if (process.env.LIVE_WARM_DEBUG === "1") {
    for (const candidate of worldCandidates) {
      const ws = candidate.data.prefabs.world?.[0];
      const data = ws && typeof ws === "object" && !Array.isArray(ws) && typeof (ws as Record<string, unknown>).data === "object"
        ? ((ws as Record<string, unknown>).data as Record<string, unknown>)
        : null;
      const state = data && typeof data.worldstate === "object" && data.worldstate !== null ? (data.worldstate as Record<string, unknown>) : null;
      process.stdout.write(`${JSON.stringify({
        type: "debug-world",
        origin: candidate.origin,
        prefabs: candidate.data.prefabCount,
        entities: candidate.data.entityCount,
        width: candidate.data.width,
        height: candidate.data.height,
        underground: isUndergroundWorld(candidate.data.prefabs),
        hash: candidate.hash,
        season: state?.season ?? null,
        temperature: state?.temperature ?? null,
        moisture: state?.moisture ?? null,
        selected: candidate === bestWorld,
      })}\n`);
    }
    for (const candidate of tileCandidates) {
      let distinct = -1;
      try {
        const seen = new Set<number>();
        for (let i = 0; i < candidate.width * candidate.height; i += 1) {
          seen.add(candidate.raw.readUInt16LE(8 + i * 2));
          if (seen.size > 4097) break;
        }
        distinct = seen.size;
      } catch {
        distinct = -1;
      }
      process.stdout.write(`${JSON.stringify({
        type: "debug-tile",
        origin: candidate.origin,
        width: candidate.width,
        height: candidate.height,
        rawBytes: candidate.raw.length,
        trailingBytes: candidate.trailingBytes,
        distinct,
        plausible: isPlausibleTileGrid(candidate),
      })}\n`);
    }
  }
  if (!bestWorld) {
    throw new CaptureError(
      "NO_WORLD_DATA",
      "没有在游戏内存中找到实时世界实体。请确认游戏已经进入沙盒世界（不是大厅/加载页/冒险指南）并保持前台，然后再点一次查询。",
      [`已扫描 ${scanFileCount} 个内存区域、${worldCandidates.length} 个世界 JSON 候选、${tileCandidates.length} 个 VRSN 候选。`],
    );
  }
  if (!bestTiles) {
    throw new CaptureError(
      "NO_TILES",
      "已找到实时世界实体，但没有能与它对上的地形 tiles（可能地图还在加载，或内存里只剩旧地图的候选）。请回到世界主画面停留几秒后重试。",
      [`世界实体：${bestWorld.data.prefabCount} 类 / ${bestWorld.data.entityCount} 个；VRSN 候选：${tileCandidates.length} 个（合理网格 ${plausibleTileCandidates.length} 个，成对一致 ${coherentPairs.length} 个）。`],
    );
  }
  if (bestWorld.data.width && bestWorld.data.height) {
    const dimsMatch = bestTiles.width === bestWorld.data.width && bestTiles.height === bestWorld.data.height;
    if (!dimsMatch) {
      emitProgress("assemble", `提示：tiles 尺寸 ${bestTiles.width}×${bestTiles.height} 与实体元数据 ${bestWorld.data.width}×${bestWorld.data.height} 不一致，将按 tiles 头为准。`, { percent: 87 });
    }
  }

  const detectedUnderground = isUndergroundWorld(bestWorld.data.prefabs);
  // 无论查询目标是什么，最终按实际世界路由：地下→独立图 #5，地上→图 #4；绝不把地下写入地表图。
  routeWorldTarget(opts, detectedUnderground);
  const baseCatalog = await readBaseCatalog(opts.catalog);
  emitProgress(
    "assemble",
    `已提取真实世界：${bestWorld.data.prefabCount} 类 / ${bestWorld.data.entityCount} 个实体，地形 ${bestTiles.width}×${bestTiles.height}；正在裁剪目录并生成图幅…`,
    { percent: 88, prefabs: bestWorld.data.prefabCount, entities: bestWorld.data.entityCount },
  );
  const result = await finalizeDimension(
    opts,
    ctx,
    pid,
    { rawDir: opts.rawDir, out: opts.out, roomId: opts.roomId, roomid: opts.roomid, roomtype: opts.roomtype },
    bestWorld,
    bestTiles,
    {
      fastPath: false,
      coverage: "full",
      layoutKey,
      regionsTotal: regions.length,
      regionsUsed: regions.length,
      dumpedBytes,
      wireBytes: pullWireBytes,
      skippedRegions: dumpFailures,
      worldCandidates: worldCandidates.length,
      tileCandidates: tileCandidates.length,
      transfer: useGzip ? "gzip-1" : "raw",
      compression: useGzip ? "gzip-1" : "none",
    },
    baseCatalog,
    startedAt,
  );
  emitProgress("done", "当前世界数据已提取，等待写入图志…", { percent: 98 });
  emitResult(result);
}

main().catch((error: unknown) => {
  const err = errorOf(error);
  if (pendingTempDir) {
    const leftover = pendingTempDir;
    pendingTempDir = null;
    void rm(leftover, { recursive: true, force: true }).catch(() => undefined);
  }
  if (jsonMode) {
    process.stdout.write(`${JSON.stringify({ type: "error", ok: false, code: err.code, message: err.message, details: err.details })}\n`);
  } else {
    console.error(`[live] 采集失败（${err.code}）：${err.message}`);
    for (const detail of err.details) console.error(`       ${detail}`);
  }
  process.exitCode = 1;
});
