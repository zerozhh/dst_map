#!/usr/bin/env node
/**
 * collector/inject_lua.ts — 饥困荒野地图查询 · 一次性 Lua 注入器 CLI（Frida 17.32.1）
 * ============================================================================
 * 用法：
 *   npx tsx collector/inject_lua.ts collector/bot_agent.lua --pid <PID>
 *   node --disable-warning=ExperimentalWarning collector/inject_lua.ts collector/bot_agent.lua --pid <PID>
 *
 * 做什么
 * ------
 *   1) 用本地 `frida` 包（optionalDependency，经 createRequire 动态加载；未安装时给中文
 *      安装提示与 frida-tools 兜底步骤）连接 frida-server（默认 127.0.0.1:27042，
 *      即 `adb forward tcp:27042 tcp:27042` 转发到设备的 27042）。
 *   2) attach 到 --pid 指定的游戏进程，加载 collector/lua_inject.js（核心脚本里不含
 *      Lua 源码），随后用 script.post 把 Lua 源码传给脚本。
 *   3) 把脚本回传的 `captured lua_State: 0x...`、Lua 的 print 输出、`agent installed: ...`
 *      原样打印；确认 4 个必需项为 true 即成功。
 *   4) 无论成功/失败/超时，都先 script.unload() + session.detach() 再退出；钩子在执行
 *      完那一刻已由 lua_inject.js 自行摘除。默认超时 5000 ms，最迟约 5.5–5.9 秒退出。
 *
 * 设计要点
 * --------
 *   - frida 是 optionalDependency：这里**不静态 import frida**，而是 createRequire 动态
 *     加载（避免未安装 frida 时 tsc/tsx 直接解析失败）；缺失时给中文安装提示和替代路径。
 *   - 整个流程有两条超时保险：
 *       a) lua_inject.js 内部定时器：约 timeoutMs-250 后回传 jh:timeout 并自行摘钩；
 *       b) CLI 兜底看门狗：timeoutMs+350 后强制终止（连接/attach 卡住时也能退出）。
 *   - 每次操作都用 withTimeout 包住；退出前 cleanup 整体限时 500ms（unload → detach →
 *     removeRemoteDevice），保证“4–6 秒内退出”不会因为 detach 卡住而失效（最后用
 *     process.exit 兜底）。
 *   - 不做进程注入以外的任何事情；不写设备文件（那是 bot_agent.lua 回调自己做的）。
 *   - `--emit-script <file>` 会生成自包含 Frida 脚本（把 Lua 源码作为 __JH_LUA_SOURCE__
 *     拼在 lua_inject.js 前面），供 frida-tools 的 `frida -l` 兜底通路使用；该模式不需要
 *     frida Node 包，也不需要 --pid。
 *
 * 未实机验证点（与 collector/README.md 一致）：本 CLI 只用模拟 Frida 环境 + 真实 Lua 5.3
 * 验证了核心脚本的消息协议与 wrapper；**连接真实 frida-server / 游戏进程的链路未在
 * 雷电模拟器或真机上跑过**（本仓库环境没有模拟器/设备，frida 原生绑定也不可用）。
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

// ─────────────────────────────────────────────────────────────────────────────
// 常量
// ─────────────────────────────────────────────────────────────────────────────

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CORE_SCRIPT_PATH = path.join(HERE, "lua_inject.js");
const DEFAULT_HOST = "127.0.0.1:27042";
const DEFAULT_FRIDA_PORT = 27042;
const DEFAULT_TIMEOUT_MS = 5000;
const MIN_TIMEOUT_MS = 500;
const MAX_TIMEOUT_MS = 120000;
/** CLI 看门狗比 --timeout 晚这么多毫秒；JS 内部定时器比 --timeout 早 250ms。 */
const WATCHDOG_GRACE_MS = 350;
const JS_TIMER_LEAD_MS = 250;
const CLEANUP_STEP_MS = 450;

/** 退出码（写进 --help；测试与脚本可据此判断失败类型）。 */
const EXIT = {
  OK: 0,
  FAILURE: 1,
  USAGE: 2,
  TIMEOUT: 3,
  CONNECTION: 4,
  PROCESS_NOT_FOUND: 5,
  FRIDA_UNAVAILABLE: 6,
} as const;

const REQUIRED_FLAGS = ["EnterRoomRsp", "TileNtf", "WorldEntsInfoNtf", "ChangeWorld"] as const;
const EXTRA_FLAGS = ["LeaveRoomRsp", "RoomInfoNtf", "PlayerEnterNtf"] as const;

// ─────────────────────────────────────────────────────────────────────────────
// 最小化的 Frida Node API 类型（frida 是可选依赖，不静态 import 其类型）
// ─────────────────────────────────────────────────────────────────────────────

interface FridaProcessInfo {
  pid: number;
  name: string;
}

interface FridaMessage {
  type?: string;
  payload?: unknown;
  description?: string;
  stack?: string;
  [key: string]: unknown;
}

interface FridaSignal<T extends (...args: never[]) => unknown> {
  connect(handler: T): void;
  disconnect?(handler: T): void;
}

interface FridaScript {
  load(): Promise<void>;
  unload(): Promise<void>;
  post(message: unknown, data?: Buffer | null): void;
  readonly message: FridaSignal<(message: FridaMessage, data: Buffer | null) => void>;
  readonly destroyed?: FridaSignal<() => void>;
}

interface FridaSession {
  detach(): Promise<void>;
  createScript(source: string, options?: { name?: string }): Promise<FridaScript>;
  readonly detached: FridaSignal<(reason: unknown, crash: unknown) => void>;
}

interface FridaDevice {
  readonly id: string;
  readonly name?: string;
  readonly type?: string;
  enumerateProcesses(): Promise<FridaProcessInfo[]>;
  attach(pid: number): Promise<FridaSession>;
}

interface FridaDeviceManager {
  addRemoteDevice(address: string, options?: unknown): Promise<FridaDevice>;
  removeRemoteDevice(address: string, options?: unknown): Promise<void>;
  close?(): Promise<void>;
}

interface FridaModule {
  getDeviceManager(): FridaDeviceManager;
  enumerateDevices(): Promise<FridaDevice[]>;
  readonly version?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// 错误类型与通用工具
// ─────────────────────────────────────────────────────────────────────────────

class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimeoutError";
  }
}

class FridaUnavailableError extends Error {
  readonly detail: string;
  constructor(detail: string) {
    super("无法加载可选的 frida Node 绑定（需要 frida@17.32.1）");
    this.name = "FridaUnavailableError";
    this.detail = detail;
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error === null || error === undefined) return String(error);
  try {
    return typeof error === "object" ? JSON.stringify(error) : String(error);
  } catch {
    return String(error);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 给 Promise 加超时；超时抛 TimeoutError；不会取消底层操作（由上层 cleanup/exit 兜底）。 */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    // 注意：这里故意不 unref —— 如果底层 Frida 操作不持有 libuv 句柄，unref 的定时器
    // 可能让 Node 提前以 0 退出；保持 ref 才能在超时后可靠地以非零码退出。
    timer = setTimeout(() => {
      reject(new TimeoutError(`操作超时：${label}（${Math.max(1, Math.round(ms))} ms）`));
    }, Math.max(1, ms));
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  readonly settled: boolean;
}

function deferred<T>(): Deferred<T> {
  let resolveFn: ((value: T) => void) | null = null;
  let isSettled = false;
  const promise = new Promise<T>((resolve) => {
    resolveFn = resolve;
  });
  return {
    promise,
    resolve(value: T): void {
      if (isSettled) return;
      isSettled = true;
      if (resolveFn !== null) resolveFn(value);
    },
    get settled(): boolean {
      return isSettled;
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 命令行解析
// ─────────────────────────────────────────────────────────────────────────────

interface CliOptions {
  luaPath: string | null;
  pid: number | null;
  host: string;
  hostName: string;
  hostPort: number;
  device: string | null;
  timeoutMs: number;
  emitScript: string | null;
  help: boolean;
}

const HELP_TEXT = `饥困荒野地图查询 · 一次性 Lua 注入器（Frida 17.32.1）

用法:
  npx tsx collector/inject_lua.ts <lua文件> --pid <PID> [选项]
  node --disable-warning=ExperimentalWarning collector/inject_lua.ts <lua文件> --pid <PID> [选项]

必填:
  <lua文件>               要注入的 Lua 源码（通常 collector/bot_agent.lua）
  --pid, -p <PID>         目标游戏进程 PID（adb shell pidof com.tencent.dontstarve）

连接:
  --host <host[:port]>    frida-server 地址，默认 ${DEFAULT_HOST}（经 adb forward）；
                          只写主机名时端口默认 ${DEFAULT_FRIDA_PORT}
  --device <id>           改用 Frida 已发现的设备（如 usb、local 或 frida-ls-devices 的 id）；
                          指定后忽略 --host，适合 USB 直连 / 原生 ARM 设备

行为:
  --timeout <ms>          超时，默认 ${DEFAULT_TIMEOUT_MS}（${MIN_TIMEOUT_MS}–${MAX_TIMEOUT_MS}）；覆盖连接、attach、
                          等待 lua_gettop 触发与整体流程；超时后自动摘钩、detach 并退出
  --emit-script <文件>    不注入：只生成自包含 Frida 脚本（Lua 源码 + lua_inject.js），
                          供 frida-tools 的 "frida -l" 兜底通路使用；此模式不需要 --pid
  -h, --help              显示本帮助

退出码:
  0 成功   1 注入失败   2 参数错误   3 超时   4 连接/设备失败   5 进程不存在   6 frida 未安装/不可用

frida 依赖（optionalDependency）:
  * 正常安装：npm install frida@17.32.1 --save-optional
  * 若 frida 未安装 / 原生绑定不可用（本脚本会给出中文提示并以退出码 6 结束），可用 frida-tools：
      1) python -m pip install frida-tools==17.32.1
      2) npx tsx collector/inject_lua.ts collector/bot_agent.lua --emit-script jhcap_frida_bundle.js
      3) frida -H 127.0.0.1:27042 -p <PID> -l jhcap_frida_bundle.js
         看到 agent installed: ... 后按 Ctrl-C 退出 frida CLI（钩子执行完已自行 detach）
  * 本仓库的 package.json 已把 inject/convert 脚本改为 node 原生执行；npx tsx 仍等价可用。

运行前检查:
  * 模拟器/设备上 frida-server 17.32.1 已启动（见 collector/README.md）
  * adb forward tcp:27042 tcp:27042（或 --host 指向实际转发的端口）
  * 游戏已登录并停在任意世界内（Lua 状态已初始化），且尽量保持前台

成功时的输出:
  captured lua_State: 0x...                 ← 从 lua_gettop 捕获到的 lua_State
  agent installed: EnterRoomRsp=true TileNtf=true WorldEntsInfoNtf=true ChangeWorld=true ...
  之后回到游戏“退出世界并重新进入你的沙盒世界”（唯一手动步骤），jhcap 里就会出现捕获文件。

示例:
  npx tsx collector/inject_lua.ts collector/bot_agent.lua --pid 12345
  npx tsx collector/inject_lua.ts collector/bot_agent.lua --pid 12345 --host 127.0.0.1:27043 --timeout 6000
  npx tsx collector/inject_lua.ts collector/bot_agent.lua --pid 12345 --device usb
`;

function parseHost(raw: string): { host: string; name: string; port: number } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) throw new UsageError("--host 不能为空");
  let name = trimmed;
  let port = DEFAULT_FRIDA_PORT;
  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon > 0) {
    const portText = trimmed.slice(lastColon + 1);
    if (!/^\d+$/.test(portText)) throw new UsageError(`--host 端口不是数字：${raw}（示例：127.0.0.1:27042）`);
    port = Number(portText);
    name = trimmed.slice(0, lastColon).replace(/^\[|\]$/g, "");
    if (name.length === 0) throw new UsageError(`--host 主机名为空：${raw}`);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UsageError(`--host 端口超出范围（1–65535）：${port}`);
  }
  return { host: `${name}:${port}`, name, port };
}

function parsePositiveInt(raw: string, label: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) throw new UsageError(`${label} 必须是正整数（收到：${raw}）`);
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value <= 0) throw new UsageError(`${label} 超出范围（收到：${raw}）`);
  return value;
}

/**
 * 解析参数：位置参数 <lua文件> 恰好一个；支持 `--opt value` 与 `--opt=value`；`--` 之后只当位置参数。
 */
function parseArgs(argv: readonly string[]): CliOptions {
  let luaPath: string | null = null;
  let pid: number | null = null;
  let hostRaw = DEFAULT_HOST;
  let device: string | null = null;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  let emitScript: string | null = null;
  let help = false;
  let positionalOnly = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (positionalOnly) {
      if (luaPath !== null) throw new UsageError(`只能指定一个 Lua 文件（多余参数：${arg}）`);
      luaPath = arg;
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
    const eq = arg.indexOf("=");
    const optName = eq >= 0 && arg.startsWith("--") ? arg.slice(0, eq) : arg;
    const inlineValue = eq >= 0 && arg.startsWith("--") ? arg.slice(eq + 1) : null;
    const takeValue = (): string => {
      if (inlineValue !== null) {
        if (inlineValue.length === 0) throw new UsageError(`${optName} 需要一个值`);
        return inlineValue;
      }
      const next = argv[i + 1];
      if (next === undefined) throw new UsageError(`${optName} 需要一个值`);
      i += 1;
      return next;
    };
    if (optName === "--pid" || optName === "-p") {
      pid = parsePositiveInt(takeValue(), "--pid");
      continue;
    }
    if (optName === "--host") {
      hostRaw = takeValue();
      continue;
    }
    if (optName === "--device") {
      const value = takeValue().trim();
      if (value.length === 0) throw new UsageError("--device 不能为空");
      device = value;
      continue;
    }
    if (optName === "--timeout") {
      const value = parsePositiveInt(takeValue(), "--timeout");
      if (value < MIN_TIMEOUT_MS || value > MAX_TIMEOUT_MS) {
        throw new UsageError(`--timeout 需在 ${MIN_TIMEOUT_MS}–${MAX_TIMEOUT_MS} ms 之间（收到 ${value}）`);
      }
      timeoutMs = value;
      continue;
    }
    if (optName === "--emit-script") {
      const value = takeValue().trim();
      if (value.length === 0) throw new UsageError("--emit-script 需要输出文件路径");
      emitScript = value;
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") {
      throw new UsageError(`未知选项：${arg}（用 --help 查看用法）`);
    }
    if (luaPath !== null) throw new UsageError(`只能指定一个 Lua 文件（多余参数：${arg}）`);
    luaPath = arg;
  }

  const hostParsed = parseHost(hostRaw);
  if (help) {
    return { luaPath, pid, host: hostParsed.host, hostName: hostParsed.name, hostPort: hostParsed.port, device, timeoutMs, emitScript, help: true };
  }
  if (luaPath === null || luaPath.length === 0) throw new UsageError("缺少 <lua文件> 参数");
  if (emitScript === null && pid === null) throw new UsageError("缺少 --pid <PID>（用 adb shell pidof com.tencent.dontstarve 获取）");
  return {
    luaPath,
    pid,
    host: hostParsed.host,
    hostName: hostParsed.name,
    hostPort: hostParsed.port,
    device,
    timeoutMs,
    emitScript,
    help: false,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// frida 动态加载与中文提示
// ─────────────────────────────────────────────────────────────────────────────

/** 用 createRequire 动态加载本地 frida 包；失败时抛 FridaUnavailableError（带详细原因）。 */
async function loadFrida(): Promise<{ frida: FridaModule; via: string }> {
  let requireError = "";
  try {
    const localRequire = createRequire(import.meta.url);
    const required: unknown = localRequire("frida");
    const candidate = pickFridaModule(required);
    if (candidate !== null) return { frida: candidate, via: "createRequire" };
    requireError = "require('frida') 返回的对象缺少 getDeviceManager（版本不匹配？需要 frida@17.32.1）";
  } catch (error) {
    requireError = errorMessage(error);
  }
  // 兜底：某些 Node 版本/环境下 require(ESM) 不可用，改动态 import（非字面量，避免 tsc 强依赖可选包）。
  try {
    const specifier = "frida";
    const imported: unknown = await import(specifier);
    const candidate = pickFridaModule(imported);
    if (candidate !== null) return { frida: candidate, via: "import" };
  } catch (error) {
    requireError = `${requireError}；import 兜底也失败：${errorMessage(error)}`;
  }
  throw new FridaUnavailableError(requireError);
}

function pickFridaModule(loaded: unknown): FridaModule | null {
  if (loaded === null || loaded === undefined) return null;
  const record = loaded as Record<string, unknown>;
  const direct = record as Partial<FridaModule>;
  if (typeof direct.getDeviceManager === "function") return record as unknown as FridaModule;
  const fallback = record.default as Partial<FridaModule> | undefined;
  if (fallback !== undefined && typeof fallback.getDeviceManager === "function") return fallback as FridaModule;
  return null;
}

function printFridaUnavailable(error: FridaUnavailableError): void {
  console.error("[inject] 未加载到 frida Node 绑定（frida 是 optionalDependency，需要 frida@17.32.1）。");
  console.error(`[inject] 原因：${error.detail.split("\n")[0]}`);
  console.error("");
  console.error("[inject] 方案 A —— 安装 frida Node 包（推荐，之后可直接用本 CLI）：");
  console.error("    npm install frida@17.32.1 --save-optional");
  console.error("");
  console.error("[inject] 方案 B —— 用 frida-tools 兜底（不需要 frida Node 包）：");
  console.error("    1) python -m pip install frida-tools==17.32.1");
  console.error("    2) npx tsx collector/inject_lua.ts collector/bot_agent.lua --emit-script jhcap_frida_bundle.js");
  console.error("    3) frida -H 127.0.0.1:27042 -p <PID> -l jhcap_frida_bundle.js");
  console.error("       （看到 agent installed: ... 后按 Ctrl-C 退出 frida CLI；钩子执行完已自行 detach）");
  console.error("");
  console.error("[inject] 若 npm 原生绑定反复安装失败，可参照 collector/README.md 的“frida-tools 兜底通路”。");
}

function printConnectionHelp(options: CliOptions): void {
  console.error("[inject] 请检查：");
  console.error("    1) frida-server 17.32.1 已在设备/模拟器上启动（su -c /data/local/tmp/frida-server -l 0.0.0.0:27042 &）；");
  console.error(`    2) 已执行 adb forward tcp:${options.hostPort} tcp:27042（或 --host 指向实际转发的 host:port，当前 ${options.host}）；`);
  console.error("    3) 雷电 x86_64 的 ARM 转译场景需要匹配 ABI 的 frida-server（见 collector/README.md）；");
  console.error("    4) 若用 --device 直连，请用 frida-ls-devices 确认设备 id（或 --device usb / --device local）。");
}

function printProcessHelp(options: CliOptions): void {
  console.error("[inject] 请检查：");
  console.error("    1) adb shell pidof com.tencent.dontstarve 获取“当前”PID（游戏重启后 PID 会变）；");
  console.error("    2) --device 选中的是否是运行游戏的那台设备；");
  console.error(`    3) 游戏是否已登录并停在任意世界内（当前 --pid ${options.pid ?? "?"}）。`);
}

function printTimeoutHelp(options: CliOptions): void {
  console.error("[inject] 请检查：");
  console.error("    1) 把游戏切回前台并停在任意世界内（让游戏持续调用 Lua），等几秒后重试；");
  console.error(`    2) libxlua.so 是否已加载、lua_gettop 是否被调用；可用 --timeout 6000 略微放宽（当前 ${options.timeoutMs} ms）；`);
  console.error("    3) frida-server 与游戏 ABI 是否匹配（转译进程可能 attach 成功但钩子不生效）。");
}

// ─────────────────────────────────────────────────────────────────────────────
// 自包含脚本（frida-tools 兜底）
// ─────────────────────────────────────────────────────────────────────────────

async function emitSelfContainedScript(options: CliOptions, luaSource: string, luaName: string, luaAbs: string): Promise<number> {
  if (options.emitScript === null) return EXIT.USAGE;
  let coreSource: string;
  try {
    coreSource = await readFile(CORE_SCRIPT_PATH, "utf8");
  } catch (error) {
    console.error(`[inject] 无法读取核心脚本 ${CORE_SCRIPT_PATH}：${errorMessage(error)}`);
    return EXIT.FAILURE;
  }
  const jsTimeoutMs = Math.max(MIN_TIMEOUT_MS, options.timeoutMs - JS_TIMER_LEAD_MS);
  let sourceLiteral: string;
  try {
    sourceLiteral = JSON.stringify(luaSource);
  } catch (error) {
    console.error(`[inject] 无法序列化 Lua 源码：${errorMessage(error)}`);
    return EXIT.FAILURE;
  }
  const config = { name: luaName, timeoutMs: jsTimeoutMs, luaPath: luaAbs };
  const header = [
    "// ─────────────────────────────────────────────────────────────────────────",
    "// 自包含 Frida 脚本（由 collector/inject_lua.ts --emit-script 生成）",
    "// 用法：frida -H <host:port> -p <PID> -l <本文件>",
    "// 看到 agent installed: ... 后按 Ctrl-C 退出 frida CLI（钩子执行完已自行 detach）。",
    "// 下面两行是注入的 Lua 源码与配置；其后是 collector/lua_inject.js 原文。",
    "// ─────────────────────────────────────────────────────────────────────────",
    `globalThis.__JH_LUA_SOURCE__ = ${sourceLiteral};`,
    `globalThis.__JH_CONFIG__ = ${JSON.stringify(config)};`,
    "",
  ].join("\n");
  const bundle = header + coreSource;
  const outAbs = path.resolve(process.cwd(), options.emitScript);
  try {
    await mkdir(path.dirname(outAbs), { recursive: true });
    await writeFile(outAbs, bundle, "utf8");
  } catch (error) {
    console.error(`[inject] 写入自包含脚本失败：${outAbs}：${errorMessage(error)}`);
    return EXIT.FAILURE;
  }
  const kb = (Buffer.byteLength(bundle, "utf8") / 1024).toFixed(1);
  const pidText = options.pid === null ? "<PID>" : String(options.pid);
  console.log(`[inject] 已生成自包含 Frida 脚本：${outAbs}（${kb} KB，含 Lua 源码 ${luaName}）`);
  console.log("[inject] 用 frida-tools 执行（兜底通路）：");
  console.log(`    frida -H ${options.host} -p ${pidText} -l "${outAbs}"`);
  console.log("[inject] 看到 agent installed: ... 后按 Ctrl-C 结束 frida CLI；钩子已在执行完自行摘除。");
  console.log("[inject] 提示：若还没装 frida-tools：python -m pip install frida-tools==17.32.1");
  return EXIT.OK;
}

// ─────────────────────────────────────────────────────────────────────────────
// 注入主流程
// ─────────────────────────────────────────────────────────────────────────────

interface TerminalEvent {
  kind: "installed" | "agent-failed" | "error" | "timeout";
  code?: string;
  message?: string;
  missing?: string[];
  flags?: Record<string, boolean>;
  line?: string;
  detail?: string;
}

interface InjectContext {
  frida: FridaModule;
  coreSource: string;
  luaSource: string;
  luaName: string;
  luaAbs: string;
  options: CliOptions;
  startedAt: number;
}

/** 从 jh:agent-failed 载荷里取缺失项；取不到就用 REQUIRED_FLAGS。 */
function missingFromPayload(payload: Record<string, unknown>): string[] {
  const raw = payload.missing;
  if (Array.isArray(raw)) {
    const list = raw.filter((item): item is string => typeof item === "string");
    if (list.length > 0) return list;
  }
  return [...REQUIRED_FLAGS];
}

function parseFlagPairs(line: string): Record<string, boolean> {
  const flags: Record<string, boolean> = {};
  const pattern = /([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(true|false)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(line)) !== null) {
    flags[match[1]!] = match[2] === "true";
  }
  return flags;
}

async function injectOnce(context: InjectContext): Promise<number> {
  const { frida, coreSource, luaSource, luaName, luaAbs, options, startedAt } = context;
  const pid = options.pid;
  if (pid === null) {
    console.error("[inject] 内部错误：缺少 PID");
    return EXIT.USAGE;
  }
  const deadline = startedAt + options.timeoutMs + WATCHDOG_GRACE_MS;
  const remaining = (): number => Math.max(0, deadline - Date.now());
  const stepBudget = (cap: number): number => Math.max(250, Math.min(remaining(), cap));
  const jsTimeoutMs = Math.max(MIN_TIMEOUT_MS, options.timeoutMs - JS_TIMER_LEAD_MS);

  let deviceManager: FridaDeviceManager | null = null;
  let device: FridaDevice | null = null;
  let session: FridaSession | null = null;
  let script: FridaScript | null = null;
  let remoteAddress: string | null = null;
  let settled = false;
  let watchdog: ReturnType<typeof setTimeout> | null = null;
  let printedInstalledLine = false;
  const terminal = deferred<TerminalEvent>();

  // ── 清理：整体限时（预算 500ms），失败只忽略不阻塞退出 ────────────────────
  // 这样即使在最坏情况下（超时看门狗刚触发），退出时间也能控制在 --timeout 后 ~6 秒内。
  async function cleanup(): Promise<void> {
    const cleanupStartedAt = Date.now();
    const cleanupBudgetMs = 500;
    const remainingCleanup = (): number => Math.max(50, cleanupBudgetMs - (Date.now() - cleanupStartedAt));
    if (script !== null) {
      const current = script;
      script = null;
      try {
        await withTimeout(current.unload(), Math.min(CLEANUP_STEP_MS, remainingCleanup()), "script.unload");
      } catch {
        /* ignore */
      }
    }
    if (session !== null) {
      const current = session;
      session = null;
      try {
        await withTimeout(current.detach(), Math.min(CLEANUP_STEP_MS, remainingCleanup()), "session.detach");
      } catch {
        /* ignore */
      }
    }
    if (deviceManager !== null) {
      const dm = deviceManager;
      deviceManager = null;
      if (remoteAddress !== null) {
        const address = remoteAddress;
        remoteAddress = null;
        try {
          await withTimeout(dm.removeRemoteDevice(address), Math.min(300, remainingCleanup()), "removeRemoteDevice");
        } catch {
          /* ignore */
        }
      }
      if (typeof dm.close === "function") {
        try {
          await withTimeout(dm.close(), Math.min(300, remainingCleanup()), "deviceManager.close");
        } catch {
          /* ignore */
        }
      }
    }
  }

  // ── Frida 消息处理 ──────────────────────────────────────────────────────
  function onMessage(message: FridaMessage, _data: Buffer | null): void {
    if (settled) return;
    if (message.type === "error") {
      const desc = typeof message.description === "string" ? message.description : JSON.stringify(message);
      const stack = typeof message.stack === "string" ? message.stack : "";
      console.error("[inject] Frida 脚本运行时错误：");
      console.error(desc);
      if (stack.length > 0 && stack !== desc) console.error(stack);
      terminal.resolve({ kind: "error", code: "SCRIPT_ERROR", message: `Frida 脚本运行时错误：${desc}` });
      return;
    }
    const payloadRaw = message.payload;
    const payload: Record<string, unknown> =
      payloadRaw !== null && typeof payloadRaw === "object" && !Array.isArray(payloadRaw) ? (payloadRaw as Record<string, unknown>) : {};
    const type = typeof payload.type === "string" ? payload.type : "";
    switch (type) {
      case "jh:ready":
        // 脚本已加载；详细信息在 jh:armed 里更有用，这里不刷屏。
        break;
      case "jh:armed": {
        const moduleName = String(payload.module ?? "libxlua.so");
        const loadApi = String(payload.loadApi ?? "luaL_loadbufferx");
        const pcallApi = String(payload.pcallApi ?? "lua_pcallk");
        const timeoutMs = Number(payload.timeoutMs ?? jsTimeoutMs);
        console.log(`[inject] 已挂钩 ${moduleName} 的 lua_gettop（${loadApi} + ${pcallApi}）；等待游戏线程触发（最长 ${Math.round(timeoutMs)} ms）...`);
        break;
      }
      case "jh:captured":
        // 必需输出：captured lua_State: 0x...
        console.log(`captured lua_State: ${String(payload.state ?? "0x0")}`);
        break;
      case "jh:log": {
        const line = String(payload.line ?? "");
        if (line.length === 0) break;
        if (/^\s*agent installed\s*:/i.test(line)) {
          // 必需输出：agent installed: ...（原样打印）
          console.log(line);
          printedInstalledLine = true;
        } else if (/^\[jhcap\]/.test(line)) {
          console.log(line);
        } else {
          console.log(`[lua] ${line}`);
        }
        break;
      }
      case "jh:installed": {
        const line = typeof payload.line === "string" ? payload.line : "";
        if (line.length > 0 && !printedInstalledLine) {
          console.log(line);
          printedInstalledLine = true;
        }
        terminal.resolve({
          kind: "installed",
          line,
          flags: (payload.flags !== null && typeof payload.flags === "object" ? payload.flags : {}) as Record<string, boolean>,
        });
        break;
      }
      case "jh:agent-failed":
        terminal.resolve({
          kind: "agent-failed",
          line: typeof payload.line === "string" ? payload.line : "",
          flags: (payload.flags !== null && typeof payload.flags === "object" ? payload.flags : {}) as Record<string, boolean>,
          missing: missingFromPayload(payload),
        });
        break;
      case "jh:error": {
        const detail = typeof payload.detail === "string" ? payload.detail : undefined;
        terminal.resolve({
          kind: "error",
          code: typeof payload.code === "string" ? payload.code : "INJECT_FAILED",
          message: typeof payload.message === "string" ? payload.message : "注入失败（脚本未给出详细信息）",
          detail,
        });
        break;
      }
      case "jh:timeout":
        terminal.resolve({
          kind: "timeout",
          code: "TIMEOUT",
          message: typeof payload.message === "string" ? payload.message : `等待 lua_gettop 触发超时（${options.timeoutMs} ms）`,
        });
        break;
      case "jh:done": {
        // 正常情况先收到 jh:installed / jh:agent-failed / jh:error；这里只兜底“只有 done 没有终态”的情况。
        if (payload.ok === false && !terminal.settled) {
          terminal.resolve({ kind: "error", code: "INJECT_FAILED", message: "注入脚本报告失败（未附带原因）" });
        }
        break;
      }
      default:
        // 忽略未知消息（向前兼容）。
        break;
    }
  }

  // 全局看门狗：即使脚本/连接卡住，也保证在 --timeout + 350ms 附近结束等待。
  watchdog = setTimeout(() => {
    terminal.resolve({
      kind: "timeout",
      code: "TIMEOUT",
      message: `注入整体超时（--timeout ${options.timeoutMs} ms）：连接、attach 或等待 lua_gettop 未在时限内完成`,
    });
  }, options.timeoutMs + WATCHDOG_GRACE_MS);

  try {
    // ── 1) 选择设备 ────────────────────────────────────────────────────────
    if (options.device !== null) {
      console.log(`[inject] 使用 Frida 指定设备：${options.device}`);
      let devices: FridaDevice[];
      try {
        devices = await withTimeout(frida.enumerateDevices(), stepBudget(2000), "enumerateDevices");
      } catch (error) {
        if (error instanceof TimeoutError) throw error;
        console.error(`[inject] 枚举 Frida 设备失败：${errorMessage(error)}`);
        printConnectionHelp(options);
        return EXIT.CONNECTION;
      }
      const listText = devices.map((item) => `${item.id}（${item.type ?? "?"}）`).join("、") || "（空）";
      const match =
        devices.find((item) => item.id === options.device) ??
        devices.find((item) => item.type === options.device) ??
        devices.find((item) => item.name === options.device);
      if (match === undefined) {
        console.error(`[inject] 找不到 --device "${options.device}"。当前 Frida 可见设备：${listText}`);
        printConnectionHelp(options);
        return EXIT.CONNECTION;
      }
      device = match;
      console.log(`[inject] 已选择设备：${device.id}（${device.type ?? "?"}）`);
    } else {
      console.log(`[inject] 连接 frida-server：${options.host}（默认经 adb forward 到设备的 27042）`);
      const dm = frida.getDeviceManager();
      deviceManager = dm;
      try {
        device = await withTimeout(dm.addRemoteDevice(options.host), stepBudget(options.timeoutMs), `连接 ${options.host}`);
        remoteAddress = options.host;
      } catch (error) {
        if (error instanceof TimeoutError) throw error;
        console.error(`[inject] 连接 frida-server 失败（${options.host}）：${errorMessage(error)}`);
        printConnectionHelp(options);
        return EXIT.CONNECTION;
      }
    }
    if (device === null) {
      console.error("[inject] 内部错误：没有可用设备");
      return EXIT.CONNECTION;
    }

    // ── 2) 确认进程存在（给出比 attach 更清晰的中文错误） ─────────────────────
    let processName = "";
    try {
      const processes = await withTimeout(device.enumerateProcesses(), stepBudget(1600), "enumerateProcesses");
      const target = processes.find((item) => item.pid === pid);
      if (target === undefined) {
        console.error(`[inject] 设备 ${device.id} 上不存在 PID ${pid} 的进程（游戏可能未启动或已重启换 PID）。`);
        const related = processes.filter((item) => /dontstarve|tencent|newhome/i.test(item.name ?? "")).slice(0, 6);
        if (related.length > 0) {
          console.error(`[inject] 设备上名字相关的进程：${related.map((item) => `${item.pid} ${item.name}`).join("；")}`);
        }
        printProcessHelp(options);
        return EXIT.PROCESS_NOT_FOUND;
      }
      processName = target.name;
      console.log(`[inject] 目标进程：PID ${pid}（${processName}），设备 ${device.id}`);
    } catch (error) {
      if (error instanceof TimeoutError) throw error;
      // 枚举进程失败不致命（有些设备/权限下不可用）：继续 attach，让 attach 的真实错误说话。
      console.log(`[inject] 提示：枚举进程失败（${errorMessage(error)}），仍继续尝试 attach PID ${pid}...`);
    }

    // ── 3) attach + 加载核心脚本 + 传源码 ────────────────────────────────────
    try {
      session = await withTimeout(device.attach(pid), stepBudget(Math.max(800, options.timeoutMs)), `attach PID ${pid}`);
    } catch (error) {
      if (error instanceof TimeoutError) throw error;
      const text = errorMessage(error);
      const lower = text.toLowerCase();
      if (lower.includes("process") && (lower.includes("not found") || lower.includes("unable to find") || lower.includes("no such process"))) {
        console.error(`[inject] attach 失败：找不到 PID ${pid} 的进程（${text}）。`);
        printProcessHelp(options);
        return EXIT.PROCESS_NOT_FOUND;
      }
      if (lower.includes("abi") || lower.includes("architecture") || lower.includes("mismatch")) {
        console.error(`[inject] attach 失败：ABI/架构不匹配（${text}）。`);
        console.error("[inject] 雷电 x86_64 上游戏跑在 ARM 转译层，frida-server 需与之匹配；见 collector/README.md 的 arm64/x86_64 备选方案。");
        return EXIT.CONNECTION;
      }
      console.error(`[inject] attach PID ${pid} 失败：${text}`);
      printConnectionHelp(options);
      return EXIT.CONNECTION;
    }
    if (session === null) throw new Error("attach 未返回 session");
    console.log("[inject] 已 attach；加载 lua_inject.js...");
    try {
      session.detached.connect((reason: unknown) => {
        if (!settled && !terminal.settled) {
          terminal.resolve({
            kind: "error",
            code: "SESSION_DETACHED",
            message: `与 PID ${pid} 的 Frida 会话在完成前被断开（reason=${String(reason)}）；游戏可能已退出或崩溃`,
          });
        }
      });
    } catch {
      /* 某些版本信号签名不同；忽略，不影响主流程 */
    }

    try {
      script = await withTimeout(session.createScript(coreSource, { name: "lua_inject.js" }), stepBudget(2000), "createScript");
    } catch (error) {
      if (error instanceof TimeoutError) throw error;
      console.error(`[inject] 创建 Frida 脚本失败：${errorMessage(error)}`);
      console.error("[inject] 请确认 frida Node 包与设备上的 frida-server 版本一致（推荐都用 17.32.1）。");
      return EXIT.FAILURE;
    }
    if (script === null) throw new Error("createScript 未返回 script");
    try {
      script.message.connect(onMessage);
      if (script.destroyed !== undefined) {
        script.destroyed.connect(() => {
          if (!settled && !terminal.settled) {
            terminal.resolve({ kind: "error", code: "SCRIPT_DESTROYED", message: "Frida 脚本在完成前被销毁" });
          }
        });
      }
      await withTimeout(script.load(), stepBudget(2000), "script.load");
    } catch (error) {
      if (error instanceof TimeoutError) throw error;
      console.error(`[inject] 加载 lua_inject.js 失败：${errorMessage(error)}`);
      return EXIT.FAILURE;
    }
    console.log("[inject] lua_inject.js 已加载，传入 Lua 源码；等待游戏线程调用 lua_gettop...");
    try {
      script.post({ type: "jh:source", payload: { source: luaSource, name: luaName, timeoutMs: jsTimeoutMs } });
    } catch (error) {
      console.error(`[inject] 向脚本传 Lua 源码失败：${errorMessage(error)}`);
      return EXIT.FAILURE;
    }

    // ── 4) 等待终态并给出清晰结果 ────────────────────────────────────────────
    const result = await terminal.promise;
    if (result.kind === "installed") {
      const flags = result.flags ?? {};
      const missingRequired = REQUIRED_FLAGS.filter((name) => flags[name] !== true);
      if (missingRequired.length > 0) {
        console.error(`[inject] 脚本报告已安装，但必需项校验仍未通过：${missingRequired.join(", ")}`);
        return EXIT.FAILURE;
      }
      const missingExtras = EXTRA_FLAGS.filter((name) => flags[name] !== true);
      console.log("[inject] agent installed 确认：EnterRoomRsp / TileNtf / WorldEntsInfoNtf / ChangeWorld 全部为 true。");
      if (missingExtras.length > 0) {
        console.log(`[inject] 注意：辅助监听 ${missingExtras.join("、")} = false（不影响 4 个必需捕获，仅少了诊断事件）。`);
      } else {
        console.log("[inject] 7 个监听全部注册成功。");
      }
      console.log("[inject] 钩子已自行摘除；正在 detach，游戏不会留下 Frida 钩子。");
      console.log("");
      console.log("[inject] 接下来（唯一手动步骤）：回到游戏，退出世界并重新进入你的沙盒世界。");
      console.log("[inject] 进入后设备 jhcap/ 会出现 EnterRoomRsp_*.json / WorldEntsInfoNtf_*.json / ChangeWorld_*.json 等；");
      console.log("[inject] 然后运行 scripts/capture.ps1 或按 README 用 adb pull + convert_capture.ts 转换。");
      return EXIT.OK;
    }
    if (result.kind === "agent-failed") {
      const missing = result.missing !== undefined && result.missing.length > 0 ? result.missing : [...REQUIRED_FLAGS];
      console.error("");
      console.error(`[inject] 监听安装不完整：必需项 ${missing.join("、")} 没有注册成功。`);
      console.error("[inject] 这通常表示 bot_agent.lua 的自动适配层没有命中本游戏的网络监听接口（并不代表注入失败）。");
      console.error("[inject] 请查看上方 [jhcap] / [lua] 诊断，把真实接口填入 collector/bot_agent.lua 顶部的");
      console.error("[inject] CONFIG.custom_register 或 CONFIG.manual_adapters 后重新注入（详见 collector/README.md）。");
      console.error("[inject] 本次会话已摘钩并 detach；游戏未受影响。");
      return EXIT.FAILURE;
    }
    if (result.kind === "timeout") {
      console.error(`[inject] 注入超时：${result.message ?? `等待 lua_gettop 触发超时（${options.timeoutMs} ms）`}`);
      printTimeoutHelp(options);
      return EXIT.TIMEOUT;
    }
    // kind === "error"
    console.error("");
    console.error(`[inject] 注入失败（${result.code ?? "INJECT_FAILED"}）：${result.message ?? "未知错误"}`);
    if (typeof result.detail === "string" && result.detail.trim().length > 0) {
      const detail = result.detail.trim();
      console.error(detail.length > 4000 ? `${detail.slice(0, 4000)}\n…（已截断）` : detail);
    }
    if (result.code === "NO_LIBXLUA" || result.code === "MISSING_EXPORTS") {
      console.error("[inject] 提示：请确认游戏是 Unity + xLua，libxlua.so 已加载且导出 lua_gettop / luaL_loadbufferx / lua_pcallk；");
      console.error("[inject] 雷电 x86_64 的 ARM 转译环境下若 attach 成功但找不到模块/导出，多半是 frida-server ABI 与转译进程不匹配（见指南 §3.3）。");
    } else if (result.code === "AGENT_NOT_INSTALLED") {
      console.error("[inject] 提示：Lua 已执行，但没看到 'agent installed:' 确认行。请查看上方 [lua] 日志（通常是 bot_agent.lua 语法/运行错误或打印被改写）。");
    } else if (result.code === "LUA_RUNTIME_ERROR") {
      console.error("[inject] 提示：注入的 Lua 运行出错（见上方 [lua] 日志的 LUA_RUNTIME_ERROR / traceback）。游戏状态未受影响。");
    }
    return EXIT.FAILURE;
  } catch (error) {
    // 超时 / 连接失败 / 进程不存在等统一归类为中文说明。
    if (error instanceof TimeoutError) {
      console.error(`[inject] 注入超时（--timeout ${options.timeoutMs} ms）：${errorMessage(error)}`);
      printTimeoutHelp(options);
      return EXIT.TIMEOUT;
    }
    const text = errorMessage(error);
    const lower = text.toLowerCase();
    if (lower.includes("process") && (lower.includes("not found") || lower.includes("unable to find") || lower.includes("no such process"))) {
      console.error(`[inject] 找不到 PID ${pid} 的进程：${text}`);
      printProcessHelp(options);
      return EXIT.PROCESS_NOT_FOUND;
    }
    if (lower.includes("abi") || lower.includes("architecture") || lower.includes("mismatch")) {
      console.error(`[inject] 注入失败：ABI/架构不匹配（${text}）。`);
      console.error("[inject] 见 collector/README.md：雷电 x86_64 需让 frida-server 匹配 ARM 转译进程，或改用原生 ARM 设备。");
      return EXIT.CONNECTION;
    }
    if (
      lower.includes("connection") ||
      lower.includes("connect") ||
      lower.includes("econnrefused") ||
      lower.includes("socket") ||
      lower.includes("device not found") ||
      lower.includes("unable to connect")
    ) {
      console.error(`[inject] 连接/设备失败：${text}`);
      printConnectionHelp(options);
      return EXIT.CONNECTION;
    }
    console.error(`[inject] 注入失败：${text}`);
    if (process.env.JH_DEBUG === "1" && error instanceof Error && error.stack) console.error(error.stack);
    return EXIT.FAILURE;
  } finally {
    settled = true;
    if (watchdog !== null) {
      clearTimeout(watchdog);
      watchdog = null;
    }
    // 无论成功/失败/超时：先 unload 脚本、detach 会话、移除远程设备，再返回退出码。
    await cleanup();
  }
}

/** 顶层编排：解析参数 → 读 Lua/核心脚本 → 加载 frida → 注入。返回退出码。 */
async function runCli(argv: readonly string[]): Promise<number> {
  let options: CliOptions;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`[参数错误] ${error.message}`);
      console.error("");
      console.error("用法：npx tsx collector/inject_lua.ts <lua文件> --pid <PID> [--host host:port] [--device id] [--timeout ms]");
      console.error("用 --help 查看完整说明。");
      return EXIT.USAGE;
    }
    throw error;
  }
  if (options.help) {
    console.log(HELP_TEXT);
    return EXIT.OK;
  }
  const luaAbs = path.resolve(process.cwd(), options.luaPath ?? "");
  let luaSource: string;
  try {
    luaSource = await readFile(luaAbs, "utf8");
  } catch (error) {
    console.error(`[inject] 无法读取 Lua 文件：${luaAbs}：${errorMessage(error)}`);
    console.error("[inject] 请确认路径正确；默认使用 collector/bot_agent.lua。");
    return EXIT.FAILURE;
  }
  if (luaSource.trim().length === 0) {
    console.error(`[inject] Lua 文件内容为空：${luaAbs}`);
    return EXIT.FAILURE;
  }
  const luaName = path.basename(luaAbs);
  if (options.emitScript !== null) {
    return await emitSelfContainedScript(options, luaSource, luaName, luaAbs);
  }

  let coreSource: string;
  try {
    coreSource = await readFile(CORE_SCRIPT_PATH, "utf8");
  } catch (error) {
    console.error(`[inject] 无法读取核心脚本：${CORE_SCRIPT_PATH}：${errorMessage(error)}`);
    console.error("[inject] 请确认 collector/lua_inject.js 与 inject_lua.ts 在同一目录。");
    return EXIT.FAILURE;
  }

  let frida: FridaModule;
  try {
    const loaded = await loadFrida();
    frida = loaded.frida;
  } catch (error) {
    if (error instanceof FridaUnavailableError) {
      printFridaUnavailable(error);
      return EXIT.FRIDA_UNAVAILABLE;
    }
    console.error(`[inject] 加载 frida 模块失败：${errorMessage(error)}`);
    return EXIT.FRIDA_UNAVAILABLE;
  }

  console.log(`[inject] 饥困荒野地图查询 · 一次性 Lua 注入（frida Node 绑定 ${frida.version ?? "?"}）`);
  console.log(`[inject] Lua 文件：${luaAbs}（${luaSource.length} 字符）；超时 ${options.timeoutMs} ms`);
  return await injectOnce({ frida, coreSource, luaSource, luaName, luaAbs, options, startedAt: Date.now() });
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined || entry.length === 0) return false;
  try {
    const normalize = (value: string): string => {
      const resolved = path.resolve(value);
      return process.platform === "win32" ? resolved.toLowerCase() : resolved;
    };
    return normalize(entry) === normalize(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      // 用 exit 而不是 exitCode：frida 的线程/句柄可能让事件循环保持存活，
      // 而所有输出在 cleanup 之后已同步刷新；保证在 4–6 秒预算内退出。
      process.exit(code);
    },
    (error: unknown) => {
      console.error(`[inject] 未预期的错误：${errorMessage(error)}`);
      if (process.env.JH_DEBUG === "1" && error instanceof Error && error.stack) console.error(error.stack);
      process.exit(EXIT.FAILURE);
    },
  );
}

// 给测试/复用保留的导出（直接运行本文件时不会用到）。
export { parseArgs, parseHost, runCli, injectOnce, emitSelfContainedScript, loadFrida, EXIT, HELP_TEXT };
export type { CliOptions, FridaModule };

