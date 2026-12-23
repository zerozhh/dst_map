<div align="center">

<img src="docs/banner.png" alt="饥困荒野地图查询" width="100%" />

# 饥困荒野地图查询

**把《饥困荒野》的沙盒世界，从你的游戏账号搬到一张可缩放、可筛选、可查询的地图上。**

[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-22.18%2B%20%2F%2024%20LTS-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![OpenSeadragon](https://img.shields.io/badge/OpenSeadragon-5.0.1-2f8f7a)](https://openseadragon.github.io/)
[![CI](https://github.com/zerozhh/dst_map/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/zerozhh/dst_map/actions/workflows/ci.yml)
[![Tests](https://img.shields.io/badge/tests-42%20passed-brightgreen)](#-开发与测试)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20Web%20%7C%20WebView2-555555)](#-快速开始)
[![License](https://img.shields.io/badge/license-MIT-2f8f7a)](LICENSE)

一键读取模拟器里的当前世界 · 地上 / 地下双图幅 · 世界 BOSS 与资源重点 · 全部生物查询 · 快照历史回滚 · 离线可用

</div>

![实机沙盒 · 地上重点](docs/screenshots/live-sandbox.png)

<p align="center">
  <sub>▲ 实机沙盒地图：真实地形 + 出生门 / 沙漠绿洲 / 世界 BOSS / 猪王 / 暗影底座 / 拼装部件 / 海上资源 / 变异生物，全部可搜索、可点击定位。</sub>
</p>

---

## ✨ 这是什么

**饥困荒野地图查询** 是一个面向《饥困荒野》的本地地图工具。它通过 ADB 只读访问模拟器中的游戏进程，把当前沙盒世界的**地形地块**（`VRSN` tiles）和**世界实体**（`dWorlddata`）提取出来，渲染成一张可缩放、可交互的野外档案图；也可以导入离线快照（`jh-world-v1` JSON）直接查看。

- 🎯 **不用手动抓包**：网页顶栏点「查询当前地图」，自动完成连接、扫描、解压、渲染和导入
- 🗺️ **地图是主角**：OpenSeadragon 画布，支持缩放、平移、全屏、移动端，全部资源本地打包、零外网请求
- 🔍 **看得懂的重点**：不是 9000 个图标糊在图上，而是按类别筛过的「地上重点 / 地下重点」
- 🧭 **找得到任何生物**：「全部生物」面板支持 34 类 / 847 个点位的搜索、筛选与一键定位
- 🛡️ **可靠、可回退**：7 项连接体检、中文错误指南、快照新鲜度、自动历史归档与一键回滚
- 📦 **两种形态**：浏览器访问 `127.0.0.1:8765`，或用约 60 MB 的轻量 Windows 桌面窗口（WebView2 + Node，无 Electron）

> 项目组成：Windows 雷电模拟器采集端 + Node 服务端渲染与 API + OpenSeadragon 交互式网站 + 轻量桌面壳。

## 🖼️ 界面巡礼

|  |  |
|:---:|:---:|
| ![地面世界 · 地上重点](docs/screenshots/live-sandbox.png) | ![地下洞穴 · 地下重点](docs/screenshots/live-underground.png) |
| **地面世界 · 地上重点**<br>出生门、沙漠绿洲、世界 BOSS、猪王、暗影底座、拼装部件、水中木、猫尾草、盐矿与变异生物 | **地下洞穴 · 地下重点**<br>蟾蜍（真 / 空）、拉莫克斯、远古犀牛、档案馆、华丽基座、拉莫克斯虫洞、三色蘑菇林 |
| ![全部生物查询](docs/screenshots/all-creatures-dialog.png) | ![点击定位全部牛](docs/screenshots/creature-locate.png) |
| **全部生物查询**<br>首领 / 精英·变异 / 普通生物分类筛选，支持名称、prefab、说明搜索 | **点击定位**<br>点一行即可画出该生物全部点位，自动飞到第一个点并固定坐标 tooltip |
| ![精英与变异生物](docs/screenshots/elite-creatures.png) | ![出生门标注](docs/screenshots/spawn-portal.png) |
| **精英 / 变异生物**<br>接地触手、稀有牛、精英闪电羊、精英发条主教 / 骑士、损坏的发条战车等 | **细节标注**<br>出生门、沙漠绿洲等关键地标，带像素坐标与世界坐标换算 |
| ![沙漠绿洲标注](docs/screenshots/oasis.png) | ![放大细节](docs/screenshots/live-focus-zoom.png) |
| **沙漠绿洲标注**<br>蓝绿「泉」徽标，支持搜索、点击定位与坐标 tooltip | **放大细节**<br>缩放后标记与名称标签保持清晰，点击可固定 tooltip |
| ![演示图 · 烘焙标注图](docs/screenshots/overview-annotated.png) | ![演示图 · 动态图层](docs/screenshots/overview-clean.png) |
| **演示图 · 烘焙标注图**<br>内置 49 项目录，BOSS / 地标名称与实体图标一次烘焙 | **演示图 · 动态图层**<br>净地形 + 实时 marker，按 6 组 / 单个 prefab 开关筛选 |
| ![快照历史与回滚](docs/screenshots/history-panel.png) | ![连接设置与体检](docs/screenshots/connection-dialog.png) |
| **快照历史与回滚**<br>每次更新自动归档，保留最近 5 份，误操作也能退回去 | **连接设置与体检**<br>ADB 路径、设备名、7 项只读体检，失败项直接告诉你怎么修 |
| ![错误指南与诊断](docs/screenshots/live-error-guide.png) | ![移动端适配](docs/screenshots/live-mobile.png) |
| **错误指南与诊断**<br>查询失败给出可执行中文步骤，可一键复制诊断信息 | **移动端适配**<br>窄屏下顶栏两行、侧栏变全高浮层，地图保持可操作 |
| ![热区快刷新完成](docs/screenshots/live-fast-refresh-done.png) | ![图幅库抽屉](docs/screenshots/library-drawer.png) |
| **热区快刷新**<br>同会话连续查询可压到约 1–3 秒，缓存上次结果秒开 | **图幅库抽屉**<br>多地图管理、搜索、类型筛选、导入快照与统计 |

更多截图见 [docs/screenshots](docs/screenshots)。

## 🚀 核心功能

### 1. 一键查询当前地图

在网页（或桌面窗口）顶栏点击 **「查询当前地图」**：

1. **检查连接**：ADB 文件 → ADB 可执行 → 模拟器设备 → 设备响应 → 游戏进程 PID → ROOT 权限 → 最近采集（7 项体检）
2. **只读提取**：通过 `adb root` 读取 `/proc/<pid>/mem`，在设备端用 `gzip -1` 实时压缩后传回
3. **离线扫描**：识别 `dWorlddata`（世界实体 JSON）与 `VRSN`（地形 tiles），并按地皮 / 实体锚点做地形-世界配对校验
4. **自动成图**：生成地形底图、重点图层与生物索引，原子写入 `data/`，原位更新当前图幅
5. **自动路由**：看着地表图 → 更新 `#4` 地表；看着地下图 → 更新 `#5` 地下；人切了维度也能选对世界

实测速度（本机雷电模拟器 14）：

| 场景 | 耗时 |
|---|---:|
| 冷路径（首次 / 重启 / 切维度） | 约 30–40 秒（约 60–78 个内存区 / 2.3 GB → 约 280 MB gzip） |
| 热地址连续查询（同进程、同维度） | 约 **1.2 秒**（只读 2 个小窗口） |
| 浏览器看到上次缓存结果 | 约 **165 ms**，随后后台静默刷新 |
| 地形未变的轻量导入 | 约 0.1 秒（复用旧 PNG，不重绘） |

### 2. 地面重点

只展示真正影响决策的信息，普通资源点与环境实体不会把地图淹没：

| 分类 | 内容 |
|---|---|
| 出生门 | `multiplayer_portal` → `initial_portal`，金色「门」徽标 + 常驻标签 |
| 沙漠绿洲 | `oasislake`，蓝绿「泉」徽标，位于龙蝇沙漠核心 |
| 世界 BOSS | 蜂后巢穴、龙蝇刷新点、霸主达格达、蚁狮刷新点、蝶鸟（巨型荧光花苞）、青蛙王子、帝王蟹等 |
| 猪王 | `pigking`，图标 + 名称标签 |
| 暗影底座 | 战车 / 骑士 / 主教三座雕像按 30 世界单位聚类，识别为**一个**地点 |
| 拼装部件 | 战车鼻子、骑士头、主教头，金色徽标 |
| 海上资源 | 水中木、猫尾草、盐矿，按 70 世界单位资源簇聚合，每簇一个点 |
| 变异生物 | 自动识别 6 类精英 / 变异 prefab，紫色单字徽标 |

### 3. 地下洞穴独立图幅

进入洞穴后再次点击「查询当前地图」，会自动更新独立图幅 `#5「地下洞穴 · 实机勘察」`，不会覆盖地表：

- 蟾蜍（真）1 处：通过 `toadstool_cap.data.state` 区分真正的 BOSS 点
- 蟾蜍（空）2 处：无 BOSS 的空洞
- 拉莫克斯、远古犀牛、拉莫克斯虫洞：虫洞两端自动选“更靠近 BOSS”的一端作入口
- 档案馆、华丽基座：整个 `archive_*` 群系聚成建筑群，3 个相邻开关合并为 1 个地点
- 蓝 / 绿 / 红蘑菇林：每种颜色只标最大的一片主林

### 4. 全部生物查询

右侧面板「全部生物」按钮打开全量生物索引，以一张实机困难地图为例：

- **34 类 / 847 个点位**：首领 8 类、精英·变异 6 类、普通生物 20 类
- 支持按 **名称 / prefab / 说明** 搜索，支持 4 个筛选 chip
- 点任意一行：关闭对话框，在地图上画出该生物**全部点位**的临时徽标并飞到第一个点
- 再次点击同一行轮换到下一个点位；可一键清除临时标记
- 稀有牛会按 `build` 进一步区分哞哞雪糕 / 图腾牛 / 铠甲牛；信息不足时明确标注“待 build 确认”

### 5. 交互式地图与导出

- **两种视图**：`标注图`（烘焙好的整张 PNG）/ `动态图层`（净地形 + 实时 marker，可按分组 / 单个 prefab 开关）
- **默认常显**：固定标记（传送门、虫洞、试金石等）不可隐藏，重点分类始终可见
- **图幅库**：多地图管理，搜索、房间类型筛选、卡片统计、拖放 / 文件选择导入快照
- **导出**：标注图 PNG、净地形 PNG、实体图层 JSON 一键下载
- **响应式**：桌面双栏、移动端全高浮层，已覆盖 1708×961 / 1426×893 / 840×900 / 600×900
- **离线自足**：OpenSeadragon 与图标全部在本地，无 CDN、无网络字体

### 6. 可靠性设计

- **连接设置与体检**：保存 `adb.exe` 路径与设备名（`data/settings.json`），7 项状态一目了然
- **错误指南**：`NO_GAME / NO_ROOT / NO_DEVICE / ADB_NOT_FOUND / NO_WORLD_DATA / NO_TILES / DUMP_FAILED / TIMEOUT` 等错误码附带中文修复步骤，可一键复制诊断信息
- **快照新鲜度**：显示“快照 2026-12-22 17:02 · 5 分钟前”，超过 45 分钟提醒重新查询
- **快照历史与回滚**：每次更新/回滚前自动归档，每个图幅保留最近 5 份；回滚前还会先备份当前状态，所以回滚本身也可撤销
- **地面 / 地下各自独立**：切换维度不会互相覆盖，热地址也不会跨维度误用

### 7. 轻量桌面版

不想开命令行也能双击即用：

- **C# WinForms 原生窗口 + 系统 WebView2 + 自带 Node 运行时**，不使用 Electron
- 绿色包约 **60 MB**（解压后约 135 MB），支持打包为**单文件 exe**
- 首次双击自动解压到 `%LOCALAPPDATA%\JikunMapQuery\app`，升级替换 exe 即可并保留数据；不写注册表、不需要管理员权限
- 仍依赖系统 WebView2 Runtime（Win11 自带；Win10 可安装 Evergreen Runtime）

![桌面窗口](docs/screenshots/desktop-app.png)

## 🕹️ 快速开始

### 环境要求

- **Node.js 22.18+**（推荐 24 LTS）与 npm
- Windows 10 / 11
- 实机采集需要：雷电模拟器 14（Android 14 / x86_64 + ARM 转译）、开启 ROOT、游戏已登录并进入沙盒世界

### 启动浏览器版

```bash
npm install
npm run typecheck
npm run test
npm run build:web
npm run start
```

打开 <http://127.0.0.1:8765>。空库首次启动会自动导入 `sample/` 里的两张演示图：

- `#map=1`：家园「晨露庭院」
- `#map=2`：地底「回声地底」

想体验完整的沙盒演示图，可生成确定性夹具并导入：

```bash
npm run generate:fixtures
# 生成 build/sandbox_411444463.json 后，在网页「图幅库 → 导入快照」选择它
```

或使用命令行导入：

```bash
curl -X POST http://127.0.0.1:8765/api/maps/import \
  -H "Content-Type: application/json" \
  --data-binary "@build/sandbox_411444463.json"
```

> 端口被占用时：`PORT=8766 npm start`（Windows PowerShell：`$env:PORT=8766; npm start`）。

### 实机查询步骤

1. 在雷电模拟器中安装并登录游戏，开启模拟器的 **ROOT** 权限并重启（设置 → 其他设置 → ROOT 权限）
2. 进入**沙盒世界**并保持游戏在前台（画面出现“沙盒必做”）
3. 打开网页或桌面版，点击顶栏 **「查询当前地图」**
   - 首次使用可点右上角 `ⓘ` 打开「连接设置与体检」，确认 `adb.exe` 路径（常见默认 `D:\leidian\LDPlayer14\adb.exe`）与设备名（常见 `emulator-5554`）
4. 等待进度 toast 完成，地图自动更新并打开
5. 想查地下：走进洞穴、等洞穴世界加载稳定，保持当前查看地下图幅，再点一次「查询当前地图」

> 首次为全量扫描（约 30–40 秒）。同一游戏进程内再次查询会命中热地址小窗口，通常 1–3 秒完成。

### 桌面版构建（Windows，可选）

桌面版构建脚本需要额外的 Windows 构建资产：`desktop/server_entry.mjs`、`desktop/build/wv2/*.dll`（WebView2）、`desktop/build/icon.ico`。这些资产未包含在当前跨平台源码仓库中；补齐后可运行：

```powershell
npm run desktop:light    # 生成约 60 MB 的免安装 zip + 原生壳 exe
npm run desktop:single   # 进一步生成单文件 exe（需 .NET Framework csc）
```

缺少资产时脚本会直接提示缺失文件并退出，不会静默失败。

## 🧠 工作原理

```mermaid
flowchart LR
    subgraph DEV["雷电模拟器 14 · ROOT"]
        G["游戏进程<br/>dWorlddata + VRSN tiles"]
    end

    G -->|"adb root · 只读 /proc/pid/mem"| C["live_capture.ts<br/>冷路径扫描 / 热地址窗口"]
    C --> B["build_live_bundle.ts<br/>地块 + 实体 + 地上/地下重点 + 生物索引"]
    B --> S["Node HTTP Server<br/>原子写入 · 图幅库 · 快照历史"]
    J["jh-world-v1 JSON<br/>离线快照 / 演示夹具"] --> S
    S --> W["Web UI<br/>OpenSeadragon 缩放 / 图层 / 查询"]
    S --> D["桌面壳<br/>WebView2 + 自带 Node"]
```

1. **采集**：`collector/live_capture.ts` 通过 ADB 只读导出游戏进程匿名可写内存，支持全量扫描和热地址小窗口快读；`collector/live_capture_core.ts` 负责解析 `/proc/maps`、识别 world JSON / tiles、锚点对齐校验
2. **构筑**：`collector/build_live_bundle.ts` 把 `VRSN` tiles、`dWorlddata`、展示目录与重点层组装成 `jh-world-v1`；`collector/live_focus.ts` / `collector/underground_focus.ts` 生成地上与地下重点
3. **渲染**：`src/render.ts` 用 `sharp` 绘制地形（实机图采用 DST `GROUND` 真实地皮枚举与贴图取色）并生成字标图标
4. **服务**：`src/server.ts` 提供静态资源、`/api/*`、原子写入、ETag/304、快照历史与回滚
5. **前端**：`web/app.ts` 编译为 `static/app.js`，OpenSeadragon 画布 + 动态 marker + 图幅库抽屉 + 侧栏面板

## 🧰 技术栈

| 层 | 技术 |
|---|---|
| 语言 | TypeScript（Node 原生类型剥离直接运行 `.ts`，无强制构建步骤） |
| 运行时 | Node.js 22.18+ / 24 LTS |
| 地图前端 | OpenSeadragon 5.0.1（本地文件，无外网 CDN） |
| 图像处理 | sharp 0.35.6 / libvips（PNG 渲染、SVG 光栅化） |
| 采集 | ADB + 雷电模拟器 ROOT 只读内存；保留 Frida 注入路径作为研究历史 |
| 桌面壳 | C# WinForms + WebView2 + Node 运行时（无 Electron） |
| 测试 | `src/test.ts` 内置断言测试，当前 42 passed |

## 📁 项目结构

```text
.
├── src/                  # Node 服务端、渲染、地块定义、类型与测试
│   ├── server.ts         # HTTP 服务 + 全部 /api/* + 持久化 + 快照历史
│   ├── render.ts         # 地形绘制、实体标注、动态图层、CATALOG
│   ├── tiles.ts          # 演示地皮 + 实机 DST GROUND 调色板
│   ├── types.ts          # 共享类型
│   └── test.ts           # 断言测试
├── web/app.ts            # 前端源码（npm run build:web → static/app.js）
├── static/               # 页面骨架、样式、OpenSeadragon、favicon
├── collector/            # 实机采集、扫描、重点识别、转换、Frida 注入
├── scripts/              # 夹具生成、地图绘制、Windows 桌面构建脚本
├── sample/               # 首次启动自动导入的两张演示图
├── docs/
│   ├── screenshots/      # 界面截图
│   └── CONTRACT.md       # 数据格式 / API / 路由详细契约
└── data/                 # 运行时数据（.gitignore，仅保留 .gitkeep）
```

## 🔌 API 速览

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/meta` | 图幅 / 房间 / 实体 / BOSS 统计 |
| GET | `/api/maps?room_id=&q=&page=&limit=` | 查询、搜索、分页 |
| POST | `/api/maps/import` | 导入 `jh-world-v1`；同房间按更新处理 |
| GET | `/api/maps/:id` | 地图记录（含 metadata） |
| GET | `/api/maps/:id/metadata` | 坐标映射、统计、目标点 |
| GET | `/api/maps/:id/entity-layer` | 动态图层 / 重点层 / 生物索引 |
| GET | `/api/maps/:id/image?kind=clean\|annotated\|preview\|thumb&download=1` | PNG（ETag/304） |
| DELETE | `/api/maps/:id` | 删除地图与历史 |
| POST | `/api/live/capture?target=surface\|underground` | 触发实机查询 |
| GET/PUT | `/api/live/settings` | 读取 / 保存 ADB 等连接设置 |
| POST | `/api/live/preflight` | 7 项连接体检（JSON 传 `adbPath` / `device`） |
| GET/POST | `/api/maps/:id/history`、`/api/maps/:id/rollback` | 快照历史与回滚 |
| GET | `/entity-icons/:name.png` | 按需生成 / 缓存实体字标 |

完整字段与路由见 [docs/CONTRACT.md](docs/CONTRACT.md)。

### 页面路由（hash）

| 地址 | 行为 |
|---|---|
| `#map=3` | 打开指定图幅；演示图默认烘焙标注图 |
| `#map=3&mode=clean` | 动态图层（净图 + 可交互 marker） |
| `#room=411444463` | 按房间号查询最新图幅，可加 `&mode=clean` |
| 无 hash | 自动打开最新导入的图幅 |

## 🛠️ 开发与测试

```bash
npm run dev            # 监听模式启动服务
npm run typecheck      # 服务端 + 前端类型检查
npm run test           # 42 项断言测试
npm run build:web      # 编译 web/app.ts → static/app.js
npm run generate:fixtures   # 生成确定性演示夹具
npm run capture:live   # 单独执行实机采集 CLI
npm run desktop:light  # 构建轻量桌面版 zip（需额外 Windows 桌面资产，见快速开始）
npm run desktop:single # 构建单文件 exe（同上）
```

> 所有本地 API 都校验同源：绑定回环地址时拒绝非本机 `Host`，跨站 `Origin` / `Sec-Fetch-Site` 请求返回 403。请勿把服务暴露到不可信网络（可通过 `HOST` 修改监听地址，但没有登录鉴权）。

## ⚠️ 已知限制与注意事项

- **实机采集验证环境**：目前只在 **Windows 雷电模拟器 14（Android 14，x86_64 + ARM 转译）** 上做过完整实测；其他模拟器或真机的采集链路未实机验证。游戏版本更新也可能改变内存布局与扫描特征。
- **ROOT 是前提**：一键查询走 root 只读导出 `/proc/<pid>/mem`，需要模拟器开启 ROOT 并重启。首次查询或切换世界 / 存档后需要一次全量采集建立热地址，之后才能享受秒级刷新。
- **Frida 注入路径未在雷电 14 跑通**：x86_64 Frida 看不到访客 arm64 的 `libxlua.so`，arm64 frida-server 在 Houdini 中会崩溃；因此当前主路径是 root 内存导出。`bot_agent.lua` 的事件注册等仍未实机验证。
- **瞬时实体不入图**：飞鸟、蝴蝶、鱼群、巢内现刷蜘蛛等不会出现在快照里；只显示刷新点、巢、群标记或快照中实际存在的实体。
- **地下是独立世界分片**：需要进入洞穴后单独查询一次；`roomid` 变化会作为新图幅导入。
- **隐私**：实机原始数据（`captures/live_*`、`build/live_*.json`、`data/`、`jhcap/`、`world_bundle.json` 等）可能包含玩家昵称、角色 ID、死亡记录，已被 `.gitignore` 排除。**请勿提交或公开这些文件**；仓库内的 `sample/` 与 `generate:fixtures` 输出均为程序化演示数据。
- **合规提示**：自动化读取进程内存可能违反游戏用户协议，请仅用于自己的账号与本地地图查看，不要改造成对外服务、批量查询或分享他人数据。本项目与游戏官方无关。
- **并发模型**：单进程内存索引 + 串行化写入，面向本机个人使用；不适用于多进程或多用户同时写同一 `data/`。
- **浏览器**：现代 Chromium / Edge / Firefox / Safari；超大地图（每边 >8192 像素）会被拒绝，避免内存耗尽。

## 📚 文档与致谢

- [docs/CONTRACT.md](docs/CONTRACT.md) —— 数据格式、HTTP API、前端路由与验收契约
- [collector/README.md](collector/README.md) —— 采集工具链说明

第三方组件：

- [OpenSeadragon](https://openseadragon.github.io/) 5.0.1（BSD-3-Clause，见 `static/openseadragon.LICENSE.txt`）
- [sharp](https://sharp.pixelplumbing.com/) 0.35.6 / libvips（Apache-2.0 / LGPL-3.0）
- [Frida](https://frida.re/) 17.32.1（可选采集依赖）
- TypeScript、tsx、@types/node

> 字标与标签使用系统自带中文字体（Microsoft YaHei / SimHei 等），仓库不附带字体文件。

## 📄 License

[MIT © 2026 baoze。第三方组件（OpenSeadragon、sharp/libvips、Frida 等）遵循各自许可证。

---

<div align="center">

**如果这张地图帮你少跑了几趟野外，欢迎点一个 ⭐ Star。**

<sub>本项目为非官方玩家工具，与游戏官方无关。游戏名称及相关内容归其权利人所有。</sub>

</div>
