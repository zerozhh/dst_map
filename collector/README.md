# 采集链路说明（collector/ + scripts/capture.ps1）

本目录实现「饥困荒野地图查询」的实机采集链路：**Frida 一次性执行 Lua → 纯 Lua 监听游戏网络消息并落盘 → 拉取 → 转成 `jh-world-v1` → 导入网站**。  
数据契约见 [`docs/CONTRACT.md`](../docs/CONTRACT.md) §1/§6。

> **2026-12-20 实机更新（先读）**：在本机雷电 14（Android 14 x86_64 + Houdini ARM 转译）上，指南原定的 Frida + Lua 注入路径**实测失败**（x86_64 Frida 看不到访客 arm64 `libxlua.so`；arm64 frida-server 在 Houdini 中崩溃）。实际跑通并已固化为**网页一键查询**的是另一条路径：**root 只读导出 `/proc/<pid>/mem` → 离线扫描 `dWorlddata` JSON / zlib `VRSN` tiles → 自动导入**。2026-12-20 在网页点击「查询当前地图」实测约 75 秒更新 `#map=4`（299 prefab / 9,448 实体 → 45 项/348 实体，1790×1790）。详见根 [README 的实机结果与一键查询](../README.md#live-oneclick)。下面第 2–10 节的 Frida + Lua 路径保留为原生 ARM64/其他环境的备选，未在本次雷电 14 上跑通。

> **诚实声明（先看这里）**
> - 演示部分 `captures/sandbox_jhcap/`、`build/sandbox_411444463.json`、`sample/` 仍是 `scripts/generate_fixtures.ts` **程序化生成的演示数据**；2026-12-20 新增的 `captures/live_*/`、`build/live_*.json` 才是本机真实采集数据（已 gitignore）。
> - 本机已连接雷电 14 并实际登录游戏、也已装好 Frida 17.32.1 绑定；但 **x86_64 Frida agent 看不到访客 arm64 `libxlua.so`，arm64 frida-server 在 Houdini 中崩溃**。下面的 Frida + `libxlua.so` 导出解析、游戏侧事件监听接口与 ARM 转译注入仍未跑通；实机成功的是本节顶部说明的 root 内存导出 + 网页一键查询路径。
> - 已用真实 **Lua 5.3** 运行时（临时安装的 lupa `lua53`，非仓库依赖）模拟游戏事件总线，实测 `bot_agent.lua` 与 `lua_inject.js` 生成的 Lua wrapper；已用 Node 模拟 Frida 17 运行时实测 `lua_inject.js` 状态机；已用真实 `captures/sandbox_jhcap` 实测转换器；已用 Windows PowerShell 5.1 + 假 adb + 真实 `src/server.ts`（临时数据目录）实测 `capture.ps1` 的“拉取→转换→上传”路径。证据见 §8。
> - `bot_agent.lua` 里 4 个必需监听的名字来自指南；**实际注册接口是自动探测 + 可手动配置的适配层**（§4）。实机若 `agent installed:` 必需项为 `false`，请按 §4.5 适配。

---

## 1. 文件一览

| 文件 | 作用 |
|---|---|
| `collector/bot_agent.lua` | 注入游戏的 Lua 5.3 采集代理：注册 7 个网络消息监听；纯 Lua 闭包把 `tostring(ev.Data)` 原文写入设备 `jhcap/`；适配层、防重、诊断日志 |
| `collector/lua_inject.js` | Frida 17.32.1 核心脚本：hook `libxlua.so` 的 `lua_gettop` 捕获 `lua_State`；`luaL_loadbufferx` + `lua_pcallk` 在游戏线程执行一次传入的 Lua；重入/栈恢复/超时/错误处理；执行完立即摘钩。**不含 Lua 源码** |
| `collector/inject_lua.ts` | 注入 CLI：`npx tsx collector/inject_lua.ts collector/bot_agent.lua --pid <PID>`；动态加载 optionalDependency `frida`，默认连 `127.0.0.1:27042`，支持 `--host/--device/--timeout/--help/--emit-script`；打印 `captured lua_State` 与 `agent installed`；超时/失败/进程不存在给中文错误与非零退出；成功后 unload + detach |
| `collector/convert_capture.ts` | 捕获转换器：选最新文件、截 `: hash`、base64+zlib、校验 VRSN/尺寸、行序翻转、`dWorlddata` 解压、按 `CATALOG`/`exist`/有限坐标过滤实体、输出 `jh-world-v1`；内置 `WATER` 映射与 `source` 统计；确定性输出 |
| `collector/live_capture_core.ts` | 实机一键查询的纯函数核心：`/proc/maps` 解析、匿名可写区域筛选、zlib/原始 JSON/VRSN 扫描、世界/tiles 选择、目录剪枝与明确 BOSS 自动补充（3 项单测） |
| `collector/live_capture.ts` | 网页一键查询的采集 CLI：ADB → root 内存导出（设备端 `dd → gzip -1` 实时压缩）→ 拉压缩包 → 解压扫描 → 调 `build_live_bundle.ts`；`--json` 输出 NDJSON 供服务端任务读取；`npm run capture:live` 可独立运行 |
| `collector/live_catalog.json` | 真实游戏 45 项展示基础目录（prefab → 中文名/分组/颜色）；采集时按当前世界剪枝 |
| `collector/live_focus.ts` | 地上重点层纯函数：从原始世界自动提取 5 BOSS / 猪王 / 月岛主簇 / 企鹅岛簇（含海象营地）/ 自动识别的变异生物（prefab/build 变体规则，无手工名单）；输出 `focus` 字段与 `mutant_detection` 依据（1 项单测） |
| `collector/build_live_bundle.ts` | 将实机提取的 tiles + `dWorlddata` + 本世界目录组装为 `jh-world-v1` 导入包；同时写入顶层可选 `focus`（地上重点层），不改变 `entities`/`catalog` 的完整输出 |
| `scripts/capture.ps1` | 一键脚本：设备/PID/目录检查 → 服务健康检查（可 `-StartServer`）→ adb forward → 注入 → **手动重进世界** → adb pull → 转换 → 导入；可配置包名/adb/服务地址等（§2） |
| `collector/README.md` | 本文件：设计、适配方法、测试证据、未验证点与排错 |

只读依赖：`src/render.ts` 的 `CATALOG`（转换器直接 import，避免两份名单漂移）；`src/tiles.ts` 的 `WATER_TILE_DEFS`（`WATER` 按约定显式写在 `convert_capture.ts` 中，并由测试比对一致）。

---

### 1.1 网页一键查询当前地图（2026-12-20 首验；2026-12-21 加速后 28.6 秒，推荐）

网站顶栏右侧的深色主按钮「查询当前地图」由服务端启动 `collector/live_capture.ts`，无需 Frida / frida-server，也无需手动导出内存（2026-12-21 界面重塑后按钮由左侧移至顶栏，接口/流程未变）。**要求：模拟器已开 ROOT、游戏已登录并进入沙盒世界且保持前台。**

- 服务端接口：`POST /api/live/capture` 创建/复用任务 → 前端轮询 `GET /api/live/capture/:jobId`；成功后服务端读取 `build/live_current.json` 并原位更新 `#map=4`（同一 `roomid`）；失败不覆盖旧图幅。接口字段见 `docs/CONTRACT.md` §4.1。
- 默认环境：ADB `D:\leidian\LDPlayer14\adb.exe`、设备 `emulator-5554`、包名 `com.tencent.dontstarve`；可用 `ADB_PATH`、`ADB_DEVICE`、`GAME_PACKAGE` 覆盖；超时 `LIVE_CAPTURE_TIMEOUT_MS`（默认 420000）。
- 独立运行（只生成导入包，不自动 POST）：
  ```powershell
  npm run capture:live
  # 或 NDJSON 进度： node --disable-warning=ExperimentalWarning collector/live_capture.ts --json
  ```
- 加速（2026-12-21）：设备端 `toybox dd` 读 `/proc/<pid>/mem` 后立即管道给 `toybox gzip -1`，每 8 个区域复用一次 `adb shell + su`，只 pull 压缩包（实测 2,023 MB → 243 MB），电脑端 `gunzipSync` 后再交给原 `scanMemoryBuffer`；无 gzip 时自动退回原始导出。实测秋日世界全流程 **28.59 s**（旧版约 75 s，2.62×）：导出+压缩 9.06 s、传输 7.81 s、解压+扫描 6.8 s、构建+渲染导入 3.8 s。
- 地上重点（2026-12-21 14:24）：`build_live_bundle.ts` 调 `live_focus.ts` 从原始世界自动写入 `focus`（当前：4 BOSS、猪王、暗影底座 1 个单点、拼装部件 3、水中木 3、猫尾草 1、盐矿 8；共 23 点位 + **0 区域**；其中 BOSS 6 处，含由 `EXTRA_BOSS_PREFABS` 补入的蝶鸟 `giantflower_sandbox` 与青蛙王子 `frogprince_statue`）。月岛、企鹅岛的标签与椭圆已全部去掉（`areas=[]`）。棋盘布景里的战车/骑士/主教三座雕像合并为**一个「暗影底座」点位**；海上资源按 70 世界单位聚类、每簇一个点（水中木 `watertree_root/pillar`、猫尾草 `cattail_plant`、盐矿 `saltstack`）；沙拉蝾螈 `fruitdragon` ×10 已在 `EXCLUDED_MUTANT_PREFABS` 中排除，不再显示；`mutant_detection.excluded_prefabs=["fruitdragon"]`，其他变异仍自动识别。网页实机图只显示这 5 类（`地上重点` 图例 + 客户端标记/区域椭圆），隐藏完整 40 项图层、概览与标注图模式；`focus.mutant_detection` 记录自动识别依据。**当前世界只有 `fruitdragon` 命中；普通青蛙/牛、变异角蛙/哞哞雪糕/图腾牛未出现在当前数据中**；月岛仅标主簇（祭坛/月树/沙拉蝾螈），不含西南小月岩簇；企鹅岛并入 `walrus_outpost`/`walrus_lord`，不并入零散 `walrus_camp`。详见 `docs/CONTRACT.md` §4.2。
- 地下图（2026-12-21 14:53 起）：`live_capture.ts --target underground` 时初始使用 `captures/live_underground/`、`build/live_underground.json`、`live-underground-20261221` / `World_Cave`；扫描后按 `cave_fern/mushtree_*/stalagmite/atrium_fence ≥50` 判定地下，若目标与实际不符会路由回正确图幅；`build_live_bundle --theme cave` 写 `theme:"cave"`，并调用 `underground_focus.ts` 生成地下重点（蟾蜍（真）1 / 蟾蜍（空）2 / 拉莫克斯 1 / 远古犀牛 1 / 档案馆 1 / 华丽基座 1 / 拉莫克斯虫洞 1 / 蓝/绿/红蘑菇林各 1（只标最大的一片），共 10 类 11 点 0 区域；真/空按 `toadstool_cap.data.state` 区分，虫洞按 `data.teleporter.target` 取入口）；server `POST /api/live/capture?target=...` 透传 `--target`。实测地下全量 35 s 更新 #5（425×425、228 实体），#4 保持 373 实体 / 23 重点。
- 热区快刷新（2026-12-21 下午）：`live_capture.ts` 先读 `captures/live_current/capture.json` 的 `pid`/`captured_at`/`origins`；同一 PID 且上次成功采集在 **30 分钟 TTL** 内时只导出上次世界/地形所在的 2 个区域（`tryFastProbe`，约 240 MB → gzip 约 16 MB；实测探测约 2.0–2.1 s），世界与 VRSN 都找到才采用（`fast_path=true`、`coverage=warm-regions`），否则自动回退完整 56 区域导出。之后照旧 `build_live_bundle`；地形与旧 `tiles_inflated.bin` 全等时写 `tiles_unchanged=true`，服务端轻量导入只更新图层/重点（实测 0.095 s，不重绘 PNG）。首次/重启/换世界/TTL 过期仍需全量约 28.6 s；**13:36 沙盒内已实测成功**：新世界首次全量 29 s 写入热区后，第二次只读 2 区域 / 130 MB → 12.3 MB，服务端 2.13 s（`fast_path=true`、`coverage=warm-regions`、`tiles_unchanged=true`），浏览器点击到刷新完成 2.85 s。此前营地/家园探测 2.1 s 未命中 → 回退全量 24 s 后 `NO_WORLD_DATA`、旧图未改的回退也已实测。
- 产物：`captures/live_current/{tiles_inflated.bin,dWorlddata.json,catalog.json,capture.json}`、`build/live_current.json`（均已 gitignore；含私有信息，勿外传）。临时内存快照放在仓库 `.tmp-live-*`，设备端 `/data/local/tmp/jh-live-*` 立即清理；`--keep-temp` 可保留电脑端快照调试（加速路径下为 `.bin.gz`）。`capture.json.memory` 记录 `transfer` / `wire_bytes` / `skipped_regions`；NDJSON 进度附加 `elapsed_ms`，结果附加 `compression` / `memory_bytes` / `wire_bytes` / `duration_ms`。
- 失败原因：`ADB_NOT_FOUND / NO_DEVICE / NO_ROOT / NO_GAME / NO_WORLD_DATA / NO_TILES / NO_RECOGNIZED_ENTITIES` 等，中文错误提示会显示在页面右上角固定提示条（`#live-alert`）与 toast 中；游戏停在冒险指南/大厅/加载页时返回 `NO_WORLD_DATA`（已实跑验证，未写入图幅）。
- 当前限制：固定按沙盒世界写入（`World_Personal`、匿名 `room_id=live-sandbox-20261220`），未自动识别家园/地底或其他世界类型；Houdini 环境偶尔会崩溃，遇到时重进世界再点一次。

---

## 2. 一键流程：`scripts/capture.ps1`

```powershell
# 先决条件：模拟器已启动、游戏已登录停在任意世界、frida-server 已启动并 adb forward（指南 §3.3）
# 网站服务：另开终端 npm run start；或加 -StartServer 让脚本自动拉起
powershell -ExecutionPolicy Bypass -File .\scripts\capture.ps1

# 常用组合
powershell -ExecutionPolicy Bypass -File .\scripts\capture.ps1 -AdbPath "C:\LDPlayer\LDPlayer9\adb.exe" -StartServer
powershell -ExecutionPolicy Bypass -File .\scripts\capture.ps1 -SkipInject -SkipPrompt -SkipImport   # 监听已装好，只拉取+转换
powershell -ExecutionPolicy Bypass -File .\scripts\capture.ps1 -Help
```

脚本流程（输出里按 1/6 … 6/6 编号）：

1. **环境与设备**：校验 Node（≥22；≥22.18 用原生 `.ts`，否则回退 `node_modules/tsx` 或 `npx.cmd tsx`）、adb、采集脚本；`adb devices` 自动选唯一在线设备（多设备/多开模拟器请用 `-Serial` 指定）；`pidof <PackageName>` 取 PID；`mkdir -p` 创建并验证 `/sdcard/Android/data/<包名>/files/jhcap`（失败时尝试 `su -c mkdir`）。
2. **服务与转发**：`GET <ServerUrl>/api/meta` 健康检查（失败可 `-StartServer` 后台启动 `node src/server.ts`，按 ServerUrl 的 host/port 设 `HOST`/`PORT` 并保持运行；结束时打印 PID）；若 `-FridaHost` 是回环地址则 `adb forward tcp:<port> tcp:<FridaDevicePort>`。
3. **注入**：调用 `collector/inject_lua.ts bot_agent.lua --pid <PID> --host <FridaHost> --timeout <TimeoutMs>`，按退出码给出中文指引（3 超时 / 4 连接或 ABI / 5 进程不存在 / 6 frida 不可用 / 1 注入失败），并校验输出里 4 个必需 flag 均为 `true`。
4. **【唯一手动步骤】重进世界**：提示“退出当前世界，再重新进入你的沙盒世界”，按回车（`-SkipPrompt` 供自动化/测试）。
5. **拉取 + 转换**：清空本地 `jhcap/`（有危险路径保护）→ `adb pull` → 校验 `EnterRoomRsp_*.json`、`WorldEntsInfoNtf_*.json` 存在（缺失时列出本地文件与适配排查指引）→ `convert_capture.ts <local> -o <output>`。
6. **上传**：`Invoke-RestMethod -InFile world_bundle.json POST /api/maps/import`；打印 `map.id`、房间、尺寸、`boss_count`、`initial_portal`、`#room=<room_id>` 链接；同一 `roomid` 会提示“按更新处理”。

| 参数 | 默认 | 说明 |
|---|---|---|
| `-PackageName`（别名 `-Package`） | `com.tencent.dontstarve` | 游戏包名 |
| `-AdbPath` | `adb` | adb 路径或命令名（雷电示例 `C:\LDPlayer\LDPlayer9\adb.exe`） |
| `-ServerUrl` | `http://127.0.0.1:8765` | 网站地址（末尾 `/` 自动去掉） |
| `-FridaHost` | `127.0.0.1:27042` | 传给 `inject_lua.ts --host`；可写 `host` 或 `host:port` |
| `-FridaDevicePort` | `27042` | 设备上 frida-server 端口（adb forward 目标） |
| `-TimeoutMs` | `5000` | 注入超时（500–120000） |
| `-OutputPath`（别名 `-Output`） | `world_bundle.json` | 转换输出（相对项目根） |
| `-LocalCaptureDir` | `jhcap` | 本地拉取目录（相对项目根；拉取前清空重建） |
| `-RemoteCaptureDir` | `/sdcard/Android/data/<包名>/files/jhcap` | 设备捕获目录 |
| `-Serial` | （自动） | adb 设备序列号；多设备/多开模拟器时指定 |
| `-SkipInject` / `-SkipPrompt` / `-SkipImport` | 关 | 跳过注入 / 不等回车 / 不上传 |
| `-StartServer` | 关 | 服务不可达时自动后台启动 `src/server.ts` 并保持运行 |
| `-Help` | — | 帮助 |

退出码：`0` 成功，`1` 失败（看 `[失败]` 行与处理建议）。  
兼容性：主要面向 **Windows PowerShell 5.1**（`powershell.exe`，已实测）；文件以 UTF-8 BOM 保存，脚本开头把 `[Console]::OutputEncoding` 设为 UTF-8 以正确显示 node 的中文输出。未在 PowerShell 7 上实测（只用了 5.1 兼容语法）。

> 测试说明：`capture.ps1` 的“注入→重进→拉取→转换→导入”全链路在无模拟器环境用**假 adb + 真实测试服务**跑通了除 Frida 注入以外的所有步骤（§8）。`-StartServer` 未做端到端实测（会写入仓库 `data/`，测试时刻意避开）。

---

## 3. 手动流程（与指南等价）

```powershell
$pid = (adb shell pidof com.tencent.dontstarve).Trim()
npx tsx collector/inject_lua.ts collector/bot_agent.lua --pid $pid
# 或（无需 tsx，Node 24 / 22.18+）：
node --disable-warning=ExperimentalWarning collector/inject_lua.ts collector/bot_agent.lua --pid $pid
# ↑ 输出 captured lua_State: 0x... 与 agent installed: ... 四项 true 后，回游戏退出并重进世界
adb pull /sdcard/Android/data/com.tencent.dontstarve/files/jhcap .\jhcap
npx tsx collector/convert_capture.ts .\jhcap -o world_bundle.json
curl.exe -X POST http://127.0.0.1:8765/api/maps/import -H "Content-Type: application/json" --data-binary "@world_bundle.json"
```

`npm run inject -- collector/bot_agent.lua --pid $pid`、`npm run convert -- .\jhcap -o world_bundle.json` 等价（package.json 里为 node 原生执行）。

---

## 4. `bot_agent.lua`：7 个监听、适配层与落盘

### 4.1 监听名单

| 监听名 | 类别 | 依据 | 落盘前缀 |
|---|---|---|---|
| `EnterRoomRsp` | **必需** | 指南 §6.1：进房/进世界响应，含 `world.tiles` | `EnterRoomRsp_*.json` |
| `TileNtf` | **必需** | 指南 §6/§7：地块解锁增量，通常为空 | `TileNtf_*.json` |
| `WorldEntsInfoNtf` | **必需** | 指南 §6.2：实体全量快照，含 `dWorlddata` | `WorldEntsInfoNtf_*.json` |
| `ChangeWorld` | **必需** | 指南 §5/§6：切世界通知，含 roomtype/roomid/masterroleid/url/token | `ChangeWorld_*.json` |
| `LeaveRoomRsp` | 辅助 | 与 `EnterRoomRsp` 成对（同 Rsp 命名约定，房间生命周期：进/离）；标记一次采集结束 | `LeaveRoomRsp_*.json` |
| `RoomInfoNtf` | 辅助 | 同 Ntf 约定；房间/世界元数据通知（roomtype/roomid 等），便于诊断与补全 | `RoomInfoNtf_*.json` |
| `PlayerEnterNtf` | 辅助 | 同 Ntf 约定；玩家进入世界通知，验证监听通道存活、记录成员变化 | `PlayerEnterNtf_*.json` |

- 4 个必需项来自指南；**后 3 个是本实现按同一 `Rsp/Ntf` 命名约定与房间生命周期推断的辅助监听**，不是指南明列的消息。它们只写入 jhcap（转换器忽略），不参与转换输入。
- `agent installed:` 行的格式固定为：`agent installed: EnterRoomRsp=<bool> TileNtf=<bool> WorldEntsInfoNtf=<bool> ChangeWorld=<bool> LeaveRoomRsp=<bool> RoomInfoNtf=<bool> PlayerEnterNtf=<bool>`。**即使有 false 也照常打印**，让注入器与用户看到真实结果，绝不假装成功。`lua_inject.js` 只用前 4 个必需项判定成功。

### 4.2 注册接口的自动探测（最大的未验证假设）

游戏未随仓库提供 Lua 源码 / 网络层导出表，**具体监听 API 无法从指南确证**。`bot_agent.lua` 顶部 `CONFIG` 之后有一层适配，优先级：

1. **`CONFIG.custom_register(message, callback)`** —— 你写的函数，最高优先级；成功返回非 `false`/非 `nil`。
2. **`CONFIG.manual_adapters`** —— `{ label, get=function() return 对象 end, method="AddListener", style="colon"|"dot" }`，或 `{ register=function(name, cb) ... end }`，或直接 `{ obj=对象, method=..., style=... }`。
3. **自动探测**（只在仍有消息未注册时进行；每条消息只接受**第一个**成功的适配器，避免重复回调）：
   - 强命名全局对象（按优先级）：`NetMgr, NetManager, NetworkManager, NetworkMgr, NetCenter, NetClient, NetworkClient, SocketManager, SocketMgr, GameNet, GameNetwork, EventSystem, EventManager, EventCenter, EventDispatcher, EventBus, MessageCenter, MessageManager, MsgCenter, MsgManager, NotifyCenter, NotificationCenter`；并展开 `.Instance` / `.inst` / `GetInstance()`；对象不存在或 `_G` 里没有就跳过。
   - 全局注册函数：`AddNetListener, RegisterNetListener, AddNetMsgListener, RegisterNetMsgListener, ListenNetMsg, AddMessageListener, RegisterMessageListener, AddEventListener`（`fn(name, callback)`）。
   - xLua 的 `CS.*` 路径（常见命名猜测）：`CS.NetManager/NetMgr/NetworkManager/NetworkMgr/NetCenter/NetClient/NetworkClient/EventSystem/EventManager/EventCenter/MessageCenter/MessageManager/MsgCenter` 及 `CS.Net.* / CS.Network.* / CS.Game.* / CS.GameFramework.* / CS.Framework.* / CS.Core.*` 等（逐级 `pcall` 索引，找不到跳过；同样展开 `.Instance`）。
   - `package.loaded` 与 `_G` 中名字含 `net / event / msg / message / notify / dispatch / socket / listen / bus` 的表/userdata（排序后尝试，兜底）。
   - 每个对象的监听方法按顺序尝试：`AddListener, AddEventListener, RegisterListener, AddNetListener, AddMsgListener, AddMessageListener, RegisterNetListener, RegisterMessage, RegisterMsg, RegisterEvent, AddHandler, Subscribe, Listen, AddNetMsgListener, On`；每个方法先冒号风格 `obj:Method(name, cb)`，再点风格 `obj.Method(name, cb)`。
   - **成功判定**：`pcall` 不报错且返回值不是 `false`。注意：有些实现失败时返回 `nil` 而不抛错，无法与“成功但无返回值”区分——这是自动探测的固有局限；实机以“重进世界后 jhcap 是否出现文件”为准，并可用 `custom_register` 精确控制。
   - 已用模拟环境验证：返回 `false` 的 `NetMgr` 与抛错的 `NetManager` 会被跳过，命中 `GameNet:AddListener`；`CS.Net.NetManager.Instance`、`package.loaded`、`_G` 扫描、`custom_register` 也各有测试。

### 4.3 回调参数形状（纯 Lua，全部 pcall 保护）

按顺序尝试（`extract_payload`）：

1. `ev.Data`（指南标准形状），以及回退字段 `data / Msg / msg / Message / message / Body / body / Payload / payload`；
2. `callback(eventName, payload)` / `callback(ev, payload)`：第二个参数是含 `{` 的字符串，或 table/userdata；
3. `callback(payload)`：单参数直接是 JSON 字符串 / table / userdata。

取到 payload 后 `tostring(payload)` 即写入内容——**原样写出，不裁剪、不补换行、不改写末尾 `: <hash>`**。取不到 / `tostring` 抛错则跳过并打印 `[jhcap] ...`（不写 `nil` 文件、不抛回游戏）。回调内任何异常都在 `make_handler` 的 `pcall` 中被吞掉并记日志/打印。

### 4.4 落盘、命名与防重

- 目录：`/sdcard/Android/data/com.tencent.dontstarve/files/jhcap`（`CONFIG.dir`；可改）。
- 文件名：`<前缀>_<UTC YYYYMMDD_HHMMSS>_<seq>.json`，如 `EnterRoomRsp_20261220_093008_3.json`。时间戳用 `os.date("!%Y%m%d_%H%M%S")`（UTC，避免时区歧义；也便于转换器兜底 `captured_at`）；`seq` 为全局递增整数，若目标已存在则自动递增（最多 64 次），不会覆盖旧文件。
- 写入：先写 `<path>.tmp` 再 `os.rename` 原子替换；rename 不可用时回退直接写；**写到一半被游戏杀掉不会留下半截 JSON 被当成最新文件**。
- 目录不存在：安装时与首次写失败时各尝试一次 `os.execute("mkdir -p '<dir>'")`（或 `io.popen` 兜底）；仍失败则打印中文写失败提示并记 `_agent.log`。**推荐仍按指南先 `adb shell mkdir -p` / 用一键脚本**。
- 日志：`<dir>/_agent.log`（`CONFIG.log_to_file`，默认开）记录安装行、每个监听来源、每次写出（文件名/字节数/参数形状）、跳过与错误、`ensure_dir` 结果；转换器不匹配该文件名，会忽略。安装诊断同时 `print` 到游戏 stdout/logcat。
- **多次加载防重**：状态保存在 `_G.__JH_CAPTURE_AGENT_V1__`（含 flags、注册来源、回调闭包、seq）。再次注入同一 Lua 状态时：
  - 已成功的消息**不再注册**、复用原闭包，不会产生重复文件；仍打印 `agent installed:`（并注明复用）、seq 继续递增；
  - 上次失败的消息会补注册；
  - `_G.__JH_CAPTURE_AGENT_V1__ = nil`（或 `CONFIG.state_key` 改名）可清状态；注入前设 `_G.__JHCAP_FORCE_REINSTALL__ = true` 可强制全新注册（会提示：旧监听若仍有效将重复回调，仅在事件系统被重建时使用）；该开关用后自动清零。
  - 调试可看 `_G.__JHCAP_AGENT_STATE__`（state 的别名引用）。
- `io` / `os` 缺失：监听仍会注册（installed 4 项仍可能 true），启动日志明确 `io=UNAVAILABLE`，写文件时逐次失败并打印原因；**不会抛错**。若 xLua 被裁剪了 io 库，需要先在客户端侧启用 `io.open`。
- 游戏侧事件可能来自非主线程：Lua 状态本身非线程安全；本代理不新建线程、不 `coroutine`，回调依赖游戏在同一 Lua 状态上串行派发（xLua 的常规行为）。未实机验证。

### 4.5 实机适配步骤（`agent installed:` 有必需项为 false，或 installed 全 true 但重进世界没文件）

1. 看注入输出的 `[jhcap]` 行：会列出 `候选：...` 与逐项 `监听 X = true ← 来源` / `= false`；**只有 4 个必需项全 true 注入器才退出 0**。
2. 看设备 `jhcap/_agent.log`（若目录可写）：记录 `registered ... via`、`wrote`、`SKIP`、`ERROR`。也可 `adb logcat | findstr jhcap` 看安装诊断。
3. 如果自动探测没命中：在游戏 Lua/反查里确认网络消息分发器。然后编辑 `collector/bot_agent.lua` 顶部 `CONFIG`：
   ```lua
   -- 方式 A：直接写注册函数（最可靠；message 是字符串名，callback 是纯 Lua 闭包）
   custom_register = function(message, callback)
     -- ！！下面是示意，请替换为本游戏真实接口 ！！
     -- 例：GameNet:AddMsgListener(message, callback) 成功返回 true
     return GameNet:AddMsgListener(message, callback) ~= false
   end,
   -- 方式 B：手动适配器（优先于自动探测）
   manual_adapters = {
     { label = "GameNet:AddMsgListener", get = function() return _G.GameNet end,
       method = "AddMsgListener", style = "colon" },
   },
   ```
   如果游戏用**数值消息 ID**（而非字符串名），自动探测不会命中；请在 `custom_register` 内把 `message` 映射成 ID 再注册（`EnterRoomRsp / TileNtf / WorldEntsInfoNtf / ChangeWorld / LeaveRoomRsp / RoomInfoNtf / PlayerEnterNtf` 的 ID 可先只保证必需 4 个）。
4. 重新注入；或把 `_G.__JHCAP_FORCE_REINSTALL__ = true`（仅当旧监听已随事件系统重建而失效时）。如果只是改了 `CONFIG.custom_register` 而前一次安装已把必需项标 true，再次注入会“复用”不重注册；此时先清 `_G.__JH_CAPTURE_AGENT_V1__ = nil`（或在游戏热更/Lua 重启后）再注入。
5. 回调形状若与 §4.3 都不同，可在 `extract_payload` 中加一个分支并在此处记录；标准 `ev.Data` 已在模拟环境验证。

---

## 5. `lua_inject.js`：Frida 17 核心脚本

### 5.1 执行步骤

1. 只 hook `libxlua.so` 的 `lua_gettop`（很轻的叶子函数）。模块查找：精确 `libxlua.so` → 名字含 `xlua` → 枚举所有模块找导出 `lua_gettop` 者（`jh:armed.moduleLookup` 会报告实际方式）。
2. 导出解析（按 Lua 5.3.5 签名，Frida 17 实例 API `module.findExportByName` 优先；静态 API 仅作旧版兜底）：
   - 必需：`lua_gettop`、`luaL_loadbufferx`（或回退 `luaL_loadbuffer`）、`lua_pcallk`（或回退 `lua_pcall`）、`lua_tolstring`、`lua_settop`；可选 `lua_checkstack`。
   - 原生函数类型：`luaL_loadbufferx(L, ptr, size_t, ptr, ptr)`；`lua_pcallk(L, int, int, int, int64 ctx, ptr k)`（回退 `lua_pcall` 4 参数）；`lua_tolstring(L, int, ptr)`；`lua_settop(L, int)`。
3. 首次触发时读 `args[0]` 作为 `lua_State *`（Frida Interceptor 在 Android x86_64/arm64 都以 NativePointer 给出；代码用 `.isNull()` / `toString()`，不手读寄存器）。
4. 在**同一游戏线程、同一 lua_State** 上 `luaL_loadbufferx(wrapper)` + `lua_pcallk(L, 0, LUA_MULTRET, 0, 0, NULL)`。`wrapper` 是纯 Lua 引导代码（`buildWrapper` 生成）：
   - 用户源码以自动选择等号层数的 long string 嵌入（`[====[ ... ]====]`，源码含 `]]`/`]=]`/`[=[` 都安全）；
   - 临时接管全局 `print` / `warn` 收集输出，执行完/出错都恢复原函数；同时仍调用原 `print`（日志进游戏 stdout/logcat）；
   - `xpcall` + `debug.traceback` 兜底，用户源码错误不会穿透 pcall；
   - 用 `load(src, "@文件名", "t", _ENV)` 编译并调用用户 chunk；返回 `(日志文本, "ok"|"error")`。
   - **`lua_inject.js` 自身不包含任何 bot_agent 源码**；源码由宿主 `script.post({type:"jh:source", payload:{source,name,timeoutMs}})` 传入，或 `--emit-script` bundle 头部 `globalThis.__JH_LUA_SOURCE__` 传入（也支持 `rpc.exports.start`）。
5. JS 用 `lua_tolstring` 读回两个返回值后**先复制为 JS 字符串**，再在 `finally` 里 `lua_settop(L, baseTop)` 恢复进入前的栈顶（成功/load 失败/pcall 失败/JS 异常都恢复）——原 `lua_gettop` 照常返回同样的 top，不改游戏行为。
6. 立即 `hook.detach()` + `Interceptor.detachAll()`、清定时器；通过 `send` 回传日志、`agent installed:` 解析结果与终态；宿主 unload Script 并 detach Session。**不常驻钩子**。

### 5.2 重入 / 超时 / 错误

- **重入**：`JH.busy` 守卫。注入执行期间（`lua_pcallk` 内部、用户代码）再次调用 `lua_gettop` 会直接放行原函数，不重复注入；`JH.done` 之后钩子已摘除。
- **超时**：`start()` 收到源码后设 JS 定时器（宿主传 `timeoutMs` = `--timeout - 250`，默认 4750ms）；未等到触发 → `jh:timeout` + `jh:done(false)` + 摘钩。CLI 另有 `--timeout + 350ms` 看门狗（连接/attach 卡住也能退出）。
- **Lua 正在执行时不会被中断**：超时只覆盖“等待 `lua_gettop` 触发”与宿主整体时限；一旦进入 Lua，`lua_pcallk` 会跑到返回（注入的是 bot_agent 这种短小注册脚本，不会阻塞）。若你传了死循环脚本，需自行负责。
- **错误**：`luaL_loadbufferx` 非 0 → 读取栈顶错误串 → `LUA_LOAD_FAILED`；`lua_pcallk` 非 0 → `LUA_PCALL_FAILED`；wrapper 返回 `status="error"` → 日志含 `LUA_RUNTIME_ERROR: ... traceback` → `LUA_RUNTIME_ERROR`；`lua_gettop` 钩子里 JS 异常 → `INJECT_EXCEPTION`；栈恢复失败 → `STACK_RESTORE_FAILED`。所有路径都先摘钩再发终态。
- `lua_checkstack(L, 16)` 有则先调用（不足则放弃且不动栈），无则跳过。

### 5.3 消息协议（Frida `send` 载荷的 `type` 字段）

| type | 字段 | 说明 |
|---|---|---|
| `jh:ready` | agent/version/pid/arch/frida | 脚本加载 |
| `jh:armed` | module/moduleBase/moduleLookup/loadApi/pcallApi/checkstack/wrapperBytes/timeoutMs/threadId | 钩子已装 |
| `jh:captured` | state (`0x...`)、threadId、module | 捕获到 `lua_State`（CLI 打印 `captured lua_State: 0x...`） |
| `jh:log` | line | Lua `print`/`warn` 每行（`agent installed:` 行由 CLI 原样打印，其余 `[lua]` 前缀） |
| `jh:installed` | line/flags/required/missing/state | 4 个必需项全 true |
| `jh:agent-failed` | line/flags/required/missing/state | 有安装行但必需项有 false（CLI 退出 1） |
| `jh:error` | code/message/detail?/state? | 失败（NO_LIBXLUA / MISSING_EXPORTS / LUA_LOAD_FAILED / LUA_PCALL_FAILED / LUA_RUNTIME_ERROR / AGENT_NOT_INSTALLED / NO_SOURCE / HOOK_FAILED / …） |
| `jh:timeout` | code=TIMEOUT、message、timeoutMs | 等待触发超时 |
| `jh:done` | ok、code? | 终态（每个路径恰好一次） |
| `jh:abort`（宿主→脚本） | — | 宿主可发此消息让脚本摘钩（CLI 未使用，留给自定义宿主） |

Frida 17 兼容：不用已移除的静态 `Module.findExportByName/getExportByName/findSymbolByName`；优先 `Process.findModuleByName` / `module.findExportByName`，静态写法只做 `typeof` 兜底。`recv/send/setTimeout/NativeFunction/NativePointer/Memory.allocUtf8String` 均为 Frida 17 标准 JS API。

---

## 6. `inject_lua.ts`：CLI

```
npx tsx collector/inject_lua.ts <lua文件> --pid <PID> [--host host[:port]] [--device id] [--timeout ms] [--emit-script 文件]
```

- 默认 `--host 127.0.0.1:27042`：`frida.getDeviceManager().addRemoteDevice(host)`（对应 `adb forward tcp:27042 tcp:27042` 转发的 frida-server）。
- `--device <id>`：改为从 Frida 已发现设备里按 `id` / `type`（`usb`、`local`）/ `name` 选择，忽略 `--host`。
- `--timeout` 默认 5000（500–120000）。默认参数下：JS 定时器 ~4.75s、CLI 看门狗 ~5.35s、cleanup 整体限时 500ms；成功通常 <1–2s；失败/超时一般 0.5–2s 内（超时约 4.8–5.9s）退出并 detach。
- 退出码：`0` 成功，`1` 注入失败（含 `agent-failed` / Lua 错误 / 找不到模块），`2` 参数错误，`3` 超时，`4` 连接/设备/ABI，`5` 进程不存在，`6` frida 不可用。
- 成功后：校验 4 个必需 flag，打印 `[inject] ...` 提示“回游戏重进世界”；`finally` 中 `script.unload()` → `session.detach()` → `removeRemoteDevice()`（每步限时），然后 `process.exit(code)`。
- 进程存在性：先 `enumerateProcesses()` 比对 PID，不存在时列出相关进程并退出 5（比裸 attach 报错更清晰）；枚举失败不致命，继续 attach。
- **frida 动态加载**：`createRequire(import.meta.url)("frida")`，失败再尝试非字面量 `import("frida")`；**不静态 import frida**（optionalDependency 缺失时 tsc/tsx 不会因解析失败而挂）。当前环境 frida 包已安装但原生绑定缺失，已实测会打印中文提示并以 `6` 退出（见 §8）。
- **frida-tools 兜底**：
  ```powershell
  # 不需要 frida Node 包；--emit-script 把 Lua 源码作为 __JH_LUA_SOURCE__ 拼到 lua_inject.js 前
  npx tsx collector/inject_lua.ts collector/bot_agent.lua --emit-script jhcap_frida_bundle.js
  python -m pip install frida-tools==17.32.1
  frida -H 127.0.0.1:27042 -p <PID> -l jhcap_frida_bundle.js
  ```
  bundle 头部注释会打印同样用法；看到 `agent installed: ...` 后按 Ctrl-C 退出 frida CLI（钩子已在执行完自行摘除）。`--emit-script` 生成的 80.5KB bundle 已用 `node --check` 校验；`--emit-script` 不需要 `--pid`。
- 未实机验证：真实 `frida` Node 绑定、`addRemoteDevice`、`device.attach`、`session.createScript/load/post`、消息往返与 detach 均只按 frida 17.32.1 的 Node API（`Signal.connect`、`script.post` 等）实现，未连接真实 frida-server 跑过。

---

## 7. `convert_capture.ts`

```
npx tsx collector/convert_capture.ts <jhcap目录> [-o world_bundle.json]
node --disable-warning=ExperimentalWarning collector/convert_capture.ts <jhcap目录> -o world_bundle.json
```

- 仅位置参数目录 + `-o/--output`（缺省 `world_bundle.json`，相对当前目录；自动建父目录）；`-h/--help`；`--` 截止选项。用法错误退出 2，转换失败退出 1。
- **选最新**：分别扫描 `EnterRoomRsp_*.json` / `WorldEntsInfoNtf_*.json` / `ChangeWorld_*.json` / `TileNtf_*.json`（只认文件，忽略目录/空文件/其它前缀）。排序键优先**文件名里的时间戳数字**（`EnterRoomRsp_20261220_093008_1.json` → `20261220093008` 再比 seq=1；epoch 秒/毫秒同样支持）；文件名没有时间戳才用 mtime；再比 seq、mtime、文件名。**不依赖 mtime，跨机器确定性**。`EnterRoomRsp`、`WorldEntsInfoNtf` 必需；`ChangeWorld` 补全 `roomtype/roomid/masterroleid`（Enter 优先，冲突写入 `source.warnings`）；`TileNtf` 只记入 `source`。
- **解析 `: hash`**：取文本第一个 `{` 到最后一个 `}` 后 `JSON.parse`，后缀/前缀丢弃、不校验 hash；JSON 损坏报文件名与解析错误。
- **`world.tiles`**：base64 → zlib `inflateSync`（失败依次尝试 raw-deflate / gzip 兜底）→ 校验 `VRSN` 魔数（4 字节）、uint16LE 宽高、`length ≥ 8 + w*h*2`、宽高 ≤1024（与 `src/render.ts MAX_TILES_PER_SIDE` 对齐）；**只取每格低字节**为地块 ID，高字节随机变体丢弃；尾部附加字节允许并记 `tiles_tail_bytes`；行序整体翻转使 `rows[0]` 为最北（最大 z）。
- **`dWorlddata`**：base64 → zlib → UTF-8 JSON → 顶层 `{ prefab: 实体[] }`；顶层非数组值跳过并记 warning。也兼容 `dWorlddata` 已是对象（便于离线调试）以及位于 `data.dWorlddata`。
- **实体过滤**（写入 `entities`）：只保留 `CATALOG`（直接 `import { CATALOG } from "../src/render.ts"`）已登记、`exist` 非假、`x/z` 为有限数值（接受数字或数字字符串，输出 `number`）的实体。`exist` 接受布尔 / `0/1` / `"true"/"false"`，统一输出布尔；`exist=false/0/"false"` 丢弃，未提供则不输出。保留 `id`（原类型）、`build`、`data`；其它额外字段不保留。未登记 prefab 只计数（`unregistered_prefabs`：按数量降序、名字升序）；结构非法/坐标非法分别计数。越界实体不在转换器裁剪（由服务端统计 `out_of_bounds_entities`）。过滤后实体数 >20000 会报错（与 `MAX_ENTITIES` 对齐）。
- **房间/名称/时间**：
  - `room_id = masterroleid`（统一字符串；`masterroleid` 缺失时回退 Enter 的 `room_id` 再 ChangeWorld；都没有则报错）；`masterroleid` 同值输出；`roomid`、`roomtype` 缺失则省略（服务端按未知世界处理）。
  - `world_name`：优先 EnterRoomRsp 的 `world_name`（超 80 字符截断+warning）；缺失按 roomtype 固定映射：`World_Personal→翠屿沙盒`、`World_Home→归篱家园`、`World_Cave→幽窟地底`，其它 → `无垠荒野`。
  - `captured_at`：优先 Enter 顶层 `captured_at`（校验真实日历日期并规范化为 `toISOString()`；带时区按显式偏移，无时区按 UTC 以免依赖本机时区）；缺失时由文件名 14 位 `YYYYMMDDHHMMSS`（UTC）或 10/13 位 epoch 推导；都没有则**省略**，绝不使用当前时间。**输出不含 `Date.now` 或生成时间**；同输入重复运行逐字节一致。
- **输出**：2 空格 pretty JSON + 末尾换行；字段顺序 `schema, room_id, masterroleid, roomid?, roomtype?, world_name, captured_at?, world, entities, source`；`world` 含 `width,height,tile_size:4,pixel_per_tile:5,rows`。终端打印中文摘要（选中的文件、地形/水域统计、实体过滤、房间、warnings、输出路径/大小）。
- **`WATER`**：显式写在 `convert_capture.ts`，8 项与 `src/tiles.ts` 的 `WATER_TILE_DEFS` 完全一致：201 浅湾 `#6aa4a2`、202 近海 `#4b8997`、203 远海 `#367486`、204 深海 `#275d72`、205 暗礁 `#426c78`、206 潮汐池 `#7eb5b0`、207 月光水域 `#638ea7`、230 虚空水域 `#18364a`（已由测试逐项比对）。
- **`source` 内容**（全部确定性；供追溯与排错）：
  - `capture`（主 Enter 文件名）、`captures{enter_room_rsp, world_ents_info_ntf, change_world, tile_ntf}`、`converter`、`format`、`world_name_from`、`captured_at_from`；
  - `world{width,height,tile_size,pixel_per_tile,rows_order,tiles_encoding,tiles_raw_bytes,tiles_grid_bytes,tiles_tail_bytes,tiles_high_byte_variant}`；
  - `tile_stats{total_tiles,land_tiles,water_tiles,unknown_tiles,unknown_ids}`；
  - **`water_types[{id,name,color,count}×8]`**（每个水域类型计数，含 0）；
  - `raw_entities`、`kept_entities`、`dropped_entities{unregistered_prefab,exist_false,invalid_coordinates,malformed_entities}`；
  - **`unregistered_prefabs{prefab: 原始实体数}`**（按数量降序）；`catalog_prefabs{total,present,absent[]}`；
  - `d_worlddata{encoding,decoded_bytes}`、`tile_ntf_bytes`、`ignored_files?`、`warnings[]`（`skippedNonArrayKeys`、非标准 exist、未知地块、字段冲突、缺可选文件、时间无法解析等）。
- **错误提示**：目录不存在/不是目录、缺少必需文件（列出实际目录内容与识别计数）、base64 非法、解压失败、魔数错误（给出实际字节 hex）、宽高为 0、字节不足（声明/实际/缺多少）、缺 `world`/`world.tiles`/`dWorlddata`、顶层结构非法、JSON 解析失败、缺少房间号、写入失败等，均为中文 `[转换失败] ...` + 退出码 1。

---

## 8. 已执行的离线验证（证据）

环境：Windows / Node `v24.18.0` / Windows PowerShell `5.1.26100`。本沙箱 `npx tsx` 因 `spawn EPERM` 不可用，故用 **Node 原生 TypeScript**（`node --disable-warning=ExperimentalWarning ...ts`）运行；`npx tsx` 在用户机器等价可用。测试脚本位于 `.tmp-collector/`（`.gitignore` 的 `.tmp*/`，非交付物）。Lua 测试用临时 `lupa 2.9`（`lua53` 运行时，仅装在 `.tmp-collector/lupa`，不写入 package.json）。

| # | 命令 | 结果 |
|---|---|---|
| 1 | `node --disable-warning=ExperimentalWarning collector/convert_capture.ts captures/sandbox_jhcap -o .tmp-collector/test2.json` 并与 `build/sandbox_411444463.json` 比 SHA-256 | **exit 0；逐字节一致**：`89E31AB4DA4ECF818C487281985F88BECC15BAD6821A228803913F6258CAA4A4`，1,550,951 bytes。选中 `_20261220_093008_1` 等 4 个最新文件；346×346；陆地 51563 / 水域 68153 / 未知 0；原始实体 10001 → 保留 197（未登记 25 种 9804 个、exist=false 0、非法坐标 0）；CATALOG 49/49；`source.water_types` 8 项合计 68153；warnings 空 |
| 2 | `node ... -e` 对转换结果调用 `normalizeWorldInput / computeStats / createEntityLayer` | 1730×1730；raw 197、visible 197、unregistered 0、out_of_bounds 0、boss 5、initial_portal 1、always 7、unique_prefabs 49；layer 6 组 / 49 项 / always 7 / total 197（与 `build` 验收数字一致） |
| 3 | 临时 Python：用 lupa `lua53` 模拟 GameNet/干扰适配器/CS/custom_register/缺目录/无 io，执行 `bot_agent.lua` 并触发事件 | **95/95 通过**（7 监听注册与 installed 行全 true；回退/失败适配器跳过；`ev.Data`、`.data`、`.msg`、`.payload`、单参数、`(eventName, payload)` 形状；原文含 hash/空格写出；7 个前缀文件命名/内容；`_agent.log`；重复加载不重复注册、不重复写文件、seq 递增；`__JHCAP_FORCE_REINSTALL__`；无适配器全 false 且不假成功；无 io 不抛错并提示；缺目录失败提示、目录恢复后写出；`CS.*.Instance`；`custom_register` 优先；nil / `__tostring` 抛错 / 数字载荷不穿透） |
| 4 | 临时 Python：对 `lua_inject.js` `buildWrapper` 产物在真实 Lua 5.3 中执行（含 `]] / ]=] / [=[` 压力串、中文、多参数 `print`、运行期错误、语法错误、真实 `bot_agent.lua` + 假 GameNet） | **38/38 通过**（print 捕获+原 print 同时收到+执行后恢复；long-bracket 边界；错误带 `LUA_RUNTIME_ERROR`/traceback 且不穿透；语法错误 `LUA_LOAD_ERROR`；wrapper 执行 bot_agent 后 7 监听 + installed 全 true + 后续闭包写出原文文件） |
| 5 | `node --disable-warning=ExperimentalWarning .tmp-collector/test_lua_inject.mjs`（Node `vm` 模拟 Frida 17：假 Pointer/Memory/NativeFunction/Interceptor/Process/Module/send/recv/定时器 + 真实 wrapper 日志联动） | **171/171 通过**（捕获 lua_State 0x7f000000；`luaL_loadbufferx` 收到的 wrapper 与源码 UTF-8 字节数/`@bot_agent.lua`/`t` 正确；`lua_pcallk` 6 参数与类型含 int64/pointer；重入不重复注入；`lua_settop` 恢复栈到 baseTop=3；钩子立即摘除且定时器清零；`jh:log` 逐行、installed 4 项校验、`agent-failed` 缺项、LUA_RUNTIME_ERROR、pcall/load 失败、超时摘钩、无模块/缺导出、`name~xlua` + plain API 回退、`--emit-script` 自包含模式、`parseInstalledLine`、CLI 参数解析/默认值/错误、`runCli --emit-script` 生成 bundle） |
| 6 | `node --disable-warning=ExperimentalWarning .tmp-collector/verify_sample.mjs`（24×16 合成 jhcap：水/陆/未知地块、高字节变体、尾部 12 字节、旧批次 mtime 更晚、`exist` 0/false、数字字符串坐标、非法坐标、未登记 prefab、`__meta` 非数组、`: hash` 前缀/后缀、WATER 与 `tiles.ts` 比对、重复运行/改 mtime/换 cwd 哈希一致、`renderWorld` 全链路、ChangeWorld 补全 + 文件名时间、10+ 错误路径） | **126/126 通过** |
| 7 | Windows PowerShell 5.1：`powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/capture.ps1 -Help`；缺 adb、-Serial 不在线、注入失败（frida 绑定缺失）等错误路径 | help exit 0；错误路径 exit 1 且给出中文处理建议；`-Serial` 校验在拉取前拦截；注入失败正确映射退出码 6 并提示 frida-tools |
| 8 | 同 PS 5.1 + **假 adb**（模拟 devices/forward/shell mkdir/test/pidof/pull）+ **真实 `src/server.ts`**（`createAtlasServer`，临时 `dataDir`、端口 8791，不碰仓库 `data/`）：`capture.ps1 -SkipInject -SkipPrompt -ServerUrl http://127.0.0.1:8791 -OutputPath .tmp-collector/capture-out/world_bundle.json -LocalCaptureDir .tmp-collector/fake-jhcap` | **exit 0**：设备/PID/目录/服务检查 → pull 8 文件 → 转换输出与 `build` 哈希一致 → POST 导入成功 `map.id=1, room_id=411444463, width=1730, height=1730, boss_count=5, initial_portal=1`；重跑提示“按更新处理”；未写入仓库 `data/`；覆盖 `-Serial` 显式匹配、`-SkipImport` 组合等 |
| 9 | `node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit` | exit 0（collector 文件无类型错误） |
| 10 | `node collector/inject_lua.ts collector/bot_agent.lua --pid 12345`（本环境 frida 绑定缺失）；`node ... --emit-script .tmp-collector/jhcap_frida_bundle.js`；`node --check` bundle | 前者 exit 6 + 中文安装/frida-tools 提示；后者 exit 0，bundle 80.5KB，`node --check` 通过 |
| 11 | `node --check collector/lua_inject.js`；Lua 5.3 语法/运行（真实 Lua 5.3 执行与 wrapper 测试） | 通过 |

**未验证（必须在实机/雷电上确认）**：frida-server 启动与 ABI（x86_64 转译 vs arm64）；`libxlua.so` 符号与 `lua_gettop` 被调用；在 `lua_gettop` onEnter 中重入 `luaL_loadbufferx/lua_pcallk` 的稳定性；游戏真实网络监听接口与回调形状/线程；`io`/`os.execute` 在游戏进程的可用性与 `/sdcard/Android/data/.../files/jhcap` 的写权限；真实 `world.tiles`/`dWorlddata` 字段类型与内容；`-StartServer` 端到端；PowerShell 7 兼容性。

---

## 9. 排错

| 现象 | 处理 |
|---|---|
| `inject_lua.ts` 退出 6 / “未加载到 frida Node 绑定” | `npm install frida@17.32.1 --save-optional`；失败则用 `--emit-script` + frida-tools（§6） |
| 退出 4 / 连接失败 | 确认 `frida-server` 已启动、`adb forward tcp:27042 tcp:27042`、`--host` 端口；`adb forward --list`；雷电 x86_64 的 ARM 转译试 arm64/x86_64 frida-server（指南 §3.3） |
| 退出 5 / 进程不存在 | 游戏重启后 PID 变了：`adb shell pidof com.tencent.dontstarve`，重跑脚本；`--device` 是否选错 |
| 退出 3 / `TIMEOUT` | 把游戏切回前台、停在任意世界再试；确认 `libxlua.so` 已加载；可 `--timeout 6000`；转译 ABI 不匹配时可能 attach 成功但钩子不触发 |
| 注入输出缺 `captured lua_State` / 报 `NO_LIBXLUA` / `MISSING_EXPORTS` | 确认 xLua 游戏的 `libxlua.so` 已加载且导出 `lua_gettop/luaL_loadbufferx/lua_pcallk/lua_tolstring/lua_settop`（未裁剪/混淆）；查看 `jh:armed` 的 `moduleLookup` |
| `agent installed:` 有必需项 `false` | 自动探测未命中真实监听接口：看 `[jhcap] 候选/监听 ... ← ...` 与 `jhcap/_agent.log`，按 §4.5 配 `CONFIG.custom_register` / `CONFIG.manual_adapters` |
| installed 全 true 但重进世界后无文件 | ① 确认真的“退出当前世界再进入”（不是只切图/回主菜单）；② 看 `_agent.log` 的 `wrote` / `SKIP` / `ERROR`；③ 确认目录可写（`adb shell ls -l <dir>`；必要时先 `mkdir -p`）；④ 回调参数形状不在 §4.3 中 → 按日志加分支；⑤ 若游戏把事件派发到其它 Lua 状态/线程，`lua_gettop` 捕获的不是主状态（可考虑用 `CONFIG` 适配后重试，属于未验证风险） |
| 重进后只有 `ChangeWorld`/`TileNtf` 没有 `EnterRoomRsp`/`WorldEntsInfoNtf` | 全量消息只在进世界瞬间下发，注入完成前就进过世界不会补发：注入成功后必须再退出重进一次；确认 4 个必需监听均 true |
| `capture.ps1` 报“没有在线的 adb 设备” | 启动雷电（ADB 调试、64 位带 ARM 转译）；`adb connect 127.0.0.1:5555`（多开端口不同）；`adb devices` 状态须为 `device`；多设备用 `-Serial` |
| `capture.ps1` 报找不到 adb | `-AdbPath 'C:\LDPlayer\LDPlayer9\adb.exe'` 或把 platform-tools 加入 PATH |
| 转换报找不到 `EnterRoomRsp_*.json` / `WorldEntsInfoNtf_*.json` | 拉取层级不对（本地目录下应直接是 `*_2026..._*.json`）或没有重进世界/监听未命中；见上 |
| 转换报 VRSN/解压/字节不足 | `world.tiles` 不是 base64→zlib 的 VRSN 流，或捕获文件被截断（用最新完整文件，删掉旧/坏文件再重进世界）；看 `[转换失败]` 里的声明字节/实际字节 |
| 转换成功但地图上某些实体没有 | prefab 不在 `CATALOG`（已记入 `source.unregistered_prefabs`）→ 按指南 §6.2 在 `src/render.ts` 的 `CATALOG` 增条目；或 `exist=false`/坐标非法被过滤（看 `source.dropped_entities`） |
| 导入返回 400 | 看响应 `details`；一般是捕获不完整（如旧版捕获缺字段）或 `captured_at`/`world_name` 非法；`source.warnings` 可定位 |
| 游戏闪退/异常 | 立即停止重试并保留日志；确认 frida-server 与 ABI 匹配（指南 §3.3）；本链路设计为执行完即摘钩、不留常驻 Frida 钩子，但实机风险仍需自担 |

---

## 10. 合规与隐私

- 仅用于采集**你自己的账号**与本地地图；自动化注入可能违反游戏用户协议，使用主号有被判违规风险，不要把采集能力改造成对外服务、批量查询或分享他人数据。
- 真实 `ChangeWorld` 载荷可能含 `url`、`token`、角色 ID 等敏感信息；`jhcap/`、`world_bundle.json`、`data/` 已在 `.gitignore` 中，不要公开分享真实捕获与转换结果。`_agent.log` 只记录诊断（文件名/字节数/形状/错误），不记录载荷正文；但 `jhcap/*.json` 本身是原文（含可能的 token）。
- 本仓库的 `captures/`、`build/`、`sample/` 是程序化生成的演示数据，不冒充实机抓包。











- 扫描兼容（2026-12-21 15:26）：实机内存里的 world/VRSN 除 zlib 流外，还会以**未压缩**形态出现（world 首键可能是 `{"tentacle":[` 而非旧 `{"":[{"`；raw VRSN 后常跟 >2MB 其他内存）。`live_capture_core.ts` 已支持：`findRawWorldCandidates` 通用 `":[{"x":` 回溯顶层 `{`；`makeTileCandidate` 截取 raw VRSN 精确网格。修复后地下全量 32.2s 成功、热区 3.27s 成功；新增单测 → 32 passed。

