"use strict";

/**
 * collector/lua_inject.js — 荒野图志 · Frida 17.x 一次性 Lua 注入核心
 * ============================================================================
 * 目标：不重启游戏、不常驻任何钩子。把调用方传入的 Lua 源码在游戏线程上、在游戏
 * 自己的 Lua 5.3.5（xLua）状态里执行一次（用于注册纯 Lua 的网络消息监听），随即卸载
 * lua_gettop 钩子并把结果通过 Frida message 回传给宿主（collector/inject_lua.ts）。
 *
 * 工作方式
 * --------
 * 1. 只 hook `libxlua.so` 的 `lua_gettop`（很轻的栈查询函数，游戏每帧都会调用）。
 * 2. 首次触发时从 `args[0]` 读取 `lua_State *`（Frida 的 Interceptor 在 Android
 *    x86_64 / arm64 上都会把第一个参数以 NativePointer 形式给我们，无需手工读寄存器）。
 * 3. 在**同一个游戏线程、同一个 lua_State** 上调用：
 *        luaL_loadbufferx(L, wrapper, len, "@bot_agent.lua", "t")
 *        lua_pcallk(L, 0, LUA_MULTRET, 0, 0, NULL)
 *    其中 wrapper 是纯 Lua 的引导代码（由本文件生成），它：
 *      - 用 load(用户源码, "@文件名", "t", _ENV) 编译用户源码；用户的源码以 long string
 *        形式嵌在 wrapper 里，**不是硬编码在本文件中**（由宿主经 script.post 或自包含
 *        bundle 的 __JH_LUA_SOURCE__ 传入）；
 *      - 临时接管全局 print / warn，把输出收集进表，执行完恢复原函数；
 *      - 用 xpcall 包住用户 chunk，错误时带 traceback 兜底，保证异常不会穿透到游戏；
 *      - 返回 (日志文本, "ok"|"error") 两个字符串，JS 侧用 lua_tolstring 读回。
 * 4. 读完结果后 `lua_settop(L, baseTop)` 恢复进入钩子前的 Lua 栈；然后立刻
 *    `hook.detach()` / `Interceptor.detachAll()`，并发送 agent installed / done 消息。
 *    宿主收到后 unload Script 并 detach Session。游戏进程不残留钩子。
 *
 * 与宿主（collector/inject_lua.ts）的消息协议（全部经 Frida send() 发出）
 * --------------------------------------------------------------------
 *   {type:"jh:ready", agent, version, pid, arch, frida}
 *   {type:"jh:captured", state:"0x...", threadId, module}
 *   {type:"jh:log", line}                       Lua print/warn 的每一行（原样）
 *   {type:"jh:installed", line, flags, required, missing}   agent installed 且 4 项必需=true
 *   {type:"jh:agent-failed", line, flags, required, missing} 安装行存在但必需项有 false
 *   {type:"jh:error", code, message, detail?}
 *   {type:"jh:timeout", code:"TIMEOUT", message, timeoutMs}
 *   {type:"jh:done", ok:true|false, code?}
 *
 * 两种传源码方式（二选一）
 * ------------------------
 *   A. 宿主模式（collector/inject_lua.ts）：Script.load() 之后
 *        script.post({type:"jh:source", payload:{source, name, timeoutMs}})
 *      （也接受 rpc.exports.start(source, options)，但 CLI 用 post）。
 *   B. frida-tools 兜底：`inject_lua.ts --emit-script <path>` 会把
 *        globalThis.__JH_LUA_SOURCE__ = "..."; globalThis.__JH_CONFIG__ = {...};
 *      拼在本文件前面，生成自包含脚本，再用
 *        frida -H 127.0.0.1:27042 -p <PID> -l <path>
 *      加载（看到 agent installed: ... 后 Ctrl-C 退出 frida CLI；钩子已在执行完自摘）。
 *
 * 为什么 hook lua_gettop 而不是 lua_pcallk / luaL_loadbufferx
 * ---------------------------------------------------------
 *   - 这几个符号在 xLua（Lua 5.3.5 源码直编）里都未剥离；lua_gettop 是叶子函数，
 *     在它入口处栈处于稳定状态，借它的 L 执行一次 load+pcall 对游戏最温和；
 *   - 只 hook 一次、执行完立即 detach，不改变 lua_gettop 的返回值（栈恢复后原函数
 *     照常返回同样的 top），不破坏游戏。
 *
 * 关键假设 / 未实机验证点（请与 collector/README.md 一起看）
 * ---------------------------------------------------------
 *   - 目标库名 `libxlua.so`（指南/反查结论）。找不到时依次退而求其次：枚举名字含
 *     "xlua" 的模块 → 枚举导出 `lua_gettop` 的模块；并在 jh:armed 消息里报告实际选中的模块。
 *   - 导出签名按 Lua 5.3.5：luaL_loadbufferx(L, buff, sz, name, mode)、
 *     lua_pcallk(L, nargs, nresults, errfunc, ctx, k)、lua_tolstring(L, idx, len)、
 *     lua_settop(L, idx)、lua_checkstack(L, n)（可选）。若无 x 版加载函数/无 k 版
 *     pcall，则自动退回 luaL_loadbuffer / lua_pcall（5.3 同样导出）。
 *   - 在 lua_gettop 的 onEnter 里调用 luaL_loadbufferx/lua_pcallk 属于“在 C 函数入口
 *     重入 Lua API”。只要 Lua 栈有空间、状态不在 GC/错误处理临界区，这是安全的；
 *     游戏运行中每帧大量 lua_gettop 调用都满足，但**没有在真实游戏/雷电模拟器上验证**。
 *   - 本注入不会中断正在执行的 Lua（超时只覆盖“等待 lua_gettop 触发”和宿主整体
 *     时限）；注入的 Lua 源码必须短小、不阻塞（bot_agent.lua 只做注册）。
 *   - Frida 17 移除了静态 Module.findExportByName 等；这里优先用 Frida 17 的
 *     实例 API（module.findExportByName / Process.findModuleByName），旧写法只作兜底。
 *   - 纯 Lua 闭包写文件不依赖本脚本在线：执行完即断开，后续监听回调由游戏自己调用。
 *
 * 自测：本文件配套的纯函数（buildWrapper 等）与消息状态机在 `.tmp-collector/` 用
 * Node 模拟 Frida 环境测试过；wrapper 在真实 Lua 5.3 运行时（lupa lua53）里跑过
 * bot_agent.lua。真实 Frida attach / 导出解析 / 转译 ABI 尚未实机验证。
 */

/* global send, recv, rpc, setTimeout, clearTimeout, Interceptor, Module, Process, Memory, NativeFunction, ptr */

var AGENT_NAME = "jhcap-lua-inject";
var AGENT_VERSION = "1.0.0";
var DEFAULT_TIMEOUT_MS = 5000;
var MIN_TIMEOUT_MS = 500;
var MAX_TIMEOUT_MS = 120000;
var SOURCE_WAIT_MS = 15000;
var REQUIRED_FLAGS = ["EnterRoomRsp", "TileNtf", "WorldEntsInfoNtf", "ChangeWorld"];
var LUA_MULTRET = -1;

/** 运行时状态（全部集中在对象里，方便 teardown 与测试）。 */
var JH = {
  started: false,
  armed: false,
  busy: false,
  done: false,
  source: null,
  sourceName: "bot_agent.lua",
  timeoutMs: DEFAULT_TIMEOUT_MS,
  hook: null,
  timer: null,
  sourceWaitTimer: null,
  moduleName: null,
  moduleBase: null,
  capturedState: null,
  native: null,
  buffers: [],
};

// ─────────────────────────────────────────────────────────────────────────────
// 基础工具
// ─────────────────────────────────────────────────────────────────────────────

function errorText(error) {
  if (error === null || error === undefined) return String(error);
  if (error instanceof Error) return error.message + (error.stack ? "\n" + error.stack : "");
  try {
    return String(error);
  } catch (_) {
    return "unknown error";
  }
}

/** 通过 Frida send() 回传消息；宿主断开后 send 可能抛错，直接忽略。 */
function emit(type, fields) {
  var message = { type: type };
  if (fields) {
    var keys = Object.keys(fields);
    for (var i = 0; i < keys.length; i += 1) message[keys[i]] = fields[keys[i]];
  }
  try {
    if (typeof send === "function") send(message);
  } catch (_) {
    /* 宿主已经 detach，忽略 */
  }
}

function safeProcessId() {
  try {
    if (typeof Process !== "undefined" && Process !== null && typeof Process.id === "number") return Process.id;
  } catch (_) {}
  return -1;
}

function safeArch() {
  try {
    if (typeof Process !== "undefined" && Process !== null && typeof Process.arch === "string") return Process.arch;
  } catch (_) {}
  return "unknown";
}

function safeFridaVersion() {
  try {
    if (typeof Frida !== "undefined" && Frida !== null) return String(Frida.version);
  } catch (_) {}
  return "unknown";
}

function safeThreadId() {
  try {
    if (typeof Process !== "undefined" && Process !== null && typeof Process.getCurrentThreadId === "function") {
      return Process.getCurrentThreadId();
    }
  } catch (_) {}
  return -1;
}

/**
 * 计算 UTF-8 字节长度。JS 的 String.length 是 UTF-16 码元数；Lua 源码里的中文注释
 * 必须按 UTF-8 字节数传给 luaL_loadbufferx（Memory.allocUtf8String 写入的也是 UTF-8）。
 */
function utf8ByteLength(text) {
  var bytes = 0;
  for (var i = 0; i < text.length; i += 1) {
    var code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      // 代理对 → 4 字节（跳过低位代理）
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** 生成 Lua 字符串字面量（双引号，转义反斜杠/引号/换行/回车/控制字符）。 */
function luaQuote(text) {
  var escaped = "";
  for (var i = 0; i < text.length; i += 1) {
    var ch = text.charAt(i);
    var code = text.charCodeAt(i);
    if (ch === "\\") escaped += "\\\\";
    else if (ch === '"') escaped += '\\"';
    else if (ch === "\n") escaped += "\\n";
    else if (ch === "\r") escaped += "\\r";
    else if (ch === "\t") escaped += "\\t";
    else if (code < 0x20 || code === 0x7f) escaped += "\\" + code;
    else escaped += ch;
  }
  return '"' + escaped + '"';
}

/**
 * 把任意 Lua 源码包成 Lua 5.3 long string：`[===[ ... ]===]`。
 * 自动选一个不会与正文冲突的等号层数（正文里不出现 `]=…=]` 关闭序列），
 * 因此源码里包含任意 `]]`、`]=]`、`[=[` 都不会提前结束字符串。
 */
function luaLongString(text) {
  var level = 0;
  var closing = "]" + "]";
  while (text.indexOf(closing) !== -1) {
    level += 1;
    closing = "]" + new Array(level + 1).join("=") + "]";
  }
  var eq = new Array(level + 1).join("=");
  var body = text;
  if (!/\n$/.test(body)) body += "\n";
  return "[" + eq + "[\n" + body + "]" + eq + "]";
}

/**
 * 生成注入用 Lua 引导源码。要点：
 *   - 先接管 print/warn 收集日志，执行完/出错都恢复，避免污染游戏全局；
 *   - xpcall + debug.traceback 兜底，用户源码报错不会突破 pcall 到游戏；
 *   - 返回 (日志文本, "ok"|"error")；JS 负责逐行回传并解析 `agent installed:`。
 */
function buildWrapper(source, chunkName) {
  var name = chunkName || "bot_agent.lua";
  var sourceLiteral = luaLongString(source);
  var quotedName = luaQuote("@" + name);

  var lines = [
    "-- jhcap injected wrapper (generated by collector/lua_inject.js; do not edit)",
    "local __jh_source = " + sourceLiteral,
    "local __jh_logs = {}",
    "local __jh_orig_print = print",
    "local __jh_orig_warn = rawget(_G, 'warn')",
    "local function __jh_capture(...)",
    "  local n = select('#', ...)",
    "  local parts = {}",
    "  for i = 1, n do parts[i] = tostring(select(i, ...)) end",
    "  __jh_logs[#__jh_logs + 1] = table.concat(parts, '\\t')",
    "end",
    "print = function(...)",
    "  __jh_capture(...)",
    "  if __jh_orig_print then pcall(__jh_orig_print, ...) end",
    "end",
    "if type(__jh_orig_warn) == 'function' then",
    "  warn = function(...)",
    "    __jh_capture(...)",
    "    pcall(__jh_orig_warn, ...)",
    "  end",
    "end",
    "local __jh_ok, __jh_err = xpcall(function()",
    "  if type(load) ~= 'function' then",
    "    error('LUA_LOAD_ERROR: load() is not available in this Lua state', 0)",
    "  end",
    "  local __jh_chunk, __jh_lerr = load(__jh_source, " + quotedName + ", 't', _ENV)",
    "  if not __jh_chunk then",
    "    error('LUA_LOAD_ERROR: ' .. tostring(__jh_lerr), 0)",
    "  end",
    "  return __jh_chunk()",
    "end, function(err)",
    "  if type(debug) == 'table' and type(debug.traceback) == 'function' then",
    "    local ok, trace = pcall(debug.traceback, tostring(err), 2)",
    "    if ok then return trace end",
    "  end",
    "  return tostring(err)",
    "end)",
    "print = __jh_orig_print",
    "if __jh_orig_warn ~= nil then warn = __jh_orig_warn end",
    "if not __jh_ok then",
    "  __jh_logs[#__jh_logs + 1] = 'LUA_RUNTIME_ERROR: ' .. tostring(__jh_err)",
    "  return table.concat(__jh_logs, '\\n'), 'error'",
    "end",
    "return table.concat(__jh_logs, '\\n'), 'ok'",
  ];
  return lines.join("\n") + "\n";
}

// ─────────────────────────────────────────────────────────────────────────────
// 模块 / 导出解析（Frida 17 实例 API 优先；旧静态 API 只做兜底）
// ─────────────────────────────────────────────────────────────────────────────

/** 在指定模块里找导出；兼容 Frida 17 的 module.findExportByName 与旧版静态写法。 */
function findExport(module, symbolName) {
  if (module && typeof module.findExportByName === "function") {
    try {
      var pointer = module.findExportByName(symbolName);
      if (pointer !== null && pointer !== undefined) return pointer;
    } catch (_) {}
  }
  // 兜底：Frida < 17 的静态 API（Frida 17 已移除；typeof 检查不会触发异常）。
  try {
    if (typeof Module !== "undefined" && Module !== null && typeof Module.findExportByName === "function") {
      var legacy = Module.findExportByName(module ? module.name : null, symbolName);
      if (legacy !== null && legacy !== undefined) return legacy;
    }
  } catch (_) {}
  // 兜底：Frida 17 的全局导出查找（符号在哪个模块都能找到）。
  try {
    if (typeof Module !== "undefined" && Module !== null && typeof Module.getGlobalExportByName === "function") {
      var globalPointer = Module.getGlobalExportByName(symbolName);
      if (globalPointer !== null && globalPointer !== undefined) return globalPointer;
    }
  } catch (_) {}
  return null;
}

/**
 * 查找 xLua 的 Lua 核心库：
 *   1) 精确 libxlua.so；
 *   2) 名字包含 xlua 的模块；
 *   3) 任何导出 lua_gettop 的模块（记录方式，便于诊断）。
 */
function findXluaModule() {
  if (typeof Process === "undefined" || Process === null) return null;
  try {
    if (typeof Process.findModuleByName === "function") {
      var exact = Process.findModuleByName("libxlua.so");
      if (exact !== null && exact !== undefined) {
        return { module: exact, how: "exact:libxlua.so" };
      }
    }
  } catch (_) {}

  var modules = [];
  try {
    if (typeof Process.enumerateModules === "function") modules = Process.enumerateModules() || [];
  } catch (_) {
    modules = [];
  }

  for (var i = 0; i < modules.length; i += 1) {
    var name = String(modules[i].name || "");
    if (/xlua/i.test(name)) return { module: modules[i], how: "name~xlua" };
  }

  // 最后兜底：枚举所有模块的导出，谁有 lua_gettop 就用谁。
  var fallback = null;
  for (var j = 0; j < modules.length; j += 1) {
    var candidate = modules[j];
    if (findExport(candidate, "lua_gettop") !== null) {
      var candidateName = String(candidate.name || "");
      if (/lua/i.test(candidateName)) return { module: candidate, how: "exports:lua_gettop(lua-name)" };
      if (fallback === null) fallback = candidate;
    }
  }
  if (fallback !== null) return { module: fallback, how: "exports:lua_gettop" };
  return null;
}

/**
 * 解析所需导出地址。必需：lua_gettop、loadbuffer(x)、pcall(k)、lua_tolstring、lua_settop；
 * 可选：lua_checkstack（有则先确保栈空间）。
 * 返回 {gettop, load, loadKind:"x"|"plain", pcall, pcallKind:"k"|"plain", tolstring, settop, checkstack} 或 {error}。
 */
function resolveLuaApi(module) {
  var addresses = {
    gettop: findExport(module, "lua_gettop"),
    loadX: findExport(module, "luaL_loadbufferx"),
    loadPlain: findExport(module, "luaL_loadbuffer"),
    pcallK: findExport(module, "lua_pcallk"),
    pcallPlain: findExport(module, "lua_pcall"),
    tolstring: findExport(module, "lua_tolstring"),
    settop: findExport(module, "lua_settop"),
    checkstack: findExport(module, "lua_checkstack"),
  };
  var missing = [];
  if (addresses.gettop === null) missing.push("lua_gettop");
  if (addresses.loadX === null && addresses.loadPlain === null) missing.push("luaL_loadbufferx / luaL_loadbuffer");
  if (addresses.pcallK === null && addresses.pcallPlain === null) missing.push("lua_pcallk / lua_pcall");
  if (addresses.tolstring === null) missing.push("lua_tolstring");
  if (addresses.settop === null) missing.push("lua_settop");
  if (missing.length > 0) {
    return {
      error:
        "所选模块缺少 Lua 5.3 C API 导出：" +
        missing.join("、") +
        "。请确认这是 libxlua.so（Lua 5.3.5），并检查符号是否被裁剪/混淆。",
    };
  }
  return {
    gettop: addresses.gettop,
    load: addresses.loadX !== null ? addresses.loadX : addresses.loadPlain,
    loadKind: addresses.loadX !== null ? "x" : "plain",
    pcall: addresses.pcallK !== null ? addresses.pcallK : addresses.pcallPlain,
    pcallKind: addresses.pcallK !== null ? "k" : "plain",
    tolstring: addresses.tolstring,
    settop: addresses.settop,
    checkstack: addresses.checkstack,
  };
}

function buildNativeFunctions(api) {
  var natives = {};
  natives.gettop = new NativeFunction(api.gettop, "int", ["pointer"]);
  natives.load = new NativeFunction(
    api.load,
    "int",
    api.loadKind === "x"
      ? ["pointer", "pointer", "size_t", "pointer", "pointer"]
      : ["pointer", "pointer", "size_t", "pointer"],
  );
  natives.pcall = new NativeFunction(
    api.pcall,
    "int",
    api.pcallKind === "k"
      ? ["pointer", "int", "int", "int", "int64", "pointer"]
      : ["pointer", "int", "int", "int"],
  );
  natives.tolstring = new NativeFunction(api.tolstring, "pointer", ["pointer", "int", "pointer"]);
  natives.settop = new NativeFunction(api.settop, "void", ["pointer", "int"]);
  natives.checkstack =
    api.checkstack !== null && api.checkstack !== undefined
      ? new NativeFunction(api.checkstack, "int", ["pointer", "int"])
      : null;
  return natives;
}

/** 读取 Lua 栈上 idx 处的字符串（lua_tolstring 会把数字原地转字符串，正合需要）。 */
function readLuaString(statePtr, index) {
  if (JH.native === null || JH.native === undefined) return "";
  var valuePtr;
  try {
    valuePtr = JH.native.tolstring(statePtr, index, ptr(0));
  } catch (_) {
    return "";
  }
  if (valuePtr === null || valuePtr === undefined || typeof valuePtr.isNull !== "function" || valuePtr.isNull()) {
    return "";
  }
  try {
    return valuePtr.readUtf8String();
  } catch (_) {
    return "";
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// `agent installed:` 行解析
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 解析形如
 *   agent installed: EnterRoomRsp=true TileNtf=true WorldEntsInfoNtf=true ChangeWorld=true Extra=true
 * 的安装确认行，返回 {line, flags, required, missing, installed}。
 */
function parseInstalledLine(lines) {
  var line = null;
  for (var i = 0; i < lines.length; i += 1) {
    if (/^\s*agent installed\s*:/i.test(lines[i])) {
      line = lines[i];
      break;
    }
  }
  if (line === null) return null;
  var flags = {};
  var pattern = /([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(true|false)/g;
  var match;
  while ((match = pattern.exec(line)) !== null) flags[match[1]] = match[2] === "true";
  var missing = [];
  for (var j = 0; j < REQUIRED_FLAGS.length; j += 1) {
    if (flags[REQUIRED_FLAGS[j]] !== true) missing.push(REQUIRED_FLAGS[j]);
  }
  return {
    line: line,
    flags: flags,
    required: REQUIRED_FLAGS.slice(),
    missing: missing,
    installed: missing.length === 0,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 清理 / 失败 / 超时
// ─────────────────────────────────────────────────────────────────────────────

function clearTimer(timerKey) {
  var handle = JH[timerKey];
  JH[timerKey] = null;
  if (handle !== null && handle !== undefined) {
    try {
      clearTimeout(handle);
    } catch (_) {}
  }
}

/** 立即摘钩并清掉所有定时器（幂等）。只影响本脚本安装的 Interceptor 钩子。 */
function teardown() {
  clearTimer("timer");
  clearTimer("sourceWaitTimer");
  JH.armed = false;
  var hook = JH.hook;
  JH.hook = null;
  if (hook !== null && hook !== undefined) {
    try {
      if (typeof hook.detach === "function") hook.detach();
    } catch (_) {}
  }
  try {
    if (typeof Interceptor !== "undefined" && Interceptor !== null && typeof Interceptor.detachAll === "function") {
      Interceptor.detachAll();
    }
  } catch (_) {}
}

/** 终止性失败：摘钩 → 发 jh:error → 发 jh:done(ok:false)。幂等。 */
function failInjection(code, message, detail) {
  if (JH.done) return;
  JH.done = true;
  teardown();
  var fields = { code: code, message: String(message) };
  if (detail !== undefined && detail !== null) fields.detail = String(detail).slice(0, 4000);
  emit("jh:error", fields);
  emit("jh:done", { ok: false, code: code });
}

/** 等待 lua_gettop 触发超时。 */
function onInjectTimeout() {
  if (JH.done) return;
  JH.done = true;
  teardown();
  var message =
    "等待 libxlua.so 的 lua_gettop 调用超时（" +
    JH.timeoutMs +
    " ms）：游戏可能不在前台，或本局游戏尚未进入世界/尚未初始化 Lua。请把游戏切回前台（停在任意世界）后重试。";
  emit("jh:timeout", { code: "TIMEOUT", message: message, timeoutMs: JH.timeoutMs });
  emit("jh:done", { ok: false, code: "TIMEOUT" });
}

// ─────────────────────────────────────────────────────────────────────────────
// 启动 & 执行
// ─────────────────────────────────────────────────────────────────────────────

function clampTimeout(value) {
  var parsed = Number(value);
  if (!isFinite(parsed) || parsed <= 0) return DEFAULT_TIMEOUT_MS;
  if (parsed < MIN_TIMEOUT_MS) return MIN_TIMEOUT_MS;
  if (parsed > MAX_TIMEOUT_MS) return MAX_TIMEOUT_MS;
  return Math.floor(parsed);
}

function sanitizeSourceName(name) {
  var value = name === undefined || name === null ? "bot_agent.lua" : String(name);
  var parts = value.replace(/\\/g, "/").split("/");
  var base = parts.length > 0 ? parts[parts.length - 1] : "";
  base = base.replace(/[\u0000-\u001f]/g, "").trim();
  return base.length > 0 ? base : "bot_agent.lua";
}

/**
 * 开始一次注入：解析模块/导出 → 分配 wrapper 内存 → 安装 lua_gettop 钩子 → 定时器。
 * 只在首次收到源码时调用；重复调用会被忽略。
 */
function start(source, options) {
  if (JH.started || JH.done) return false;
  var opts = options && typeof options === "object" ? options : {};
  JH.sourceName = sanitizeSourceName(opts.name);
  JH.timeoutMs = clampTimeout(opts.timeoutMs);
  if (typeof source !== "string" || source.length === 0) {
    failInjection("EMPTY_SOURCE", "传入的 Lua 源码为空（需要 bot_agent.lua 的完整文本）");
    return false;
  }

  clearTimer("sourceWaitTimer");
  JH.started = true;
  JH.source = source;

  var found = null;
  try {
    found = findXluaModule();
  } catch (error) {
    failInjection("MODULE_LOOKUP_FAILED", "枚举模块时出错：" + errorText(error));
    return false;
  }
  if (found === null || found.module === null || found.module === undefined) {
    failInjection(
      "NO_LIBXLUA",
      "没有找到 libxlua.so（也没有找到名字含 xlua 或导出 lua_gettop 的模块）。" +
        "请确认游戏是 Unity + xLua 版本，且 libxlua.so 已随游戏启动加载。",
      "已枚举 " + safeModuleCount() + " 个模块",
    );
    return false;
  }

  var module = found.module;
  var moduleName = String(module.name || "libxlua.so");
  JH.moduleName = moduleName;
  try {
    JH.moduleBase = module.base ? module.base.toString() : null;
  } catch (_) {
    JH.moduleBase = null;
  }

  var api;
  try {
    api = resolveLuaApi(module);
  } catch (error) {
    failInjection("EXPORT_LOOKUP_FAILED", "解析 Lua 导出时出错：" + errorText(error));
    return false;
  }
  if (api.error) {
    failInjection("MISSING_EXPORTS", api.error, "模块：" + moduleName);
    return false;
  }

  try {
    JH.native = buildNativeFunctions(api);
  } catch (error) {
    failInjection("NATIVE_FUNCTION_FAILED", "创建 NativeFunction 失败：" + errorText(error));
    return false;
  }

  // 预先把 wrapper / chunk 名 / mode 分配成原生内存；保留引用避免被 GC。
  var wrapperSource;
  try {
    wrapperSource = buildWrapper(source, JH.sourceName);
    var wrapperBytes = utf8ByteLength(wrapperSource);
    var sourceMemory = Memory.allocUtf8String(wrapperSource);
    var nameMemory = Memory.allocUtf8String("@" + JH.sourceName);
    var modeMemory = Memory.allocUtf8String("t");
    JH.buffers = [sourceMemory, nameMemory, modeMemory];
    JH.wrapperInfo = {
      bytes: wrapperBytes,
      lines: wrapperSource.split("\n").length,
      chunkName: "@" + JH.sourceName,
      // 记录实际选中的导出变体，callLoad / callPcall 按参数个数分派。
      loadKind: api.loadKind,
      pcallKind: api.pcallKind,
    };
  } catch (error) {
    failInjection("WRAPPER_BUILD_FAILED", "生成/分配 Lua 引导代码失败：" + errorText(error));
    return false;
  }

  try {
    JH.hook = Interceptor.attach(api.gettop, {
      onEnter: function (args) {
        onLuaGetTop(args);
      },
    });
  } catch (error) {
    failInjection(
      "HOOK_FAILED",
      "Interceptor.attach(lua_gettop) 失败：" + errorText(error) + "。请确认 frida-server 与目标进程 ABI 匹配（x86_64/arm64 转译问题见指南 3.3）。",
    );
    return false;
  }

  JH.armed = true;
  emit("jh:armed", {
    module: moduleName,
    moduleBase: JH.moduleBase,
    moduleLookup: found.how,
    loadApi: api.loadKind === "x" ? "luaL_loadbufferx" : "luaL_loadbuffer",
    pcallApi: api.pcallKind === "k" ? "lua_pcallk" : "lua_pcall",
    checkstack: api.checkstack !== null && api.checkstack !== undefined,
    wrapperBytes: JH.wrapperInfo.bytes,
    timeoutMs: JH.timeoutMs,
    threadId: safeThreadId(),
  });

  JH.timer = setTimeout(function () {
    onInjectTimeout();
  }, JH.timeoutMs);
  return true;
}

function safeModuleCount() {
  try {
    if (typeof Process !== "undefined" && Process !== null && typeof Process.enumerateModules === "function") {
      return (Process.enumerateModules() || []).length;
    }
  } catch (_) {}
  return -1;
}

/**
 * lua_gettop 的 onEnter 入口。
 * 重入保护：在注入执行期间（JH.busy=true），Lua API 内部/用户代码再次调用 lua_gettop
 * 会直接放行原函数（不重复注入）；JH.done 之后钩子已摘除。
 */
function onLuaGetTop(args) {
  if (JH.busy || JH.done || !JH.armed) return;
  var statePtr = args && args.length > 0 ? args[0] : null;
  if (statePtr === null || statePtr === undefined) return;
  if (typeof statePtr.isNull !== "function") {
    // 正常 Frida 17 下 args[0] 已是 NativePointer；这里只是防御性兜底。
    try {
      statePtr = ptr(statePtr);
    } catch (_) {
      return;
    }
  }
  if (statePtr.isNull()) return;

  JH.busy = true;
  var stateText = "";
  try {
    stateText = statePtr.toString();
    JH.capturedState = stateText;
    emit("jh:captured", { state: stateText, threadId: safeThreadId(), module: JH.moduleName });
    executeInLua(statePtr, stateText);
  } catch (error) {
    failInjection("INJECT_EXCEPTION", "在 lua_gettop 钩子中执行注入时发生异常：" + errorText(error), error && error.stack ? error.stack : undefined);
  } finally {
    JH.busy = false;
  }
}

/**
 * 在游戏线程/游戏 lua_State 上执行 wrapper。任何路径都保证：
 *   - 读取结果（日志、状态）复制成 JS 字符串后再动栈；
 *   - finally 里 lua_settop(L, baseTop) 恢复进入前的栈顶；
 *   - 结束后 finishExecution() 摘钩并回传消息。
 */
function executeInLua(statePtr, stateText) {
  var baseTop = -1;
  var logsText = "";
  var luaStatus = "ok";
  var failure = null;
  var topAfter = -1;
  var resultCount = 0;

  try {
    if (JH.native.checkstack !== null) {
      // 给 load/pcall 预留 16 个栈槽（LUA_MINSTACK 默认 20；这里只是保险）。
      var stackOk = 0;
      try {
        stackOk = JH.native.checkstack(statePtr, 16);
      } catch (_) {
        stackOk = 1;
      }
      if (stackOk === 0) {
        failure = {
          code: "LUA_STACK",
          message: "lua_checkstack 返回 0：游戏 Lua 栈空间不足，放弃本次注入（未修改栈）。",
        };
      }
    }

    if (failure === null) {
      baseTop = JH.native.gettop(statePtr);
      var sourceMemory = JH.buffers[0];
      var nameMemory = JH.buffers[1];
      var modeMemory = JH.buffers[2];
      var loadStatus;
      if (JH.wrapperInfo && JH.native.load !== null) {
        // 这里通过 wrapper 的 UTF-8 字节数显式传长度（不能直接用 JS 字符数）。
        loadStatus = callLoad(statePtr, sourceMemory, JH.wrapperInfo.bytes, nameMemory, modeMemory);
      } else {
        loadStatus = -1;
      }
      if (loadStatus !== 0) {
        var loadError = readLuaString(statePtr, -1);
        failure = {
          code: "LUA_LOAD_FAILED",
          message: "luaL_loadbufferx 加载 wrapper 失败（返回码 " + loadStatus + "）：" + (loadError || "（无法读取错误信息）"),
          detail: loadError,
        };
      } else {
        var callStatus = callPcall(statePtr);
        if (callStatus !== 0) {
          var callError = readLuaString(statePtr, -1);
          failure = {
            code: "LUA_PCALL_FAILED",
            message: "lua_pcallk 执行 wrapper 失败（返回码 " + callStatus + "）：" + (callError || "（无法读取错误信息）"),
            detail: callError,
          };
        } else {
          topAfter = JH.native.gettop(statePtr);
          resultCount = topAfter - baseTop;
          if (resultCount >= 2) {
            logsText = readLuaString(statePtr, baseTop + 1);
            luaStatus = readLuaString(statePtr, baseTop + 2);
          } else if (resultCount === 1) {
            logsText = readLuaString(statePtr, baseTop + 1);
          } else {
            failure = {
              code: "LUA_NO_RESULT",
              message: "Lua 执行完成但没有返回 (日志, 状态) 结果（栈上新增 " + resultCount + " 个值）",
            };
          }
        }
      }
    }
  } catch (error) {
    failure = {
      code: "INJECT_EXCEPTION",
      message: "在游戏线程执行 Lua 时发生异常：" + errorText(error),
      detail: error && error.stack ? error.stack : undefined,
    };
  } finally {
    // 关键：不管成功/失败，把 Lua 栈恢复到进入前，原 lua_gettop 的返回值不受影响。
    if (baseTop >= 0) {
      try {
        JH.native.settop(statePtr, baseTop);
      } catch (restoreError) {
        if (failure === null) {
          failure = {
            code: "STACK_RESTORE_FAILED",
            message: "lua_settop 恢复栈失败：" + errorText(restoreError),
          };
        }
      }
    }
  }

  // 栈已恢复；把结果复制成 JS 值后再摘钩、发消息（避免任何后续 Lua API 依赖）。
  finishExecution({ logsText: logsText, luaStatus: luaStatus, failure: failure, resultCount: resultCount, stateText: stateText });
}

/** 调用 luaL_loadbufferx 或 luaL_loadbuffer（参数个数不同，封装一下）。 */
function callLoad(statePtr, sourcePtr, byteLength, namePtr, modePtr) {
  if (JH.wrapperInfo && JH.wrapperInfo.loadKind === "plain") {
    return JH.native.load(statePtr, sourcePtr, byteLength, namePtr);
  }
  return JH.native.load(statePtr, sourcePtr, byteLength, namePtr, modePtr);
}

function callPcall(statePtr) {
  if (JH.wrapperInfo && JH.wrapperInfo.pcallKind === "plain") {
    return JH.native.pcall(statePtr, 0, LUA_MULTRET, 0);
  }
  return JH.native.pcall(statePtr, 0, LUA_MULTRET, 0, 0, ptr(0));
}

/**
 * 收尾：摘钩 → 逐行回传 Lua 日志 → 解析 agent installed → 发终态消息。
 * 所有失败路径都只发一次终态；JH.done 在 teardown 前就置位，避免定时器再触发。
 */
function finishExecution(result) {
  if (JH.done) return;
  JH.done = true;
  teardown();

  var rawLogs = result && typeof result.logsText === "string" ? result.logsText : "";
  var lines = [];
  if (rawLogs.length > 0) {
    var parts = rawLogs.split(/\r?\n/);
    for (var i = 0; i < parts.length; i += 1) {
      // 保留有内容的行（包括缩进的 traceback）；跳过纯空行。
      if (parts[i].length > 0) lines.push(parts[i]);
    }
  }

  // 先把 Lua 的 print/warn 输出原样发回去（宿主逐行打印）。
  for (var j = 0; j < lines.length; j += 1) emit("jh:log", { line: lines[j] });

  var failure = result ? result.failure : null;
  if (failure !== null && failure !== undefined) {
    emit("jh:error", {
      code: failure.code || "INJECT_FAILED",
      message: failure.message || "注入失败",
      detail: failure.detail,
      state: result.stateText,
    });
    emit("jh:done", { ok: false, code: failure.code || "INJECT_FAILED" });
    return;
  }

  var luaStatus = result && typeof result.luaStatus === "string" ? result.luaStatus : "ok";
  var parsed = parseInstalledLine(lines);

  if (luaStatus === "error") {
    emit("jh:error", {
      code: "LUA_RUNTIME_ERROR",
      message: "注入的 Lua 执行出错（见上方 [lua] 日志中的 LUA_RUNTIME_ERROR / traceback）。游戏状态未受影响。",
      state: result.stateText,
    });
    emit("jh:done", { ok: false, code: "LUA_RUNTIME_ERROR" });
    return;
  }

  if (parsed === null) {
    emit("jh:error", {
      code: "AGENT_NOT_INSTALLED",
      message:
        "注入的 Lua 已执行完毕，但没有看到 'agent installed:' 确认行，无法确认 7 个监听已注册。" +
        "请检查 bot_agent.lua 是否在末尾打印该行，以及 [lua] 日志里的适配诊断。",
      state: result.stateText,
    });
    emit("jh:done", { ok: false, code: "AGENT_NOT_INSTALLED" });
    return;
  }

  if (!parsed.installed) {
    emit("jh:agent-failed", {
      line: parsed.line,
      flags: parsed.flags,
      required: parsed.required,
      missing: parsed.missing,
      state: result.stateText,
    });
    emit("jh:done", { ok: false, code: "AGENT_NOT_INSTALLED" });
    return;
  }

  emit("jh:installed", {
    line: parsed.line,
    flags: parsed.flags,
    required: parsed.required,
    missing: [],
    state: result.stateText,
  });
  emit("jh:done", { ok: true });
}

// ─────────────────────────────────────────────────────────────────────────────
// 宿主消息（post / recv）与自包含 bundle 入口
// ─────────────────────────────────────────────────────────────────────────────

function bootstrap() {
  emit("jh:ready", {
    agent: AGENT_NAME,
    version: AGENT_VERSION,
    pid: safeProcessId(),
    arch: safeArch(),
    frida: safeFridaVersion(),
  });

  // 自包含 bundle（inject_lua.ts --emit-script）：__JH_LUA_SOURCE__ 由 CLI 拼在文件头部。
  var embeddedSource = null;
  try {
    if (typeof globalThis !== "undefined" && globalThis !== null && typeof globalThis.__JH_LUA_SOURCE__ === "string") {
      embeddedSource = globalThis.__JH_LUA_SOURCE__;
    }
  } catch (_) {}
  var embeddedConfig = {};
  try {
    if (typeof globalThis !== "undefined" && globalThis !== null && globalThis.__JH_CONFIG__ && typeof globalThis.__JH_CONFIG__ === "object") {
      embeddedConfig = globalThis.__JH_CONFIG__;
    }
  } catch (_) {}

  if (embeddedSource !== null && embeddedSource.length > 0) {
    start(embeddedSource, embeddedConfig);
    return;
  }

  // 宿主模式：等 inject_lua.ts 在 script.load() 之后 post 源码。
  if (typeof recv === "function") {
    recv("jh:source", function (message) {
      clearTimer("sourceWaitTimer");
      var payload = message && message.payload && typeof message.payload === "object" ? message.payload : message || {};
      start(payload.source, payload);
    });
    recv("jh:abort", function () {
      if (JH.done) return;
      clearTimer("sourceWaitTimer");
      JH.done = true;
      teardown();
    });
  }

  JH.sourceWaitTimer = setTimeout(function () {
    if (JH.started || JH.done) return;
    JH.done = true;
    teardown();
    emit("jh:error", {
      code: "NO_SOURCE",
      message:
        "lua_inject.js 已加载，但 " +
        SOURCE_WAIT_MS +
        " ms 内没有收到 Lua 源码（host 未 post 'jh:source'）。请通过 collector/inject_lua.ts 加载；" +
        "若使用 frida-tools，请先运行 inject_lua.ts --emit-script <bundle.js> 生成自包含脚本。",
    });
    emit("jh:done", { ok: false, code: "NO_SOURCE" });
  }, SOURCE_WAIT_MS);
}

// 可选的 RPC 入口（某些宿主更喜欢 rpc.exports.start(source, options)）。
try {
  if (typeof rpc !== "undefined" && rpc !== null) {
    rpc.exports = {
      start: function (source, options) {
        return start(source, options);
      },
      abort: function () {
        if (!JH.done) {
          JH.done = true;
          teardown();
        }
        return true;
      },
      version: function () {
        return AGENT_VERSION;
      },
    };
  }
} catch (_) {
  /* 某些运行时不允许设置 rpc.exports；宿主模式走 post/recv，不影响。 */
}

// 只在 Frida 运行时启动（Node 里直接 import 本文件做离线语法/纯函数测试时不会触发 bootstrap）。
try {
  if (typeof send === "function") bootstrap();
} catch (error) {
  try {
    emit("jh:error", { code: "BOOTSTRAP_FAILED", message: "lua_inject.js 初始化失败：" + errorText(error) });
  } catch (_) {}
}
