import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { access, cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  WorldValidationError,
  buildWorldSnapshot,
  ensureEntityIcon,
  isValidPrefabName,
  normalizeWorldInput,
  renderWorld,
} from "./render.ts";
import type { CatalogEntry, EntityLayer, ImageSizes, MapMetadata, MapRecord, WorldStats } from "./types.ts";

const ROOT_DIR = fileURLToPath(new URL("..", import.meta.url));
const IMAGE_KINDS = ["clean", "annotated", "preview", "thumb"] as const;
type ImageKind = (typeof IMAGE_KINDS)[number];
const IMAGE_KIND_SET = new Set<string>(IMAGE_KINDS);
const MAX_IMPORT_BYTES = 32 * 1024 * 1024;
const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

export interface AtlasServerOptions {
  /** Repository root; data/static/sample default beneath it. */
  rootDir?: string;
  dataDir?: string;
  staticDir?: string;
  samplesDir?: string;
  iconsDir?: string;
  /** Auto-import sample/*.json into an empty library on start. Default true. */
  seed?: boolean;
  host?: string;
  port?: number;
  /** Suppress startup info logs. */
  quiet?: boolean;
  /** 「查询当前地图」的 ADB 配置；不传时读取环境变量或本机雷电 14 默认值。 */
  liveCapture?: {
    enabled?: boolean;
    adbPath?: string;
    adbDevice?: string;
    packageName?: string;
    timeoutMs?: number;
    /** 桌面版：用 Electron 自带 Node 运行 collector（spawn 时加 ELECTRON_RUN_AS_NODE=1）。 */
    electronRuntime?: boolean;
    /** 桌面版：collector 的 captures/ 与 build/ 输出工作目录（打包后不能写入 resources，需给 userData）。 */
    workspaceDir?: string;
  };
}

export interface LiveCaptureJobSnapshot {
  id: string;
  job_id: string;
  status: "running" | "succeeded" | "failed";
  stage: string;
  message: string;
  percent: number;
  started_at: string;
  finished_at: string | null;
  map_id: number | null;
  result: Record<string, unknown> | null;
  error: { code?: string; message: string; details?: string[]; hint?: string[] } | null;
}

interface LiveCaptureJob extends LiveCaptureJobSnapshot {
  startedMs: number;
  finishedMs: number | null;
  child: ChildProcess | null;
}

export interface AtlasServer {
  server: Server;
  start: () => Promise<{ host: string; port: number; url: string }>;
  close: () => Promise<void>;
  /** Current in-memory index (read-only snapshot). */
  listRecords: () => MapRecord[];
}

class HttpError extends Error {
  readonly status: number;
  readonly details?: string[];
  readonly code?: string;
  readonly headers?: Record<string, string>;

  constructor(status: number, message: string, options: { details?: string[]; code?: string; headers?: Record<string, string> } = {}) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.details = options.details;
    this.code = options.code;
    this.headers = options.headers;
  }
}

function json(res: ServerResponse, status: number, payload: unknown, extraHeaders: Record<string, string> = {}): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end(body);
}

function errorPayload(error: unknown): { status: number; payload: Record<string, unknown>; headers?: Record<string, string> } {
  if (error instanceof HttpError) {
    const payload: Record<string, unknown> = { error: error.message };
    if (error.code) payload.code = error.code;
    if (error.details?.length) payload.details = error.details;
    return { status: error.status, payload, headers: error.headers };
  }
  if (error instanceof WorldValidationError) {
    return {
      status: 400,
      payload: { error: "世界数据校验失败", code: "VALIDATION_FAILED", details: error.issues },
    };
  }
  return { status: 500, payload: { error: "服务器内部错误，请查看服务端日志", code: "INTERNAL_ERROR" } };
}

function isNotModified(req: IncomingMessage, etag: string): boolean {
  const header = req.headers["if-none-match"];
  if (!header) return false;
  return header
    .split(",")
    .map((part) => part.trim().replace(/^W\//, ""))
    .some((candidate) => candidate === etag || candidate === "*");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const FOCUS_CATEGORY_RE = /^[a-z][a-z0-9-]{0,39}$/;
const MAX_FOCUS_POINTS = 20_000;
const MAX_FOCUS_AREAS = 500;
const MAX_CREATURES = 1_000;
const MAX_CREATURE_POINTS = 50_000;

/**
 * Validate optional live-layer payloads (focus / creatures) before they are persisted.
 * These fields bypass normalizeWorldInput, so without validation a crafted import could
 * store arbitrary structures / CSS values or huge arrays in data/layers/*.json.
 */
function validateLayerExtras(input: unknown): { focus?: EntityLayer["focus"]; creatures?: EntityLayer["creatures"] } {
  if (!isPlainObject(input)) return {};
  const issues: string[] = [];
  const issue = (message: string): void => { if (issues.length < 24) issues.push(message); };

  let focus: EntityLayer["focus"] | undefined;
  if (input.focus !== undefined) {
    const raw = input.focus;
    if (!isPlainObject(raw)) {
      issue("focus 必须是对象");
    } else {
      if (raw.kind !== "overworld-focus") issue("focus.kind 必须是 overworld-focus");
      if (!Array.isArray(raw.categories)) issue("focus.categories 必须是数组");
      else {
        if (raw.categories.length > 100) issue("focus.categories 数量过多");
        raw.categories.forEach((item, index) => {
          if (!isPlainObject(item)) { issue(`focus.categories[${index}] 必须是对象`); return; }
          if (typeof item.key !== "string" || !FOCUS_CATEGORY_RE.test(item.key)) issue(`focus.categories[${index}].key 无效`);
          if (typeof item.label !== "string" || item.label.length > 80) issue(`focus.categories[${index}].label 无效`);
          if (typeof item.color !== "string" || !HEX_COLOR_RE.test(item.color)) issue(`focus.categories[${index}].color 无效`);
          if (typeof item.count !== "number" || !Number.isFinite(item.count)) issue(`focus.categories[${index}].count 无效`);
          if (item.unit !== "处" && item.unit !== "区域") issue(`focus.categories[${index}].unit 无效`);
          if (typeof item.detail !== "string" || item.detail.length > 500) issue(`focus.categories[${index}].detail 无效`);
        });
      }
      if (!Array.isArray(raw.points)) issue("focus.points 必须是数组");
      else {
        if (raw.points.length > MAX_FOCUS_POINTS) issue(`focus.points 数量超过 ${MAX_FOCUS_POINTS}`);
        raw.points.forEach((item, index) => {
          if (!isPlainObject(item)) { issue(`focus.points[${index}] 必须是对象`); return; }
          if (typeof item.key !== "string" || item.key.length > 160) issue(`focus.points[${index}].key 无效`);
          if (typeof item.category !== "string" || !FOCUS_CATEGORY_RE.test(item.category)) issue(`focus.points[${index}].category 无效`);
          if (typeof item.prefab !== "string" || !isValidPrefabName(item.prefab)) issue(`focus.points[${index}].prefab 无效`);
          if (typeof item.name !== "string" || item.name.length > 80) issue(`focus.points[${index}].name 无效`);
          if (typeof item.color !== "string" || !HEX_COLOR_RE.test(item.color)) issue(`focus.points[${index}].color 无效`);
          for (const field of ["px", "py", "wx", "wz"] as const) {
            if (typeof item[field] !== "number" || !Number.isFinite(item[field])) issue(`focus.points[${index}].${field} 无效`);
          }
          if (typeof item.show_label !== "boolean") issue(`focus.points[${index}].show_label 无效`);
          if (item.glyph !== undefined && (typeof item.glyph !== "string" || [...item.glyph].length > 2)) issue(`focus.points[${index}].glyph 无效`);
          if (item.label_side !== undefined && !["left", "right", "top", "bottom"].includes(String(item.label_side))) issue(`focus.points[${index}].label_side 无效`);
          if (item.build !== undefined && typeof item.build !== "string") issue(`focus.points[${index}].build 无效`);
        });
      }
      if (raw.areas !== undefined) {
        if (!Array.isArray(raw.areas)) issue("focus.areas 必须是数组");
        else {
          if (raw.areas.length > MAX_FOCUS_AREAS) issue(`focus.areas 数量超过 ${MAX_FOCUS_AREAS}`);
          raw.areas.forEach((item, index) => {
            if (!isPlainObject(item)) { issue(`focus.areas[${index}] 必须是对象`); return; }
            if (typeof item.key !== "string" || typeof item.name !== "string" || typeof item.color !== "string" || !HEX_COLOR_RE.test(item.color)) {
              issue(`focus.areas[${index}] 字段无效`);
            }
            for (const field of ["px", "py", "rx", "ry", "entity_count"] as const) {
              if (typeof item[field] !== "number" || !Number.isFinite(item[field])) issue(`focus.areas[${index}].${field} 无效`);
            }
            if (typeof item.detail !== "string" || item.detail.length > 500) issue(`focus.areas[${index}].detail 无效`);
          });
        }
      }
      for (const field of ["total_points", "total_areas"] as const) {
        if (typeof raw[field] !== "number" || !Number.isFinite(raw[field])) issue(`focus.${field} 无效`);
      }
      if (raw.mutant_detection !== undefined && !isPlainObject(raw.mutant_detection)) issue("focus.mutant_detection 必须是对象");
      if (issues.length === 0) focus = raw as unknown as EntityLayer["focus"];
    }
  }

  let creatures: EntityLayer["creatures"] | undefined;
  if (input.creatures !== undefined) {
    const raw = input.creatures;
    if (!isPlainObject(raw)) {
      issue("creatures 必须是对象");
    } else {
      if (raw.version !== 1) issue("creatures.version 必须是 1");
      if (!Array.isArray(raw.creatures)) issue("creatures.creatures 必须是数组");
      else {
        if (raw.creatures.length > MAX_CREATURES) issue(`creatures 数量超过 ${MAX_CREATURES}`);
        let totalPoints = 0;
        raw.creatures.forEach((item, index) => {
          if (!isPlainObject(item)) { issue(`creatures[${index}] 必须是对象`); return; }
          if (typeof item.prefab !== "string" || !isValidPrefabName(item.prefab)) issue(`creatures[${index}].prefab 无效`);
          if (typeof item.name !== "string" || item.name.length > 80) issue(`creatures[${index}].name 无效`);
          if (!["boss", "elite", "normal"].includes(String(item.group))) issue(`creatures[${index}].group 无效`);
          if (typeof item.color !== "string" || !HEX_COLOR_RE.test(item.color)) issue(`creatures[${index}].color 无效`);
          if (typeof item.glyph !== "string" || [...item.glyph].length > 2) issue(`creatures[${index}].glyph 无效`);
          if (typeof item.count !== "number" || !Number.isFinite(item.count)) issue(`creatures[${index}].count 无效`);
          if (item.note !== undefined && typeof item.note !== "string") issue(`creatures[${index}].note 无效`);
          if (!Array.isArray(item.points)) { issue(`creatures[${index}].points 必须是数组`); return; }
          totalPoints += item.points.length;
          if (totalPoints > MAX_CREATURE_POINTS) { issue(`creatures 点位数超过 ${MAX_CREATURE_POINTS}`); return; }
          item.points.forEach((point: unknown, pIndex: number) => {
            if (!isPlainObject(point)) { issue(`creatures[${index}].points[${pIndex}] 必须是对象`); return; }
            for (const field of ["px", "py", "wx", "wz"] as const) {
              if (typeof point[field] !== "number" || !Number.isFinite(point[field])) issue(`creatures[${index}].points[${pIndex}].${field} 无效`);
            }
            if (point.build !== undefined && typeof point.build !== "string") issue(`creatures[${index}].points[${pIndex}].build 无效`);
          });
        });
      }
      for (const field of ["total_types", "total_points"] as const) {
        if (typeof raw[field] !== "number" || !Number.isFinite(raw[field])) issue(`creatures.${field} 无效`);
      }
      if (issues.length === 0) creatures = raw as unknown as EntityLayer["creatures"];
    }
  }

  if (issues.length > 0) {
    throw new HttpError(400, "世界附加数据校验失败（focus / creatures）", { code: "VALIDATION_FAILED", details: issues });
  }
  return { ...(focus ? { focus } : {}), ...(creatures ? { creatures } : {}) };
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function atomicWriteFile(filePath: string, data: string | Buffer): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  await writeFile(temporary, data);
  try {
    await rename(temporary, filePath);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

function imageUrls(id: number): MapRecord["images"] {
  return {
    clean: `/api/maps/${id}/image?kind=clean`,
    annotated: `/api/maps/${id}/image?kind=annotated`,
    preview: `/api/maps/${id}/image?kind=preview`,
    thumb: `/api/maps/${id}/image?kind=thumb`,
  };
}

function mapSummary(record: MapRecord): Record<string, unknown> {
  return {
    id: record.id,
    room_id: record.room_id,
    roomid: record.roomid,
    masterroleid: record.masterroleid,
    roomtype: record.roomtype,
    room_kind: record.room_kind,
    room_type_label: record.room_type_label,
    name: record.name,
    world_name: record.world_name,
    created_at: record.created_at,
    updated_at: record.updated_at,
    width: record.width,
    height: record.height,
    tile_width: record.tile_width,
    tile_height: record.tile_height,
    boss_count: record.boss_count,
    initial_portal: record.initial_portal,
    entity_count: record.entity_count,
    always_count: record.always_count,
    version: record.version,
    thumb_url: record.images.thumb,
    preview_url: record.images.preview,
    images: record.images,
    ...(record.overlay ? { overlay: record.overlay } : {}),
    ...(record.theme ? { theme: record.theme } : {}),
  };
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const contentLength = Number(req.headers["content-length"]);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new HttpError(413, `请求体过大，最大允许 ${Math.round(maxBytes / 1024 / 1024)} MB`, { code: "PAYLOAD_TOO_LARGE" });
  }
  const chunks: Buffer[] = [];
  let total = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buffer.length;
    if (total > maxBytes) {
      tooLarge = true;
      // Keep draining without retaining the payload, then reject below.
      chunks.length = 0;
      continue;
    }
    if (!tooLarge) chunks.push(buffer);
  }
  if (tooLarge) {
    throw new HttpError(413, `请求体过大，最大允许 ${Math.round(maxBytes / 1024 / 1024)} MB`, { code: "PAYLOAD_TOO_LARGE" });
  }
  if (total === 0) {
    throw new HttpError(400, "请求体为空，需要传入世界数据 JSON", { code: "EMPTY_BODY" });
  }
  const text = Buffer.concat(chunks).toString("utf8").replace(/^\uFEFF/, "");
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new HttpError(400, `请求体不是有效的 JSON：${(error as Error).message}`, { code: "INVALID_JSON" });
  }
}

/**
 * Create an atlas HTTP server. Call `start()` to load the index, seed samples
 * into an empty library and begin listening. Tests may pass a temporary
 * dataDir / iconsDir and port 0.
 */
export function createAtlasServer(options: AtlasServerOptions = {}): AtlasServer {
  const rootDir = path.resolve(options.rootDir ?? ROOT_DIR);
  const dataDir = path.resolve(options.dataDir ?? path.join(rootDir, "data"));
  const staticDir = path.resolve(options.staticDir ?? path.join(rootDir, "static"));
  const samplesDir = path.resolve(options.samplesDir ?? path.join(rootDir, "sample"));
  const iconsDir = path.resolve(options.iconsDir ?? path.join(staticDir, "icons"));
  const imagesDir = path.join(dataDir, "images");
  const layersDir = path.join(dataDir, "layers");
  const historyDir = path.join(dataDir, "history");
  const settingsPath = path.join(dataDir, "settings.json");
  const indexPath = path.join(dataDir, "maps.json");
  const host = options.host ?? process.env.HOST ?? "127.0.0.1";
  const requestedPort = options.port ?? Number.parseInt(process.env.PORT ?? "8765", 10);
  const port = Number.isFinite(requestedPort) ? requestedPort : 8765;
  const quiet = options.quiet ?? false;
  // Electron GUI 打包后 stdout/stderr 可能没有有效管道；console 写入失败不能拖垮主进程（EPIPE）。
  const safeConsole = (method: "log" | "warn" | "error", ...args: unknown[]): void => {
    try {
      console[method](...args);
    } catch {
      /* ignore broken console pipe in desktop builds */
    }
  };
  const log = (...args: unknown[]): void => {
    if (!quiet) safeConsole("log", "[atlas]", ...args);
  };
  const warn = (...args: unknown[]): void => {
    if (!quiet) safeConsole("warn", "[atlas]", ...args);
  };
  const liveEnabled = options.liveCapture?.enabled !== false;
  const envTimeout = Number.parseInt(process.env.LIVE_CAPTURE_TIMEOUT_MS ?? "", 10);
  const liveConfig = {
    adbPath: options.liveCapture?.adbPath ?? process.env.ADB_PATH ?? "D:\\leidian\\LDPlayer14\\adb.exe",
    adbDevice: options.liveCapture?.adbDevice ?? process.env.ADB_DEVICE ?? "emulator-5554",
    packageName: options.liveCapture?.packageName ?? process.env.GAME_PACKAGE ?? "com.tencent.dontstarve",
    timeoutMs:
      options.liveCapture?.timeoutMs ?? (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : 420_000),
    electronRuntime: options.liveCapture?.electronRuntime === true,
    workspaceDir: path.resolve(options.liveCapture?.workspaceDir ?? rootDir),
  };

  // ── 本地 API 的同源 / CSRF 防护 ───────────────────────────────────────────
  // 默认只监听回环地址；即便监听 LAN，也要求浏览器请求必须是同源。
  const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "::ffff:127.0.0.1"]);
  const boundHostname = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const boundToLoopback = LOOPBACK_HOSTNAMES.has(boundHostname);

  /**
   * 拒绝跨站请求与 DNS rebinding：
   * - 绑定在回环地址时，Host 必须是本机地址；
   * - 带 Origin 的请求，Origin 必须与 Host 完全同源；
   * - Sec-Fetch-Site 只允许 same-origin / none（浏览器直接导航）。
   */
  function assertTrustedRequest(req: IncomingMessage): void {
    const hostHeader = (req.headers.host ?? "").trim();
    if (!hostHeader) throw new HttpError(403, "缺少 Host 请求头", { code: "FORBIDDEN_HOST" });
    let hostUrl: URL;
    try {
      hostUrl = new URL(`http://${hostHeader}`);
    } catch {
      throw new HttpError(403, "无效的 Host 请求头", { code: "FORBIDDEN_HOST" });
    }
    const requestHostname = hostUrl.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (boundToLoopback && !LOOPBACK_HOSTNAMES.has(requestHostname)) {
      throw new HttpError(403, "仅允许通过本机地址访问 API", { code: "FORBIDDEN_HOST" });
    }
    const origin = req.headers.origin;
    if (origin !== undefined) {
      let originUrl: URL;
      try {
        originUrl = new URL(origin);
      } catch {
        throw new HttpError(403, "无效的 Origin 请求头", { code: "FORBIDDEN_ORIGIN" });
      }
      if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") {
        throw new HttpError(403, "不允许的 Origin", { code: "FORBIDDEN_ORIGIN" });
      }
      if (originUrl.host.toLowerCase() !== hostUrl.host.toLowerCase()) {
        throw new HttpError(403, "跨站请求被拒绝", { code: "FORBIDDEN_ORIGIN" });
      }
    }
    const fetchSite = req.headers["sec-fetch-site"];
    if (typeof fetchSite === "string" && fetchSite !== "same-origin" && fetchSite !== "none") {
      throw new HttpError(403, "跨站请求被拒绝", { code: "FORBIDDEN_ORIGIN" });
    }
  }

  // ── P0：连接设置、ADB 自动发现与体检 ─────────────────────────────────────
  interface StoredLiveSettings {
    adbPath?: string;
    adbDevice?: string;
  }
  let storedSettings: { live?: StoredLiveSettings } = {};
  let autoDetectedAdb = "";

  function adbCandidates(): string[] {
    const envAdb = (process.env.ADB_PATH ?? "").trim();
    const localAppData = process.env.LOCALAPPDATA ?? "";
    const list = [
      envAdb,
      "D:\\leidian\\LDPlayer14\\adb.exe",
      "D:\\leidian\\LDPlayer9\\adb.exe",
      "C:\\LDPlayer\\LDPlayer14\\adb.exe",
      "C:\\LDPlayer\\LDPlayer9\\adb.exe",
      "C:\\Program Files\\LDPlayer\\LDPlayer14\\adb.exe",
      "C:\\Program Files\\LDPlayer\\LDPlayer9\\adb.exe",
      localAppData ? path.join(localAppData, "leidian", "LDPlayer14", "adb.exe") : "",
      localAppData ? path.join(localAppData, "leidian", "LDPlayer9", "adb.exe") : "",
      "C:\\Program Files\\Nox\\bin\\adb.exe",
      "C:\\Program Files (x86)\\Nox\\bin\\adb.exe",
    ];
    return [...new Set(list.filter((item) => item.length > 0))];
  }

  function detectAdbPath(): string {
    for (const candidate of adbCandidates()) {
      if (existsSync(candidate)) return candidate;
    }
    return "";
  }

  async function loadStoredSettings(): Promise<void> {
    storedSettings = {};
    try {
      const raw = JSON.parse((await readFile(settingsPath, "utf8")).replace(/^\uFEFF/, "")) as unknown;
      if (isPlainObject(raw) && isPlainObject(raw.live)) {
        const saved = raw.live;
        storedSettings.live = {
          ...(typeof saved.adbPath === "string" && saved.adbPath.trim() ? { adbPath: saved.adbPath.trim() } : {}),
          ...(typeof saved.adbDevice === "string" && saved.adbDevice.trim() ? { adbDevice: saved.adbDevice.trim() } : {}),
        };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") warn(`读取连接设置失败，使用默认配置：${(error as Error).message}`);
    }
    const saved = storedSettings.live ?? {};
    autoDetectedAdb = "";
    if (saved.adbPath) {
      liveConfig.adbPath = saved.adbPath;
    } else if (!existsSync(liveConfig.adbPath)) {
      const found = detectAdbPath();
      if (found) {
        liveConfig.adbPath = found;
        autoDetectedAdb = found;
      }
    }
    if (saved.adbDevice) liveConfig.adbDevice = saved.adbDevice;
  }

  async function persistLiveSettings(next: StoredLiveSettings): Promise<void> {
    storedSettings = { ...storedSettings, live: { ...next } };
    await atomicWriteFile(settingsPath, `${JSON.stringify(storedSettings, null, 2)}\n`);
    if (next.adbPath) liveConfig.adbPath = next.adbPath;
    if (next.adbDevice) liveConfig.adbDevice = next.adbDevice;
    autoDetectedAdb = "";
  }

  interface AdbRunResult {
    code: number | null;
    stdout: string;
    stderr: string;
    timedOut: boolean;
  }

  /** 运行一次 adb（只读命令），带超时；用于连接体检。 */
  function runAdbCommand(adbPath: string, args: string[], timeoutMs = 10_000): Promise<AdbRunResult> {
    return new Promise((resolve) => {
      let stdout = "";
      let stderr = "";
      let done = false;
      let timedOut = false;
      let child: ChildProcess;
      try {
        child = spawn(adbPath, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      } catch (error) {
        resolve({ code: null, stdout: "", stderr: (error as Error).message, timedOut: false });
        return;
      }
      const finish = (code: number | null): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ code, stdout, stderr, timedOut });
      };
      const timer = setTimeout(() => {
        timedOut = true;
        try { child.kill(); } catch { /* ignore */ }
        finish(null);
      }, timeoutMs);
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => { stdout += chunk; if (stdout.length > 200_000) stdout = stdout.slice(-100_000); });
      child.stderr?.on("data", (chunk: string) => { stderr += chunk; if (stderr.length > 200_000) stderr = stderr.slice(-100_000); });
      child.on("error", (error) => { stderr += error.message; finish(null); });
      child.on("close", (code) => finish(code));
    });
  }

  interface PreflightStep {
    id: string;
    label: string;
    status: "ok" | "warn" | "fail";
    detail: string;
    hint?: string;
  }

  /** 连接体检：ADB 文件 → adb 可用 → 设备 → 游戏进程 → ROOT → 最近采集。不修改游戏。 */
  async function preflightLive(input: { adbPath?: string; adbDevice?: string } = {}) {
    const requestedAdb = (input.adbPath ?? "").trim();
    let adbPath = requestedAdb || liveConfig.adbPath;
    let autoDetected = false;
    if (!existsSync(adbPath)) {
      const found = detectAdbPath();
      if (found && !requestedAdb) {
        adbPath = found;
        autoDetected = true;
      }
    }
    const device = (input.adbDevice ?? "").trim() || liveConfig.adbDevice;
    const steps: PreflightStep[] = [];
    const add = (step: PreflightStep): void => { steps.push(step); };
    const config = { adbPath, adbDevice: device, packageName: liveConfig.packageName, autoDetected: autoDetected || adbPath === autoDetectedAdb };

    add({
      id: "adb-path",
      label: "ADB 文件",
      status: existsSync(adbPath) ? "ok" : "fail",
      detail: existsSync(adbPath) ? adbPath : `找不到：${adbPath}`,
      ...(existsSync(adbPath)
        ? {}
        : {
            hint: `请确认已安装雷电模拟器，或在「连接设置」填写 adb.exe 的正确路径。常见位置：${adbCandidates().slice(1, 4).join("、")}。`,
          }),
    });
    if (!existsSync(adbPath)) {
      return { ok: false, checked_at: new Date().toISOString(), config, candidates: adbCandidates(), steps };
    }

    const version = await runAdbCommand(adbPath, ["version"], 8000);
    add({
      id: "adb-run",
      label: "ADB 可执行",
      status: version.code === 0 ? "ok" : "fail",
      detail: version.code === 0
        ? (version.stdout.split(/\r?\n/).find((line) => line.trim()) ?? "adb 可用").trim()
        : (version.timedOut ? "adb version 超时" : (version.stderr || version.stdout || "无法执行 adb").trim().slice(0, 200)),
      ...(version.code === 0 ? {} : { hint: "adb 文件损坏或被安全软件拦截；可重新安装雷电模拟器，或换一个 adb.exe。" }),
    });
    if (version.code !== 0) {
      return { ok: false, checked_at: new Date().toISOString(), config, candidates: adbCandidates(), steps };
    }

    const devices = await runAdbCommand(adbPath, ["devices"], 8000);
    const deviceLines = devices.stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("List of devices") && !line.startsWith("*"));
    const foundLine = deviceLines.find((line) => line.split(/\s+/)[0] === device);
    add({
      id: "adb-device",
      label: "模拟器设备",
      status: foundLine && foundLine.split(/\s+/)[1] === "device" ? "ok" : "fail",
      detail: foundLine ?? (deviceLines.length > 0 ? `当前在线设备：${deviceLines.map((line) => line.split(/\s+/)[0]).join("、")}` : "没有检测到在线 ADB 设备"),
      ...(foundLine && foundLine.split(/\s+/)[1] === "device"
        ? {}
        : { hint: "先启动雷电模拟器并等它完全开机；若设备名不是默认的 emulator-5554，请把上面的「设备」改为当前在线设备名。" }),
    });
    if (!foundLine || foundLine.split(/\s+/)[1] !== "device") {
      return { ok: false, checked_at: new Date().toISOString(), config, candidates: adbCandidates(), steps };
    }

    const state = await runAdbCommand(adbPath, ["-s", device, "get-state"], 8000);
    if (state.stdout.trim() !== "device") {
      add({
        id: "adb-state",
        label: "设备响应",
        status: "fail",
        detail: (state.stderr || state.stdout || "设备无响应").trim().slice(0, 200),
        hint: "模拟器可能卡死或正在重启；重启模拟器后再试。",
      });
      return { ok: false, checked_at: new Date().toISOString(), config, candidates: adbCandidates(), steps };
    }
    add({ id: "adb-state", label: "设备响应", status: "ok", detail: "device" });

    const pidResult = await runAdbCommand(adbPath, ["-s", device, "shell", `pidof ${liveConfig.packageName}`], 8000);
    const pidMatches = pidResult.stdout.match(/\b\d+\b/g) ?? [];
    add({
      id: "game-pid",
      label: "游戏进程",
      status: pidMatches.length > 0 ? "ok" : "fail",
      detail: pidMatches.length > 0 ? `PID ${pidMatches.join(" / ")}` : "未找到《饥困荒野》进程",
      ...(pidMatches.length > 0 ? {} : { hint: "先打开游戏并进入世界（停留在地表或地下，不要停在启动器/大厅/加载页）。" }),
    });
    if (pidMatches.length === 0) {
      return { ok: false, checked_at: new Date().toISOString(), config, candidates: adbCandidates(), steps };
    }

    const rootResult = await runAdbCommand(adbPath, ["-s", device, "shell", "su -c 'id'"], 8000);
    const rootOk = /\buid=0\b/.test(rootResult.stdout);
    add({
      id: "root",
      label: "ROOT 权限",
      status: rootOk ? "ok" : "fail",
      detail: rootOk ? "uid=0（可只读访问游戏内存）" : (rootResult.stderr || rootResult.stdout || "su 不可用").trim().slice(0, 160),
      ...(rootOk ? {} : { hint: "在雷电模拟器「设置 → 其他设置」开启 ROOT，然后重启模拟器；猎豹/部分版本需在开发者选项里授权。" }),
    });
    if (!rootOk) {
      return { ok: false, checked_at: new Date().toISOString(), config, candidates: adbCandidates(), steps };
    }

    // 最近一次采集记录（只读本地文件，用于给“上次成功”时间）。
    let latest: { file: string; capturedAt: string; fast: boolean } | null = null;
    for (const dir of ["live_current", "live_underground"]) {
      try {
        const cap = JSON.parse(await readFile(path.join(liveConfig.workspaceDir, "captures", dir, "capture.json"), "utf8")) as unknown;
        if (isPlainObject(cap) && typeof cap.captured_at === "string") {
          if (!latest || cap.captured_at > latest.capturedAt) latest = { file: dir, capturedAt: cap.captured_at, fast: cap.fast_path === true };
        }
      } catch { /* none */ }
    }
    add({
      id: "recent-capture",
      label: "最近采集",
      status: latest ? "ok" : "warn",
      detail: latest
        ? (() => {
            const d = new Date(latest.capturedAt);
            const p2 = (n: number): string => String(n).padStart(2, "0");
            const when = Number.isFinite(d.getTime())
              ? `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`
              : latest.capturedAt.slice(0, 16).replace("T", " ");
            return `${latest.file === "live_underground" ? "地下" : "地表"} · ${when}（本机时间）· ${latest.fast ? "热区快刷新" : "全量"}`;
          })()
        : "本机还没有实机采集记录（首次查询会做一次全量采集，约 30 秒）",
      ...(latest ? {} : { hint: "首次查询会全量扫描游戏内存，需保持游戏前台并预留约 30–60 秒。" }),
    });
    return { ok: true, checked_at: new Date().toISOString(), config, candidates: adbCandidates(), steps };
  }

  // ── P0：快照历史与回滚 ───────────────────────────────────────────────────
  interface HistoryMeta {
    snapshot_id: string;
    map_id: number;
    archived_at: string;
    reason: string;
    record: MapRecord;
    focus_points: number;
    focus_categories: number;
  }

  async function archiveMapSnapshot(record: MapRecord, reason: string): Promise<HistoryMeta | null> {
    try {
      const mapHistoryDir = path.join(historyDir, String(record.id));
      await mkdir(mapHistoryDir, { recursive: true });
      const now = new Date();
      const stamp = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, "0")}${String(now.getUTCDate()).padStart(2, "0")}-${String(now.getUTCHours()).padStart(2, "0")}${String(now.getUTCMinutes()).padStart(2, "0")}${String(now.getUTCSeconds()).padStart(2, "0")}-${String(now.getUTCMilliseconds()).padStart(3, "0")}`;
      let snapshotId = stamp;
      let suffix = 1;
      while (existsSync(path.join(mapHistoryDir, snapshotId))) snapshotId = `${stamp}-${suffix++}`;
      const dir = path.join(mapHistoryDir, snapshotId);
      await mkdir(dir, { recursive: true });
      const srcImages = path.join(imagesDir, String(record.id));
      if (existsSync(srcImages)) await cp(srcImages, path.join(dir, "images"), { recursive: true });
      let layerRaw: unknown = null;
      let focusPoints = 0;
      let focusCategories = 0;
      try {
        layerRaw = JSON.parse(await readFile(path.join(layersDir, `${record.id}.json`), "utf8")) as unknown;
        if (isPlainObject(layerRaw) && isPlainObject(layerRaw.focus)) {
          focusPoints = Array.isArray(layerRaw.focus.points) ? layerRaw.focus.points.length : 0;
          focusCategories = Array.isArray(layerRaw.focus.categories) ? layerRaw.focus.categories.length : 0;
        }
      } catch { layerRaw = null; }
      if (layerRaw !== null) await writeFile(path.join(dir, "layer.json"), JSON.stringify(layerRaw));
      const meta: HistoryMeta = {
        snapshot_id: snapshotId,
        map_id: record.id,
        archived_at: now.toISOString(),
        reason,
        record,
        focus_points: focusPoints,
        focus_categories: focusCategories,
      };
      await writeFile(path.join(dir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
      // 每个图幅保留最近 5 份历史（不含当前）。
      const entries = (await readdir(mapHistoryDir, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort().reverse();
      for (const old of entries.slice(5)) {
        await rm(path.join(mapHistoryDir, old), { recursive: true, force: true }).catch(() => undefined);
      }
      return meta;
    } catch (error) {
      warn(`保存 #${record.id} 快照历史失败（不影响本次更新）：${(error as Error).message}`);
      return null;
    }
  }

  async function listMapHistory(id: number): Promise<Array<Omit<HistoryMeta, "record"> & { updated_at: string; version: string; entity_count: number; name: string; has_images: boolean }>> {
    const mapHistoryDir = path.join(historyDir, String(id));
    let names: string[] = [];
    try {
      names = (await readdir(mapHistoryDir, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort().reverse();
    } catch { return []; }
    const out: Array<Omit<HistoryMeta, "record"> & { updated_at: string; version: string; entity_count: number; name: string; has_images: boolean }> = [];
    for (const name of names) {
      try {
        const meta = JSON.parse(await readFile(path.join(mapHistoryDir, name, "meta.json"), "utf8")) as HistoryMeta;
        if (!isPlainObject(meta) || !isPlainObject(meta.record)) continue;
        out.push({
          snapshot_id: meta.snapshot_id,
          map_id: meta.map_id,
          archived_at: meta.archived_at,
          reason: meta.reason,
          focus_points: meta.focus_points,
          focus_categories: meta.focus_categories,
          updated_at: meta.record.updated_at,
          version: meta.record.version,
          entity_count: meta.record.entity_count,
          name: meta.record.name,
          has_images: existsSync(path.join(mapHistoryDir, name, "images")),
        });
      } catch { /* skip broken entry */ }
    }
    return out;
  }

  async function rollbackMapInternal(id: number, snapshotId: string): Promise<{ record: MapRecord; restored_from: string }> {
    return serialize(async () => {
      const existing = records.find((item) => item.id === id);
      if (!existing) throw new HttpError(404, `地图 #${id} 不存在`, { code: "MAP_NOT_FOUND" });
      if (!/^[A-Za-z0-9_-]+$/.test(snapshotId)) throw new HttpError(400, "无效的快照编号", { code: "INVALID_SNAPSHOT" });
      const dir = path.join(historyDir, String(id), snapshotId);
      const metaPath = path.join(dir, "meta.json");
      const layerPath = path.join(dir, "layer.json");
      if (!existsSync(metaPath)) throw new HttpError(404, "快照不存在或已过期", { code: "SNAPSHOT_NOT_FOUND" });
      const meta = JSON.parse(await readFile(metaPath, "utf8")) as HistoryMeta;
      if (!isPlainObject(meta) || !isPlainObject(meta.record) || meta.map_id !== id) throw new HttpError(400, "快照数据损坏", { code: "INVALID_SNAPSHOT" });
      const snapImages = path.join(dir, "images");
      if (!existsSync(snapImages) || !existsSync(layerPath)) throw new HttpError(409, "该快照缺少图片或图层，无法回滚", { code: "SNAPSHOT_INCOMPLETE" });

      // 回滚本身也可撤销：先把当前状态归档为一份历史。
      await archiveMapSnapshot(existing, "before-rollback");
      const targetImages = path.join(imagesDir, String(id));
      const backupImages = path.join(imagesDir, `.rollback-${id}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
      let backedUp = false;
      try {
        await mkdir(imagesDir, { recursive: true });
        if (existsSync(targetImages)) {
          await rename(targetImages, backupImages);
          backedUp = true;
        }
        await cp(snapImages, targetImages, { recursive: true });
        const layerRaw = await readFile(layerPath, "utf8");
        await atomicWriteFile(path.join(layersDir, `${id}.json`), layerRaw);
        const restored: MapRecord = {
          ...existing,
          ...meta.record,
          id,
          created_at: existing.created_at,
          images: existing.images,
        };
        const nextRecords = records.map((item) => (item.id === id ? restored : item));
        await persistIndex(nextRecords);
        records = nextRecords;
        if (backedUp) await rm(backupImages, { recursive: true, force: true }).catch(() => undefined);
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        return { record: restored, restored_from: snapshotId };
      } catch (error) {
        if (backedUp) {
          try {
            if (existsSync(targetImages)) await rm(targetImages, { recursive: true, force: true });
            await rename(backupImages, targetImages);
          } catch { /* best effort */ }
        }
        throw error;
      }
    });
  }

  let records: MapRecord[] = [];
  let started = false;
  let mutationTail: Promise<void> = Promise.resolve();
  const liveJobs = new Map<string, LiveCaptureJob>();
  let activeLiveJobId: string | null = null;

  function serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = mutationTail.then(task, task);
    mutationTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function persistIndex(nextRecords: MapRecord[]): Promise<void> {
    await atomicWriteFile(indexPath, `${JSON.stringify(nextRecords, null, 2)}\n`);
  }

  async function loadIndex(): Promise<MapRecord[]> {
    let text: string;
    try {
      text = await readFile(indexPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch (error) {
      throw new Error(`无法解析 ${indexPath}：${(error as Error).message}。请修复或备份该文件后重试。`);
    }
    if (!Array.isArray(parsed)) {
      throw new Error(`${indexPath} 必须是 MapRecord 数组；当前内容不是数组。`);
    }
    return parsed as MapRecord[];
  }

  function identityKey(roomId: string, roomid: string | null, roomtype: string): string {
    return roomid && roomid.trim().length > 0 ? `roomid:${roomid}` : `room:${roomId}|${roomtype}`;
  }

  interface ImportOutcome {
    record: MapRecord;
    updated: boolean;
  }

  async function importMapInternal(input: unknown): Promise<ImportOutcome> {
    // Fail fast before waiting in the mutation queue; renderWorld validates again.
    const normalized = normalizeWorldInput(input);
    const layerExtras = validateLayerExtras(input);
    // 地形内容指纹：只有服务端当前图幅图片确实由同一份地形生成时，才允许轻量复用旧 PNG。
    // 只看采集端的 tiles_unchanged 不够：CLI/另一次采集可能已先更新 captures/ 里的 tiles，
    // 此时暖路径会报 tiles_unchanged=true，但 service 里仍是旧地图的图片 → 图层/图标与底图错位。
    const terrainSha1 = createHash("sha1").update(JSON.stringify(normalized.rows)).digest("hex");

    return serialize(async () => {
      const key = identityKey(normalized.room_id, normalized.roomid, normalized.roomtype);
      const existingIndex = records.findIndex((item) =>
        identityKey(item.room_id, item.roomid ?? null, item.roomtype) === key,
      );
      const existing = existingIndex >= 0 ? records[existingIndex] : undefined;
      const id = existing?.id ?? records.reduce((max, item) => Math.max(max, item.id), 0) + 1;
      const now = new Date().toISOString();
      const importedAt = existing?.created_at ?? now;
      const updatedAt = now;
      // 更新前先归档旧状态；失败不阻断本次导入（回滚/历史是 P0 的加分能力）。
      if (existing) await archiveMapSnapshot(existing, "before-update");
      const inputTheme =
        isPlainObject(input) &&
        (input.theme === "cave" || (isPlainObject(input.source) && input.source.theme === "cave"))
          ? "cave"
          : "surface";

      // 热区快刷新：同一世界内存里地形未变化时，不必再跑 sharp 重绘 4 张 PNG；
      // 只更新图层/重点层/记录并复用旧图片与 version（图片 URL 保持稳定）。
      const reuseImages =
        existing !== undefined &&
        existing.images !== undefined &&
        (existing.metadata as unknown as Record<string, unknown> | undefined)?.terrain_sha1 === terrainSha1 &&
        isPlainObject(input) &&
        isPlainObject(input.source) &&
        isPlainObject(input.source.capture) &&
        input.source.capture.tiles_unchanged === true;
      if (reuseImages && existing) {
        const snapshot = buildWorldSnapshot(input, {
          mapId: id,
          iconsDir,
          importedAt,
          updatedAt,
          now,
        });
        if (layerExtras.focus) snapshot.layer.focus = layerExtras.focus;
        if (layerExtras.creatures) snapshot.layer.creatures = layerExtras.creatures;
        const lightRecord: MapRecord = {
          id,
          ...snapshot.record,
          ...(snapshot.layer.focus ? { overlay: "overworld-focus" as const } : {}),
          ...(inputTheme === "cave" ? { theme: "cave" as const } : {}),
          created_at: importedAt,
          updated_at: updatedAt,
          version: existing.version,
          images: existing.images,
        };
        (lightRecord.metadata as unknown as Record<string, unknown>).terrain_sha1 = terrainSha1;
        const lightRecords = records.map((item, index) => (index === existingIndex ? lightRecord : item));
        const lightLayerPath = path.join(layersDir, `${id}.json`);
        let oldLayer: Buffer | null = null;
        try {
          await mkdir(layersDir, { recursive: true });
          oldLayer = await readFile(lightLayerPath).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return null;
            throw error;
          });
          await atomicWriteFile(lightLayerPath, JSON.stringify(snapshot.layer));
          await persistIndex(lightRecords);
          records = lightRecords;
        } catch (error) {
          if (oldLayer !== null) await atomicWriteFile(lightLayerPath, oldLayer).catch(() => undefined);
          throw error;
        }
        return { record: lightRecord, updated: true };
      }

      const result = await renderWorld(input, {
        mapId: id,
        iconsDir,
        importedAt,
        updatedAt,
        now,
        theme: inputTheme,
      });
      // 实机地上重点层（只保留 BOSS/猪王/月岛/企鹅岛/变异生物）随 live bundle
      // 的可选 focus 字段一起持久化到图层；演示图与旧导入包没有该字段，行为不变。
      if (layerExtras.focus) result.layer.focus = layerExtras.focus;
      if (layerExtras.creatures) result.layer.creatures = layerExtras.creatures;
      const version = createHash("sha1")
        .update(result.buffers.clean)
        .update(result.buffers.annotated)
        .digest("hex")
        .slice(0, 12);
      const record: MapRecord = {
        id,
        ...result.record,
        ...(result.layer.focus ? { overlay: "overworld-focus" as const } : {}),
        ...(inputTheme === "cave" ? { theme: "cave" as const } : {}),
        created_at: importedAt,
        updated_at: updatedAt,
        version,
        images: imageUrls(id),
      };
      (record.metadata as unknown as Record<string, unknown>).terrain_sha1 = terrainSha1;
      const nextRecords = existing
        ? records.map((item, index) => (index === existingIndex ? record : item))
        : [...records, record];

      const targetImages = path.join(imagesDir, String(id));
      const backupImages = path.join(imagesDir, `.old-${id}-${now.replace(/[:.]/g, "-")}-${Math.random().toString(36).slice(2, 7)}`);
      const layerPath = path.join(layersDir, `${id}.json`);
      let hadBackup = false;
      let installedImages = false;
      let oldLayer: Buffer | null = null;
      let tmpDir: string | null = null;
      try {
        await mkdir(imagesDir, { recursive: true });
        await mkdir(layersDir, { recursive: true });
        oldLayer = await readFile(layerPath).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (await pathExists(targetImages)) {
          await rename(targetImages, backupImages);
          hadBackup = true;
        }
        tmpDir = await mkdtemp(path.join(imagesDir, `.tmp-${id}-`));
        for (const kind of IMAGE_KINDS) {
          await writeFile(path.join(tmpDir, `${kind}.png`), result.buffers[kind]);
        }
        await rename(tmpDir, targetImages);
        installedImages = true;
        tmpDir = null;
        await atomicWriteFile(layerPath, JSON.stringify(result.layer));
        await persistIndex(nextRecords);
        records = nextRecords;
      } catch (error) {
        // Roll back images and the layer if indexing failed, so the old map
        // stays browsable whenever possible.
        if (installedImages) {
          await rm(targetImages, { recursive: true, force: true }).catch(() => undefined);
          installedImages = false;
        }
        if (hadBackup) {
          await rename(backupImages, targetImages).catch(() => undefined);
          hadBackup = false;
        }
        if (tmpDir) await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
        if (oldLayer !== null) {
          await atomicWriteFile(layerPath, oldLayer).catch(() => undefined);
        }
        throw error;
      }
      if (hadBackup) {
        await rm(backupImages, { recursive: true, force: true }).catch((error) => {
          warn(`旧图片备份清理失败 ${backupImages}: ${(error as Error).message}`);
        });
      }
      return { record, updated: Boolean(existing) };
    });
  }

  function importResponse(outcome: ImportOutcome): Record<string, unknown> {
    const record = outcome.record;
    return {
      map: record,
      stats: record.metadata.stats,
      width: record.width,
      height: record.height,
      boss_count: record.boss_count,
      initial_portal: record.initial_portal,
      updated: outcome.updated,
    };
  }

  // ── 实机一键查询（「查询当前地图」）：采集子进程 → 自动导入 ───────────────

  function liveJobSnapshot(job: LiveCaptureJob): LiveCaptureJobSnapshot {
    return {
      id: job.id,
      job_id: job.id,
      status: job.status,
      stage: job.stage,
      message: job.message,
      percent: job.percent,
      started_at: job.started_at,
      finished_at: job.finished_at,
      map_id: job.map_id,
      result: job.result ? { ...job.result } : null,
      error: job.error ? { ...job.error } : null,
    };
  }

  function pruneLiveJobs(): void {
    const cutoff = Date.now() - 30 * 60 * 1000;
    for (const [id, job] of liveJobs) {
      if (job.status !== "running" && job.finishedMs !== null && job.finishedMs < cutoff) liveJobs.delete(id);
    }
  }

  function liveErrorHints(code?: string): string[] {
    switch (code) {
      case "NO_GAME":
        return [
          "先启动《饥困荒野》并进入沙盒世界，再点「查询当前地图」。",
          "可点「连接设置与体检」检查模拟器与游戏进程。",
        ];
      case "NO_ROOT":
        return [
          "打开雷电模拟器「设置 → 其他设置」，开启 ROOT 后重启模拟器。",
          "重启后再打开「连接设置与体检」确认 ROOT 一项通过。",
        ];
      case "NO_DEVICE":
        return [
          "启动雷电模拟器并等它完全开机；再用「连接设置与体检」确认设备名（默认 emulator-5554）。",
          "如果模拟器是多开或改了设备名，把「连接设置」里的设备名改成 adb devices 列出的名字。",
        ];
      case "ADB_NOT_FOUND":
        return [
          "打开「连接设置与体检」，确认 ADB 文件一栏填的是真实存在的 adb.exe 路径。",
          "可在模拟器安装目录搜索 adb.exe（常见于 LDPlayer14 目录）。",
        ];
      case "NO_WORLD_DATA":
        return [
          "确认游戏已进入世界并保持前台（不是大厅 / 加载页 / 冒险指南）。",
          "刚切换地表/地下或地图刚加载时，停留几秒后再查一次。",
          "先打开「连接设置与体检」确认 ADB / 设备 / 游戏进程 / ROOT 全绿；仍失败可点「复制诊断」反馈。",
        ];
      case "NO_TILES":
        return ["打开大地图或世界界面停留几秒，等地形加载完成后再查一次。"];
      case "DUMP_FAILED":
      case "NO_MEMORY_REGIONS":
        return [
          "确认游戏未退出、模拟器未重启，然后重新查询。",
          "可打开「连接设置与体检」检查 ADB、设备和 ROOT。",
        ];
      case "TIMEOUT":
        return ["保持游戏在前台，并避免同时操作模拟器；然后重新查询。"];
      case "IMPORT_FAILED":
        return ["采集成功但写入图库失败；检查磁盘空间后重试，或先导出备份 data/ 目录。"];
      default:
        return ["可打开「连接设置与体检」检查 ADB / 设备 / 游戏进程 / ROOT；仍失败请复制诊断信息反馈。"];
    }
  }

  function failLiveJob(job: LiveCaptureJob, code: string, message: string, details: string[] = []): void {
    if (job.status !== "running") return;
    job.status = "failed";
    job.stage = "error";
    job.message = message;
    job.error = { code, message, ...(details.length > 0 ? { details } : {}), hint: liveErrorHints(code) };
    job.finished_at = new Date().toISOString();
    job.finishedMs = Date.now();
    if (activeLiveJobId === job.id) activeLiveJobId = null;
    const child = job.child;
    if (child && !child.killed) {
      try { child.kill(); } catch { /* ignore */ }
    }
  }

  function startLiveCaptureJob(target?: "surface" | "underground"): { job: LiveCaptureJob; reused: boolean } {
    pruneLiveJobs();
    if (activeLiveJobId) {
      const existing = liveJobs.get(activeLiveJobId);
      if (existing && existing.status === "running") return { job: existing, reused: true };
    }
    if (!liveEnabled) {
      throw new HttpError(503, "实机查询功能在此服务实例中已停用。", { code: "LIVE_CAPTURE_DISABLED" });
    }
    const id = randomUUID();
    const startedMs = Date.now();
    const job: LiveCaptureJob = {
      id,
      job_id: id,
      status: "running",
      stage: "starting",
      message: "正在启动实机查询…",
      percent: 1,
      started_at: new Date(startedMs).toISOString(),
      finished_at: null,
      map_id: null,
      result: null,
      error: null,
      startedMs,
      finishedMs: null,
      child: null,
    };
    liveJobs.set(id, job);
    activeLiveJobId = id;
    log(`实机查询开始：${id}`);

    let child: ChildProcess;
    try {
      child = spawn(
        process.execPath,
        [
          "--disable-warning=ExperimentalWarning",
          path.join(rootDir, "collector", "live_capture.ts"),
          "--json",
          "--raw-dir", path.join(liveConfig.workspaceDir, "captures", "live_current"),
          "--out", path.join(liveConfig.workspaceDir, "build", "live_current.json"),
          "--catalog", path.join(rootDir, "collector", "live_catalog.json"),
          "--room-id", "live-sandbox-20261220",
          "--roomid", "live-sandbox-20261220-2000",
          "--roomtype", "World_Personal",
          ...(target ? ["--target", target] : []),
        ],
        {
          cwd: rootDir,
          env: {
            ...process.env,
            ...(liveConfig.electronRuntime ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
            ADB_PATH: liveConfig.adbPath,
            ADB_DEVICE: liveConfig.adbDevice,
            GAME_PACKAGE: liveConfig.packageName,
          },
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
    } catch (error) {
      failLiveJob(job, "SPAWN_FAILED", `无法启动采集进程：${(error as Error).message}`);
      return { job, reused: false };
    }
    job.child = child;

    let stdoutBuffer = "";
    let stderrTail = "";
    let captureResult: Record<string, unknown> | null = null;
    let childError: { code?: string; message: string; details: string[] } | null = null;
    let sawClose = false;

    const handleLine = (rawLine: string): void => {
      const line = rawLine.trim();
      if (!line) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line) as unknown;
      } catch {
        stderrTail = `${stderrTail}\n${line}`.slice(-6000);
        return;
      }
      if (!isPlainObject(parsed)) return;
      if (parsed.type === "progress") {
        if (job.status !== "running") return;
        if (typeof parsed.stage === "string") job.stage = parsed.stage;
        if (typeof parsed.message === "string" && parsed.message.trim()) job.message = parsed.message;
        if (typeof parsed.percent === "number" && Number.isFinite(parsed.percent)) {
          job.percent = Math.max(job.percent, Math.min(99, Math.round(parsed.percent)));
        }
        return;
      }
      if (parsed.type === "result") {
        captureResult = parsed;
        job.stage = "import";
        job.message = "当前世界已提取，正在生成图幅…";
        job.percent = 96;
        return;
      }
      if (parsed.type === "error") {
        childError = {
          code: typeof parsed.code === "string" ? parsed.code : undefined,
          message: typeof parsed.message === "string" && parsed.message.trim() ? parsed.message : "采集失败",
          details: Array.isArray(parsed.details)
            ? parsed.details.filter((item): item is string => typeof item === "string")
            : [],
        };
      }
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdoutBuffer += chunk;
      let newline = -1;
      while ((newline = stdoutBuffer.indexOf("\n")) >= 0) {
        const line = stdoutBuffer.slice(0, newline);
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        handleLine(line);
      }
      if (stdoutBuffer.length > 2 * 1024 * 1024) stdoutBuffer = stdoutBuffer.slice(-65536);
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderrTail = `${stderrTail}${chunk}`.slice(-8000);
    });

    const timeout = setTimeout(() => {
      if (job.status !== "running") return;
      failLiveJob(
        job,
        "TIMEOUT",
        `实机查询超时（超过 ${Math.round(liveConfig.timeoutMs / 60000)} 分钟）。请确认游戏已进入世界并保持前台后重试。`,
        stderrTail.trim() ? [stderrTail.trim().slice(-500)] : [],
      );
    }, liveConfig.timeoutMs);

    child.on("error", (error) => {
      clearTimeout(timeout);
      failLiveJob(job, "SPAWN_FAILED", `采集进程启动失败：${error.message}`);
      log(`实机查询失败：${job.id} · ${job.message}`);
    });

    child.on("close", (code) => {
      void (async () => {
        if (sawClose) return;
        sawClose = true;
        clearTimeout(timeout);
        if (stdoutBuffer.trim()) {
          handleLine(stdoutBuffer);
          stdoutBuffer = "";
        }
        if (job.status !== "running") return;
        if (childError) {
          failLiveJob(job, childError.code ?? "CAPTURE_FAILED", childError.message, childError.details);
          log(`实机查询失败：${job.id} · ${job.message}`);
          return;
        }
        if (code !== 0 || !captureResult) {
          if (code !== 0) {
            failLiveJob(
              job,
              "CAPTURE_FAILED",
              `采集进程异常退出（代码 ${code}）。请确认模拟器与游戏保持运行后重试。`,
              stderrTail.trim() ? [stderrTail.trim().slice(-500)] : [],
            );
          } else {
            failLiveJob(job, "CAPTURE_FAILED", "采集进程没有返回世界数据，请稍后重试。");
          }
          log(`实机查询失败：${job.id} · ${job.message}`);
          return;
        }
        // 热地址窗口命中时采集进程可能一次返回地表 + 地下两份结果（results[]）；
        // 旧协议只有顶层 bundle_path，这里统一成列表处理，并优先保留 primary 那份作为结果主体。
        const rawResults = Array.isArray(captureResult.results)
          ? captureResult.results.filter((item): item is Record<string, unknown> => isPlainObject(item))
          : [];
        const resultItems = (rawResults.length > 0 ? rawResults : [captureResult])
          .slice()
          .sort((a, b) => Number(b.primary === true) - Number(a.primary === true));
        const prepared: Array<{ item: Record<string, unknown>; bundlePath: string }> = [];
        for (const item of resultItems) {
          const bundlePath = typeof item.bundle_path === "string" ? path.resolve(item.bundle_path) : "";
          if (!bundlePath || !bundlePath.startsWith(`${rootDir}${path.sep}`)) {
            failLiveJob(job, "CAPTURE_FAILED", "采集进程返回了无效的世界数据路径。");
            return;
          }
          prepared.push({ item, bundlePath });
        }
        if (prepared.length === 0) {
          failLiveJob(job, "CAPTURE_FAILED", "采集进程没有返回可导入的世界数据。");
          return;
        }
        try {
          job.stage = "import";
          job.message = prepared.length > 1 ? "正在刷新地表与地下图幅…" : "正在渲染净图、标注图并写入图志…";
          job.percent = 96;
          const imported: Array<{ item: Record<string, unknown>; outcome: ImportOutcome; bundle: unknown }> = [];
          for (let index = 0; index < prepared.length; index += 1) {
            const entry = prepared[index]!;
            if (prepared.length > 1) {
              const dimension = entry.item.dimension === "underground" || entry.item.underground === true ? "地下" : "地表";
              job.message = `正在写入${dimension}图幅（${index + 1}/${prepared.length}）…`;
            }
            const bundle = JSON.parse(await readFile(entry.bundlePath, "utf8")) as unknown;
            const outcome = await importMapInternal(bundle);
            imported.push({ item: entry.item, outcome, bundle });
            job.percent = Math.min(99, 96 + Math.round(((index + 1) / prepared.length) * 3));
          }
          const primaryEntry = imported.find((entry) => entry.item.primary === true) ?? imported[0]!;
          const primary = primaryEntry.item;
          const primaryBundle = primaryEntry.bundle;
          const outcome = primaryEntry.outcome;
          job.map_id = outcome.record.id;
          job.status = "succeeded";
          job.stage = "done";
          job.message =
            imported.length > 1
              ? `已刷新 ${imported.length} 张图幅`
              : outcome.updated
                ? "当前地图已更新，图幅已重新渲染"
                : "当前地图已收录";
          job.percent = 100;
          job.finished_at = new Date().toISOString();
          job.finishedMs = Date.now();
          const focusRaw = isPlainObject(primaryBundle) && isPlainObject(primaryBundle.focus) ? primaryBundle.focus : null;
          const focusSummary = focusRaw
            ? {
                total_points: Array.isArray(focusRaw.points) ? focusRaw.points.length : 0,
                total_areas: Array.isArray(focusRaw.areas) ? focusRaw.areas.length : 0,
                categories: (Array.isArray(focusRaw.categories) ? focusRaw.categories : [])
                  .filter(isPlainObject)
                  .map((category) => ({
                    key: typeof category.key === "string" ? category.key : "",
                    label: typeof category.label === "string" ? category.label : "",
                    count: typeof category.count === "number" ? category.count : 0,
                    unit: typeof category.unit === "string" ? category.unit : "处",
                  })),
              }
            : null;
          const updatedMaps = imported.map((entry) => {
            const record = entry.outcome.record;
            const item = entry.item;
            return {
              map_id: record.id,
              map_name: record.name,
              dimension: item.dimension === "underground" || item.underground === true ? "underground" : "surface",
              underground: item.underground === true,
              updated: entry.outcome.updated,
              entity_count: record.entity_count,
              fast_path: item.fast_path === true,
              tiles_unchanged: item.tiles_unchanged === true,
            };
          });
          job.result = {
            map_id: outcome.record.id,
            map_name: outcome.record.name,
            updated: outcome.updated,
            width: outcome.record.width,
            height: outcome.record.height,
            entity_count: outcome.record.entity_count,
            boss_count: outcome.record.boss_count,
            initial_portal: outcome.record.initial_portal,
            always_count: outcome.record.always_count,
            raw_prefab_count: primary.raw_prefab_count ?? null,
            raw_entity_count: primary.raw_entity_count ?? null,
            selected_prefab_count: primary.selected_prefab_count ?? null,
            selected_entity_count: primary.selected_entity_count ?? null,
            auto_catalog_extras: Array.isArray(primary.auto_catalog_extras) ? primary.auto_catalog_extras : [],
            season: primary.season ?? null,
            fast_path: primary.fast_path === true,
            tiles_unchanged: primary.tiles_unchanged === true,
            coverage: typeof primary.coverage === "string" ? primary.coverage : "full",
            underground: primary.underground === true,
            duration_ms: Date.now() - job.startedMs,
            updated_maps: updatedMaps,
            ...(focusSummary ? { focus: focusSummary } : {}),
          };
          if (activeLiveJobId === job.id) activeLiveJobId = null;
          const mapLabels = imported
            .map((entry) => `#${entry.outcome.record.id}${entry.item.underground === true ? "地下" : "地表"}（${entry.outcome.record.entity_count} 实体）`)
            .join(" + ");
          log(
            `实机查询完成：${job.id} → ${mapLabels}（${outcome.updated ? "更新" : "新增"}）· ${Math.round((Date.now() - job.startedMs) / 1000)}s`,
          );
        } catch (error) {
          const details = error instanceof WorldValidationError ? error.issues : [];
          const message = error instanceof WorldValidationError ? "采集到的世界数据未通过校验。" : "写入图幅失败，请稍后重试。";
          failLiveJob(job, "IMPORT_FAILED", message, details);
          log(`实机查询导入失败：${job.id} · ${(error as Error).message}`);
        }
      })();
    });
    return { job, reused: false };
  }

  async function seedIfEmpty(): Promise<void> {
    if (records.length > 0) return;
    let entries: string[];
    try {
      entries = (await readdir(samplesDir)).filter((name) => name.toLowerCase().endsWith(".json"));
    } catch (error) {
      warn(`样例目录不可读（${samplesDir}）：${(error as Error).message}`);
      return;
    }
    if (entries.length === 0) {
      warn(`样例目录为空（${samplesDir}），当前地图库为空`);
      return;
    }
    const rank = (name: string): number => {
      const lower = name.toLowerCase();
      if (lower.includes("home") || lower.startsWith("01")) return 0;
      if (lower.includes("cave") || lower.startsWith("02")) return 2;
      return 1;
    };
    entries.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b, "en"));
    let imported = 0;
    for (const entry of entries) {
      const samplePath = path.join(samplesDir, entry);
      try {
        const text = await readFile(samplePath, "utf8");
        const parsed = JSON.parse(text.replace(/^\uFEFF/, "")) as unknown;
        const outcome = await importMapInternal(parsed);
        imported += 1;
        log(`样例已导入：${entry} → #${outcome.record.id} ${outcome.record.name}`);
      } catch (error) {
        if (error instanceof WorldValidationError) {
          warn(`跳过无效样例 ${entry}：${error.issues.join("；")}`);
        } else {
          warn(`跳过无法导入的样例 ${entry}：${(error as Error).message}`);
        }
      }
    }
    if (imported > 0) log(`空库初始化完成：已自动导入 ${imported} 份样例`);
  }

  async function deleteMapInternal(id: number): Promise<MapRecord | null> {
    return serialize(async () => {
      const existing = records.find((item) => item.id === id);
      if (!existing) return null;
      const nextRecords = records.filter((item) => item.id !== id);
      const targetImages = path.join(imagesDir, String(id));
      const trashImages = path.join(imagesDir, `.deleted-${id}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
      const layerPath = path.join(layersDir, `${id}.json`);
      let movedImages = false;
      try {
        await mkdir(imagesDir, { recursive: true });
        try {
          await rename(targetImages, trashImages);
          movedImages = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        await persistIndex(nextRecords);
      } catch (error) {
        if (movedImages) {
          await rename(trashImages, targetImages).catch(() => undefined);
        }
        throw error;
      }
      records = nextRecords;
      if (movedImages) {
        await rm(trashImages, { recursive: true, force: true }).catch((error) => {
          warn(`已删除地图 #${id}，但旧图片清理失败：${(error as Error).message}`);
        });
      }
        await rm(layerPath, { force: true }).catch(() => undefined);
        await rm(path.join(historyDir, String(id)), { recursive: true, force: true }).catch(() => undefined);
        return existing;
    });
  }

  function findMap(id: number): MapRecord | undefined {
    return records.find((item) => item.id === id);
  }

  async function sendImage(req: IncomingMessage, res: ServerResponse, record: MapRecord, kind: ImageKind, download: boolean): Promise<void> {
    const filePath = path.join(imagesDir, String(record.id), `${kind}.png`);
    let file: Buffer;
    let fileStat;
    try {
      fileStat = await stat(filePath);
      if (!fileStat.isFile()) throw new HttpError(404, "图片文件不存在", { code: "IMAGE_NOT_FOUND" });
      file = await readFile(filePath);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new HttpError(404, "图片文件不存在", { code: "IMAGE_NOT_FOUND" });
      }
      throw error;
    }
    const etag = `"img-${record.version}-${kind}-${fileStat.size.toString(16)}-${Math.floor(fileStat.mtimeMs).toString(16)}"`;
    const headers: Record<string, string> = {
      "Content-Type": "image/png",
      "Content-Length": String(file.length),
      "Cache-Control": "public, max-age=0, must-revalidate",
      ETag: etag,
      "X-Content-Type-Options": "nosniff",
    };
    if (download) {
      const safeRoom = record.room_id.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 40) || `map-${record.id}`;
      const filename = `jh-atlas-${safeRoom}-${kind}.png`;
      headers["Content-Disposition"] = `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
    }
    if (isNotModified(req, etag)) {
      delete headers["Content-Length"];
      res.writeHead(304, headers);
      res.end();
      return;
    }
    res.writeHead(200, headers);
    res.end(req.method === "HEAD" ? undefined : file);
  }

  async function sendStatic(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      throw new HttpError(400, "无效的资源路径");
    }
    if (decoded.includes("\0") || decoded.includes("\\")) {
      throw new HttpError(400, "无效的资源路径");
    }
    const relative = decoded === "/" ? "/index.html" : decoded;
    const target = path.resolve(staticDir, `.${relative}`);
    const rootPrefix = staticDir.endsWith(path.sep) ? staticDir : `${staticDir}${path.sep}`;
    if (target !== staticDir && !target.startsWith(rootPrefix)) {
      throw new HttpError(404, "资源不存在");
    }
    let fileStat;
    try {
      fileStat = await stat(target);
    } catch {
      throw new HttpError(404, "资源不存在");
    }
    if (!fileStat.isFile()) throw new HttpError(404, "资源不存在");
    const extension = path.extname(target).toLowerCase();
    const contentType = MIME_TYPES[extension] ?? "application/octet-stream";
    const etag = `"static-${fileStat.size.toString(16)}-${Math.floor(fileStat.mtimeMs).toString(16)}"`;
    const headers: Record<string, string> = {
      "Content-Type": contentType,
      "Content-Length": String(fileStat.size),
      "Cache-Control": extension === ".html" ? "no-cache" : "public, max-age=0, must-revalidate",
      ETag: etag,
      "X-Content-Type-Options": "nosniff",
    };
    if (isNotModified(req, etag)) {
      delete headers["Content-Length"];
      res.writeHead(304, headers);
      res.end();
      return;
    }
    const body = await readFile(target);
    res.writeHead(200, headers);
    res.end(req.method === "HEAD" ? undefined : body);
  }

  /**
   * 旧快照迁移：给已经存在的「地上重点」图层补上出生门（initial_portal）。
   * 只影响读取结果（不写盘），因此旧历史快照回滚后也能看到出生门；新图层由 collector 直接生成。
   */
  function ensureSpawnPortalFocus(layer: EntityLayer): EntityLayer {
    const focus = layer.focus;
    if (!focus || !Array.isArray(focus.categories) || !Array.isArray(focus.points)) return layer;
    if (focus.categories.some((category) => category.key === "spawn-portal")) return layer;
    let portal: { points?: number[][] } | undefined;
    for (const group of layer.groups ?? []) {
      for (const item of group.items ?? []) {
        if (item.prefab === "initial_portal") { portal = item; break; }
      }
      if (portal) break;
    }
    if (!portal) portal = (layer.always ?? []).find((item) => item.prefab === "initial_portal");
    const px = Number(portal?.points?.[0]?.[0]);
    const py = Number(portal?.points?.[0]?.[1]);
    if (!Number.isFinite(px) || !Number.isFinite(py)) return layer;
    const tileW = Number(layer.tile_width) || 0;
    const tileH = Number(layer.tile_height) || 0;
    const tilePixel = Number(layer.tile_pixel_size) || 5;
    const scaleValue = Number(layer.scale) > 0 ? Number(layer.scale) : tilePixel / 4;
    const worldUnitsPerTile = tilePixel / scaleValue || 4; // 默认 5 px / 1.25 = 4 世界单位
    const halfW = (tileW * worldUnitsPerTile) / 2;
    const halfH = (tileH * worldUnitsPerTile) / 2;
    const wx = Math.round((px / scaleValue - halfW) * 100) / 100;
    const wz = Math.round((halfH - py / scaleValue) * 100) / 100;
    focus.categories.unshift({
      key: "spawn-portal",
      label: "出生门",
      count: 1,
      unit: "处",
      color: "#2f8f7a",
      detail: "初始传送门 · 玩家出生点（multiplayer_portal）",
    });
    focus.points.unshift({
      key: "spawn-portal:0",
      category: "spawn-portal",
      prefab: "initial_portal",
      name: "出生门",
      color: "#2f8f7a",
      px,
      py,
      wx,
      wz,
      show_label: true,
    });
    focus.total_points = focus.points.length;
    focus.total_areas = Array.isArray(focus.areas) ? focus.areas.length : 0;
    return layer;
  }

  async function readLayer(id: number): Promise<EntityLayer> {
    const layerPath = path.join(layersDir, `${id}.json`);
    let text: string;
    try {
      text = await readFile(layerPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new HttpError(404, "该地图的动态图层数据不存在，请重新导入", { code: "LAYER_NOT_FOUND" });
      }
      throw error;
    }
    try {
      return ensureSpawnPortalFocus(JSON.parse(text) as EntityLayer);
    } catch {
      throw new HttpError(500, "动态图层文件已损坏", { code: "LAYER_CORRUPT" });
    }
  }

  /**
   * Live-world imports can carry a per-map catalogue. Resolve a prefab or
   * Chinese name from persisted layer items so `/entity-icons/*.png` works for
   * real-game prefabs that are not part of the built-in demo CATALOG.
   */
  async function findLayerCatalogEntry(nameOrPrefab: string): Promise<CatalogEntry | null> {
    let files: string[];
    try {
      files = (await readdir(layersDir)).filter((file) => file.endsWith(".json")).sort();
    } catch {
      return null;
    }
    for (const file of files) {
      try {
        const layer = JSON.parse(await readFile(path.join(layersDir, file), "utf8")) as EntityLayer;
        for (const group of layer.groups ?? []) {
          for (const item of group.items ?? []) {
            if (item.prefab !== nameOrPrefab && item.name !== nameOrPrefab) continue;
            return {
              prefab: item.prefab,
              name: item.name,
              group: item.group,
              color: item.color,
              glyph: item.glyph,
              always: item.always,
            };
          }
        }
      } catch {
        // ignore corrupt layer files; they are reported by /entity-layer
      }
    }
    return null;
  }

  function requireMethod(req: IncomingMessage, allowed: string[]): void {
    if (req.method && allowed.includes(req.method)) return;
    throw new HttpError(405, `不支持的请求方法 ${req.method ?? "UNKNOWN"}；允许：${allowed.join(", ")}`, {
      code: "METHOD_NOT_ALLOWED",
      headers: { Allow: allowed.join(", ") },
    });
  }

  function parseMapId(raw: string): number {
    const id = Number(raw);
    if (!Number.isSafeInteger(id) || id < 1) {
      throw new HttpError(400, "无效的地图编号", { code: "INVALID_MAP_ID" });
    }
    return id;
  }

  async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const pathname = url.pathname;
    const method = req.method ?? "GET";

    if (pathname === "/api/meta") {
      requireMethod(req, ["GET"]);
      const rooms = new Set(records.map((item) => item.room_id)).size;
      json(res, 200, {
        maps: records.length,
        rooms,
        map_count: records.length,
        room_count: rooms,
        entities: records.reduce((sum, item) => sum + item.entity_count, 0),
        boss_count: records.reduce((sum, item) => sum + item.boss_count, 0),
        always_count: records.reduce((sum, item) => sum + item.always_count, 0),
      });
      return;
    }

  if (pathname === "/api/live/capture") {
    requireMethod(req, ["POST"]);
    req.resume();
    const targetRaw = url.searchParams.get("target");
    const target = targetRaw === "underground" || targetRaw === "surface" ? targetRaw : undefined;
    const { job, reused } = startLiveCaptureJob(target);
      json(res, 202, { job: liveJobSnapshot(job), reused });
      return;
    }

    const liveJobMatch = /^\/api\/live\/capture\/([A-Za-z0-9-]+)$/.exec(pathname);
    if (liveJobMatch) {
      requireMethod(req, ["GET"]);
      const job = liveJobs.get(liveJobMatch[1] ?? "");
      if (!job) throw new HttpError(404, "实机查询任务不存在或已过期，请重新查询。", { code: "CAPTURE_NOT_FOUND" });
      json(res, 200, { job: liveJobSnapshot(job) });
      return;
    }

    if (pathname === "/api/live/preflight") {
      requireMethod(req, ["POST"]);
      const body = await readJsonBody(req, 16 * 1024);
      if (!isPlainObject(body)) throw new HttpError(400, "无效的体检请求", { code: "INVALID_PREFLIGHT" });
      const result = await preflightLive({
        adbPath: typeof body.adbPath === "string" ? body.adbPath : undefined,
        adbDevice: typeof body.device === "string"
          ? body.device
          : typeof body.adbDevice === "string"
            ? body.adbDevice
            : undefined,
      });
      json(res, 200, result);
      return;
    }

    if (pathname === "/api/live/settings") {
      if (method === "GET") {
        json(res, 200, {
          config: {
            adbPath: liveConfig.adbPath,
            adbDevice: liveConfig.adbDevice,
            packageName: liveConfig.packageName,
            autoDetected: autoDetectedAdb !== "" && liveConfig.adbPath === autoDetectedAdb,
          },
          candidates: adbCandidates(),
          saved: storedSettings.live ?? {},
        });
        return;
      }
      if (method === "PUT") {
        const body = await readJsonBody(req, 32 * 1024);
        if (!isPlainObject(body)) throw new HttpError(400, "无效的连接设置", { code: "INVALID_SETTINGS" });
        const adbPath = typeof body.adbPath === "string" ? body.adbPath.trim() : "";
        const adbDevice = typeof body.adbDevice === "string" ? body.adbDevice.trim() : "";
        if (!adbPath) throw new HttpError(400, "ADB 路径不能为空", { code: "INVALID_SETTINGS" });
        if (!adbDevice) throw new HttpError(400, "设备名不能为空", { code: "INVALID_SETTINGS" });
        await persistLiveSettings({ adbPath, adbDevice });
        json(res, 200, {
          ok: true,
          config: {
            adbPath: liveConfig.adbPath,
            adbDevice: liveConfig.adbDevice,
            packageName: liveConfig.packageName,
            autoDetected: false,
          },
        });
        return;
      }
      requireMethod(req, ["GET", "PUT"]);
      return;
    }

    if (pathname === "/api/maps") {
      requireMethod(req, ["GET"]);
      const roomFilter = (url.searchParams.get("room_id") ?? "").trim();
      const query = (url.searchParams.get("q") ?? "").trim().toLowerCase();
      const pageRaw = Number.parseInt(url.searchParams.get("page") ?? "1", 10);
      const limitRaw = Number.parseInt(url.searchParams.get("limit") ?? "12", 10);
      const page = Number.isFinite(pageRaw) && pageRaw > 0 ? pageRaw : 1;
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(100, limitRaw) : 12;
      let filtered = records.slice();
      if (roomFilter) {
        filtered = filtered.filter((item) => item.room_id === roomFilter);
      }
      if (query) {
        filtered = filtered.filter((item) =>
          [item.name, item.world_name, item.room_id, item.roomid ?? "", item.roomtype, item.room_type_label]
            .join("\n")
            .toLowerCase()
            .includes(query),
        );
      }
      filtered.sort((a, b) => {
        const timeOrder = b.updated_at.localeCompare(a.updated_at);
        return timeOrder !== 0 ? timeOrder : b.id - a.id;
      });
      const total = filtered.length;
      const start = (page - 1) * limit;
      const items = filtered.slice(start, start + limit).map(mapSummary);
      json(res, 200, {
        items,
        maps: items,
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
        filters: { room_id: roomFilter || null, q: query || null },
      });
      return;
    }

    if (pathname === "/api/maps/import") {
      requireMethod(req, ["POST"]);
      const body = await readJsonBody(req, MAX_IMPORT_BYTES);
      const outcome = await importMapInternal(body);
      json(res, 201, importResponse(outcome));
      return;
    }

    const historyMatch = /^\/api\/maps\/([^/]+)\/history$/.exec(pathname);
    if (historyMatch) {
      requireMethod(req, ["GET"]);
      const id = parseMapId(historyMatch[1] ?? "");
      const record = findMap(id);
      if (!record) throw new HttpError(404, `地图 #${id} 不存在`, { code: "MAP_NOT_FOUND" });
      json(res, 200, {
        map_id: id,
        current: { updated_at: record.updated_at, version: record.version, entity_count: record.entity_count, name: record.name },
        snapshots: await listMapHistory(id),
      });
      return;
    }

    const rollbackMatch = /^\/api\/maps\/([^/]+)\/rollback$/.exec(pathname);
    if (rollbackMatch) {
      requireMethod(req, ["POST"]);
      const id = parseMapId(rollbackMatch[1] ?? "");
      const body = await readJsonBody(req, 64 * 1024);
      const snapshotId = isPlainObject(body) && typeof body.snapshot_id === "string" ? body.snapshot_id.trim() : "";
      if (!snapshotId) throw new HttpError(400, "缺少 snapshot_id", { code: "INVALID_SNAPSHOT" });
      const outcome = await rollbackMapInternal(id, snapshotId);
      json(res, 200, {
        ok: true,
        map_id: id,
        restored_from: outcome.restored_from,
        map: mapSummary(outcome.record),
      });
      return;
    }

    const imageMatch = /^\/api\/maps\/([^/]+)\/image$/.exec(pathname);
    if (imageMatch) {
      requireMethod(req, ["GET", "HEAD"]);
      const id = parseMapId(imageMatch[1] ?? "");
      const record = findMap(id);
      if (!record) throw new HttpError(404, `地图 #${id} 不存在`, { code: "MAP_NOT_FOUND" });
      const kindRaw = url.searchParams.get("kind") ?? "annotated";
      if (!IMAGE_KIND_SET.has(kindRaw)) {
        throw new HttpError(400, `不支持的图片类型：${kindRaw}（允许 clean、annotated、preview、thumb）`, {
          code: "INVALID_IMAGE_KIND",
        });
      }
      const downloadRaw = (url.searchParams.get("download") ?? "").toLowerCase();
      const download = downloadRaw === "1" || downloadRaw === "true";
      await sendImage(req, res, record, kindRaw as ImageKind, download);
      return;
    }

    const layerMatch = /^\/api\/maps\/([^/]+)\/entity-layer$/.exec(pathname);
    if (layerMatch) {
      requireMethod(req, ["GET"]);
      const id = parseMapId(layerMatch[1] ?? "");
      if (!findMap(id)) throw new HttpError(404, `地图 #${id} 不存在`, { code: "MAP_NOT_FOUND" });
      const layer = await readLayer(id);
      json(res, 200, layer);
      return;
    }

    const metadataMatch = /^\/api\/maps\/([^/]+)\/metadata$/.exec(pathname);
    if (metadataMatch) {
      requireMethod(req, ["GET"]);
      const id = parseMapId(metadataMatch[1] ?? "");
      const record = findMap(id);
      if (!record) throw new HttpError(404, `地图 #${id} 不存在`, { code: "MAP_NOT_FOUND" });
      json(res, 200, record.metadata satisfies MapMetadata);
      return;
    }

    const mapMatch = /^\/api\/maps\/([^/]+)$/.exec(pathname);
    if (mapMatch) {
      const id = parseMapId(mapMatch[1] ?? "");
      if (method === "GET") {
        const record = findMap(id);
        if (!record) throw new HttpError(404, `地图 #${id} 不存在`, { code: "MAP_NOT_FOUND" });
        json(res, 200, { map: record });
        return;
      }
      if (method === "DELETE") {
        const deleted = await deleteMapInternal(id);
        if (!deleted) throw new HttpError(404, `地图 #${id} 不存在`, { code: "MAP_NOT_FOUND" });
        json(res, 200, { ok: true, id, deleted: deleted.room_id });
        return;
      }
      requireMethod(req, ["GET", "DELETE"]);
      return;
    }

    throw new HttpError(404, "接口不存在", { code: "NOT_FOUND" });
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      throw new HttpError(400, "无效的请求地址");
    }
    const pathname = url.pathname;

    if (pathname.startsWith("/api/") || pathname === "/api") {
      assertTrustedRequest(req);
      await handleApi(req, res, url);
      return;
    }

    const iconMatch = /^\/entity-icons\/([^/]+)\.png$/.exec(pathname);
    if (iconMatch) {
      requireMethod(req, ["GET", "HEAD"]);
      let name: string;
      try {
        name = decodeURIComponent(iconMatch[1] ?? "");
      } catch {
        throw new HttpError(400, "无效的实体名称");
      }
      let icon;
      try {
        icon = await ensureEntityIcon(name, iconsDir);
      } catch (error) {
        if ((error as Error).message.startsWith("未知实体")) {
          const liveEntry = await findLayerCatalogEntry(name);
          if (!liveEntry) throw new HttpError(404, `未找到实体图标：${name}`, { code: "ICON_NOT_FOUND" });
          icon = await ensureEntityIcon(liveEntry, iconsDir);
        } else {
          throw error;
        }
      }
      const etag = `"icon-${icon.prefab}-${createHash("sha1").update(icon.buffer).digest("hex").slice(0, 16)}"`;
      const headers: Record<string, string> = {
        "Content-Type": "image/png",
        "Content-Length": String(icon.buffer.length),
        "Cache-Control": "public, max-age=86400",
        ETag: etag,
      };
      if (isNotModified(req, etag)) {
        delete headers["Content-Length"];
        res.writeHead(304, headers);
        res.end();
        return;
      }
      res.writeHead(200, headers);
      res.end(req.method === "HEAD" ? undefined : icon.buffer);
      return;
    }

    requireMethod(req, ["GET", "HEAD"]);
    await sendStatic(req, res, pathname);
  }

  const server = createServer((req, res) => {
    handleRequest(req, res).catch((error: unknown) => {
      const { status, payload, headers } = errorPayload(error);
        if (status >= 500) safeConsole("error", "[atlas] request failed:", error);
      if (res.headersSent) {
        res.destroy();
        return;
      }
      json(res, status, payload, headers);
    });
  });

  async function start(): Promise<{ host: string; port: number; url: string }> {
    if (started) throw new Error("服务器已经启动");
    await mkdir(dataDir, { recursive: true });
    await mkdir(imagesDir, { recursive: true });
    await mkdir(layersDir, { recursive: true });
    await mkdir(historyDir, { recursive: true });
    await mkdir(iconsDir, { recursive: true });
    if (!existsSync(path.join(staticDir, "app.js"))) {
      warn("未找到 static/app.js（前端尚未构建）。请先运行 npm run build:web，否则页面无法交互。");
    }
    if (!boundToLoopback) {
      warn(`服务绑定在非回环地址 ${host}：本地 API 没有登录鉴权，请只监听可信网络。`);
    }
    records = await loadIndex();
      await loadStoredSettings();
      if (options.seed !== false) await seedIfEmpty();
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, host);
    });
    started = true;
    const address = server.address();
    const actualPort = typeof address === "object" && address ? address.port : port;
    const actualHost = typeof address === "object" && address ? address.address : host;
    const url = `http://${host.includes(":") ? `[${host}]` : host}:${actualPort}`;
    log(`数据目录：${dataDir}`);
    log(`饥困荒野地图查询已启动：${url}（${actualHost}，${records.length} 张地图）`);
    return { host: actualHost, port: actualPort, url };
  }

  async function close(): Promise<void> {
    if (activeLiveJobId) {
      const job = liveJobs.get(activeLiveJobId);
      if (job && job.status === "running") {
        failLiveJob(job, "SERVER_CLOSED", "服务已关闭，实机查询已取消。");
      }
    }
    if (!started) {
      server.close();
      return;
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    started = false;
  }

  return {
    server,
    start,
    close,
    listRecords: () => records.slice(),
  };
}

async function main(): Promise<void> {
  const atlas = createAtlasServer();
  const onSignal = (signal: string): void => {
    console.log(`\n[atlas] 收到 ${signal}，正在关闭…`);
    atlas
      .close()
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  };
  process.on("SIGINT", () => onSignal("SIGINT"));
  process.on("SIGTERM", () => onSignal("SIGTERM"));
  try {
    await atlas.start();
  } catch (error) {
    console.error("[atlas] 启动失败：", error instanceof Error ? error.message : error);
    process.exit(1);
  }
}

const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
// `--no-auto-main`：被 desktop/server_entry.mjs 打包成单文件入口时，避免 src/server.ts 的默认 main() 也抢着启动（默认 8765）。
if (entryPath && import.meta.url === pathToFileURL(entryPath).href && !process.argv.includes("--no-auto-main")) {
  await main();
}
