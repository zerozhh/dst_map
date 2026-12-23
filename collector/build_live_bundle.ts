/**
 * collector/build_live_bundle.ts — 把从实机进程内存提取的「原始 tiles + dWorlddata」
 * 组装成网站可直接导入的 jh-world-v1 世界数据。
 *
 * 背景：本机雷电 14 的 ARM 转译环境里，Frida 无法 hook 访客 arm64 的 libxlua，
 * 但 root 可只读导出 /proc/<pid>/mem。本工具只做离线转换，不接触游戏进程。
 *
 * 用法：
 *   node --disable-warning=ExperimentalWarning collector/build_live_bundle.ts \
 *     --tiles <解压后的 VRSN tiles 或 zlib 压缩流> \
 *     --ents <解码后的 dWorlddata JSON> \
 *     --catalog <本世界的显示目录 prefab → [中文名,分组,颜色]> \
 *     --out <输出 world_bundle.json> \
 *     [--room-id live-sandbox-20261220] [--roomtype World_Personal] \
 *     [--world-name "冬日沙盒 · 实机采集"] [--captured-at ISO] \
 *     [--alias multiplayer_portal=initial_portal]
 *
 * 说明：
 * - `--catalog` 是该世界专属的显示目录（世界数据里的 `catalog` 字段）；它替代演示 CATALOG，
 *   因此不会破坏离线演示/测试的 49 项验收数字。未列入 catalog 的真实 prefab 会被计数但不显示。
 * - 实体只保留 x/z/id/build/exist；去掉庞大的 data、死亡信息等私有/无关内容；
 *   `exist === false` 或 `exist === 0` 的实体会被过滤。
 * - 原始文件仍保留在 captures/live_20261220/ 供复核；不要公开含玩家信息的原始 dWorlddata。
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { inflateSync } from "node:zlib";
import { buildCreatureIndex, buildFocusOverlay } from "./live_focus.ts";
import { buildUndergroundFocus } from "./underground_focus.ts";

interface Options {
  tiles: string;
  ents: string;
  catalog: string;
  out: string;
  roomId: string;
  roomid: string;
  roomtype: string;
  worldName: string;
  capturedAt: string;
  aliases: Record<string, string>;
  theme: "surface" | "cave";
}

function usage(): string {
  return [
    "用法: build_live_bundle.ts --tiles <file> --ents <file> --catalog <file> --out <file> [选项]",
    "",
    "  --room-id <id>         网站房间号（默认 live-sandbox-20261220）",
    "  --roomid <id>          游戏实例 ID（默认 live-sandbox-20261220-2000）",
    "  --roomtype <type>      World_Personal | World_Home | World_Cave（默认 World_Personal）",
    '  --world-name <name>    世界名称（默认「冬日沙盒 · 实机采集」）',
    "  --captured-at <iso>    快照时间（默认当前时间）",
    "  --theme surface|cave   渲染主题（默认 surface；地下洞穴用 cave）",
    "  --alias from=to        额外 prefab 重命名（可重复；已有默认 multiplayer_portal=initial_portal）",
  ].join("\n");
}

function parseArgs(argv: string[]): Options {
  const opts: Options = {
    tiles: "",
    ents: "",
    catalog: "",
    out: "",
    roomId: "live-sandbox-20261220",
    roomid: "live-sandbox-20261220-2000",
    roomtype: "World_Personal",
    worldName: "冬日沙盒 · 实机采集",
    capturedAt: new Date().toISOString(),
    aliases: { multiplayer_portal: "initial_portal" },
    theme: "surface",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      console.log(usage());
      process.exit(0);
    }
    const next = (): string => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} 需要一个值`);
      return value;
    };
    switch (arg) {
      case "--tiles": opts.tiles = next(); break;
      case "--ents": opts.ents = next(); break;
      case "--catalog": opts.catalog = next(); break;
      case "--out": case "-o": opts.out = next(); break;
      case "--room-id": opts.roomId = next(); break;
      case "--roomid": opts.roomid = next(); break;
      case "--roomtype": opts.roomtype = next(); break;
      case "--world-name": opts.worldName = next(); break;
      case "--captured-at": opts.capturedAt = next(); break;
      case "--theme": {
        const value = next();
        if (value !== "surface" && value !== "cave") throw new Error(`--theme 只能是 surface 或 cave，收到：${value}`);
        opts.theme = value;
        break;
      }
      case "--alias": {
        const pair = next();
        const idx = pair.indexOf("=");
        if (idx <= 0) throw new Error(`--alias 需要 from=to，收到：${pair}`);
        opts.aliases[pair.slice(0, idx)] = pair.slice(idx + 1);
        break;
      }
      default:
        throw new Error(`未知参数：${arg}`);
    }
  }
  for (const key of ["tiles", "ents", "catalog", "out"] as const) {
    if (!opts[key]) throw new Error(`缺少必填参数 --${key === "ents" ? "ents" : key === "out" ? "out" : key}`);
  }
  return opts;
}

function normalizeCatalog(raw: unknown): Record<string, [string, string, string]> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("catalog 必须是对象");
  const out: Record<string, [string, string, string]> = {};
  for (const [prefab, rawTuple] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(rawTuple) || rawTuple.length < 3) throw new Error(`catalog["${prefab}"] 必须是三元组`);
    const [name, group, color] = rawTuple as [unknown, unknown, unknown];
    if (typeof name !== "string" || !name.trim() || typeof group !== "string" || !/^#[0-9a-fA-F]{6}$/.test(String(color))) {
      throw new Error(`catalog["${prefab}"] 格式无效`);
    }
    out[prefab] = [name.trim(), group, String(color).toLowerCase()];
  }
  return out;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));

  // ── Tiles：支持解压后的 VRSN 原始字节，或仍为 zlib 压缩流 ────────────────
  let tiles = await readFile(opts.tiles);
  if (tiles.subarray(0, 4).toString("latin1") !== "VRSN") {
    tiles = inflateSync(tiles);
  }
  if (tiles.length < 8 || tiles.subarray(0, 4).toString("latin1") !== "VRSN") {
    throw new Error("tiles 文件既不是 VRSN 原始数据，也不是可解压为 VRSN 的 zlib 流");
  }
  const width = tiles.readUInt16LE(4);
  const height = tiles.readUInt16LE(6);
  if (width < 2 || height < 2 || width > 1024 || height > 1024) throw new Error(`tiles 尺寸异常：${width}×${height}`);
  if (tiles.length < 8 + width * height * 2) throw new Error(`tiles 数据不足：${tiles.length} < ${8 + width * height * 2}`);
  const rows: number[][] = [];
  for (let r = height - 1; r >= 0; r -= 1) {
    const row: number[] = new Array<number>(width);
    for (let c = 0; c < width; c += 1) row[c] = tiles[8 + (r * width + c) * 2]!;
    rows.push(row);
  }

  // ── Catalog & entities ───────────────────────────────────────────────────
  const catalog = normalizeCatalog(JSON.parse((await readFile(opts.catalog, "utf8")).replace(/^\uFEFF/, "")) as unknown);
  const catalogSet = new Set(Object.keys(catalog));
  const rawWorld = JSON.parse((await readFile(opts.ents, "utf8")).replace(/^\uFEFF/, "")) as Record<string, unknown>;
  if (typeof rawWorld !== "object" || rawWorld === null || Array.isArray(rawWorld)) throw new Error("dWorlddata 必须是 prefab → 实体数组 的对象");

  const selected: Array<Record<string, unknown>> = [];
  const selectedCounts: Record<string, number> = {};
  let rawEntityCount = 0;
  let rawPrefabCount = 0;
  let droppedExistFalse = 0;
  let droppedInvalid = 0;
  let droppedUnselected = 0;
  let remapped = 0;
  for (const [prefab, value] of Object.entries(rawWorld)) {
    if (!Array.isArray(value)) continue;
    rawPrefabCount += 1;
    rawEntityCount += value.length;
    const target = opts.aliases[prefab] ?? prefab;
    if (!catalogSet.has(target)) {
      droppedUnselected += value.length;
      continue;
    }
    if (target !== prefab) remapped += value.length;
    for (const rawEntity of value) {
      if (typeof rawEntity !== "object" || rawEntity === null) { droppedInvalid += 1; continue; }
      const entity = rawEntity as Record<string, unknown>;
      if (entity.exist === false || entity.exist === 0) { droppedExistFalse += 1; continue; }
      if (typeof entity.x !== "number" || !Number.isFinite(entity.x) || typeof entity.z !== "number" || !Number.isFinite(entity.z)) {
        droppedInvalid += 1;
        continue;
      }
      const keep: Record<string, unknown> = { prefab: target, x: entity.x, z: entity.z };
      if (typeof entity.id === "string" || typeof entity.id === "number") keep.id = entity.id;
      if (typeof entity.build === "string" && entity.build.length > 0) keep.build = entity.build;
      if (entity.exist !== undefined) keep.exist = true;
      selected.push(keep);
      selectedCounts[target] = (selectedCounts[target] ?? 0) + 1;
    }
  }
  if (selected.length === 0) throw new Error("没有任何实体匹配 catalog；请检查 prefab 名或 catalog");

  // 地上重点层：BOSS、猪王、月岛、企鹅岛 + 自动识别的变异生物。
  // 该层只依赖原始世界表与已选目录，不影响现有 catalog/entities 的完整输出。
  // 地下洞穴用独立的地下重点（蟾蜍 / 档案馆 / 华丽基座），不套用地上 BOSS/资源规则。
  const focus =
    opts.theme === "cave"
      ? buildUndergroundFocus({ rawWorld, tileWidth: width, tileHeight: height, tileSize: 4, pixelPerTile: 5 })
      : buildFocusOverlay({
          rawWorld,
          catalog,
          tileWidth: width,
          tileHeight: height,
          tileSize: 4,
          pixelPerTile: 5,
        });
  const creatures = opts.theme === "cave" ? undefined : buildCreatureIndex({
    rawWorld,
    catalog,
    tileWidth: width,
    tileHeight: height,
    tileSize: 4,
    pixelPerTile: 5,
  });

  const bundle = {
    schema: "jh-world-v1",
    room_id: opts.roomId,
    masterroleid: opts.roomId,
    roomid: opts.roomid,
    roomtype: opts.roomtype,
    world_name: opts.worldName,
    captured_at: opts.capturedAt,
    theme: opts.theme,
    world: { width, height, tile_size: 4, pixel_per_tile: 5, rows },
    entities: selected,
    catalog,
    focus,
    ...(creatures ? { creatures } : {}),
    source: {
      kind: "live-memory-extraction",
      tile_palette: "dst-ground",
      method: "root read of /proc/<pid>/mem selected writable regions + offline zlib/JSON extraction (no Frida hook of arm64 libxlua)",
      extracted_at: new Date().toISOString(),
      captured_at: opts.capturedAt,
      tile_header: { magic: "VRSN", width, height, raw_bytes: tiles.length, trailing_bytes: tiles.length - 8 - width * height * 2 },
      raw_prefab_count: rawPrefabCount,
      raw_entity_count: rawEntityCount,
      selected_prefab_count: Object.keys(selectedCounts).length,
      selected_entity_count: selected.length,
      selected_counts: selectedCounts,
      dropped: { unselected_entities: droppedUnselected, exist_false: droppedExistFalse, invalid: droppedInvalid },
      remapped_prefabs: opts.aliases,
      remapped_entities: remapped,
      catalog_note: "本世界专属显示目录（catalog 覆盖演示 CATALOG）；未列入 catalog 的原始 prefab 仍保留于原始 dWorlddata 文件，可另行扩充目录后重建。",
      note: "由实机进程内存只读提取的当前账号世界；原始 dWorlddata 含玩家名字/角色 ID 等私有信息，请勿公开。",
    },
  };
  await mkdir(path.dirname(path.resolve(opts.out)), { recursive: true });
  await writeFile(opts.out, `${JSON.stringify(bundle)}\n`, "utf8");
  console.log(
    JSON.stringify(
      {
        out: path.resolve(opts.out),
        room_id: opts.roomId,
        roomtype: opts.roomtype,
        tiles: `${width}×${height} → ${width * 5}×${height * 5}px`,
        raw: { prefabs: rawPrefabCount, entities: rawEntityCount },
        selected: { prefabs: Object.keys(selectedCounts).length, entities: selected.length },
        dropped: bundle.source.dropped,
        remapped_entities: remapped,
        catalog_items: catalogSet.size,
      },
      null,
      2,
    ),
  );
}

main().catch((error: unknown) => {
  console.error("[live-bundle] 失败：", error instanceof Error ? error.message : error);
  process.exit(1);
});
