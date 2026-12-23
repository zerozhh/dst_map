# 数据与接口契约（实现基线）

本文档是 `src/render.ts`、`src/server.ts`、`web/app.ts`、`collector/*` 和 `scripts/generate_fixtures.ts` 之间的共同契约。字段只增不减；前端与测试以本文件为准。

## 1. 世界数据（导入请求体 / `build/*.json`）

```jsonc
{
  "schema": "jh-world-v1",
  "room_id": "411444463",          // 玩家 / 房主 ID，网站房间号
  "masterroleid": "411444463",
  "roomid": "411444463100001",     // 游戏实例 ID
  "roomtype": "World_Personal",    // World_Personal | World_Home | World_Cave
  "world_name": "翠屿沙盒",         // 可省略，服务端生成名称
  "captured_at": "2026-12-20T10:00:00.000Z",
  "world": {
    "width": 346,                  // 地块宽
    "height": 346,                 // 地块高
    "tile_size": 4,                // 每格 4 世界单位
    "pixel_per_tile": 5,           // 每格 5 像素
    "rows": [[5, 6, "..."], ["..."]] // rows[0] 是最北（最大 z）的一行；1–150 陆地、201–207/230 水域
  },
  "entities": [
    { "prefab": "initial_portal", "x": -12.5, "z": 8, "id": "41001", "exist": true }
    // x 向东、z 向北（游戏世界单位）；网站坐标 x=worldX+width*2，y=worldZ+height*2
  ],
  "catalog": {                     // 可选：本世界专属显示目录（prefab → [中文名, 分组, "#颜色"]）
    "crabking": ["帝王蟹", "世界 BOSS", "#d4513d"] // 存在时覆盖内置 CATALOG；省略时使用内置 49 项
  },
  "source": { "capture": "..." }    // 可选、任意说明
}
```

规则：

- `room_id` 也可由 `masterroleid` 推导；两者至少一个存在。统一输出为字符串。
- `world.rows` 行数必须等于 `height`，每行长度等于 `width`，每格为 0–255 的整数。
- `tile_size` 默认 4，`pixel_per_tile` 默认 5；渲染尺寸 `width = tile_width * pixel_per_tile` = `346*5 = 1730`。
- 坐标变换（网站世界坐标，原点移到左下、y 向上）：
  - `half_width = tile_width * tile_size / 2 = 692`，`half_height = tile_height * tile_size / 2 = 692`
  - `x = worldX + half_width`，`y = worldZ + half_height`
  - `scale = pixel_per_tile / tile_size = 1.25`
  - `px = x * scale`，`py = (height * tile_size - y) * scale`（等价于 `(half_height - worldZ) * scale`）
- 仅当前世界目录（`catalog` 存在时）或 `CATALOG`（省略时）中已登记、`exist !== false` 且落在世界范围内的实体参与标注与动态图层；未登记 / 越界实体只计入统计。
- `catalog` 的键必须是 1–80 字符的 prefab；值为三元组 `[中文名(1–24字), 合法分组, "#rrggbb"]`；最多 500 项，不能为空。世界目录同样支持 `固定标记` 自动常显；常显 prefab 有多副本时，烘焙标注只为单例条目绘制名称标签，其余只画图标。
- `/entity-icons/:prefab.png` 先查内置 `CATALOG`，未命中时从已持久化的 `data/layers/*.json` 的条目解析（实机 prefab 可复用）；与内置目录名称/颜色/分组/字标不同的实机条目使用内容哈希文件名，不覆盖演示缓存。
- 导入同一 `roomid`（没有 `roomid` 时用 `room_id + roomtype`）视为更新已有地图：保留 `id` 与 `created_at`，重新渲染并返回 201。

## 2. 渲染输出（`data/`）

- `data/maps.json`：索引数组（按 `id` 升序），内容为 `MapRecord[]`。
- `data/layers/<id>.json`：与该地图对应的动态图层快照（`/entity-layer` 在重启后仍可用）。
- `data/images/<id>/clean.png`：1730×1730 净地形图。
- `data/images/<id>/annotated.png`：1730×1730 标注图（实体字标图标 + 重点目标名称标签）。
- `data/images/<id>/preview.png`：最长边 960 的预览图。
- `data/images/<id>/thumb.png`：最长边 320 的缩略图。
- `static/icons/<prefab>.png`：按需生成并缓存的 128×128 实体字标图标。
- 图片 URL 均为相对路径：`/api/maps/<id>/image?kind=clean|annotated|preview|thumb`。

## 3. HTTP API

所有 JSON 响应带 `Content-Type: application/json; charset=utf-8`；错误统一 `{ "error": "中文说明", "details"?: [...], "code"?: "..." }`。成功状态：查询 200、导入 201、删除 200。未知 `/api/*` 返回 JSON 404；不支持的请求方法返回 405 并带 `Allow`。

### `GET /api/meta`

```json
{ "maps": 3, "rooms": 3, "map_count": 3, "room_count": 3, "entities": 321, "boss_count": 6 }
```

`rooms` / `room_count` 为不同 `room_id` 的数量。

### `GET /api/maps?room_id=&q=&page=&limit=`

- `room_id` 精确匹配（字符串化后比较）；`q` 对 `name`、`world_name`、`room_id`、`roomid`、`roomtype`、`room_type_label` 做不区分大小写包含匹配。
- `page` 默认 1，`limit` 默认 12、最大 100；排序：`updated_at` 降序、`id` 降序。
- 响应：`{ "items": MapSummary[], "maps": MapSummary[] (同 items), "total": n, "page": 1, "limit": 12, "totalPages": n, "filters": { "room_id": "...", "q": "..." } }`。
- `MapSummary`：`id, room_id, roomid, roomtype, room_type_label, name, world_name, created_at, updated_at, width, height, tile_width, tile_height, boss_count, initial_portal, entity_count, always_count, thumb_url, preview_url, images`。

### `POST /api/maps/import`

- 请求体为第 1 节的世界数据 JSON（`Content-Type: application/json`，最大 32 MB）。
- 201 响应：

```json
{
  "map": MapRecord,
  "stats": WorldStats,
  "width": 1730,
  "height": 1730,
  "boss_count": 5,
  "initial_portal": 1,
  "updated": false
}
```

- 校验失败返回 400，`details` 为字段级错误数组（最多 24 条）；JSON 解析失败 400；过大 413；内部错误 500。

### `GET /api/maps/:id`

`{ "map": MapRecord }`；`MapRecord` 包含 `id, room_id, roomid, masterroleid, roomtype, room_kind, room_type_label, name, world_name, created_at, updated_at, width, height, tile_width, tile_height, boss_count, initial_portal, entity_count, always_count, version, images, metadata`。

### `GET /api/maps/:id/metadata`

直接返回 `MapMetadata`（含 `map_id`、`room_id`、`width/height`、`tile_width/tile_height`、`scale`、`tile_size`、`pixel_per_tile`、`terrain_size`、`world_extent`、`coordinate_mapping`、`stats`、`targets`、`boss_count`、`initial_portal`）。

`targets` 是 `固定标记`（7 类，含 `initial_portal`）与 `世界 BOSS` 的实体列表：`{kind:"initial_portal"|"boss"|"landmark", prefab, name, group, color, world_x, world_z, x, y, px, py}`。

### `GET /api/maps/:id/entity-layer`

```jsonc
{
  "map_id": 3, "room_id": "411444463",
  "width": 1730, "height": 1730, "image_width": 1730, "image_height": 1730,
  "tile_width": 346, "tile_height": 346, "tile_pixel_size": 5, "scale": 1.25,
  "groups": [
    { "key": "资源点", "name": "资源点", "color": "#8fae62", "item_count": 16, "entity_count": 80,
      "items": [
        { "prefab": "sapling", "name": "树苗", "group": "资源点", "color": "#7fae65", "glyph": "树",
          "always": false, "count": 8, "points": [[123.5, 456.25], ["..."]] }
      ] }
  ],
  "always": [ /* 7 个固定标记 LayerItem，同样包含在 groups 的“固定标记”分组中 */ ],
  "group_item_count": 49,
  "always_count": 7,
  "total_entities": 204,
  "total_points": 204,
  "item_counts": { "sapling": 8, "...": 1 }
}
```

- `groups` 恰好 6 组、共 **49 个分组项**（包含 7 个固定标记）；`always` 恰好 **7 项**，是 `固定标记` 分组项的便捷副本。
- 每个分组项都包含 `points` 数组（没有实体的 prefab 为 `[]`），坐标是相对于全尺寸净图 / 标注图的**像素中心点** `[px, py]`。
- `固定标记` 分组中 `always=true` 的项不受分组筛选影响，动态图层始终显示。

### `GET /api/maps/:id/image?kind=clean|annotated|preview|thumb&download=1`

- `kind` 缺省为 `annotated`；非法值 400。
- `image/png`；带 `ETag`，支持 `If-None-Match` 304 与 `HEAD`。
- `download=1`（或 `true`）时附加 `Content-Disposition: attachment; filename="jh-atlas-<room_id>-<kind>.png"`。

### `DELETE /api/maps/:id`

返回 `{ "ok": true, "id": 3, "deleted": "411444463" }`，同时删除 `data/images/<id>/`。

### `GET /entity-icons/:name.png`

- `:name` 可为 prefab（如 `deerclops`）或中文名（URL 编码，如 `独眼巨鹿`），不区分大小写。
- 由 SVG 经 sharp 实时生成 128×128 PNG 并缓存到 `static/icons/<prefab>.png`。

### 静态资源

- `GET /` → `static/index.html`；`/app.js`、`/app.css`、`/favicon.svg`、`/openseadragon.min.js`、`/osd-images/*.png` 由 `static/` 提供。
- 其它路径（非 `/api/`）404。

## 4. CATALOG 与验收数字

`src/render.ts` 的 `CATALOG` 为 `prefab → [中文名, 分组, "#颜色"]`。分组顺序固定为 `资源点 / 生物/怪物 / 大理石线索 / 世界 BOSS / 固定标记 / 其他`。

导入数据的可选 `catalog` 是**世界级覆盖目录**：世界目录存在时只按它解析实体与图标，不混入演示 `CATALOG`；省略时仍使用内置 49 项。`#map=4` 是唯一实机图幅：2026-12-21 当前秋日快照用 40 项目录展示真实 346×346 地形中的 307 个关键实体（原始 308 prefab / 7,724 实体）；2026-12-20 首采冬日快照为 358×358、45 项目录 / 348 实体（原始 299 prefab / 9,448 实体），两地均不改变演示 `#map=1..3` 的 49 项/验收数字。当前实机明细见 `captures/live_20261221/README.md`，首次快照见 `captures/live_20261220/README.md`。

验收基准（`build/sandbox_411444463.json`，房间 `411444463`）：

- 346×346 地块、`tile_size=4`、`pixel_per_tile=5` → 输出 1730×1730。
- `boss_count=5`（5 个世界 BOSS 实体各 1 个）；`initial_portal=1`。
- `/entity-layer`：`groups` 6 组、分组项 49 个、`always` 7 个。
- `sample/` 两份样例在空库首次启动时自动导入，占用 `id=1,2`；随后导入基准世界得到 `map.id=3`。

### 4.1 实机一键查询 API（2026-12-20 新增；2026-12-21 gzip 加速）

网页顶栏右侧「查询当前地图」按钮调用以下接口；它把 `collector/live_capture.ts` 的 root 只读内存提取封装成服务端后台任务，并在成功后调用与 `/api/maps/import` 相同的 `importMapInternal`。

- `POST /api/live/capture`：无请求体。启动一次采集；同一时刻只允许一个运行中的任务，重复 POST 返回同一个任务（`reused:true`）。成功返回 **202**：
  ```jsonc
  { "job": { "id": "uuid", "job_id": "uuid", "status": "running", "stage": "starting", "message": "正在启动实机查询…", "percent": 1, "started_at": "ISO", "finished_at": null, "map_id": null, "result": null, "error": null }, "reused": false }
  ```
- `GET /api/live/capture/:jobId`：返回 `{ "job": … }`；未知/过期 job 返回 404（`CAPTURE_NOT_FOUND`）。`status` 为 `running | succeeded | failed`。
  - 运行中：`stage` 为 `starting | checking | maps | dump | pull | scan | assemble | import`（另有 `done` / `error`），`message` 为中文进度，`percent` 单调递增 0–100。
  - 成功：`map_id` 为被更新/新增的图幅号；`result` 至少包含 `map_id, map_name, updated, width, height, entity_count, boss_count, initial_portal, always_count, raw_prefab_count, raw_entity_count, selected_prefab_count, selected_entity_count, auto_catalog_extras, season, duration_ms`；采集结果还附加 `compression`（`gzip-1` / `none`）、`memory_regions`、`memory_bytes`、`wire_bytes`、`skipped_regions`、`fast_path`、`tiles_unchanged`、`coverage`（`full` / `warm-regions`）供诊断（旧服务端忽略这些追加字段）。对带 `focus` 的实机采集，`result.focus` 额外返回 `{ total_points, total_areas, categories: [{ key, label, count, unit }] }`，供前端完成提示使用。
  - 失败：`error = { code, message, details? }`；`code` 可为 `ADB_NOT_FOUND, NO_DEVICE, NO_ROOT, NO_GAME, MAPS_FAILED, DUMP_FAILED, PULL_FAILED, NO_WORLD_DATA, NO_TILES, NO_RECOGNIZED_ENTITIES, CATALOG_FAILED, BUILD_FAILED, IMPORT_FAILED, TIMEOUT, CAPTURE_FAILED` 等。失败时不写入/不覆盖图幅。
- 服务端配置：`createAtlasServer({ liveCapture: { enabled?, adbPath?, adbDevice?, packageName?, timeoutMs? } })`；默认 `adbPath = D:\\leidian\\LDPlayer14\\adb.exe`（或 `ADB_PATH`）、设备 `emulator-5554`（或 `ADB_DEVICE`）、包名 `com.tencent.dontstarve`（或 `GAME_PACKAGE`）、超时 420000 ms（或 `LIVE_CAPTURE_TIMEOUT_MS`）。
- 采集子进程由服务端以 `node --disable-warning=ExperimentalWarning collector/live_capture.ts --json ...` 启动；stdout 每行一条 JSON：`{type:"progress", stage, message, percent, elapsed_ms}`（`elapsed_ms` 为追加字段）/ `{type:"result", ok:true, bundle_path, raw_prefab_count, compression, wire_bytes, …}` / `{type:"error", code, message, details}`。非 JSON 的 stderr 仅作为失败详情。
- 固定写入/身份：`captures/live_current/{tiles_inflated.bin,dWorlddata.json,catalog.json,capture.json}`、`build/live_current.json`（均 gitignore）；默认 `room_id=live-sandbox-20261220`、`roomid=live-sandbox-20261220-2000`、`roomtype=World_Personal`，因此成功导入会**原位更新现有实机图幅**，不新增图幅。`capture.json.memory` 额外记录 `transfer`（`gzip-1` / `raw`）、`wire_bytes`（实际传回字节数，压缩包）、`skipped_regions`。加速路径下临时快照为 `.bin.gz`（设备 `/data/local/tmp/jh-live-*` 与电脑 `.tmp-live-*`，结束时清理）；设备无 `gzip` 时自动退回原始 `.bin` 导出。2026-12-21 秋日世界实测 28.59 秒（旧 75 秒，2.62×）。
- 前置条件：游戏已进入沙盒世界并保持前台；模拟器已开 ROOT；ADB 可用。`collector/live_capture.ts` 可独立运行：`npm run capture:live` 只生成 `build/live_current.json`，不自动导入。

### 4.2 地上重点 `focus`（2026-12-21，实机图专用）

实机采集 bundle 可带顶层可选字段 `focus`（由 `collector/live_focus.ts` 的 `buildFocusOverlay()` 从原始 `dWorlddata` 自动计算；演示图与旧导入包没有该字段）。导入时服务端把它原样写入 `EntityLayer.focus`，并在 `MapRecord` 上标记 `overlay: "overworld-focus"`；`/entity-layer`、`/api/maps`、`/api/maps/:id` 均会带出。`groups`/`always` 等旧字段保持完整（当前 40 项 / 307 实体）以兼容导出与旧客户端；实机图前端只渲染 `focus`。

```jsonc
"focus": {
  "version": 1,
  "kind": "overworld-focus",
  "categories": [ // 当前：世界 BOSS 5 处、猪王 1 处、月岛 1 区域、企鹅岛 1 区域、变异生物 6 处
    { "key": "boss|pigking|moon-island|penguin-island|mutant", "label": "…", "count": 5, "unit": "处|区域", "color": "#…", "detail": "…" }
  ],
  "points": [ // 12 个：5 BOSS + 猪王 + 6 变异生物
    { "key": "…", "category": "boss|pigking|mutant", "prefab": "crabking", "name": "帝王蟹", "color": "#…", "px": 1624.38, "py": 360.63, "wx": 607.5, "wz": 403.5, "show_label": true }
  ],
  "areas": [ // 2 个区域：椭圆为最终图像像素坐标
    { "key": "moon-island", "name": "月岛", "color": "#9b86d9", "px": 1347.96, "py": 987.81, "rx": 114.15, "ry": 174.68, "entity_count": 125, "detail": "月之祭坛 · 沙拉蝾螈一带" },
    { "key": "penguin-island", "name": "企鹅岛", "color": "#4fa4bd", "px": 1416.88, "py": 565.06, "rx": 123.43, "ry": 133.61, "entity_count": 176, "detail": "企鹅营地 · 含海象营地" }
  ],
  "total_points": 12,
  "total_areas": 2,
  "mutant_detection": { "rule": "…", "prefabs": [{ "prefab": "fruitdragon", "name": "沙拉蝾螈", "count": 6, "builds": [], "reason": "独立变异 prefab" }] }
}
```

**提取规则**：

- **BOSS**：`catalog` 中 `group="世界 BOSS"` 的实体（当前 5 类）；**猪王**：`pigking` 实体。
- **月岛**：prefab 属于月树/月裂隙/月岩/月玻璃/月之祭坛三件套/沙拉蝾螈等，按 60 世界单位聚类，取含 `moon_altar_rock_idol` 的主簇（当前 125 点）；不含 `moonbase`、`moon_altar_astral_marker_*` 与西南角小月岩簇（29 点）。
- **企鹅岛**：prefab 以 `penguin_` / `pengull_` 开头，并并入 `walrus_outpost` 与 `walrus_lord`（不含主大陆 `walrus_camp`、普通 `walrus`），取最大簇（当前 176 点）。
- **变异生物（自动判定，无手工名单）**：prefab/build 名含 `mutat/mutant/mutated`；独立变异 prefab（当前 `fruitdragon`）；build 名含 `icecream/totem/armored/crystal/possessed` 等变体特征；同一 prefab 有多个 build 时，偏离非变体基础 build 的实体。当前秋日世界只命中 `fruitdragon`（6 只沙拉蝾螈）；普通青蛙/牛、变异角蛙/哞哞雪糕/图腾牛未出现在当前世界数据中。判定详情见 `focus.mutant_detection`。

**前端约定**：检测到 `focus` 或 `overlay="overworld-focus"` 时，实机图固定走 `mode=clean`（`#map=4`、`#room=live-sandbox-20261220` 自动跳到 clean）；`mode-tabs`、概览、标注图导出入口隐藏；右侧显示「地上重点」图例，地图上仅渲染 `focus.points` 的 23 个 marker（BOSS/猪王/暗影底座/拼装部件/水中木/猫尾草/盐矿 带常驻名称标签；其他变异体点开 tooltip）；暗影底座按 BOSS 同规格单点显示；`focus.areas=[]`，不再渲染任何区域椭圆（月岛、企鹅岛已去掉）。区域尺寸按 OSD 视口 bounds 反推的“图像像素→屏幕像素”比例更新，随缩放变化。演示图 `#map=1..3` 无 `focus`，仍使用完整图层与标注图模式。

> 当前（2026-12-21 13:34 起）`#map=4` 为新世界快照「实机沙盒 · 实机采集」：366×366 tiles / 1830×1830 px，原始 297 prefab / 9,054 实体，展示 39 类 / 373 实体。**14:24 去掉月岛/企鹅岛并加入海上资源后**，focus 当前为 7 类 / **23 个点位**（6 BOSS（补入蝶鸟/青蛙王子）+ 猪王 1 + 暗影底座 1 + 拼装部件 3 + 水中木 3 + 猫尾草 1 + 盐矿 8）+ **0 个区域**（`areas=[]`）；`fruitdragon`（10 只）不再出现在 `points`/`categories`，`mutant_detection.excluded_prefabs=["fruitdragon"]`，当前没有变异生物行。上面 JSON 是 12:24 秋日快照（12 点位 / 5 BOSS / 6 变异 / 簇 125+176）的示例，基础结构不变；暗影字段见下。

**暗影底座（2026-12-21 14:09 起）**：`points` 用单个 `shadow-base` 点（`prefab:"shadow_base"`、`name:"暗影底座"`、`show_label:true`）表示三座雕像所在的那一个地点；不再输出 `shadow-rook/knight/bishop` 三个雕像点，也不再有 `shadow-assembly` 区域。选取规则不变：`sculpture_rook/knight/bishop` 按 30 世界单位聚类，只取同时具备三座 + 26 单位内 `skeleton`+`pickaxe`+两块 `marble` 的棋盘布景；当前世界取三座质心 X 11.98 / Z 266.91（像素 929.98 / 581.36），前端按 BOSS 同规格（46px 大徽标 + 常驻名称标签）显示。`shadow-part` 仍保留 `sculpture_rooknose/knighthead/bishophead` 三个部件点（name 战车鼻子/骑士头/主教头，`show_label:true`；战车鼻子 `label_side:"top"`）。`categories` 顺序：boss、pigking、moon-island、penguin-island、`shadow-base`（暗影底座 1 处）、`shadow-part`（拼装部件 3 处），有变异生物时再追加 `mutant`。**排除展示**：`EXCLUDED_MUTANT_PREFABS` 含 `fruitdragon`；`FocusOverlay.mutant_detection.excluded_prefabs=["fruitdragon"]`；沙拉蝾螈不再出现在 points 与面板；月岛/企鹅岛区域已整体删除；其他变异仍自动识别，`mutant` 分类仅在数量>0时出现。**补齐地面 BOSS（14:51）**：`EXTRA_BOSS_PREFABS` 把目录缺失的 `giantflower_sandbox` → 蝶鸟（name 蝶鸟，世界 -194.22/-402.97，像素 672.22/1418.71）与 `frogprince_statue` → 青蛙王子（name 青蛙王子，世界 282/-304，像素 1267.5/1295）归入 `boss` 分类、`show_label:true`；若 catalog 已含同名 prefab 则跳过。当前 BOSS 6 处；海上的 `crabking_spawner` 本轮未列入。**海上资源（14:24）**：`water-tree`（`watertree_root`+`watertree_pillar` 按 70 世界单位聚类，3 处，中心 X 111.65/Z 524.19、X -539.66/Z 348.19、X 596.34/Z 424.19）、`cattail`（`cattail_plant` 1 处，X -635.58/Z -12.25）、`salt-mine`（`saltstack` 8 处）均为 `show_label:true` 的点位，不画椭圆。`FocusCategory` 顺序：boss、pigking、shadow-base、shadow-part、water-tree、cattail、salt-mine（有变异再追加 mutant）；`FocusArea` 类型保留但当前 `areas=[]`。

### 4.3 缓存秒开与热区快刷新（2026-12-21 下午）

目标是在常见场景下把“点查询 → 看到当前图”从约 29 秒压缩到 5 秒内；不能把 2 GB 全量内存每次重传，因此拆成三层：

1. **缓存秒开（前端）**：`startLiveCapture()` 若发现 `allMaps` 中存在 `overlay="overworld-focus"` 的图幅，先把 `#map=<id>&mode=clean` 显示出来（实测从演示图 `#map=3` 点击到缓存实机图可显示 **165 ms**），toast 显示「正在后台刷新当前地图 / 已先显示上次结果」，随后照常启动采集任务；成功时原位刷新，失败时保留旧图并提示「刷新未完成 · 仍显示上次结果」。`/api/maps` 的 summary 现在也带 `overlay`（之前只有 detail 带），否则前端找不到缓存图。
2. **热区快刷新（采集端 `collector/live_capture.ts`）**：读取 `captures/live_current/capture.json` 的 `pid`、`captured_at` 与 `origins`；仅当当前游戏 PID 相同且上次成功采集在 **30 分钟 TTL** 内，先对上次世界 JSON / VRSN 所在的两块内存区域做一次 `tryFastProbe()`（只读 2 个区域，约 240 MB → gzip 约 16 MB，实测探测约 2.0–2.1 s；每次热区命中都会重写 capture.json 刷新 TTL）。只有同时找到世界与 VRSN 才采用（进度 stage=`fast`，`coverage="warm-regions"`）；否则丢弃并回退完整 56 区域导出（`coverage="full"`）。产物 `capture.json.memory` 增加 `regions_used`、`coverage`；`capture.json` 顶层增加 `fast_path`、`tiles_unchanged`。
3. **轻量导入（服务端）**：采集端比较新地形与 `rawDir/tiles_inflated.bin` 旧文件，全等则设置 `source.capture.tiles_unchanged=true` 并写入 bundle。`importMapInternal()` 看到该标记且已有图幅时走 `buildWorldSnapshot()`：只校验世界、生成图层/`focus`/元数据/记录，**不调用 `renderWorld()`、不重写任何 PNG**；`record.version` 与 `images` 复用旧值，`updated_at` 更新（前端 `imageUrlFor()` 与卡片缩略图改用 `version` 优先做缓存键，因此底图 URL 不变、不重载；左下角小地图已于 2026-12-21 14:30 移除）。实测轻量导入 **0.095 s**，旧图 mtime/version 不变、`focus` 已更新；完整重导入约 3.5 s。若地形变化或缺少旧图，仍走完整 `renderWorld()`。

**实测与边界**：缓存秒开 165 ms、轻量导入 0.095 s、回退全量（营地内存探测 2.1 s 未命中 → 56 区域 / 2,069 MB 全量 24 s 后 `NO_WORLD_DATA`，旧图未变）均已验证。**沙盒内热区命中已实测（2026-12-21 13:36）**：新世界首次全量 29 s（57 区域 / 2.26 GB / 压缩包 262 MB，`fast_path=false`）写入热区后，紧接着第二次查询服务端 **2.13 s**（2 区域 / 130 MB → 12.3 MB，`fast_path=true`、`coverage=warm-regions`、`tiles_unchanged=true`）；无头 Edge 点击到刷新完成 **2.85 s**（轮询 300ms 后；800ms 时 3.26 s），toast「地上重点已刷新 · 用时 3 秒」；地图 version `e4336f5cdeea` 不变（复用 PNG），更新为「实机沙盒 · 实机采集」373 实体 / 4 BOSS / 15 点位 + 2 区域。首次/重启/换世界/TTL 过期没有热区，仍约 28.6 秒；若需要冷启动也 5 秒内，必须常驻预热或在模拟器内做原生扫描，本轮未做。

## 5. 前端 hash 与状态

- `#map=3`：地图 3，默认 `mode=annotated`（烘焙标注图）。
- `#map=3&mode=clean`：地图 3，动态图层（净地形图 + 实时实体覆盖层，可逐组 / 逐 prefab 筛选；固定标记始终显示）。
- `#map=4`（实机图，`overlay="overworld-focus"`）：只会进入 `mode=clean`，显示净图 + 地上重点；`#map=4&mode=annotated` 会被重定向回 clean。其余规则不变。
- `#room=411444463`：按房间号解析地图（优先最新），找不到显示空状态提示；支持 `&mode=clean`。
- 没有 hash 时自动选择最新地图并写入 `#map=<id>`；无效地图显示提示。切换地图 / mode 使用 `location.hash`，支持前进后退与刷新。
- 顶栏当前图幅按钮打开「图幅库」抽屉（搜索、类型筛选、卡片、导入快照与统计）；`/` 或 `Ctrl/Cmd+K` 也会打开它并聚焦搜索。`查询当前地图` 位于顶栏右侧，走 `/api/live/*` 流程；`导出` 菜单的三项分别对应 `annotated&download=1`、`clean&download=1` 与 `/entity-layer` 数据；删除按钮 `DELETE /api/maps/:id` 且保留确认对话框。导入按钮读取本地 JSON 文件并 `POST /api/maps/import`（仍支持文件拖放）。
- 右侧面板承载「概览 / 图层」，顶栏面板图标可收起/展开；`≤1080px` 时自动变为右侧滑出层且默认收起。动态图层分组默认收起，展开后可按组或单个 prefab 切换。hash 路由、接口与数据格式不因 2026-12-21 的界面重塑而改变。

## 6. 采集文件命名

`bot_agent.lua` 写入设备目录 `/sdcard/Android/data/com.tencent.dontstarve/files/jhcap/`：

`ChangeWorld_<timestamp>_<seq>.json`、`EnterRoomRsp_<timestamp>_<seq>.json`、`WorldEntsInfoNtf_<timestamp>_<seq>.json`、`TileNtf_<timestamp>_<seq>.json` 等，文件内容为 `tostring(ev.Data)` 原文（末尾可能有 `: <hash>`）。

`convert_capture.ts` 扫描目录，分别取各前缀**最新**文件：

- `EnterRoomRsp_*.json`（必需）：`masterroleid / roomid / roomtype / world.tiles`。
- `WorldEntsInfoNtf_*.json`（必需）：`dWorlddata`（base64 → zlib → UTF-8 JSON，`prefab → 实体[]`）。
- `ChangeWorld_*.json`（可选）：补全 `roomtype / roomid / masterroleid`。
- `TileNtf_*.json`（可选）：只记入 `source`。

`--help` 可查看参数；默认输出 `world_bundle.json`。







### 4.4 地下图与 `theme="cave"`（2026-12-21 15:00）
- **独立图幅**：地下不写入地表 #4。`room_id=live-underground-20261221` / `roomid=live-underground-20261221-2000` / `roomtype=World_Cave`（`room_kind="cave"`、`room_type_label="地底"`）自动新增/更新 **#5「地下洞穴 · 实机勘察」**；`MapRecord.theme="cave"`，`mapSummary` 也输出 `theme`。`captures/live_underground/` 与 `build/live_underground.json` 独立存放（地表仍是 `captures/live_current/`、`build/live_current.json`）。
- **渲染**：`RenderOptions.theme: "surface" | "cave"`；`renderTerrainBuffer(world, theme)` 在 cave 下用 `CAVE_LAND_FAMILIES`（冷蓝/青/紫灰/暗褐）+ `CAVE_VOID_RGB`（近黑空腔）+ 冷色 rim；`importMapInternal` 从 `input.theme==="cave"` 或 `input.source.theme==="cave"` 取主题并写入 record；`build_live_bundle.ts --theme cave` 同时把顶层 `theme` 写入 bundle，且地下 focus 由 `collector/underground_focus.ts` 生成：`toadstool`（`toadstool_cap` 且 `data.state=2` GROWING 的真 BOSS 点，1 点）与 `toadstool-empty`（其余空点 2 点；`glyph:"空"`、灰色、32px 资源样式，`toadstool` 为 46px BOSS 样式）；`lamassu`（`lamassu_spawner` 1 点，拉莫克斯）、`minotaur`（`minotaur_spawner` 1 点，远古犀牛）、`lamassu-wormhole`（成对 `wormhole` 取“另一端离拉莫克斯最近”的入口 1 点；世界 246.5/249；出口 542.5/-502.5 紧邻拉莫克斯不单标）、`archive`（`archive_portal` 入口 1 点）、`ornate-pedestal`（`archive_switch` 按 30 世界单位聚类，3 个相邻基座合并为 1 点）；`blue-mushroom` / `green-mushroom` / `red-mushroom`（`blue_mushroom` / `green_mushroom` / `red_mushroom` 各按 70 世界单位聚类后**只取最大的一片**：蓝 107 株、绿 64 株、红 102 株，各 1 点；用户确认每张地下图每种颜色有且仅有一片蘑菇林）；合计 8 点位 + 0 区域，不套地上规则。
- **地下 UI**：`overlay="overworld-focus"` 的 #5 默认 `mode=clean`；当前地下 focus 非空 → 右侧标题「地下重点」，10 行图例（蟾蜍（真）1、蟾蜍（空）2、拉莫克斯 1、远古犀牛 1、档案馆 1、华丽基座 1、拉莫克斯虫洞 1、蓝/绿/红蘑菇林各 1）、页内徽标 `地下 11 / 11`；蟾蜍（真）/拉莫克斯/远古犀牛/档案馆/华丽基座/拉莫克斯虫洞为 BOSS 规格（46px 大徽标 + 常驻标签），蟾蜍（空）与蘑菇林为资源规格（32px 徽标 + 常驻标签）点位、无区域椭圆；底部三条地下说明（含蘑菇林聚类规则）。若地下 focus 为空则退回「地下初览」占位（4 行说明、隐藏 0/0 徽标）。mode tabs/标注导出隐藏；`#map=5` 直接访问重定向到 clean。
- **查询路由**：`POST /api/live/capture?target=underground|surface`（前端按当前图幅 `current.map.theme==="cave"` 自动带 `underground`，否则 `surface`；缓存秒开优先当前实机图，其次 `sessionStorage` 上次实机图）。服务端透传 `--target <...>` 给 `live_capture.ts`：开头按 target 预选 rawDir/out/roomId（地下→`captures/live_underground` 等），扫描后按真实 prefab 判定（`cave_fern` + `mushtree_*` + `stalagmite` + `atrium_fence` ≥ 50 → 地下）再 `routeWorldTarget()` 强制按真实世界切换目标。**实测 `target=underground` 全量 35 s → 更新 #5（425×425、228 实体、theme cave），#4 保持 373 实体 / 23 重点 / version e4336f5cdeea**；地下 `underlying` 结果字段 `underground=true` 写入 job.result。
- **当前地下快照**：425×425 tiles / 2125×2125 px，原始 187 prefab / 10,842 实体；`captures/live_underground/`、`build/live_underground.json`、`docs/screenshots/live-underground.png`。地下 focus：`categories` = toadstool(1 处，真)、toadstool-empty(2 处，空)、lamassu(1 处)、minotaur(1 处)、archive(1 处)、ornate-pedestal(1 处)、lamassu-wormhole(1 处)、blue-mushroom(1 处，107 株)、green-mushroom(1 处，64 株)、red-mushroom(1 处，102 株)；`points` = 蟾蜍（真）×1（toadstool_cap @(-320,144)→像素 662.5/882.5，`glyph:"蟾"`、46px BOSS 样式）、蟾蜍（空）×2（同 prefab 但独立 `toadstool-empty` 组；@(-472,296)→472.5/692.5 标签 left、@(-396,328)→567.5/652.5 标签 right，`glyph:"空"`、灰色 32px）、archive_portal（`label_side:"left"`）、archive_switch 质心、蓝蘑菇林×1（514.07/944.74）、绿蘑菇林×1（1736.82/912.82，`label_side:"left"`）、红蘑菇林×1（1479.54/1016.84）；`lamassu` @(542,-487)→像素 1740/1671.25（`glyph:"拉"`）、`minotaur` @(596,-580)→像素 1807.5/1787.5（`glyph:"犀"`）、`lamassu-wormhole` 入口 @(246.5,249)→像素 1370.63/751.25（`glyph:"虫"`；wormhole id145→target146，出口 146 @(542.5,-502.5) 紧邻拉莫克斯）；`areas=[]`、`total_points=11`。蘑菇林按 70 世界单位聚类后每种颜色只取最大簇（蓝 107 / 绿 64 / 红 102 株），其余小簇与散生不标。






### 4.5 实机扫描兼容修复（2026-12-21 15:26）
- **现象**：地下点击“查询当前地图”报 `NO_WORLD_DATA`（“没有在游戏内存中找到实时世界实体”），但游戏确实在地下（PID 2054、离开洞穴按钮可见）。保留快照实测：60 个区域扫描得到 **0 world / 0 VRSN**。
- **根因**：当时游戏把 `dWorlddata` 以**未压缩** JSON 放在 `r_787ef4584000`（3 份，首键 `{"tentacle":[{"x":...`，187 prefab / 10,842 实体；15:00 成功时它还是 zlib 流，走 zlib 分支）；VRSN 以未压缩形态放在 `r_787f0096e000@0x51f7020` / `r_787f74b8a000@0x2059020`（425×425），后面紧跟 14–84 MB 其他内存。旧 `findRawWorldCandidates` 只匹配旧前缀 `{"":[{"type":"` / `{"":[{"`；旧 `makeTileCandidate` 对 trailing >2 MB 的 raw VRSN 直接返回 null → 两个候选都为 0。
- **修复** `collector/live_capture_core.ts`：`findRawWorldCandidates` 在旧前缀找不到时，按 `":[{"x":` 回溯顶层 `{` 做通用 raw world 定位（不依赖首个 prefab 名，仍用 `extractBalancedJson` + `parseJsonAsWorld` 校验）；`makeTileCandidate` 对 trailing >2 MB 的 raw VRSN 只截取 `8 + width*height*2` 字节并置 `trailingBytes=0`，不再丢弃。新增单测（未压缩 `{"tentacle":...}` world + 3 MB trailing raw VRSN）→ `32 passed`。
- **修复后实测**：`target=underground` 全量 32.2 s 成功更新 #5（228 实体、`tiles_unchanged=true`、version 不变），`#4` 未变；紧接着再查命中热区 **3.27 s**（`fast_path=true`、`regions_used=2`、`dumped 300 MB → 20.5 MB`），不再报错。最新 `capture.json` origins：world `r_787ef4584000.bin@0x881f020`（raw）、tiles `r_787f0096e000.bin@0x51f7020 raw`；`fast_path=true`、`tiles_unchanged=true`。

### 4.6 洞穴配色提亮（2026-12-21 15:31）
- **原因**：最初为区别于地表，cave 主题故意压暗（陆地家族 54–124、空腔 `(9,18,29)` 近黑），用户觉得“灰灰的、不如地上明亮”。
- **修改** `src/render.ts`：`CAVE_LAND_FAMILIES` → 明快多色（松绿 88/138/118、嫩绿 112/162/110、金褐 188/166/102、蓝绿 88/140/150、浅岩 142/148/156、沙色 202/182/138、青绿 120/162/136、珊瑚 178/124/124、薰衣草 162/140/186、紫褐 128/106/136），variant 明暗 `lift ×2.2`；`CAVE_VOID_RGB` 替换为 `CAVE_WATER_RGB`（201–207/230 从浅青 `(112,184,176)` 到深青 `(48,108,128)` 的层次）；`CAVE_RIM_RGB=(190,236,220)`、cave 海岸高光 `(16,22,18)`。
- **重绘**：重启服务加载新渲染器；重建 `build/live_underground.json`（**不合并 source.capture**，避免 `tiles_unchanged` 触发旧图复用）→ 全量导入 4.81 s；#5 图片 version `468756e9b6a7`，#4 仍 `e4336f5cdeea`。11 个标记 / 10 图例 / `地下 11 / 11` / 0 区域不变；无头 Edge 无错误、面板 824px 不溢出；`docs/screenshots/live-underground.png` 更新。tests 32 passed。


### 4.7 去掉底部坐标/缩放读数（2026-12-21 15:52）
- 按用户截图要求整条 `.map-status` 读数胶囊（`X · Y ｜ 100%`）移除，不是仅隐藏：`static/index.html` 删除 `.map-status` 及 `#coord-readout` / `#zoom-readout`；隐藏 compat 里的 `#world-readout` 一并删除；`static/redesign.css` 删除 `.map-status` / `.map-status__item` / `.map-status__sep` 规则和 ≤760px 覆盖；`web/app.ts` 删除 DOM refs（coordReadout/worldReadout/zoomReadout）、`setReadoutPlaceholder()`、`updateReadout()`、`hoverPoint` 变量、pointermove/pointerleave 读数监听和所有调用点。
- 保留：标记 tooltip 内的像素坐标/世界坐标（点击或悬停标记仍可查）、导出、右上角 4 个缩放/适配/全屏按钮；统计/图例/重点计数不变。
- 验证：1708×961 `#map=4&mode=clean`（23 markers / 7 行 / 重点 23/23）与 `#map=5&mode=clean`（11 markers / 10 行 / 地下 11/11）、600×900 移动端：`.map-status`、`#coord-readout`、`#world-readout`、`#zoom-readout` 均 0；缩放/复位、虫洞 tooltip 正常；无 Console 错误、无溢出；4 张截图（live-sandbox、live-mobile、live-underground、live-focus-zoom）已重拍。`npm run typecheck` / `build:web` 通过，`npm run test` 32 passed。

### 4.8 品牌改名与 Electron 桌面版（2026-12-21 16:18）
- **品牌**：全项目「荒野图志」→「**饥困荒野地图查询**」，英文小标 → `JIKUN MAP QUERY`；`<title>`、meta、品牌 aria-label、app.ts 的 docTitle/空态/错误态、server 日志、README/collector/scripts 注释均已更新；`package.json` 的 name=`jikun-map-query`、productName=`饥困荒野地图查询`。
- **桌面架构**：Electron 45.8.2（Node 24.24）+ electron-builder 26.18.0；`desktop/main.cjs` 调 `createAtlasServer({host:'127.0.0.1',port:0,dataDir,staticDir,liveCapture:{electronRuntime:true,workspaceDir}})`，BrowserWindow 1500×940 加载内嵌服务；`desktop-dist/server.mjs` 由 esbuild 从 `src/server.ts` 打成 ESM（sharp external）；`resources/` 放只读 static/data/collector/sample/icon；userData 放 exe 旁 `jikun-map-query-data/`（首次复制 data/；`PORTABLE_EXECUTABLE_DIR` 由启动器传入）。`scripts/launcher.cs` 编成 `饥困荒野地图查询.exe` 轻量启动器（90 KB），把 Electron 内核重命名为 `-core.exe` 并以 `--no-sandbox` 启动；因受限会话中 Electron 沙箱/中文路径/AppData 写权限会导致无旗标退出，所以用启动器固定参数与 userData。
- **采集兼容**：`AtlasServerOptions.liveCapture` 增 `electronRuntime`、`workspaceDir`；`startLiveCaptureJob` 以 `process.execPath` + env `ELECTRON_RUN_AS_NODE=1` 运行 resources 下 collector TS（Electron Node 24 原生 TS），rawDir/out 指到 userData/live；`safeConsole` try/catch + main 的 stdout/stderr error 监听修复 GUI 无终端时 `console.log` 的 EPIPE 异常弹窗。
- **产物**：`release/win-unpacked/`（`饥困荒野地图查询.exe` 启动器、`-core.exe`、resources、`使用说明.txt`）与 `release/饥困荒野地图查询-1.0.0-win-x64.zip`（约 260 MB）；`npm run desktop:pack` 一键重建（electron-builder `--win dir --x64` → `scripts/build_desktop_launcher.mjs`），`npm run desktop:dev` 开发。单文件 portable（`desktop:dist`）虽能构建，但 NSIS 自解压在受限会话中起不来，最终交付绿色文件夹+zip。
- **验证**：CUA 截 Electron 窗口（`docs/screenshots/desktop-app.png`）；启动器拉起后窗口标题 `地下洞穴 · 实机勘察 · 第 05 号图幅 — 饥困荒野地图查询`、内部回环端口 `/api/maps` 5 张、页面 title/brand 正确、种子数据成功、`launcher.log` 记 `started pid=... args=--no-sandbox`；桌面采集任务能正常拉起 collector 并回报进度（内存状态导致 NO_WORLD_DATA 时正常报错不崩溃）；`npm run typecheck`、`build:web`、`test` 32 passed；网页 1708×961 与 600×900 品牌布局无溢出。

### 4.9 启动器 NO_PROXY/no_proxy 崩溃修复（2026-12-21 16:20）
- **现象**：双击桌面 exe 弹「启动失败：已添加项。字典中的关键字:“NO_PROXY”所添加的关键字:“no_proxy”」。根因是环境同时含 NO_PROXY / no_proxy，.NET Framework 的 `ProcessStartInfo.EnvironmentVariables`（旧版直接赋值）或 `Environment.SetEnvironmentVariable` 生成大小写不敏感字典时抛重复键。
- **修复**：`scripts/launcher.cs` 不读写任何环境变量/Environment，改为 `UseShellExecute=true` + `Arguments="--no-sandbox --jh-user-data=\"<dir>\\jikun-map-query-data\""`；`desktop/main.cjs` 读取 `--jh-user-data=` 覆盖 userData（兼容 JH_USER_DATA 与 PORTABLE_EXECUTABLE_DIR）；`scripts/build_desktop_launcher.mjs` 用 `path.resolve` 生成反斜杠路径给 csc（否则 csc 把 `scripts/launcher.cs` 当开关，报找不到 launcher.cs）。
- **复现验证**：在 `no_proxy` 与 `NO_PROXY` 同时存在的 shell 中启动：`launcher.log` 记录 `started pid=27072 args=--no-sandbox --jh-user-data="...\\jikun-map-query-data"`；窗口标题 `地下洞穴 · 实机勘察 · 第 05 号图幅 — 饥困荒野地图查询`，内部端口 `/api/maps` 返回 5 张，`jikun-map-query-data/data` 种子成功。重建 `release/win-unpacked` 与 zip（`饥困荒野地图查询-1.0.0-win-x64.zip`，约 260 MB，16:18 更新）；旧版请以新 zip 覆盖解压。

### 4.10 轻量原生桌面版（WebView2 + Node，弃用 Electron；2026-12-21 16:32）
- 用户反馈 Electron 包 260 MB 太大、要求不要 Electron。桌面端改为 **C# WinForms 窗口 + 系统 WebView2（Edge 内核） + 官方 node.exe 运行时**；Electron 脚本/依赖/产物已移除。
- **壳** `scripts/native_shell.cs`：单实例 Mutex；`node.exe app\server.mjs <baseDir> <portFile> --no-auto-main`（CreateNoWindow，stdout/stderr → `server.log`）；轮询 `server.port` → WebView2 `Source=http://127.0.0.1:<port>/`；`DocumentTitleChanged` 同步标题；`NewWindowRequested` 交系统浏览器；关闭时 Kill node + 删 port。WebView2 程序集来自 NuGet 1.0.2903.40（`desktop/build/wv2/`：Core/WinForms/WebView2Loader x64，随包 3 个 DLL）。依赖系统 WebView2 Runtime（Win11 自带；Win10 需装 Evergreen）。
- **后端** `desktop/server_entry.mjs` 由 esbuild 打成 `native/app/server.mjs`；`createAtlasServer` 用 `rootDir=baseDir`、`port:0`、`workspaceDir=baseDir`、liveCapture 默认 ADB；写端口到 `server.port`。`src/server.ts` 自动 main 条件增加 `!process.argv.includes("--no-auto-main")`（否则打包入口会以默认 8765 再起一份，和网页服务冲突 EADDRINUSE）。
- **产物**：`native/`（约 159 MB：`饥困荒野地图查询.exe` 98 KB 壳、`node.exe` 92.5 MB、`sharp/@img` 20 MB、`data` 27 MB、`static/collector/sample/app`、WebView2 DLL、`使用说明.txt`）与 `release/饥困荒野地图查询-1.0.0-light-win-x64.zip`（**72,976,251 B ≈ 73 MB**，解压后约 159 MB；Electron 版为 260 MB）。`npm run desktop:light` 一键构建（`scripts/build_light_native.mjs`）；`electron`/`electron-builder` 已从 package.json、node_modules 与 release 移除。
- **验证**：启动 `native\饥困荒野地图查询.exe`：窗口标题 `地下洞穴 · 实机勘察 · 第 05 号图幅 — 饥困荒野地图查询`、`server.port=59951`、`/api/maps` 5 张、`data/` 与 `webview-data/` 生成、`server.log` 出现 `[native] listening http://127.0.0.1:59951`；本机同时存在 NO_PROXY/no_proxy 正常；`npm run typecheck`、`npm run test` 32 passed。无 Electron 进程，仅系统 WebView2 子进程。

### 4.11 去掉左上角徽标 + 右侧可搜索实体索引/点击定位（2026-12-21 16:40）
- **去徽标**：删除 `.stage-badge` DOM、CSS（含移动端覆盖）、app.ts 的 stageBadge refs、`updateLayerBadge()`、`stageBadgeLabel` 及全部调用；`updateModeUi` 不再维护徽标。`layerShown` 仍在 `window.__JH_ATLAS__.getState()` 用于调试。
- **侧栏**：`renderFocusPanel` 改为「搜索框 + 摘要 + 类型行（button.focus-row）+ 点位子行（button.focus-point）+ 空态 + 原说明」；搜索 `focusQuery` 在 `input` 时调用 `applyFocusFilter()` 隐藏不匹配的 `.focus-cat`/`.focus-point`（类型匹配则展示其全部点位；仅点位匹配则只留匹配点位）；`focusCycle` 让类型行重复点击轮换点位；`focusQuery`/`focusCycle` 在 `resetStageForState` 与切换图幅（`dataset.mapId` 变化）时重置；`focusSignature` 纳入 points。
- **定位**：`locateFocusPoint(point, cat, idx)` → `flyToPixel(px,py)`（OSD 缩放到 ≥2.35× home 并 panTo）→ `setActiveFocus`（`.focus-cat.is-active`、`.focus-point.is-active` + aria-current）→ 窄屏 `setInspectorOpen(false)` → 760ms 后按 `markerByKey` 找到对应 MarkerEntry（`markerEntryForFocusPoint` 按 category+prefab+px/py 匹配），pin 并显示 tooltip（已有 pin 则 showTooltipFor；否则 clearPinnedAndHover 后 btn.click()）。
- **key 修复**：marker key 由 `prefab#idx` → `groupKey:prefab#idx`，避免不同 focus 分类共享同一 prefab（toadstool_cap 真/空）时 `markerByKey` 覆盖。
- **验证**：无头 Edge 1708×961 地下/地表 + 600×900 移动端：badge=0；10 类/11 点位、7 类/23 点位；搜索「蘑菇」3/3、「lamassu」2/2、无结果空态、清除恢复；点类型行 pin `蟾蜍（空）:toadstool_cap#0`、点位行 pin `#1`，地表点龙蝇首点 pin 蜂后巢穴；移动端点拉莫克斯自动收起侧栏并 pin；无 Console 错误/无溢出；`live-underground/live-sandbox/live-mobile/live-focus-zoom/desktop-app` 重拍；`npm run desktop:light` 重建 native 包（70 MB zip），启动验证窗口/5 图/app.js 含 focus-search 且无 stageBadge；typecheck/build:web/test 32 passed。

### 4.12 清理演示图：图幅库只保留实机 #4 / #5（2026-12-21 16:55）
- 用户确认演示图无用。`DELETE /api/maps/1`（晨露庭院）、`/2`（回声地底）、`/3`（翠屿沙盒）删除记录与图片/图层目录；`data/maps.json`、`data/images/`、`data/layers/` 现在只有 **4、5**；`/api/maps`、`/api/meta` → maps=2、rooms=2，地底筛选只剩 #5。
- 仓库中的 `sample/` 与 `build/sandbox_411444463.json` 仍保留（单测 `离线夹具`/`sample` 等断言依赖，`npm test` 32 passed）；但 `scripts/build_light_native.mjs` 不再把 `sample/` 复制进桌面包（`rmSync(native/sample)`），避免用户清空图库后重启又自动播种演示图。
- 重建轻量包：`native/data/images` 仅 4、5；`native/data/layers` 仅 4.json、5.json；启动实测窗口 `地下洞穴 · 实机勘察 · 第 05 号图幅 — 饥困荒野地图查询`、内部 API 返回 2 张图；新 zip `release/饥困荒野地图查询-1.0.0-light-win-x64.zip` = **63,082,708 B**（约 60.2 MB，原 72,978,291 B）。

### 4.13 P0 可靠性：连接体检、错误指南、快照新鲜度与历史回滚（2026-12-21 17:05–17:12）
- **连接设置与体检**：`data/settings.json`（`{live:{adbPath,adbDevice}}`）启动读取并覆盖 `liveConfig`；未保存时若当前 adb 路径不存在会按候选（`ADB_PATH`、D:\leidian\LDPlayer14/9、C:\LDPlayer、Program Files、LOCALAPPDATA、Nox）自动发现。`GET /api/live/settings` 返回 `{config,candidates,saved}`；`PUT /api/live/settings` 校验非空并原子写盘；`POST /api/live/preflight`（JSON body `{adbPath?, device?}`）返回 `{ok,checked_at,config,candidates,steps:[{id,label,status:ok|warn|fail,detail,hint}]}`，步骤 `adb-path → adb-run → adb-device → adb-state → game-pid → root → recent-capture`（只读 adb 命令，8–10s 超时；`recent-capture` 读 `captures/live_*`）。`LiveCaptureJobSnapshot.error` 增加 `code/hint`；`liveErrorHints` 覆盖 NO_GAME/NO_ROOT/NO_DEVICE/ADB_NOT_FOUND/NO_WORLD_DATA/NO_TILES/DUMP_FAILED/NO_MEMORY_REGIONS/TIMEOUT/IMPORT_FAILED。
- **前端**：新增 `#connection-btn`、`#connection-dialog`（modal）、`apiLiveSettings/apiLivePreflight/apiSaveLiveSettings`、`openConnectionDialog/runConnCheck/renderConnResult/saveConnectionSettings`；`showLiveError(message,details,hints,code)` 显示错误码/指南/「连接设置与体检」「复制诊断信息」；`failLiveCapture(error,hints,code)` 透传 job.error。错误提示仍用 toast + `#live-alert`。
- **快照历史**：`data/history/<mapId>/<snapshotId>/{meta.json,layer.json,images/}`；`archiveMapSnapshot(record, reason)` 在 import 更新既有图幅前（`before-update`）与 rollback 前（`before-rollback`）调用，每图最多保留 5 份；`GET /api/maps/:id/history` 返回 `{map_id,current,snapshots:[{snapshot_id,archived_at,reason,updated_at,version,entity_count,focus_points,focus_categories,name,has_images}]}`；`POST /api/maps/:id/rollback {snapshot_id}` 校验 `/^[A-Za-z0-9_-]+$/`，原子替换 images 目录、写回 layer、恢复 record（保留 id/created_at、恢复旧 updated_at/version），删除已恢复快照并保留 before-rollback 备份；非法 400、不存在 404、缺文件 409。deleteMapInternal 同步删 history。
- **前端**：`focus-freshness`（`formatLocalDateTime`/`snapshotAge`；>45 分钟 is-stale；数据源 `map.updated_at`）；`renderFocusPanel` 末尾 `<details class="focus-history">` + `loadFocusHistory`（`apiMapHistory`）→ `.history-row` + 恢复按钮 → `restoreMapSnapshot`（confirm 后 `apiMapRollback`，toast，500ms reload）；`renderFocusPanel` mapKey 改为 `id:updated_at` 使刷新后重建并刷新历史。地图更新/回滚前旧状态自动留档；测试数据清理后 web/native 均只保留 #4/#5，无测试历史。
- **验证**：`src/test.ts` 增 2 测试（回滚还原 updated_at/图层/图片 + 非法快照；settings 持久化 + preflight 缺 adb 失败提示）→ 34 passed；无头 Edge：connection dialog 7 项全绿、坏路径失败提示、自动检测恢复；NO_DEVICE 错误指南与诊断按钮；导入→历史→UI 恢复→重载；zip 63,093,591 B（SHA256 37129299304576A90BFED48949DA16498EBA34A3D4926C1C035F4743C4826D30），native 启动 preflight ok=true（recent-capture warn）、history 0、maps=2。

### 4.14 单文件版 exe（2026-12-22）
- scripts/single_file_stub.cs：WinForms 启动器，内嵌 payload.zip；解压到 %LOCALAPPDATA%\\JikunMapQuery\\app（写被拒则回退 exe 目录 JikunMapQuery-data / 用户目录 / TEMP）；.bundle-version = 2026.12.22-1；升级保留旧 data、captures、uild；SplashForm 进度窗；Mutex 防并发解压。
- scripts/build_single_exe.mjs / 
pm run desktop:single：可选先跑 light 构建，再 csc /resource:release/…light-win-x64.zip,payload.zip 编译 
elease/饥困荒野地图查询-1.0.0-单文件版.exe（63,190,528 B，SHA256 45E1251024816B9950278A8348CBE1D7AA2E8497324C3E8F446A7B8618563514）。
- 实测：直接 CreateProcess 启动（绕过 SmartScreen 提示）→ 7.5s 解压 → window title 出现、内部端口 maps=2、app.js 含 focus-search/connection-dialog 且无 stageBadge；测试解压目录已清理。

### 4.15 地面图出生门标注（2026-12-22）
- 出生门 prefab：原始 world 为 multiplayer_portal，bundle 别名 initial_portal。focus 点为 px 1139.21/py 1420.48、wx 179.37/wz -404.38；category/label 键均为 spawn-portal；name=出生门；color=#2f8f7a；show_label=true；类别排第一、右侧 8 类/24 点。
- 生成：collector/live_focus.ts buildFocusOverlay 第 0 步；types.ts FocusCategory/FocusPoint 联合类型；web/app.ts FocusPointN/pointGroups/validCategories；服务端 readLayer → ensureSpawnPortalFocus 旧图层迁移（不写盘，历史快照回滚仍可见）；data/layers/4.json、build/live_current.json 已补。
- 产物：单文件 exe 63,191,552 B，SHA256 CCBDB6C984FA01FB86B6414FECFB2D2D4DC3763E9D2D7C39848205D9EF23F3CD（stub BundleVersion 2026.12.22-2，内层 CreateProcess 启动）；light zip 63,094,733 B，SHA256 0F9CD23D8F3743E7B293432F7B096DCFD8B90D9EABA5244A250DEC1C3ABAF331。
- 验证：live_focus 单测（multiplayer_portal → initial_portal，像素 262.5/275，总 17 点）；API 旧图层迁移 7/23→8/24；无头 Edge 24 markers/8 类/24 点，搜索与点击定位 tooltip 正常；单文件全新解压运行后 API 8/24、首行出生门。

### 4.16 地面图沙漠绿洲标注（2026-12-22）
- 原始 prefab oasislake x1 @ world(-223.94,-303.94) → px 635.08/py 1294.93；category=oasis；label/name=沙漠绿洲；glyph=泉；color=#2e8ca3；label_side=left；show_label=true；类别排出生门之后。
- collector/live_focus.ts 生成；src/types.ts/web/app.ts 类型与分组白名单；glyph-only 标记/ tooltip 不再请求实体图标；data/layers/4.json、build/live_current.json 已更新为 9 类/25 点。
- 单测 18 点断言（多 oasislake）→ 34 passed；无头 Edge 25 markers/9 类/25 点、搜索/点击/tooltip 正常、无 404；单文件 exe 63,192,064 B SHA256 49587743FCD6DC709682748F5CB83A7C98A13B11C547BA93CDE3B41DCF029D9B（stub 2026.12.22-3）；zip 63,095,377 B SHA256 5A6631904D77884DB271D79011B2F8F94CC4C923D227795D192845C44A2263CD。

### 4.17 困难地图查询修复 + 接地触手变异（2026-12-22）
- 困难地图 world dWorlddata 完整副本位于 32KB–4MB 小 rw-p 匿名区（大区仅残片）；discoverSmallWorldRegions 设备端扫描筛选后加入导出；indRawWorldCandidates 支持实体首字段 x/z/id/type/data/build。当前 #4：秋日沙盒·实机采集 364×364→1820×1820、选中 356 实体、10 类/33 点、version 079cb7148dc2；历史 2 份。
- SPECIAL_MUTANT_PREFABS.tentacle_sp_sandbox = {name:'接地触手', color:'#875e90', glyph:'接', basePrefab:'tentacle'}；detectMutants 输出 reason 独立变异关系；7 个 mutant 点 show_label=false、glyph 接；右侧「变异生物」行 detail 接地触手 ×7；前端 mutant 纯文字徽标；测试 35 passed。
- 产物：单文件 exe 63,096,320 B SHA256 6C650A5ADA8AEEE7D4CEA2AD95E8CDD56E1F5ACF98CF54340CD62386A8E49F33；zip 62,999,736 B SHA256 F2471AA5C2124867B79D4B747932A415B5D56F7AF13311CD880827C9C5125347。

### 4.18 精英/变异生物通用体系（2026-12-22）
- SPECIAL_MUTANT_PREFABS：tentacle_sp_sandbox→接地触手、beefalo_hard→精英牛、lightninggoat_sp→精英闪电羊、bishop_sp_sandbox→精英发条主教、knight_sp_sandbox→精英发条骑士、damagedrook_hard→损坏的发条战车；均带 basePrefab、glyph。
- ELITE_PREFAB_RE = /(?:_sp(?:_|$)|_hard(?:_|$)|_elite(?:_|$)|_mutant(?:_|$))/i 兜底；名称用目录/基础名+（精英）或 prettify；ruitdragon 仍排除。
- 当前 #4：10 类 / 38 点 / 12 变异（6 类）；前端 mutant 纯文字徽标；测试 35 passed；单文件 exe 63,097,344 B SHA256 93C6DB34BF16BE07054EABB99331EA6C6919A28FB52CE09EC16B544549EC0E6B；zip 63,000,735 B SHA256 81D3C558DE43180A442A6CCA38A970642A0C575FDFAA2743D8D7BE9EB312FF59。

### 4.19 全部生物查询/筛选 + 牛 build 变种命名（2026-12-22）
- EntityLayer.creatures?: CreatureIndex；uildCreatureIndex() 分组 boss/elite/normal，34 类/847 点；beefalo build → 哞哞雪糕/图腾牛/铠甲牛；beefalo_hard→稀有牛（note 待 build 确认）。
- 前端 #creature-btn + #creature-dialog：搜索、chips、行点击 → queryCreature 临时 生物查询:#661 markers（28px）与 pin tooltip、重复点轮流、清除；重点层统计不变。
- 测试 36 passed；单文件 exe 63,739,904 B SHA256 16D6F9E4A1D2478525F6368A81680D0A62F8F75CC92E2C48B8E1CC8D46AE99E0；zip 63,643,304 B SHA256 01E3AE62A465BA58787EB80C471D1DB2E2B65D92B2BCD181622BFA8955A730E1。

### 4.20 地下查询自动路由修复（2026-12-22）
- 禁用热区快刷新（同一 PID 下地表/地下切换会命中旧维度区域）：FAST_HINTS_ENABLED=false，统一全量扫描后按 prefab 判地下并 routeWorldTarget 至 #5；地下 bundle 不覆盖 #4。
- 前端成功提示/播报按 
esult.underground 显示地下重点。实测 target=surface 在洞穴内 -> map_id=5/underground=true/fast=false/2250×2250/6 类 8 点；#4 保持 38 点。
- 产物：单文件 exe 63,666,688 B SHA256 2D56A4091A1ADC973F320EF78376F8E1746254B0292C7E482C0FFA18423CFD52；zip 63,569,886 B SHA256 A4F10875B427AD4537ED37B4C4B435EA9EBE74BE2AD94BD7F402F8D7459FD7A1。
