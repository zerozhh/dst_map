--[[
  collector/bot_agent.lua — 荒野图志 · 游戏内采集代理（Lua 5.3.5 / xLua）
  ============================================================================
  用途
  ----
  由 collector/inject_lua.ts + collector/lua_inject.js 注入到游戏自己的 Lua 状态里，
  在**游戏线程**上执行一次。它只做两件事：
    1) 向游戏的网络消息分发器注册 7 个监听（4 个必需 + 3 个辅助诊断）；
    2) 之后每次收到消息，由纯 Lua 闭包把 `tostring(ev.Data)` 的**原文**（含末尾
       `: <hash>`）写到设备目录 jhcap/ 下的一个文件里。

  注入脚本执行完就断开；本文件不使用 Frida、不依赖任何外部模块，回调在 Frida
  离线后仍由游戏自己调用（只要游戏 Lua 状态还在）。不修改游戏逻辑、不阻塞、
  回调里的任何异常都被 pcall 吞掉并记日志，不会抛回游戏事件循环。

  写出文件（docs/CONTRACT.md §6）
  ------------------------------
    <dir>/EnterRoomRsp_<UTC YYYYMMDD_HHMMSS>_<seq>.json     必需：world.tiles
    <dir>/WorldEntsInfoNtf_<...>.json                        必需：dWorlddata
    <dir>/ChangeWorld_<...>.json                             房间元数据（url/token 等原样）
    <dir>/TileNtf_<...>.json                                 地图解锁增量，通常很小
    <dir>/LeaveRoomRsp_<...>.json / RoomInfoNtf_<...>.json / PlayerEnterNtf_<...>.json
                                                             3 个辅助监听（见下）
    <dir>/_agent.log                                         本代理自己的诊断日志（可选）
  文件名里的时间戳是 UTC（os.date("!%Y%m%d_%H%M%S")），seq 为递增整数；同秒内多次
  写入或与已有文件冲突时自动递增 seq。文件内容即 tostring(ev.Data)，不裁剪、不加换行。

  7 个监听与游戏侧适配假设（重要，请务必阅读）
  ------------------------------------------
  仓库与指南只给出了 4 个必需消息的语义（见 docs/CONTRACT.md）：
    EnterRoomRsp（进房/进世界响应，含 world.tiles）、TileNtf（地块解锁增量）、
    WorldEntsInfoNtf（世界实体全量快照，含 dWorlddata）、ChangeWorld（切世界通知）。
  指南同时提到服务端协议名形如 `Server_Enter_Room_Rsp` / `Server_WorldEntsInfo_Ntf`，
  且事件对象带 `.Data`（`tostring(ev.Data)` 是 protobuf 的 JSON 视图 + 哈希后缀）。

  另外 3 个监听是本文件**基于同一命名约定与房间生命周期推断**的辅助监听：
    LeaveRoomRsp  —— 离开房间/退世界响应（与 EnterRoomRsp 成对；用于标记一次采集的结束）
    RoomInfoNtf   —— 房间/世界基础信息通知（补全 roomtype/roomid 等元数据，便于诊断）
    PlayerEnterNtf—— 玩家进入世界通知（用于确认监听通道仍然存活、记录房间成员变化）
  它们只写入 jhcap 供人工排查，**不参与 convert_capture.ts 的必需输入**；若本游戏
  没有这些消息，注册失败不影响 4 个必需项，`agent installed:` 行会如实标 false。

  ⚠ 最大的未验证点：游戏没有随仓库提供 Lua 源码/网络层导出表，**具体监听接口无法
  从指南中确证**。因此本文件带一个“适配层”：
    a) 优先使用 CONFIG.custom_register（你自己写的注册函数，最可靠）；
    b) 其次 CONFIG.manual_adapters（指定对象 + 方法 + 调用风格）；
    c) 最后自动探测：在 _G / package.loaded / CS（xLua 的 C# 命名空间）里寻找
       名字像网络/事件管理器的对象，尝试常见方法：
         AddListener / AddEventListener / RegisterListener / AddNetListener /
         AddMsgListener / AddMessageListener / RegisterNetListener / RegisterMessage /
         RegisterMsg / RegisterEvent / AddHandler / Subscribe / Listen /
         AddNetMsgListener / On
       分别以 obj:Method(name, callback) 与 obj.Method(name, callback) 两种风格尝试，
       不报错且返回值不为 false 即认为注册成功；每个消息只接受第一个成功的适配器。
    如果实机跑完 4 个必需项里有 false（或监听返回 true 但重进世界后没文件），请打开
    游戏日志/本代理日志，按下面“实机适配步骤”把真实接口填进 CONFIG 后重新注入。

  实机适配步骤（约 5 分钟）
  ------------------------
    1) 在设备 jhcap/_agent.log 或 logcat 里看 `[jhcap]` 行：会列出候选对象与哪些
       方法注册成功/失败；`agent installed:` 行每个 flag 是真实注册结果。
    2) 如果自动探测没命中：在游戏 Lua 里确认网络消息分发器（例如某个全局单例或
       CS.* 的 C# 类）。把它的注册方式写进文件顶部的 CONFIG.custom_register，如：
         custom_register = function(message, callback)
           -- 示例（务必替换为真实接口；回调签名见下）
           return GameNet:AddMsgListener(message, callback) ~= false
         end,
       或在 CONFIG.manual_adapters 里加：
         { label = "GameNet:AddMsgListener", get = function() return _G.GameNet end,
           method = "AddMsgListener", style = "colon" },
    3) 回调可能收到的参数形状（本文件已全部兼容，无需改）：
         ev = { Data = <protobuf 对象或 JSON 字符串> }        → 用 ev.Data（指南的标准形状）
         ev = { data = ... } / Msg / Body / Payload ...        → 作为回退字段尝试
         callback(name, data)（事件名 + 载荷两个参数）         → 用第二个参数
         callback(data)（直接传载荷字符串/对象）               → 用第一个参数
       `tostring(payload)` 的结果即写入内容（原样保留末尾 `: <hash>`）。
    4) 若游戏把事件分发成数值消息 ID（而不是字符串名），自动探测不会命中，请将
       “消息名 → 数值 ID”的映射写进 custom_register。

  多次加载防重
  ------------
    已注册的监听、回调闭包、写入序号都保存在全局表 `_G.__JH_CAPTURE_AGENT_V1__`
    （键名见 CONFIG.state_key）。再次注入同一 Lua 状态时：
      - 不会重复注册已成功的消息，不会产生重复文件；直接复用已有闭包；
      - 会补注册上次失败的项；
      - `agent installed:` 行仍然打印（供注入器确认），并注明“复用”。
    若游戏的 Lua 状态/事件系统被重建（例如热更新重启），旧闭包可能已失效；此时
    在注入前把全局 `__JHCAP_FORCE_REINSTALL__ = true`（或把 state_key 表置 nil）即可
    强制重新注册（注意：如果旧监听仍有效，强制重装可能产生重复回调与重复文件）。

  运行环境兼容
  ------------
    * Lua 5.3 / 5.3.5 / xLua：只用基础库（table/string/os/io/pcall/rawget…），无 goto、
      无 5.4 语法、不依赖 debug、不依赖 require。
    * io / os 缺失时：监听仍会注册（`agent installed:` 照常输出），但写文件会失败并在
      日志里给出明确原因；不会抛错。若 `io.open` 不可用，请检查 xLua 是否裁剪了 io 库。
    * os.execute("mkdir -p ...") 仅作为目录不存在时的兜底尝试；通常应先在设备上
      `adb shell mkdir -p <dir>`（注入器/一键脚本会做）。写文件先写 `.tmp` 再 rename，
      避免游戏被杀时留下半截 JSON。
]]

-- ===========================================================================
-- CONFIG —— 通常只需要改这一块
-- ===========================================================================
local CONFIG = {
  -- 捕获输出目录（与 docs/CONTRACT.md §6 一致；也请确认 adb 能访问此目录）
  dir = "/sdcard/Android/data/com.tencent.dontstarve/files/jhcap",

  -- 是否把诊断信息追加到 <dir>/_agent.log（转换器会忽略这个文件）
  log_to_file = true,

  -- 防重状态在 _G 里的键名；改版本号/键名等价于强制重新安装
  state_key = "__JH_CAPTURE_AGENT_V1__",
  -- 注入前在 _G 里设 __JHCAP_FORCE_REINSTALL__ = true 可强制重装（默认 false）
  force_reinstall_global = "__JHCAP_FORCE_REINSTALL__",

  -- ★ 实机适配入口 1（最高优先级）：自定义注册函数。
  --   签名：function(message_name, callback) -> 成功返回 true（或除 false/nil 外的值），失败返回 false/nil。
  --   例：custom_register = function(name, cb) return MyNet:AddListener(name, cb) ~= false end
  custom_register = nil,

  -- ★ 实机适配入口 2：手动适配器列表（优先于自动探测，按顺序尝试）。
  --   每项：{ label = "描述", get = function() return 对象 end, method = "AddListener",
  --           style = "colon" | "dot" }
  --   或：  { label = "描述", register = function(name, cb) return true end }
  --   或直接 { label = "...", obj = 对象, method = "AddListener", style = "colon" }
  manual_adapters = {},

  -- 自动探测开关（实机确认接口后可以全关掉，减少无谓尝试）
  discovery = { globals = true, loaded = true, cs = true, global_functions = true },

  -- 可选：放宽/收紧自动探测的对象名匹配（默认已覆盖 net/event/msg/message/notify/
  -- dispatch/socket/listen 等）。一般不需要改。
  name_pattern = "net",
}

local REQUIRED_MESSAGES = { "EnterRoomRsp", "TileNtf", "WorldEntsInfoNtf", "ChangeWorld" }
local EXTRA_MESSAGES = { "LeaveRoomRsp", "RoomInfoNtf", "PlayerEnterNtf" }
-- 输出顺序：4 个必需项在前（必须出现在 agent installed 行），3 个辅助项在后。
local MESSAGE_ORDER = {
  "EnterRoomRsp",
  "TileNtf",
  "WorldEntsInfoNtf",
  "ChangeWorld",
  "LeaveRoomRsp",
  "RoomInfoNtf",
  "PlayerEnterNtf",
}

-- 常见网络/事件管理器全局名（按“越像网络消息分发器越靠前”排序）。
local STRONG_GLOBAL_NAMES = {
  "NetMgr",
  "NetManager",
  "NetworkManager",
  "NetworkMgr",
  "NetCenter",
  "NetClient",
  "NetworkClient",
  "SocketManager",
  "SocketMgr",
  "GameNet",
  "GameNetwork",
  "EventSystem",
  "EventManager",
  "EventCenter",
  "EventDispatcher",
  "EventBus",
  "MessageCenter",
  "MessageManager",
  "MsgCenter",
  "MsgManager",
  "NotifyCenter",
  "NotificationCenter",
}

-- 常见监听注册方法名（按通用程度/可能性排序；每个方法都会尝试冒号与点两种风格）。
local METHOD_NAMES = {
  "AddListener",
  "AddEventListener",
  "RegisterListener",
  "AddNetListener",
  "AddMsgListener",
  "AddMessageListener",
  "RegisterNetListener",
  "RegisterMessage",
  "RegisterMsg",
  "RegisterEvent",
  "AddHandler",
  "Subscribe",
  "Listen",
  "AddNetMsgListener",
  "On",
}

-- 可能的全局注册函数（不是对象方法，直接 name, callback 调用）。
local GLOBAL_FUNCTION_NAMES = {
  "AddNetListener",
  "RegisterNetListener",
  "AddNetMsgListener",
  "RegisterNetMsgListener",
  "ListenNetMsg",
  "AddMessageListener",
  "RegisterMessageListener",
  "AddEventListener",
}

-- xLua 可能暴露的 C# 网络/事件类路径（从 CS 根开始逐级 pcall 索引，找不到就跳过）。
-- 这些只是常见命名猜测；实机若不同请在 CONFIG.manual_adapters / custom_register 指定。
local CS_PATHS = {
  "NetManager",
  "NetMgr",
  "NetworkManager",
  "NetworkMgr",
  "NetCenter",
  "NetClient",
  "NetworkClient",
  "EventSystem",
  "EventManager",
  "EventCenter",
  "MessageCenter",
  "MessageManager",
  "MsgCenter",
  "Net.NetManager",
  "Net.NetMgr",
  "Net.NetCenter",
  "Net.NetClient",
  "Network.NetManager",
  "Network.NetMgr",
  "Network.NetCenter",
  "Network.NetClient",
  "Game.NetManager",
  "Game.NetMgr",
  "GameFramework.NetManager",
  "Framework.NetManager",
  "Core.NetManager",
  "Common.EventSystem",
  "Event.EventSystem",
}

-- ===========================================================================
-- 0. 环境探测（全部 pcall 保护，任何缺失都不应让本脚本抛错）
-- ===========================================================================
local G = _ENV or _G
local function env_get(key)
  local value = nil
  if type(G) == "table" then
    local ok, got = pcall(rawget, G, key)
    if ok then value = got end
  end
  if value == nil and _G ~= nil and _G ~= G and type(_G) == "table" then
    local ok, got = pcall(rawget, _G, key)
    if ok then value = got end
  end
  return value
end

local function get_io_lib()
  local io_lib = env_get("io")
  if io_lib == nil then return nil end
  local ok, open_fn = pcall(function() return io_lib.open end)
  if not ok or type(open_fn) ~= "function" then return nil end
  return io_lib
end

local function get_os_lib()
  local os_lib = env_get("os")
  if os_lib == nil then return nil end
  return os_lib
end

local io_lib = get_io_lib()
local os_lib = get_os_lib()

local function say(message)
  local ok, fn = pcall(function() return print end)
  if ok and type(fn) == "function" then
    pcall(fn, tostring(message))
  end
end

-- ===========================================================================
-- 1. 小工具
-- ===========================================================================
local function safe_index(obj, key)
  if obj == nil then return nil end
  local ok, value = pcall(function() return obj[key] end)
  if ok then return value end
  return nil
end

local function safe_call(fn, ...)
  local ok, a = pcall(fn, ...)
  if ok then return a end
  return nil
end

local function now_text()
  -- 仅供 _agent.log 人类阅读；写文件名用 current_stamp()（UTC，无时区歧义）。
  if os_lib ~= nil and type(os_lib.date) == "function" then
    local ok, text = pcall(os_lib.date, "!%Y-%m-%dT%H:%M:%SZ")
    if ok and type(text) == "string" then return text end
  end
  return "?"
end

local function current_stamp()
  -- 文件名里的时间戳：UTC 的 YYYYMMDD_HHMMSS。若 os.date 不可用则退回 epoch 秒，
  -- 再不行用固定占位（此时 seq 仍保证唯一；转换器可能省略 captured_at）。
  if os_lib ~= nil and type(os_lib.date) == "function" then
    local ok, stamp = pcall(os_lib.date, "!%Y%m%d_%H%M%S")
    if ok and type(stamp) == "string" and #stamp > 0 then return stamp end
  end
  if os_lib ~= nil and type(os_lib.time) == "function" then
    local ok, seconds = pcall(os_lib.time)
    if ok and type(seconds) == "number" then return tostring(seconds) end
  end
  return "00000000_000000"
end

local function count_args(...)
  return select("#", ...)
end

-- ===========================================================================
-- 2. 诊断日志（最佳努力：失败不影响主流程）
-- ===========================================================================
local function agent_log(state, message)
  if state == nil then return end
  local line = now_text() .. " " .. tostring(message)
  if state.io ~= nil and CONFIG.log_to_file ~= false then
    local ok, handle = pcall(state.io.open, state.dir .. "/_agent.log", "a")
    if ok and handle ~= nil then
      pcall(function()
        handle:write(line .. "\n")
        handle:close()
      end)
    end
  end
end

-- ===========================================================================
-- 3. 目录 / 文件写入
-- ===========================================================================
local function shell_quote(text)
  -- 单引号包裹；内部的 ' 变成 '\''。
  return "'" .. tostring(text):gsub("'", "'\\''") .. "'"
end

local function file_exists(io_handle, path)
  local ok, handle = pcall(io_handle.open, path, "rb")
  if ok and handle ~= nil then
    pcall(function() handle:close() end)
    return true
  end
  return false
end

-- 尝试创建输出目录（仅兜底；首选 adb shell mkdir -p）。返回是否“命令看起来成功”。
local function ensure_dir(state)
  local dir = state.dir
  local cmd = "mkdir -p " .. shell_quote(dir) .. " 2>/dev/null"
  local attempted = false
  local succeeded = false
  if state.os ~= nil and type(state.os.execute) == "function" then
    attempted = true
    local ok, a = pcall(state.os.execute, cmd)
    -- Lua 5.3: true/"exit"/0；Lua 5.1: 0。任何“成功”形态都接受。
    if ok and (a == true or a == 0 or a == "exit") then succeeded = true end
  end
  if not succeeded and state.io ~= nil and type(state.io.popen) == "function" then
    attempted = true
    local ok, handle = pcall(state.io.popen, cmd, "r")
    if ok and handle ~= nil then
      pcall(function() handle:close() end)
      -- popen 拿不到可靠退出码；当作已尝试，后续写入结果会说明一切。
    end
  end
  return succeeded, attempted
end

-- 写文件：先写 <path>.tmp 再 os.rename（避免半截 JSON 被选为最新）。
-- 返回 true 或 false, err。
local function write_atomic(state, path, text)
  local io_handle = state.io
  local tmp_path = path .. ".tmp"
  local handle, open_err = io_handle.open(tmp_path, "wb")
  if handle == nil then
    return false, open_err or "open tmp failed"
  end
  local write_ok, write_err = handle:write(text)
  local close_ok, close_err = handle:close()
  if not write_ok then
    pcall(function() os.remove(tmp_path) end)
    return false, write_err or "write failed"
  end
  if close_ok == nil then
    pcall(function() os.remove(tmp_path) end)
    return false, close_err or "close failed"
  end
  if state.os ~= nil and type(state.os.rename) == "function" then
    local rename_ok, renamed_or_err = pcall(state.os.rename, tmp_path, path)
    if rename_ok and renamed_or_err then
      return true
    end
    -- rename 失败（某些文件系统不支持覆盖或跨挂载点）：清掉临时文件，改直接写。
    pcall(function() state.os.remove(tmp_path) end)
  end
  local direct, direct_err = io_handle.open(path, "wb")
  if direct == nil then
    return false, direct_err or "open target failed"
  end
  local ok2, err2 = direct:write(text)
  direct:close()
  if not ok2 then
    return false, err2 or "direct write failed"
  end
  return true
end

-- 把一段文本写成 <prefix>_<UTC timestamp>_<seq>.json。
-- 返回 true, filename 或 false, err。
local function write_capture(state, prefix, text)
  if state.io == nil then
    return false, "io-unavailable"
  end
  local stamp = current_stamp()
  local dir = state.dir
  for _ = 1, 64 do
    state.seq = (state.seq or 0) + 1
    local filename = prefix .. "_" .. stamp .. "_" .. tostring(state.seq) .. ".json"
    local path = dir .. "/" .. filename
    if not file_exists(state.io, path) then
      local ok, err = write_atomic(state, path, text)
      if not ok and not state.dir_retry_done then
        -- 可能是目录不存在：尝试创建一次再重试（不无限重试，避免无权限时空转）。
        state.dir_retry_done = true
        ensure_dir(state)
        ok, err = write_atomic(state, path, text)
      end
      if ok then
        state.writes = (state.writes or 0) + 1
        state.last_file = filename
        return true, filename
      end
      return false, err or "unknown write error"
    end
  end
  return false, "too-many-filename-collisions"
end

-- ===========================================================================
-- 4. 事件载荷提取（兼容多种回调参数形状）
-- ===========================================================================
-- 指南的标准形状是 ev.Data；以下字段名只在 Data 缺失时依次回退。
local DATA_FIELD_NAMES = { "Data", "data", "Msg", "msg", "Message", "message", "Body", "body", "Payload", "payload" }

-- 返回 payload, shape 描述。payload 可能是 string / table / userdata（随后 tostring）。
local function extract_payload(...)
  local argc = count_args(...)
  if argc == 0 then return nil, "no-args" end
  local a = select(1, ...)
  local b = select(2, ...)

  -- 1) 指南标准：ev.Data（以及常见回退字段）
  if a ~= nil then
    for _, field in ipairs(DATA_FIELD_NAMES) do
      local value = safe_index(a, field)
      if value ~= nil then
        return value, "arg1." .. field
      end
    end
  end

  -- 2) callback(eventName, payload) 或 callback(ev, payload)：第二个参数像载荷就用它
  if b ~= nil then
    if type(b) == "string" then
      if string.find(b, "{", 1, true) ~= nil then
        return b, "arg2-string"
      end
    elseif type(b) == "table" or type(b) == "userdata" then
      for _, field in ipairs(DATA_FIELD_NAMES) do
        local value = safe_index(b, field)
        if value ~= nil then return value, "arg2." .. field end
      end
      return b, "arg2"
    end
  end

  -- 3) callback(payload)：单参数直接是 JSON 字符串 / 表 / userdata
  if a ~= nil then
    if type(a) == "string" then return a, "arg1-string" end
    return a, "arg1"
  end
  return nil, "none"
end

-- 处理一次事件：提取 → tostring（原文）→ 写文件。全程 pcall 保护在 make_handler 里。
local function handle_event(state, prefix, ...)
  local payload, shape = extract_payload(...)
  if payload == nil then
    agent_log(state, "SKIP " .. prefix .. ": payload 为空 (shape=" .. tostring(shape) .. ", argc=" .. tostring(count_args(...)) .. ")")
    say("[jhcap] 未能从 " .. tostring(prefix) .. " 事件参数中提取载荷（" .. tostring(shape) .. "）；已跳过")
    return
  end

  local ok_tostring, text = pcall(tostring, payload)
  if not ok_tostring or type(text) ~= "string" or #text == 0 then
    agent_log(state, "SKIP " .. prefix .. ": tostring(payload) 失败 (shape=" .. tostring(shape) .. "): " .. tostring(text))
    say("[jhcap] " .. tostring(prefix) .. " 载荷无法 tostring；已跳过")
    return
  end

  local looks_json = string.find(text, "{", 1, true) ~= nil
  local ok_write, result = write_capture(state, prefix, text)
  if ok_write then
    agent_log(
      state,
      "wrote " .. tostring(result) .. " (" .. tostring(#text) .. " bytes, shape=" .. tostring(shape)
        .. (looks_json and "" or ", WARNING: tostring 结果不含 '{'，可能不是 protobuf JSON 视图") .. ")"
    )
  else
    agent_log(state, "ERROR write " .. tostring(prefix) .. " failed: " .. tostring(result) .. " (dir=" .. tostring(state.dir) .. ")")
    say("[jhcap] 写入 " .. tostring(prefix) .. " 失败：" .. tostring(result) .. "（目录 " .. tostring(state.dir) .. "，请确认已 adb shell mkdir -p 且游戏有写权限）")
  end
end

-- 纯 Lua 回调闭包：持有 state/prefix 上值，不依赖 Frida；任何异常都在此吞掉。
local function make_handler(state, prefix)
  return function(...)
    local ok, err = pcall(handle_event, state, prefix, ...)
    if not ok then
      pcall(agent_log, state, "ERROR handler " .. tostring(prefix) .. " exception: " .. tostring(err))
      say("[jhcap] 处理 " .. tostring(prefix) .. " 时发生异常（已忽略，不影响游戏）：" .. tostring(err))
    end
  end
end

-- ===========================================================================
-- 5. 安装行格式化
-- ===========================================================================
local function format_installed(flags)
  local parts = {}
  for _, message in ipairs(MESSAGE_ORDER) do
    parts[#parts + 1] = message .. "=" .. (flags[message] and "true" or "false")
  end
  return "agent installed: " .. table.concat(parts, " ")
end

local function missing_required(flags)
  local missing = {}
  for _, message in ipairs(REQUIRED_MESSAGES) do
    if not flags[message] then missing[#missing + 1] = message end
  end
  return missing
end

local function missing_any(flags)
  local missing = {}
  for _, message in ipairs(MESSAGE_ORDER) do
    if not flags[message] then missing[#missing + 1] = message end
  end
  return missing
end

-- ===========================================================================
-- 6. 适配层：手动适配器 + 自动发现
-- ===========================================================================
-- 依次尝试的调用风格：colon（obj:Method(name, cb)）、dot（obj.Method(name, cb)）、
-- global（fn(name, cb)）。不报错且返回值不是 false 视为成功。
-- 注意：有些实现失败时返回 nil 而不抛错，此时无法与“成功但无返回值”区分；
-- 实机以重进世界后 jhcap/ 是否出现文件为准，并可用 CONFIG.custom_register 精确控制。
local function invoke_adapter(method, message, callback)
  local ok, result
  if method.style == "colon" then
    ok, result = pcall(method.fn, method.obj, message, callback)
  elseif method.style == "dot" then
    ok, result = pcall(method.fn, message, callback)
  elseif method.style == "global" then
    ok, result = pcall(method.fn, message, callback)
  else
    return false, "unknown-style"
  end
  if ok and result ~= false then
    return true, result
  end
  return false, result
end

local function looks_like_event_object(name)
  if type(name) ~= "string" or #name == 0 then return false end
  local lower = string.lower(name)
  local patterns = { "net", "event", "msg", "message", "notify", "dispatch", "socket", "listen", "bus" }
  for _, word in ipairs(patterns) do
    if string.find(lower, word, 1, true) ~= nil then return true end
  end
  return false
end

-- 若 obj 有 .Instance / .inst / GetInstance()，把实例也作为候选（原对象保留）。
local function expand_instance(label, obj)
  local results = { { label = label, obj = obj } }
  local inst = safe_index(obj, "Instance")
  if type(inst) == "function" then inst = safe_call(inst, obj) end
  if inst == nil then inst = safe_index(obj, "inst") end
  if inst == nil then
    local getter = safe_index(obj, "GetInstance")
    if type(getter) == "function" then inst = safe_call(getter, obj) end
  end
  if inst ~= nil and inst ~= obj then
    local t = type(inst)
    if t == "table" or t == "userdata" then
      results[#results + 1] = { label = label .. ".Instance", obj = inst }
    end
  end
  return results
end

-- 为一个对象收集可用的监听方法（冒号/点各一份，按 METHOD_NAMES 顺序）。
local function collect_methods(obj)
  local methods = {}
  for _, method_name in ipairs(METHOD_NAMES) do
    local fn = safe_index(obj, method_name)
    if type(fn) == "function" then
      -- 注意带上 obj：invoke_adapter 的 colon 风格需要把对象自身作为第一个参数传入。
      methods[#methods + 1] = { name = method_name, fn = fn, obj = obj, style = "colon" }
      methods[#methods + 1] = { name = method_name, fn = fn, obj = obj, style = "dot" }
    end
  end
  return methods
end

-- 发现候选适配器。顺序：强命名全局对象 → 全局函数 → CS.* → package.loaded → _G 扫描。
local function discover_candidates()
  local candidates = {}
  local seen = {}
  local stats = { objects = 0, named = 0 }

  local function add_one(label, obj)
    if obj == nil then return end
    local t = type(obj)
    if t ~= "table" and t ~= "userdata" then return end
    local expanded = expand_instance(label, obj)
    for _, entry in ipairs(expanded) do
      if not seen[entry.obj] then
        seen[entry.obj] = true
        stats.objects = stats.objects + 1
        local methods = collect_methods(entry.obj)
        if #methods > 0 then
          candidates[#candidates + 1] = { label = entry.label, obj = entry.obj, methods = methods }
        end
      end
    end
  end

  -- (1) 强命名全局对象
  for _, name in ipairs(STRONG_GLOBAL_NAMES) do
    local obj = env_get(name)
    if obj ~= nil then add_one("_G." .. name, obj) end
  end

  -- (2) 全局注册函数
  if CONFIG.discovery.global_functions ~= false then
    for _, name in ipairs(GLOBAL_FUNCTION_NAMES) do
      local fn = env_get(name)
      if type(fn) == "function" then
        candidates[#candidates + 1] = {
          label = "_G." .. name,
          obj = nil,
          methods = { { name = name, fn = fn, style = "global" } },
        }
      end
    end
  end

  -- (3) xLua 的 CS.* C# 类
  if CONFIG.discovery.cs ~= false then
    local CS = env_get("CS")
    if CS ~= nil then
      for _, path in ipairs(CS_PATHS) do
        local cur = CS
        local ok_path = true
        for part in string.gmatch(path, "[^.]+") do
          cur = safe_index(cur, part)
          if cur == nil then
            ok_path = false
            break
          end
        end
        if ok_path and cur ~= nil then add_one("CS." .. path, cur) end
      end
    end
  end

  -- (4) package.loaded 里名字像网络/事件模块的表
  if CONFIG.discovery.loaded ~= false then
    local package_lib = env_get("package")
    local loaded = nil
    if package_lib ~= nil then loaded = safe_index(package_lib, "loaded") end
    if type(loaded) == "table" then
      local names = {}
      pcall(function()
        for k, v in pairs(loaded) do
          if type(k) == "string" and k ~= "_G" and looks_like_event_object(k) then
            local tv = type(v)
            if tv == "table" or tv == "userdata" then names[#names + 1] = k end
          end
        end
      end)
      table.sort(names)
      for _, k in ipairs(names) do add_one("package.loaded[" .. k .. "]", loaded[k]) end
    end
  end

  -- (5) _G 里名字像网络/事件管理器的其它对象（兜底，放最后）
  if CONFIG.discovery.globals ~= false and type(G) == "table" then
    local names = {}
    pcall(function()
      for k, v in pairs(G) do
        if type(k) == "string" and k ~= CONFIG.state_key and looks_like_event_object(k) then
          local tv = type(v)
          if tv == "table" or tv == "userdata" then names[#names + 1] = k end
        end
      end
    end)
    table.sort(names)
    for _, k in ipairs(names) do
      local ok, v = pcall(rawget, G, k)
      if ok then add_one("_G." .. k, v) end
    end
  end

  stats.named = #candidates
  return candidates, stats
end

-- 尝试一个手动适配器；成功返回 true（返回 nil 但未抛错也视为成功，除非显式 false）。
local function try_manual_adapter(adapter, message, callback)
  if adapter == nil then return false end
  if type(adapter) == "function" then
    local ok, result = pcall(adapter, message, callback)
    return ok and result ~= false and result ~= nil
  end
  if type(adapter) == "table" then
    if type(adapter.register) == "function" then
      local ok, result = pcall(adapter.register, message, callback)
      return ok and result ~= false and result ~= nil
    end
    local obj = adapter.obj
    if obj == nil and type(adapter.get) == "function" then
      local ok, got = pcall(adapter.get)
      if ok then obj = got end
    end
    if obj == nil then return false end
    local method_name = adapter.method or "AddListener"
    local fn = safe_index(obj, method_name)
    if type(fn) ~= "function" then return false end
    local style = adapter.style or "colon"
    local ok, result
    if style == "dot" then
      ok, result = pcall(fn, message, callback)
    else
      ok, result = pcall(fn, obj, message, callback)
    end
    return ok and result ~= false
  end
  return false
end

-- ===========================================================================
-- 7. 主流程：读取上次状态 → 建闭包 → 注册 → 打印安装行 → 保存状态
-- ===========================================================================
local function main()
  local state_key = CONFIG.state_key
  local force_reinstall = false

  local prev = nil
  if type(G) == "table" then
    local ok, value = pcall(rawget, G, state_key)
    if ok and type(value) == "table" and value.version == 1 and type(value.flags) == "table" then
      prev = value
    end
    local ok_force, force_value = pcall(rawget, G, CONFIG.force_reinstall_global)
    if ok_force and force_value == true then force_reinstall = true end
  end
  if force_reinstall then
    prev = nil
    say("[jhcap] 检测到 " .. tostring(CONFIG.force_reinstall_global) .. "=true：强制执行一次全新注册（旧监听若仍有效可能产生重复回调）")
    pcall(function()
      if type(G) == "table" then rawset(G, CONFIG.force_reinstall_global, nil) end
    end)
  end

  local state
  if prev ~= nil then
    -- 复用上次的 state（其中 handlers 闭包/seq/flags/registered 都还在），避免重复注册。
    state = prev
    state.dir = CONFIG.dir
    state.io = io_lib
    state.os = os_lib
    state.flags = state.flags or {}
    state.registered = state.registered or {}
    state.handlers = state.handlers or {}
    state.seq = tonumber(state.seq) or 0
    state.writes = tonumber(state.writes) or 0
    state.dir_retry_done = state.dir_retry_done or false
  else
    state = {
      version = 1,
      dir = CONFIG.dir,
      io = io_lib,
      os = os_lib,
      flags = {},
      registered = {},
      handlers = {},
      seq = 0,
      writes = 0,
      dir_retry_done = false,
    }
  end

  -- 回调闭包：已存在则复用（保证多次加载不会产生新闭包/重复文件）。
  for _, message in ipairs(MESSAGE_ORDER) do
    if type(state.handlers[message]) ~= "function" then
      state.handlers[message] = make_handler(state, message)
    end
  end

  say("[jhcap] 荒野图志采集代理启动：Lua 5.3 兼容；io=" .. (io_lib ~= nil and "ok" or "UNAVAILABLE")
    .. "；os=" .. (os_lib ~= nil and "ok" or "UNAVAILABLE") .. "；dir=" .. tostring(CONFIG.dir))

  -- 目录：提前尝试创建一次（最佳努力）；真正写失败时还会再试一次。
  if io_lib ~= nil then
    local started_dir = os_lib ~= nil and type(os_lib.execute) == "function"
    if started_dir then
      local ok_dir, attempted = ensure_dir(state)
      agent_log(state, "ensure_dir: " .. (ok_dir and "ok" or "attempted") .. " (attempted=" .. tostring(attempted) .. ") dir=" .. tostring(state.dir))
    end
  else
    say("[jhcap] WARNING: io 库不可用（io.open 缺失）——监听仍会注册，但无法写捕获文件！请检查 xLua 是否裁剪了 io 库。")
    agent_log(state, "WARNING io unavailable; listeners may register but no capture files can be written")
  end

  -- 已全部注册过：直接复用，不重复注册、不重复写文件。
  if prev ~= nil and #missing_any(state.flags) == 0 then
    say("[jhcap] 已安装过（复用上一次的 7 个监听闭包，不重复注册）；写入序号继续从 " .. tostring(state.seq) .. " 递增")
    agent_log(state, "reuse previous install; skip duplicate registration; seq=" .. tostring(state.seq))
    pcall(rawset, G, state_key, state)
    pcall(rawset, G, "__JHCAP_AGENT_STATE__", state) -- 供人工调试查看（只读引用）
    say(format_installed(state.flags))
    return
  end

  if prev ~= nil then
    say("[jhcap] 检测到上次安装状态：已注册 " .. tostring(#MESSAGE_ORDER - #missing_any(state.flags)) .. "/" .. tostring(#MESSAGE_ORDER)
      .. "；本次只补注册缺少的：" .. table.concat(missing_any(state.flags), ", "))
  else
    say("[jhcap] 首次加载：没有可复用的安装状态，开始探测并注册监听")
  end

  -- 记录已经成功注册的适配器标签（state.registered[message]），用于诊断。
  local function mark(message, label)
    state.flags[message] = true
    state.registered[message] = label
  end

  -- (A) custom_register（最高优先级）
  if type(CONFIG.custom_register) == "function" then
    for _, message in ipairs(MESSAGE_ORDER) do
      if not state.flags[message] then
        local ok, result = pcall(CONFIG.custom_register, message, state.handlers[message])
        if ok and result ~= false and result ~= nil then
          mark(message, "CONFIG.custom_register")
        end
      end
    end
  end

  -- (B) manual_adapters
  if type(CONFIG.manual_adapters) == "table" then
    for index, adapter in ipairs(CONFIG.manual_adapters) do
      local label = "CONFIG.manual_adapters[" .. tostring(index) .. "]"
      if type(adapter) == "table" and type(adapter.label) == "string" then label = adapter.label end
      for _, message in ipairs(MESSAGE_ORDER) do
        if not state.flags[message] and try_manual_adapter(adapter, message, state.handlers[message]) then
          mark(message, label)
        end
      end
    end
  end

  -- (C) 自动探测（只处理仍缺失的消息；每个消息最多接受一个成功的适配器）
  local candidates = {}
  local discovery_stats = { objects = 0, named = 0 }
  if #missing_any(state.flags) > 0 then
    candidates, discovery_stats = discover_candidates()
    say("[jhcap] 自动探测：候选适配器对象 " .. tostring(#candidates) .. " 个（扫描对象 " .. tostring(discovery_stats.objects) .. " 个）")
    local candidate_labels = {}
    for _, candidate in ipairs(candidates) do candidate_labels[#candidate_labels + 1] = candidate.label end
    if #candidate_labels > 0 then
      say("[jhcap] 候选：" .. table.concat(candidate_labels, ", "))
    end

    for _, candidate in ipairs(candidates) do
      for _, message in ipairs(MESSAGE_ORDER) do
        if not state.flags[message] then
          for _, method in ipairs(candidate.methods) do
            local ok, detail = invoke_adapter(method, message, state.handlers[message])
            if ok then
              mark(message, candidate.label .. "." .. method.name .. "(" .. method.style .. ")")
              agent_log(state, "registered " .. message .. " via " .. state.registered[message] .. " ret=" .. tostring(detail))
              break
            end
          end
        end
      end
      if #missing_any(state.flags) == 0 then break end
    end
  end

  -- 诊断：逐项结果
  for _, message in ipairs(MESSAGE_ORDER) do
    if state.flags[message] then
      say("[jhcap] 监听 " .. message .. " = true  ← " .. tostring(state.registered[message] or "?"))
    else
      say("[jhcap] 监听 " .. message .. " = false（未找到可用注册接口）")
    end
  end

  local still_missing = missing_required(state.flags)
  if #still_missing > 0 then
    say("[jhcap] 安装未完成：必需监听 " .. table.concat(still_missing, ", ") .. " 没有注册成功。")
    say("[jhcap] 游戏侧的网络监听接口可能与自动探测的常见命名不一致。请在 collector/bot_agent.lua 顶部 CONFIG.custom_register 或 CONFIG.manual_adapters 填入真实接口后重新注入（详见文件头部说明）。")
    if #candidates > 0 then
      local tried = {}
      for i = 1, math.min(#candidates, 12) do
        local c = candidates[i]
        local names = {}
        for _, m in ipairs(c.methods) do
          if m.style == "colon" then names[#names + 1] = m.name end
        end
        tried[#tried + 1] = c.label .. "{" .. table.concat(names, ",") .. "}"
      end
      say("[jhcap] 本次尝试过的候选（摘要）：" .. table.concat(tried, "；"))
    end
  end

  -- 保存状态（防重关键）：即使部分失败也保存已成功的，下次注入可补全。
  if type(G) == "table" then
    local ok_set = pcall(rawset, G, state_key, state)
    if not ok_set then
      say("[jhcap] WARNING: 无法写入全局状态表 " .. tostring(state_key) .. "；重复注入可能重复注册监听")
      agent_log(state, "WARNING rawset state failed")
    end
    pcall(rawset, G, "__JHCAP_AGENT_STATE__", state)
  else
    say("[jhcap] WARNING: 全局环境不是 table，无法保存防重状态；重复注入可能重复注册监听")
  end

  agent_log(state, format_installed(state.flags) .. " ; dir=" .. tostring(state.dir) .. " ; seq=" .. tostring(state.seq))

  -- 安装结果确认行：注入器（lua_inject.js）按 ^agent installed: 解析，4 个必需项必须为 true 才算成功。
  -- 注意：这里即使有 false 也打印，让注入器能把真实结果报给用户，而不是假装成功。
  say(format_installed(state.flags))
end

-- 最外层再包一层 pcall：任何意外都只打印诊断，不把异常抛回注入器/游戏。
local ok_main, main_err = pcall(main)
if not ok_main then
  say("[jhcap] 严重错误：采集代理初始化失败（已忽略，不影响游戏）：" .. tostring(main_err))
end
