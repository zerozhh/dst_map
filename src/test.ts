import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync, inflateSync } from "node:zlib";
import sharp from "sharp";
import {
  ALWAYS_ENTRIES,
  CATALOG,
  CATALOG_ENTRIES,
  GROUP_COLORS,
  WorldValidationError,
  collectTargets,
  computeStats,
  createEntityLayer,
  ensureEntityIcon,
  normalizeWorldInput,
  renderWorld,
  resolveCatalogEntry,
  worldToPixel,
} from "./render.ts";
import { createAtlasServer } from "./server.ts";
import {
  buildLiveCatalog,
  chooseBestTiles,
  chooseBestWorld,
  deriveLiveWorldName,
  isPlausibleTileGrid,
  parseLiveOrigin,
  planHintWindow,
  parseProcMaps,
  scanMemoryBuffer,
  selectDumpRegions,
  tileWorldAlignment,
  type LiveCatalogTuple,
} from "../collector/live_capture_core.ts";
import { buildCreatureIndex, buildFocusOverlay } from "../collector/live_focus.ts";
import { buildUndergroundFocus } from "../collector/underground_focus.ts";
import {
  GROUPS,
  SCHEMA_VERSION,
  type LayerItem,
  type NormalizedWorld,
  type WorldInput,
  type WorldStats,
} from "./types.ts";
import {
  LAND_TILES,
  LIVE_TILE_DEFS,
  TILEDEFS_TEXT,
  WATER_TILE_DEFS,
  getLiveTileColor,
  getLiveTileDefinition,
  getTileColor,
  isKnownLiveTile,
  isLiveWaterTile,
  landTileId,
} from "./tiles.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const UNIT_ONLY = process.argv.includes("--unit");
const TMP_ROOT = await mkdtemp(path.join(os.tmpdir(), "jh-atlas-test-"));

let passed = 0;
let failed = 0;
const failures: Array<{ name: string; error: unknown }> = [];

async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  \u2713 ${name}`);
  } catch (error) {
    failed += 1;
    failures.push({ name, error });
    console.error(`  \u2717 ${name}`);
    console.error(`    ${error instanceof Error ? error.message.split("\n").join("\n    ") : String(error)}`);
  }
}

function section(title: string): void {
  console.log(`\n${title}`);
}

function makeSmallWorld(overrides: Partial<WorldInput> = {}): WorldInput {
  const width = 20;
  const height = 20;
  const rows = Array.from({ length: height }, (_, r) =>
    Array.from({ length: width }, (_, c) => {
      const distance = Math.hypot(c - 10, r - 10);
      if (distance > 8.4) return 201 + (Math.floor(distance) % 4);
      const family = (Math.floor(c / 5) + Math.floor(r / 5)) % 10;
      return landTileId(family, (c * 3 + r * 5) % 15);
    }),
  );
  const entities = CATALOG_ENTRIES.map((entry, index) => ({
    prefab: entry.prefab,
    x: -31.5 + (index % 7) * 10.2,
    z: 30.5 - Math.floor(index / 7) * 9.3,
    id: `fixture-${index}`,
    exist: true,
  }));
  return {
    schema: SCHEMA_VERSION,
    room_id: "test-room-1",
    masterroleid: "test-room-1",
    roomid: "test-room-100001",
    roomtype: "World_Personal",
    world_name: "测试岛",
    captured_at: "2026-12-20T02:00:00.000Z",
    world: { width, height, tile_size: 4, pixel_per_tile: 5, rows },
    entities,
    ...overrides,
  };
}

function pngSize(buffer: Buffer, expected: { width: number; height: number }): void {
  assert.equal(buffer.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "应输出 PNG 签名");
  assert.equal(buffer.readUInt32BE(16), expected.width, "PNG 宽度");
  assert.equal(buffer.readUInt32BE(20), expected.height, "PNG 高度");
}

function jsonRequest(baseUrl: string, pathname: string, init?: RequestInit): Promise<Response> {
  return fetch(`${baseUrl}${pathname}`, init);
}

async function jsonBody(response: Response): Promise<any> {
  const text = await response.text();
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`响应不是 JSON（HTTP ${response.status}）：${text.slice(0, 300)}`);
  }
}

function postJson(baseUrl: string, pathname: string, body: unknown): Promise<Response> {
  return fetch(`${baseUrl}${pathname}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function expectItems(stats: WorldStats, layer: ReturnType<typeof createEntityLayer>): void {
  assert.equal(layer.groups.length, 6);
  assert.equal(layer.group_item_count, 49);
  assert.equal(layer.always_count, 7);
  assert.equal(layer.always.length, 7);
  const allItems = layer.groups.flatMap((group) => group.items);
  assert.equal(allItems.length, 49);
  assert.equal(new Set(allItems.map((item) => item.prefab)).size, 49);
  for (const group of layer.groups) {
    assert.equal(group.items.length, group.item_count);
    assert.equal(group.items.reduce((sum, item) => sum + item.count, 0), group.entity_count);
    assert.ok(GROUPS.includes(group.key));
    assert.ok(group.items.every((item) => item.group === group.key));
  }
  for (const item of allItems) {
    assert.equal(item.points.length, item.count);
    assert.equal(item.always, item.group === "固定标记");
    assert.match(item.color, /^#[0-9a-f]{6}$/i);
    assert.ok(item.name.length > 0);
    for (const point of item.points) {
      assert.equal(point.length, 2);
      assert.ok(Number.isFinite(point[0]) && Number.isFinite(point[1]));
      assert.ok((point[0] ?? -1) >= 0 && (point[0] ?? 99999) <= layer.width);
      assert.ok((point[1] ?? -1) >= 0 && (point[1] ?? 99999) <= layer.height);
    }
  }
  assert.deepEqual(layer.always.map((item) => item.prefab), ALWAYS_ENTRIES.map((entry) => entry.prefab));
  assert.ok(layer.always.every((item) => item.always && item.group === "固定标记"));
  assert.equal(layer.total_entities, stats.entity_count);
  assert.equal(layer.total_points, layer.total_entities);
  assert.equal(allItems.reduce((sum, item) => sum + item.count, 0), stats.entity_count);
  for (const [prefab, count] of Object.entries(stats.item_counts)) {
    assert.equal(layer.item_counts[prefab], count, `item_counts.${prefab}`);
  }
}

try {
  // ── Catalogue & tile registry ───────────────────────────────────────────
  section("目录与地块定义");

  await test("CATALOG 共 49 项，6 分组分布正确，7 个固定标记常显", () => {
    assert.equal(Object.keys(CATALOG).length, 49);
    assert.equal(CATALOG_ENTRIES.length, 49);
    assert.equal(GROUPS.length, 6);
    const counts = Object.fromEntries(GROUPS.map((group) => [group, CATALOG_ENTRIES.filter((entry) => entry.group === group).length]));
    assert.deepEqual(counts, {
      资源点: 16,
      "生物/怪物": 15,
      大理石线索: 4,
      "世界 BOSS": 5,
      固定标记: 7,
      其他: 2,
    });
    assert.equal(ALWAYS_ENTRIES.length, 7);
    assert.deepEqual(ALWAYS_ENTRIES.map((entry) => entry.prefab), [
      "initial_portal",
      "cave_entrance",
      "cave_exit",
      "wormhole",
      "touchstone",
      "pig_king",
      "moonbase",
    ]);
    for (const entry of CATALOG_ENTRIES) {
      const tuple = CATALOG[entry.prefab];
      assert.ok(tuple, `缺少 ${entry.prefab}`);
      assert.equal(tuple[0], entry.name);
      assert.equal(tuple[1], entry.group);
      assert.equal(tuple[2], entry.color);
      assert.match(entry.color, /^#[0-9a-f]{6}$/i);
      assert.equal(entry.always, entry.group === "固定标记");
      assert.ok(entry.glyph.length >= 1);
    }
    for (const group of GROUPS) assert.match(GROUP_COLORS[group], /^#[0-9a-f]{6}$/i);
    assert.equal(resolveCatalogEntry("deerclops")?.name, "独眼巨鹿");
    assert.equal(resolveCatalogEntry("独眼巨鹿")?.prefab, "deerclops");
    assert.equal(resolveCatalogEntry("DragonFly")?.group, "世界 BOSS");
    assert.equal(resolveCatalogEntry("missing"), undefined);
  });

  await test("150 条陆地地块 + 8 条水域定义，颜色可查", () => {
    assert.equal(LAND_TILES.length, 150);
    assert.deepEqual(LAND_TILES.map((tile) => tile.id), Array.from({ length: 150 }, (_, i) => i + 1));
    assert.equal(new Set(LAND_TILES.map((tile) => tile.name)).size, 150);
    assert.equal(WATER_TILE_DEFS.length, 8);
    assert.deepEqual(WATER_TILE_DEFS.map((tile) => tile.id), [201, 202, 203, 204, 205, 206, 207, 230]);
    for (const tile of [...LAND_TILES, ...WATER_TILE_DEFS]) assert.match(tile.color, /^#[0-9a-f]{6}$/i);
    assert.equal(getTileColor(1), LAND_TILES[0]?.color);
    assert.equal(getTileColor(230), "#18364a");
    assert.match(getTileColor(999), /^#[0-9a-f]{6}$/i);
    assert.equal(TILEDEFS_TEXT.trim().split("\n").length, 150);
  });

  await test("实机地皮真实地皮色：8 是紫黑沼泽，月岛 42/43 是蓝色，水面 id 正确", () => {
    assert.equal(getLiveTileDefinition(8)?.name, "沼泽地皮");
    assert.equal(getLiveTileColor(8), "#46344d");
    assert.notEqual(getLiveTileColor(8), getTileColor(8));
    assert.equal(getLiveTileDefinition(6)?.name, "草地地皮");
    assert.equal(getLiveTileDefinition(7)?.name, "森林地皮");
    assert.equal(getLiveTileDefinition(30)?.name, "落叶林地皮");
    assert.equal(getLiveTileDefinition(31)?.name, "沙漠地皮");
    assert.equal(getLiveTileDefinition(43)?.name, "月岛地皮（月球环形山）");
    assert.equal(getLiveTileColor(43), "#5a9bc0");
    assert.equal(getLiveTileColor(42), "#6fb2cf");
    assert.equal(getLiveTileDefinition(113)?.name, "冰原地皮");
    assert.equal(getLiveTileColor(113), "#5d9fb8");
    assert.equal(getLiveTileColor(93), "#79adc0");
    assert.equal(isLiveWaterTile(204), true);
    assert.equal(isLiveWaterTile(8), false);
    assert.equal(isKnownLiveTile(75), true, "猫人村地面应按实际贴图颜色显示");
    assert.equal(isKnownLiveTile(112), false, "未收录的新地皮不能假装成旧调色板的森林/草地");
    for (const tile of LIVE_TILE_DEFS) assert.match(tile.color, /^#[0-9a-f]{6}$/i);
    // 只有真实地面调色板：同一份行数据在实机世界按 6=草地/8=沼泽 统计，不再都算合成色调。
    const liveWorld = normalizeWorldInput({
      room_id: 1,
      world: { width: 2, height: 2, rows: [[8, 6], [204, 112]] },
      entities: [],
      source: { kind: "live-memory-extraction" },
    });
    const stats = computeStats(liveWorld);
    assert.equal(stats.land_tiles, 2);
    assert.equal(stats.water_tiles, 1);
    assert.equal(stats.unknown_tiles, 1);
  });

  // ── 实机一键查询的离线核心（纯函数，不连接模拟器）──────────────────────
  section("实机内存提取核心");

  await test("内存映射筛选：只取匿名可写大区域（不读代码段/文件映射）", () => {
    const maps = [
      "1000-2000 rw-p 00000000 00:00 0 ",
      "2000-3000 r-xp 00000000 00:00 0 /data/app/lib.so",
      "100000000-104000000 rw-p 00000000 00:00 0 [heap]",
      "400000000000-400030000000 rw-p 00000000 00:00 0 ",
      "500000000000-500030000000 rw-p 00000000 00:00 0 /data/app/big.so",
      "7d0000000000-7d0010000000 rw-s 00000000 00:00 0 /dev/fastpipe",
    ].join("\n");
    const regions = parseProcMaps(maps);
    assert.equal(regions.length, 6);
    const selected = selectDumpRegions(regions);
    assert.deepEqual(
      selected.map((item) => item.start),
      [0x100000000, 0x400000000000],
      "应仅选中匿名 rw 且达到大小阈值的区域，不能包含 r-x 或文件映射",
    );
  });

  await test("识别 zlib 压缩的 dWorlddata 与 VRSN tiles，并确定世界名", () => {
    const entities = Array.from({ length: 6 }, (_, index) => ({ x: index + 1, z: index + 2 }));
    const worldData = {
      "": [{ type: "Spawn", x: 1, z: 2 }],
      world: [{ x: 0, z: 0, data: { map: { m_width: 16, m_height: 16 }, worldstate: { season: "winter" } } }],
      sapling: entities,
      crabking: [{ x: 10, z: 20 }],
      rabbit: entities,
    };
    const tiles = Buffer.alloc(8 + 16 * 16 * 2, 0);
    tiles.write("VRSN", 0, "latin1");
    tiles.writeUInt16LE(16, 4);
    tiles.writeUInt16LE(16, 6);
    for (let i = 0; i < 256; i += 1) tiles[8 + i * 2] = 5;
    const buffer = Buffer.concat([
      Buffer.alloc(64, 0x41),
      deflateSync(Buffer.from(JSON.stringify(worldData))),
      Buffer.alloc(64, 0x42),
      deflateSync(tiles),
      Buffer.alloc(64, 0x43),
    ]);
    const scan = scanMemoryBuffer(buffer, "memory.bin");
    assert.equal(scan.worlds.length, 1);
    assert.equal(scan.tiles.length, 1);
    const bestWorld = chooseBestWorld(scan.worlds);
    assert.ok(bestWorld);
    assert.equal(bestWorld.data.prefabCount, 5);
    assert.equal(bestWorld.data.entityCount, 15);
    assert.equal(bestWorld.data.width, 16);
    assert.equal(bestWorld.data.height, 16);
    assert.equal(bestWorld.data.season, "winter");
    const bestTiles = chooseBestTiles(scan.tiles, bestWorld.data);
    assert.ok(bestTiles);
    assert.equal(bestTiles.width, 16);
    assert.equal(bestTiles.height, 16);
    assert.equal(bestTiles.trailingBytes, 0);
    assert.deepEqual(deriveLiveWorldName(bestWorld.data), { worldName: "冬日沙盒 · 实机采集", season: "winter" });
  });

  await test("识别未压缩的地下 world JSON（首键 tentacle）与嵌入大内存区域的原始 VRSN", () => {
    const entities = Array.from({ length: 6 }, (_, index) => ({ x: index + 1, z: index + 2 }));
    // 当前洞穴内存里的 dWorlddata 是未压缩的 prefab→实体数组，且首个 prefab 是 tentacle（不是旧前缀 ""）。
    const worldData = {
      tentacle: entities,
      blue_mushroom: entities,
      world: [{ x: 0, z: 0, data: { map: { m_width: 16, m_height: 16 }, worldstate: { season: "spring" } } }],
    };
    const json = Buffer.from(JSON.stringify(worldData));
    const tiles = Buffer.alloc(8 + 16 * 16 * 2, 0);
    tiles.write("VRSN", 0, "latin1");
    tiles.writeUInt16LE(16, 4);
    tiles.writeUInt16LE(16, 6);
    for (let i = 0; i < 256; i += 1) tiles[8 + i * 2] = 5;
    // VRSN 后面跟着 >2MB 的其他内存数据（旧实现会因 trailing 过大直接丢弃）。
    const buffer = Buffer.concat([
      Buffer.alloc(64, 0x41),
      json,
      Buffer.alloc(64, 0x42),
      tiles,
      Buffer.alloc(3 * 1024 * 1024, 0x44),
    ]);
    const scan = scanMemoryBuffer(buffer, "memory.bin");
    assert.equal(scan.worlds.length, 1, "地下 raw JSON 应被识别（即使首键为 tentacle）");
    assert.equal(scan.tiles.length, 1, "嵌入式 raw VRSN 应被识别（trailing 很大也要截取网格）");
    const bestWorld = chooseBestWorld(scan.worlds);
    assert.equal(bestWorld?.data.prefabCount, 3);
    assert.equal(bestWorld?.data.entityCount, 13);
    assert.equal(bestWorld?.data.width, 16);
    assert.equal(bestWorld?.data.height, 16);
    const bestTiles = chooseBestTiles(scan.tiles, bestWorld?.data ?? null);
    assert.ok(bestTiles);
    assert.equal(bestTiles.width, 16);
    assert.equal(bestTiles.height, 16);
    assert.equal(bestTiles.raw.length, 8 + 16 * 16 * 2);
    assert.equal(bestTiles.trailingBytes, 0);
  });

  await test("困难地图 raw world：实体字段顺序变化（首字段 id/z）也能识别", () => {
    // 2026-12-22 困难地图实测：{"":[{"type":"Spawn",...}], "antlion_spawner":[{"id":106,"x":...}],
    // "tentacle":[{"z":61.6,"x":...}]}；旧回退只匹配 [{"x": 会漏掉整张世界。
    const raw = JSON.stringify({
      "": [{ type: "Spawn", x: 1, z: 2, spawn_name: "PlayerBorn" }],
      antlion_spawner: [{ id: 106, x: -92, exist: 1, z: 452 }],
      tentacle: [{ z: 61.6, x: -49.85 }, { z: 37.89, x: 185.37 }],
    });
    const buffer = Buffer.concat([Buffer.alloc(32, 0), Buffer.from(raw), Buffer.alloc(64, 0)]);
    const scan = scanMemoryBuffer(buffer, "difficult-map.bin");
    assert.equal(scan.worlds.length, 1, "实体对象首字段不是 x 时也必须识别");
    const world = chooseBestWorld(scan.worlds);
    assert.equal(world?.data.prefabCount, 3);
    assert.equal(world?.data.entityCount, 4);
    assert.deepEqual(world?.data.prefabs.tentacle?.[0], { z: 61.6, x: -49.85 });
  });

  await test("热地址：解析 capture.json 的 origin 并按页规划 ≤4MiB 的小窗口（不读整块内存）", () => {
    const zlibHint = parseLiveOrigin("r_760d48c03000.bin@0x3e1b020 zlib");
    assert.deepEqual(zlibHint, {
      regionStart: 0x760d48c03000,
      regionName: "r_760d48c03000.bin",
      offset: 0x3e1b020,
      encoding: "zlib",
    });
    const rawHint = parseLiveOrigin("r_760d52844000.bin@0x5c1020");
    assert.equal(rawHint?.encoding, "raw");
    assert.equal(parseLiveOrigin("garbage"), null);
    assert.equal(parseLiveOrigin("r_zz.bin@0x10 zlib"), null);

    const regionStart = 0x760d48c03000;
    const regionEnd = regionStart + 400 * 1024 * 1024;
    const offset = 0x3e1b020;
    const window = planHintWindow(regionStart, regionEnd, offset, 4 * 1024 * 1024);
    assert.ok(window);
    assert.equal(window.pageStart % 4096, 0);
    assert.equal(window.localOffset, offset % 4096, "命中点在读回窗口内的相对偏移");
    assert.equal(window.pageStart + window.localOffset, regionStart + offset);
    assert.ok(window.pageCount <= 1025, "最多 4 MiB 数据 + 页内偏移");
    assert.ok(window.readBytes >= window.localOffset + 4 * 1024 * 1024);
    assert.ok(window.readBytes <= 4 * 1024 * 1024 + 4096, "不能退回整块 100+MB 区域读取");

    // 区域尾部要夹在 regionEnd 内；越界偏移必须拒绝（回退全量扫描）。
    const tailStart = 0x700000000000;
    const tailEnd = tailStart + 2 * 1024 * 1024;
    const tail = planHintWindow(tailStart, tailEnd, tailEnd - tailStart - 100, 4 * 1024 * 1024);
    assert.ok(tail);
    assert.ok(tail.pageStart + tail.pageCount * 4096 <= tailEnd);
    assert.equal(planHintWindow(tailStart, tailEnd, tailEnd - tailStart, 4 * 1024 * 1024), null);
  });

  await test("热地址小窗口：在记录偏移精确读回 zlib 世界 + 原始 VRSN tiles 才能命中", () => {
    const regionStart = 0x760d48c03000;
    const worldOffset = 0x1234;
    const tilesOffset = 0x2a000;
    const entities = Array.from({ length: 4 }, (_, index) => ({ x: index + 1, z: index + 2 }));
    const worldData = {
      sapling: entities,
      rabbit: entities,
      world: [{ x: 0, z: 0, data: { map: { m_width: 16, m_height: 16 }, worldstate: { season: "autumn" } } }],
    };
    const tiles = Buffer.alloc(8 + 16 * 16 * 2, 5);
    tiles.write("VRSN", 0, "latin1");
    tiles.writeUInt16LE(16, 4);
    tiles.writeUInt16LE(16, 6);
    const regionSize = 512 * 1024;
    const region = Buffer.alloc(regionSize, 0x41);
    deflateSync(Buffer.from(JSON.stringify(worldData))).copy(region, worldOffset);
    tiles.copy(region, tilesOffset);

    const worldPlan = planHintWindow(regionStart, regionStart + regionSize, worldOffset);
    const tilesPlan = planHintWindow(regionStart, regionStart + regionSize, tilesOffset);
    assert.ok(worldPlan && tilesPlan);
    const worldBuffer = region.subarray(worldPlan.pageStart - regionStart, worldPlan.pageStart - regionStart + worldPlan.readBytes);
    const tilesBuffer = region.subarray(tilesPlan.pageStart - regionStart, tilesPlan.pageStart - regionStart + tilesPlan.readBytes);
    const worldScan = scanMemoryBuffer(worldBuffer, "h_surface_world.bin");
    const tilesScan = scanMemoryBuffer(tilesBuffer, "h_surface_tiles.bin");
    const atWorldOffset = worldScan.worlds.filter((item) => /@0x([0-9a-f]+)/.exec(item.origin)?.[1] === worldPlan.localOffset.toString(16));
    const atTilesOffset = tilesScan.tiles.filter((item) => /@0x([0-9a-f]+)/.exec(item.origin)?.[1] === tilesPlan.localOffset.toString(16));
    assert.equal(atWorldOffset.length, 1, "必须在记录偏移处读出世界 JSON");
    assert.equal(atTilesOffset.length, 1, "必须在记录偏移处读出 tiles");
    const bestWorld = chooseBestWorld(atWorldOffset);
    const bestTiles = chooseBestTiles(atTilesOffset, bestWorld?.data ?? null);
    assert.equal(bestWorld?.data.entityCount, 9);
    assert.equal(bestTiles?.width, 16);
    assert.ok(worldPlan.readBytes < 512 * 1024, "小窗口远小于 130–250MB 的整块热区");
  });

  await test("地形合理性过滤：拒绝仅恰好带 VRSN 头的高熵伪缓冲区，接受正常少量地块", () => {
    const good = Buffer.alloc(8 + 32 * 32 * 2, 0);
    good.write("VRSN", 0, "latin1");
    good.writeUInt16LE(32, 4);
    good.writeUInt16LE(32, 6);
    for (let i = 0; i < 32 * 32; i += 1) good.writeUInt16LE(i % 17 === 0 ? 0 : 5 + (i % 3), 8 + i * 2);
    assert.equal(isPlausibleTileGrid({ width: 32, height: 32, raw: good }), true);

    // 2026-12-22 实机出现过的 308×308 假候选：VRSN + 宽高都合法，但有 10,946 种取值（渲染成彩色噪点）。
    const bad = Buffer.alloc(8 + 128 * 128 * 2, 0);
    bad.write("VRSN", 0, "latin1");
    bad.writeUInt16LE(128, 4);
    bad.writeUInt16LE(128, 6);
    let seed = 123456789;
    for (let i = 0; i < 128 * 128; i += 1) {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      bad.writeUInt16LE((seed >>> 16) & 0xffff, 8 + i * 2);
    }
    assert.equal(isPlausibleTileGrid({ width: 128, height: 128, raw: bad }), false);
    assert.equal(isPlausibleTileGrid({ width: 8, height: 8, raw: Buffer.alloc(8 + 8 * 8 * 2, 5) }), false);
    assert.equal(isPlausibleTileGrid({ width: 16, height: 16, raw: Buffer.alloc(10, 5) }), false);
  });

  await test("世界-地形配对：锚点落点一致率识别同一张地图，错配的旧地形会显著掉分", () => {
    const width = 32;
    const raw = Buffer.alloc(8 + width * width * 2, 0);
    raw.write("VRSN", 0, "latin1");
    raw.writeUInt16LE(width, 4);
    raw.writeUInt16LE(width, 6);
    for (let i = 0; i < width * width; i += 1) raw.writeUInt16LE(1, 8 + i * 2); // 陆地
    // saltstack 在 (x=4,z=4) → 半幅64 → col=17,row=17；正确地形该格是水。
    raw.writeUInt16LE(202, 8 + (17 * width + 17) * 2);
    const world = {
      prefabs: {
        pigking: [{ x: 0, z: 0 }],
        wormhole: [{ x: 8, z: 8 }],
        saltstack: [{ x: 4, z: 4 }],
      },
      prefabCount: 3,
      entityCount: 3,
      width: null,
      height: null,
      season: null,
    };
    const good = tileWorldAlignment(world, { width, height: width, raw });
    assert.equal(good.anchorsTotal, 3);
    assert.equal(good.anchorsOk, 3);
    assert.equal(good.score, 1);
    assert.equal(good.outOfBounds, 0);

    // 全水的“旧地图”地形：陆地上的猪王/虫洞锚点会落到水里，只有 saltstack 命中。
    const wrongRaw = Buffer.from(raw);
    for (let i = 0; i < width * width; i += 1) wrongRaw.writeUInt16LE(202, 8 + i * 2);
    const wrong = tileWorldAlignment(world, { width, height: width, raw: wrongRaw });
    assert.ok(wrong.score < 0.5, "错误地形必须显著低分，不能与正确配对并列");
    assert.equal(wrong.anchorsOk, 1);

    // 旧地图若更窄，实体越界会暴露出来。
    const tiny = Buffer.alloc(8 + 16 * 16 * 2, 0);
    tiny.write("VRSN", 0, "latin1");
    tiny.writeUInt16LE(16, 4);
    tiny.writeUInt16LE(16, 6);
    const farWorld = { ...world, prefabs: { ...world.prefabs, rabbit: [{ x: 80, z: 0 }] } };
    const out = tileWorldAlignment(farWorld, { width: 16, height: 16, raw: tiny });
    assert.ok(out.outOfBounds >= 1);
  });

  await test("全部生物索引：普通/精英/首领分组 + 牛的具体变种 build 命名", () => {
    const rawWorld = {
      beefalo: [
        { x: 0, z: 0, build: "beefalo_build" },
        { x: 10, z: 0, build: "beefalo_body_ice" },
        { x: 20, z: 0, build: "beefalo_totem_build" },
      ],
      beefalo_hard: [{ x: 30, z: 0 }],
      tentacle: [{ x: 0, z: 0 }],
      tentacle_sp_sandbox: [{ x: 5, z: 5 }],
      crabking: [{ x: 0, z: 0 }],
    } as unknown as Record<string, unknown[]>;
    const catalog: Record<string, LiveCatalogTuple> = {
      crabking: ["帝王蟹", "世界 BOSS", "#d4513d"],
      tentacle: ["触手", "生物/怪物", "#875e90"],
    };
    const idx = buildCreatureIndex({ rawWorld, catalog, tileWidth: 100, tileHeight: 100, tileSize: 4, pixelPerTile: 5 });
    const byName = Object.fromEntries(idx.creatures.map((c) => [c.name, c]));
    assert.equal(idx.total_types, 7);
    assert.equal(idx.total_points, 7);
    assert.equal(byName["帝王蟹"]?.group, "boss");
    assert.equal(byName["触手"]?.group, "normal");
    assert.equal(byName["接地触手"]?.group, "elite");
    assert.equal(byName["牛"]?.group, "normal");
    assert.equal(byName["牛"]?.count, 1);
    assert.equal(byName["哞哞雪糕"]?.group, "elite", "beefalo 的 ice build 应显示具体变种名");
    assert.equal(byName["图腾牛"]?.group, "elite", "beefalo 的 totem build 应显示具体变种名");
    assert.equal(byName["稀有牛"]?.prefab, "beefalo_hard");
    assert.match(byName["稀有牛"]?.note ?? "", /哞哞雪糕 \/ 图腾牛 \/ 铠甲牛/);
    assert.equal(byName["稀有牛"]?.group, "elite");
  });

  await test("实机目录：按当前世界剪枝，仅自动补充明确的真实 BOSS", () => {
    const base: Record<string, LiveCatalogTuple> = {
      sapling: ["树苗", "资源点", "#77aa55"],
      crabking: ["帝王蟹", "世界 BOSS", "#d4513d"],
      pond: ["池塘", "资源点", "#579bb0"],
    };
    const entities = Array.from({ length: 3 }, (_, index) => ({ x: index, z: index }));
    const world = {
      prefabs: {
        sapling: entities,
        crabking: [{ x: 1, z: 2 }],
        deerclops: [{ x: 3, z: 4 }, { x: 5, z: 6 }],
        moose_nesting_ground_sandbox: [{ x: 7, z: 8 }],
      },
      prefabCount: 4,
      entityCount: 7,
      width: null,
      height: null,
      season: null,
    };
    const built = buildLiveCatalog(base, world, { multiplayer_portal: "initial_portal" });
    assert.deepEqual(Object.keys(built.catalog).sort(), ["crabking", "deerclops", "sapling"]);
    assert.deepEqual(built.presentBasePrefabs.sort(), ["crabking", "sapling"]);
    assert.deepEqual(built.autoAddedPrefabs, ["deerclops"], "巢穴/刷新点不能被误判成 BOSS");
    assert.equal(built.catalog.deerclops?.[0], "独眼巨鹿");
    assert.equal(built.selectedPrefabCount, 3);
    assert.equal(built.selectedEntityCount, 6);
  });

  await test("地上重点层：出生门/BOSS/猪王/暗影底座/拼装部件/海上资源 + 自动识别变异生物（排除沙拉蝾螈、去掉月岛企鹅岛）", () => {
    const rawWorld = {
      // 真实原始 prefab 叫 multiplayer_portal（Florid Postern），bundle 输出时别名成 initial_portal
      multiplayer_portal: [{ x: 10, z: -20 }],
      oasislake: [{ x: 30, z: -40 }],
      crabking: [{ x: 100, z: 100, build: "crab_king_build" }],
      beequeenhive_sandbox: [{ x: -100, z: 100, build: "bee_queen_hive" }],
      // 当前世界目录漏掉的两个地面 BOSS：蝶鸟（巨型荧光花苞）与青蛙王子（雕像）
      giantflower_sandbox: [{ x: -194.22, z: -402.97 }],
      frogprince_statue: [{ x: 282, z: -304 }],
      pigking: [{ x: 0, z: 0 }],
      // 主月岛簇：祭坛 + 月树 + 沙拉蝾螈（独立变异 prefab）
      moon_altar_rock_idol: [{ x: 20, z: -20 }],
      moon_tree: [{ x: 28, z: -12 }, { x: 30, z: -30 }],
      moon_fissure: [{ x: 10, z: -35 }],
      fruitdragon: [{ x: 24, z: -25 }, { x: 15, z: -15 }],
      // 西南角小月岩簇：应被空间聚类分到另一簇，不计入主月岛区域
      moonglass_rock: [{ x: -300, z: 300 }],
      moon_tree_tall: [{ x: -300, z: 305 }],
      // 企鹅岛簇：企鹅 + 海象营地 + 霸主达格达；主大陆的 walrus_camp 不并入
      penguin_rock: [{ x: 200, z: 200 }],
      penguin_barracks: [{ x: 205, z: 205 }],
      penguin_king_creature: [{ x: 210, z: 200, build: "penguin_king" }],
      walrus_outpost: [{ x: 195, z: 198 }],
      walrus_lord: [{ x: 198, z: 200 }],
      walrus_camp: [{ x: 0, z: 250 }],
      // 变异识别：prefab 名、独立 prefab、build 变体；普通兔与普通牛不算
      frog_mutant: [{ x: 60, z: 60, build: "frog_build" }],
      // 触手的变异精英：接地触手（普通触手是 tentacle；这个独立 prefab 名不含 mutant，靠关系表）
      tentacle_sp_sandbox: [{ x: 60, z: 80 }, { x: 62, z: 82 }],
      // 其他精英：已知关系表（精英牛）+ 未登记但同命名规则的兜底（tallbird_hard）
      beefalo_hard: [{ x: 120, z: 120 }],
      tallbird_hard: [{ x: 140, z: 140 }],
      beefalo: [
        { x: 80, z: 80, build: "beefalo_build" },
        { x: 82, z: 80, build: "beefalo_build" },
        { x: 81, z: 82, build: "beefalo_totem_build" },
      ],
      rabbit: [{ x: -80, z: -80, build: "rabbit_build" }],
      // 暗影三兄弟：棋盘布景（3 雕像 + 尸骨 + 鹤嘴锄 + 2 大理石 + 王后/兵卒）
      sculpture_rook: [{ x: -40, z: -60 }, { x: 300, z: 300 }],
      sculpture_knight: [{ x: -46, z: -56 }, { x: 305, z: 305 }],
      sculpture_bishop: [{ x: -34, z: -50 }, { x: 310, z: 300 }],
      statue_marble_muse: [{ x: -44, z: -51 }],
      statue_marble_pawn: [{ x: -33, z: -58 }],
      marble: [{ x: -42, z: -62 }, { x: -41, z: -63 }],
      skeleton: [{ x: -45, z: -63 }],
      pickaxe: [{ x: -44, z: -62 }],
      // 三块散落的“可疑的大理石”拼装部件
      sculpture_rooknose: [{ x: 120, z: 40 }],
      sculpture_knighthead: [{ x: 140, z: 60 }],
      sculpture_bishophead: [{ x: 160, z: 80 }],
      // 海上资源：水中木 2 片林、猫尾草 1 簇、盐矿 2 簇（每簇 11 个 saltstack）
      watertree_root: [
        { x: 420, z: 420 },
        { x: 425, z: 422 },
        { x: 421, z: 425 },
        { x: -480, z: 420 },
        { x: -475, z: 422 },
        { x: -478, z: 425 },
      ],
      watertree_pillar: [
        { x: 422, z: 424 },
        { x: -477, z: 421 },
      ],
      cattail_plant: [
        { x: 0, z: 600 },
        { x: 2, z: 601 },
        { x: 1, z: 603 },
      ],
      saltstack: [
        ...Array.from({ length: 11 }, (_, i) => ({ x: 500 + (i % 3), z: 500 + Math.floor(i / 3) })),
        ...Array.from({ length: 11 }, (_, i) => ({ x: -500 + (i % 3), z: -500 + Math.floor(i / 3) })),
      ],
    } as unknown as Record<string, unknown[]>;
    const catalog: Record<string, LiveCatalogTuple> = {
      crabking: ["帝王蟹", "世界 BOSS", "#c45f49"],
      beequeenhive_sandbox: ["蜂后巢穴", "世界 BOSS", "#c45f49"],
      pigking: ["猪王", "固定标记", "#c9973f"],
      fruitdragon: ["沙拉蝾螈", "生物/怪物", "#b06a9f"],
    };
    const focus = buildFocusOverlay({ rawWorld, catalog, tileWidth: 100, tileHeight: 100, tileSize: 4, pixelPerTile: 5 });
    const byKey = Object.fromEntries(focus.categories.map((category) => [category.key, category]));
    assert.equal(focus.categories[0]?.key, "spawn-portal", "出生门排在最前，右侧面板一眼可见");
    assert.equal(byKey["spawn-portal"]?.count, 1);
    assert.equal(byKey["spawn-portal"]?.label, "出生门");
    const spawnPortal = focus.points.find((p) => p.category === "spawn-portal");
    assert.equal(spawnPortal?.name, "出生门");
    assert.equal(spawnPortal?.prefab, "initial_portal", "multiplayer_portal 输出为 initial_portal 以匹配图标/固定标记");
    assert.equal(spawnPortal?.px, 262.5);
    assert.equal(spawnPortal?.py, 275);
    assert.equal(spawnPortal?.wx, 10);
    assert.equal(spawnPortal?.wz, -20);
    assert.equal(spawnPortal?.show_label, true);
    assert.equal(focus.categories[1]?.key, "oasis", "沙漠绿洲排在出生门之后，方便一眼看到");
    assert.equal(byKey.oasis?.count, 1);
    assert.equal(byKey.oasis?.label, "沙漠绿洲");
    const oasis = focus.points.find((p) => p.category === "oasis");
    assert.equal(oasis?.name, "沙漠绿洲");
    assert.equal(oasis?.prefab, "oasislake");
    assert.equal(oasis?.glyph, "泉");
    assert.equal(oasis?.px, 287.5);
    assert.equal(oasis?.py, 300);
    assert.equal(oasis?.wx, 30);
    assert.equal(oasis?.wz, -40);
    assert.equal(oasis?.show_label, true);
    assert.equal(oasis?.label_side, "left");
    assert.equal(byKey.boss?.count, 4, "目录 2 个 + 补入蝶鸟/青蛙王子 2 个");
    assert.equal(byKey.pigking?.count, 1);
    assert.equal(byKey["moon-island"], undefined, "月岛标识应完全去掉");
    assert.equal(byKey["penguin-island"], undefined, "企鹅岛标识应完全去掉");
    assert.equal(byKey.mutant?.count, 6, "沙拉蝾螈被排除；接地触手×2 + 精英牛 + tallbird_hard + frog_mutant + 图腾牛 build");
    assert.deepEqual(
      focus.mutant_detection.prefabs.map((item) => item.prefab).sort(),
      ["beefalo", "beefalo_hard", "frog_mutant", "tallbird_hard", "tentacle_sp_sandbox"],
      "普通兔/普通牛不应进入变异生物；沙拉蝾螈必须被排除；接地触手、精英牛、_hard 兜底、build 变体与 mutation prefab 应识别",
    );
    const tentacleElites = focus.points.filter((p) => p.prefab === "tentacle_sp_sandbox");
    assert.equal(tentacleElites.length, 2);
    assert.equal(tentacleElites[0]?.category, "mutant");
    assert.equal(tentacleElites[0]?.name, "接地触手");
    assert.equal(tentacleElites[0]?.glyph, "接");
    assert.equal(tentacleElites[0]?.show_label, false);
    assert.equal(tentacleElites[0]?.px, 325);
    assert.equal(tentacleElites[0]?.py, 150);
    const tentacleFinding = focus.mutant_detection.prefabs.find((item) => item.prefab === "tentacle_sp_sandbox");
    assert.equal(tentacleFinding?.name, "接地触手");
    assert.equal(tentacleFinding?.count, 2);
    assert.match(tentacleFinding?.reason ?? "", /tentacle → tentacle_sp_sandbox/);
    const eliteBeefalo = focus.points.find((p) => p.prefab === "beefalo_hard");
    assert.equal(eliteBeefalo?.name, "稀有牛");
    assert.equal(eliteBeefalo?.glyph, "牛");
    assert.equal(eliteBeefalo?.category, "mutant");
    const beefaloHardFinding = focus.mutant_detection.prefabs.find((item) => item.prefab === "beefalo_hard");
    assert.match(beefaloHardFinding?.reason ?? "", /beefalo → beefalo_hard/);
    const eliteTallbird = focus.points.find((p) => p.prefab === "tallbird_hard");
    assert.equal(eliteTallbird?.name, "Tallbird Hard（精英）", "未登记精英按 * _hard 规则兜底");
    assert.equal(eliteTallbird?.category, "mutant");
    assert.deepEqual(focus.mutant_detection.excluded_prefabs, ["fruitdragon"]);
    assert.equal(focus.points.some((p) => p.prefab === "fruitdragon"), false, "地图上不应再出现沙拉蝾螈");
    const beefalo = focus.mutant_detection.prefabs.find((item) => item.prefab === "beefalo");
    assert.equal(beefalo?.count, 1);
    assert.deepEqual(beefalo?.builds, ["beefalo_totem_build"]);
    assert.equal(focus.areas.length, 0, "不再有任何区域椭圆（月岛/企鹅岛圈圈已去掉）");
    assert.equal(focus.total_areas, 0);
    assert.equal(byKey["shadow-base"]?.count, 1, "三座雕像（棋盘布景）只识别为一个暗影底座点位");
    assert.equal(byKey["shadow-part"]?.count, 3);
    assert.equal(byKey["water-tree"]?.count, 2, "水中木两片林各一个点");
    assert.equal(byKey.cattail?.count, 1, "猫尾草一簇一个点");
    assert.equal(byKey["salt-mine"]?.count, 2, "盐矿两簇各一个点");
    assert.equal(focus.categories.some((category) => category.key.startsWith("shadow-rook")), false);
    assert.equal(focus.categories.some((category) => (category.key as string) === "shadow-assembly"), false);
    assert.equal(focus.points.length, 22, "出生门 1 + 沙漠绿洲 1 + BOSS 4 + 猪王 1 + 暗影底座 1 + 部件 3 + 水中木 2 + 猫尾草 1 + 盐矿 2 + 变异 6");
    assert.equal(focus.points.filter((p) => p.category === "mutant").length, 6);
    const base = focus.points.find((p) => p.category === "shadow-base");
    assert.equal(base?.name, "暗影底座");
    assert.equal(base?.prefab, "shadow_base");
    assert.equal(base?.show_label, true);
    assert.equal(focus.points.some((p) => (["shadow-rook", "shadow-knight", "shadow-bishop"] as string[]).includes(p.category)), false, "不再单独显示战车/骑士/主教雕像");
    assert.equal(focus.points.some((p) => p.name === "战车" || p.name === "骑士" || p.name === "主教"), false);
    assert.ok(focus.points.filter((p) => p.category === "shadow-part").some((p) => p.name === "骑士头"));
    assert.ok(focus.points.filter((p) => p.category === "shadow-part").some((p) => p.name === "主教头"));
    assert.equal(focus.points.filter((p) => p.name === "水中木").length, 2);
    assert.equal(focus.points.filter((p) => p.name === "猫尾草").length, 1);
    assert.equal(focus.points.filter((p) => p.name === "盐矿").length, 2);
    assert.equal(focus.points.find((p) => p.name === "猫尾草")?.prefab, "cattail_plant");
    assert.equal(focus.points.find((p) => p.name === "盐矿")?.prefab, "saltstack");
    assert.equal(focus.points.find((p) => p.name === "水中木")?.prefab, "watertree_root");
    const butterfly = focus.points.find((p) => p.name === "蝶鸟");
    const frogPrince = focus.points.find((p) => p.name === "青蛙王子");
    assert.equal(butterfly?.category, "boss");
    assert.equal(butterfly?.prefab, "giantflower_sandbox");
    assert.equal(butterfly?.show_label, true);
    assert.equal(frogPrince?.category, "boss");
    assert.equal(frogPrince?.prefab, "frogprince_statue");
    assert.equal(frogPrince?.show_label, true);
    assert.equal(focus.points.filter((p) => p.category === "boss").length, 4);
    assert.equal(focus.points.find((p) => p.category === "pigking")?.show_label, true);
  });

  await test("地下重点层：蟾蜍 1 真 2 空 / 拉莫克斯 / 远古犀牛 / 去拉莫克斯虫洞 / 档案馆 / 华丽基座 / 三色蘑菇林", () => {
    const rawWorld = {
      // 3 个蟾蜍菇点：只有 (-320,144) 的 state=2（GROWING，已长出可砍的菇 = 真 BOSS 点），另两个为空点
      toadstool_cap: [
        { x: -320, z: 144, data: { state: 2 } },
        { x: -472, z: 296 },
        { x: -396, z: 328 },
      ],
      archive_portal: [{ x: -740, z: -11.94 }],
      archive_switch: [{ x: -676, z: 112.87 }, { x: -678.75, z: 117.68 }, { x: -673.13, z: 117.87 }],
      archive_switch_base: [{ x: -676, z: 115.93 }],
      archive_pillar: [{ x: -750, z: -22 }],
      lamassu_spawner: [{ x: 542, z: -487 }],
      minotaur_spawner: [{ x: 596, z: -580 }],
      // 虫洞成对：145 (246.5,249) ↔ 146 (542.5,-502.5 紧邻拉莫克斯)；应标记入口 145，而不是出口 146
      wormhole: [
        { id: 145, x: 246.5, z: 249, data: { teleporter: { target: 146 } } },
        { id: 146, x: 542.5, z: -502.5, data: { teleporter: { target: 145 } } },
      ],
      // 三种蘑菇各 25 株主林 + 蓝蘑菇另 21 株次林 + 红蘑菇另 1 株散生：每种颜色只标最大的一片，小簇/散生不标
      blue_mushroom: [
        ...Array.from({ length: 25 }, (_, i) => ({ x: 500 + (i % 5), z: 500 + Math.floor(i / 5) })),
        ...Array.from({ length: 21 }, (_, i) => ({ x: 300 + (i % 5), z: 100 + Math.floor(i / 5) })),
      ],
      green_mushroom: Array.from({ length: 25 }, (_, i) => ({ x: 600 + (i % 5), z: 600 + Math.floor(i / 5) })),
      red_mushroom: [
        ...Array.from({ length: 25 }, (_, i) => ({ x: 700 + (i % 5), z: 700 + Math.floor(i / 5) })),
        { x: 0, z: 0 },
      ],
    } as unknown as Record<string, unknown>;
    const focus = buildUndergroundFocus({ rawWorld, tileWidth: 425, tileHeight: 425 });
    const byKey = Object.fromEntries(focus.categories.map((category) => [category.key, category]));
    assert.equal(byKey.toadstool?.count, 1, "只有 state=2 的蟾蜍菇是真 BOSS 点");
    assert.equal(byKey["toadstool-empty"]?.count, 2, "另外两个蟾蜍菇点是空的");
    assert.equal(byKey.archive?.count, 1);
    assert.equal(byKey["ornate-pedestal"]?.count, 1, "3 个相邻 archive_switch 只算一个华丽基座地点");
    assert.equal(byKey.lamassu?.count, 1);
    assert.equal(byKey.minotaur?.count, 1);
    assert.equal(byKey["lamassu-wormhole"]?.count, 1, "成对 wormhole 只标去拉莫克斯的入口一端");
    assert.equal(byKey["blue-mushroom"]?.count, 1, "蓝蘑菇 25 株主林 + 21 株次林 → 只标最大的 1 个蓝蘑菇林点");
    assert.equal(byKey["green-mushroom"]?.count, 1);
    assert.equal(byKey["red-mushroom"]?.count, 1, "红蘑菇 25 株主林算 1 点，1 株散生不标");
    assert.equal(focus.points.length, 11);
    assert.equal(focus.total_areas, 0);
    const toad = focus.points.find((point) => point.category === "toadstool");
    assert.equal(toad?.name, "蟾蜍");
    assert.equal(toad?.prefab, "toadstool_cap");
    assert.equal(toad?.glyph, "蟾");
    assert.equal(toad?.px, 662.5);
    assert.equal(toad?.py, 882.5);
    const emptyToads = focus.points.filter((point) => point.category === "toadstool-empty");
    assert.equal(emptyToads.length, 2);
    assert.ok(emptyToads.every((point) => point.name === "蟾蜍（空）" && point.glyph === "空"));
    assert.equal(emptyToads.find((point) => point.wx === -472)?.label_side, "left");
    const archive = focus.points.find((point) => point.category === "archive");
    assert.equal(archive?.name, "档案馆");
    assert.equal(archive?.prefab, "archive_portal");
    assert.equal(archive?.px, 137.5);
    assert.equal(archive?.py, 1077.43);
    assert.equal(archive?.label_side, "left");
    const pedestal = focus.points.find((point) => point.category === "ornate-pedestal");
    assert.equal(pedestal?.name, "华丽基座");
    assert.equal(pedestal?.prefab, "archive_switch");
    assert.equal(pedestal?.px, 217.55);
    assert.equal(pedestal?.py, 917.33);
    const blueForest = focus.points.find((point) => point.category === "blue-mushroom");
    assert.equal(blueForest?.name, "蓝蘑菇林");
    assert.equal(blueForest?.prefab, "blue_mushroom");
    assert.equal(blueForest?.show_label, true);
    assert.equal(focus.points.filter((point) => point.category === "red-mushroom").length, 1);
    assert.equal(focus.categories.find((category) => category.key === "blue-mushroom")?.detail, "最大主林（25 株）");
    assert.equal(focus.categories.find((category) => category.key === "green-mushroom")?.detail, "最大主林（25 株）");
    assert.equal(focus.categories.find((category) => category.key === "red-mushroom")?.detail, "最大主林（25 株）");
    const lamassu = focus.points.find((point) => point.category === "lamassu");
    assert.equal(lamassu?.name, "拉莫克斯");
    assert.equal(lamassu?.prefab, "lamassu_spawner");
    assert.equal(lamassu?.glyph, "拉");
    assert.equal(lamassu?.px, 1740);
    assert.equal(lamassu?.py, 1671.25);
    const minotaur = focus.points.find((point) => point.category === "minotaur");
    assert.equal(minotaur?.name, "远古犀牛");
    assert.equal(minotaur?.prefab, "minotaur_spawner");
    assert.equal(minotaur?.glyph, "犀");
    assert.equal(minotaur?.px, 1807.5);
    assert.equal(minotaur?.py, 1787.5);
    const wormhole = focus.points.find((point) => point.category === "lamassu-wormhole");
    assert.equal(wormhole?.name, "拉莫克斯虫洞");
    assert.equal(wormhole?.prefab, "wormhole");
    assert.equal(wormhole?.glyph, "虫");
    assert.equal(wormhole?.wx, 246.5);
    assert.equal(wormhole?.wz, 249);
    assert.equal(wormhole?.px, 1370.63);
    assert.equal(wormhole?.py, 751.25);
  });

  // ── Validation ──────────────────────────────────────────────────────────
  section("世界数据校验");

  await test("最小合法世界填默认值（tile_size=4 / pixel_per_tile=5）", () => {
    const world = normalizeWorldInput({
      room_id: 411444463,
      masterroleid: 411444463,
      roomtype: "World_Personal",
      world: { width: 2, height: 2, rows: [[1, 201], [150, 203]] },
      entities: [{ prefab: "initial_portal", x: 0, z: 0 }],
    });
    assert.equal(world.room_id, "411444463");
    assert.equal(world.masterroleid, "411444463");
    assert.equal(world.tile_size, 4);
    assert.equal(world.pixel_per_tile, 5);
    assert.equal(world.scale, 1.25);
    assert.equal(world.room_kind, "sandbox");
    assert.equal(world.room_type_label, "沙盒世界");
    assert.equal(world.rows.length, 2);
    assert.equal(world.entities.length, 1);
    assert.equal(world.source && typeof world.source, "object");
    const stats = computeStats(world);
    assert.equal(stats.width, 10);
    assert.equal(stats.land_tiles, 2);
    assert.equal(stats.water_tiles, 2);
    assert.equal(stats.initial_portal, 1);
  });

  await test("缺 room_id、缺 world、尺寸不符、坏地块均给出字段级错误", () => {
    const cases: Array<[unknown, RegExp]> = [
      [null, /JSON 对象/],
      [{ world: { width: 2, height: 1, rows: [[1, 2]] }, entities: [] }, /room_id/],
      [{ room_id: "r1", entities: [] }, /world/],
      [{ room_id: "r1", world: { width: 2, height: 2, rows: [[1, 2]] }, entities: [] }, /行数/],
      [{ room_id: "r1", world: { width: 2, height: 1, rows: [[1]] }, entities: [] }, /列数/],
      [{ room_id: "r1", world: { width: 2, height: 1, rows: [[1, 300]] }, entities: [] }, /0–255/],
      [{ room_id: "r1", world: { width: 2, height: 1, rows: [[1, 2]] }, entities: [{ prefab: "sapling", x: "oops", z: 0 }] }, /\.x/],
      [{ schema: "other-v9", room_id: "r1", world: { width: 1, height: 1, rows: [[1]] }, entities: [] }, /schema/],
    ];
    for (const [input, pattern] of cases) {
      assert.throws(
        () => normalizeWorldInput(input),
        (error: unknown) => error instanceof WorldValidationError && error.issues.some((issue) => pattern.test(issue)),
        `应拒绝 ${JSON.stringify(input)?.slice(0, 80)}`,
      );
    }
  });

  await test("拒绝超大渲染尺寸与非数组 entities", () => {
    const wide = { width: 1024, height: 1, pixel_per_tile: 9, rows: [Array<number>(1024).fill(1)] };
    assert.throws(
      () => normalizeWorldInput({ room_id: "r1", world: wide, entities: [] }),
      (error: unknown) => error instanceof WorldValidationError && error.issues.some((issue) => /渲染尺寸过大/.test(issue)),
    );
    assert.throws(
      () => normalizeWorldInput({ room_id: "r1", world: { width: 1, height: 1, rows: [[1]] }, entities: "no" }),
      (error: unknown) => error instanceof WorldValidationError && error.issues.some((issue) => /entities/.test(issue)),
    );
  });

  await test("拒绝含路径分隔符或 .. 的实体 / catalog prefab 名（防图标缓存路径穿越）", () => {
    const world = { width: 1, height: 1, rows: [[1]] };
    assert.throws(
      () => normalizeWorldInput({ room_id: "r1", world, entities: [{ prefab: "../../evil", x: 0, z: 0 }] }),
      (error: unknown) => error instanceof WorldValidationError && error.issues.some((issue) => /prefab 名称无效/.test(issue)),
    );
    assert.throws(
      () => normalizeWorldInput({ room_id: "r1", world, entities: [], catalog: { "../../evil": ["测试", "其他", "#123456"] } }),
      (error: unknown) => error instanceof WorldValidationError && error.issues.some((issue) => /catalog 的 prefab 名无效/.test(issue)),
    );
  });

  await test("兼容顶层 rows、中文房间类型与 _name 别名", () => {
    const world = normalizeWorldInput({
      masterroleid: 730000102,
      roomtype: "World_Cave",
      name: "回声地底",
      rows: [[1]],
      width: 1,
      height: 1,
      entities: [],
    });
    assert.equal(world.room_id, "730000102");
    assert.equal(world.room_kind, "cave");
    assert.equal(world.room_type_label, "地底");
    assert.equal(world.world_name, "回声地底");
  });

  // ── Coordinates ─────────────────────────────────────────────────────────
  section("坐标映射");

  await test("346×346 / 4 单位每格 / 5 像素每格：原点中心、北为上", () => {
    const geometry = { tile_width: 346, tile_height: 346, tile_size: 4, pixel_per_tile: 5 };
    const center = worldToPixel(geometry, 0, 0);
    assert.equal(center.x, 692);
    assert.equal(center.y, 692);
    assert.equal(center.px, 865);
    assert.equal(center.py, 865);
    const northWest = worldToPixel(geometry, -692, 692);
    assert.deepEqual([northWest.x, northWest.y, northWest.px, northWest.py], [0, 1384, 0, 0]);
    const southEast = worldToPixel(geometry, 692, -692);
    assert.deepEqual([southEast.x, southEast.y, southEast.px, southEast.py], [1384, 0, 1730, 1730]);
    const north = worldToPixel(geometry, 0, 300);
    const south = worldToPixel(geometry, 0, -300);
    assert.ok(north.py < center.py && south.py > center.py, "z 越大越靠北（图像上方）");
    assert.equal(worldToPixel(geometry, 0, 300).px, 865);
  });

  // ── Renderer ────────────────────────────────────────────────────────────
  section("渲染、统计与动态图层（合成小世界）");

  await test("49 个 prefab 全部标注；BOSS=5、传送门=1；过滤未登记/越界/不存在实体", async () => {
    const input = makeSmallWorld();
    input.entities.push(
      { prefab: "mystery_tree", x: 0, z: 0, id: "unknown-1" },
      { prefab: "sapling", x: 9999, z: 0, id: "oob-1" },
      { prefab: "sapling", x: 0, z: 0, id: "gone-1", exist: false },
    );
    const normalized = normalizeWorldInput(input);
    const stats = computeStats(normalized);
    assert.equal(stats.width, 100);
    assert.equal(stats.height, 100);
    assert.equal(stats.tile_count, 400);
    assert.equal(stats.land_tiles + stats.water_tiles + stats.unknown_tiles, 400);
    assert.equal(stats.entity_count, 49);
    assert.equal(stats.boss_count, 5);
    assert.equal(stats.initial_portal, 1);
    assert.equal(stats.always_count, 7);
    assert.equal(stats.unregistered_entities, 1);
    assert.equal(stats.out_of_bounds_entities, 1);
    assert.equal(stats.raw_entity_count, 52);
    assert.equal(stats.unique_prefabs, 49);
    assert.equal(stats.group_counts["世界 BOSS"], 5);
    assert.equal(stats.group_counts["固定标记"], 7);
    const layer = createEntityLayer(normalized, 42);
    assert.equal(layer.map_id, 42);
    assert.equal(layer.room_id, "test-room-1");
    assert.equal(layer.width, 100);
    expectItems(stats, layer);
    for (const count of Object.values(stats.item_counts)) assert.equal(count, 1, "每个 CATALOG prefab 各 1 个实体");
    const targets = collectTargets(normalized);
    assert.equal(targets.length, 12);
    assert.equal(targets.filter((target) => target.kind === "boss").length, 5);
    assert.equal(targets.filter((target) => target.kind === "landmark").length, 6);
    assert.equal(targets.filter((target) => target.kind === "initial_portal").length, 1);
    assert.equal(targets[0]?.prefab, "initial_portal");
    const portalEntity = input.entities.find((entity) => entity.prefab === "initial_portal")!;
    const portalPixel = worldToPixel({ tile_width: 20, tile_height: 20, tile_size: 4, pixel_per_tile: 5 }, portalEntity.x, portalEntity.z);
    const portalTarget = targets.find((target) => target.kind === "initial_portal")!;
    assert.ok(Math.abs(portalTarget.px - portalPixel.px) < 0.011);
    assert.ok(Math.abs(portalTarget.py - portalPixel.py) < 0.011);
    const portalItem = layer.always.find((item) => item.prefab === "initial_portal")!;
    assert.ok(
      portalItem.points.some((point) => {
        const px = point[0] ?? Number.NaN;
        const py = point[1] ?? Number.NaN;
        return Math.abs(px - portalPixel.px) < 0.011 && Math.abs(py - portalPixel.py) < 0.011;
      }),
    );
  });

  await test("renderWorld 输出 4 种 PNG、元数据、目标点与 49 个图标缓存", async () => {
    const iconsDir = path.join(TMP_ROOT, "icons");
    const input = makeSmallWorld();
    const result = await renderWorld(input, {
      mapId: 7,
      iconsDir,
      now: "2026-12-20T03:00:00.000Z",
      importedAt: "2026-12-20T03:00:00.000Z",
    });
    assert.equal(result.record.width, 100);
    assert.equal(result.record.tile_width, 20);
    assert.equal(result.record.boss_count, 5);
    assert.equal(result.record.initial_portal, 1);
    assert.equal(result.record.metadata.map_id, 7);
    assert.equal(result.record.metadata.imported_at, "2026-12-20T03:00:00.000Z");
    assert.equal(result.record.metadata.updated_at, "2026-12-20T03:00:00.000Z");
    assert.equal(result.record.metadata.coordinate_mapping.scale, 1.25);
    assert.equal(result.record.metadata.coordinate_mapping.half_width, 40);
    assert.equal(result.record.metadata.terrain_size.tile_count, 400);
    assert.equal(result.record.metadata.world_extent.max_z, 40);
    assert.equal(result.record.metadata.targets.length, 12);
    assert.equal(result.layer.map_id, 7);
    expectItems(result.record.metadata.stats, result.layer);
    assert.equal(result.imageSizes.icon_size, 128);
    assert.deepEqual(result.imageSizes.clean, { width: 100, height: 100 });
    assert.deepEqual(result.imageSizes.preview, { width: 100, height: 100 });
    assert.deepEqual(result.imageSizes.thumb, { width: 100, height: 100 });
    pngSize(result.buffers.clean, { width: 100, height: 100 });
    pngSize(result.buffers.annotated, { width: 100, height: 100 });
    pngSize(result.buffers.preview, { width: 100, height: 100 });
    pngSize(result.buffers.thumb, { width: 100, height: 100 });
    assert.ok(!result.buffers.clean.equals(result.buffers.annotated), "标注图应叠加实体图标/标签");
    const meta = await sharp(result.buffers.annotated).metadata();
    assert.equal(meta.format, "png");
    assert.equal(meta.width, 100);
    const files = await readdir(iconsDir);
    assert.equal(files.filter((file) => file.endsWith(".png")).length, 49);
    const icon = await ensureEntityIcon("独眼巨鹿", iconsDir);
    assert.equal(icon.prefab, "deerclops");
    assert.equal(icon.filePath, path.join(iconsDir, "deerclops.png"));
    pngSize(icon.buffer, { width: 128, height: 128 });
    await assert.rejects(() => ensureEntityIcon("并不存在的实体", iconsDir), /未知实体/);
    const weird = await ensureEntityIcon(
      { prefab: "../../evil", name: "测试", group: "其他", color: "#123456", glyph: "测", always: false },
      iconsDir,
    );
    assert.ok(
      path.resolve(weird.filePath).startsWith(path.resolve(iconsDir) + path.sep),
      "非内置实体图标必须落在 iconsDir 内",
    );
  });

  await test("固定标记不参与分组筛选，但 always 数据可直接取用", async () => {
    const normalized = normalizeWorldInput(makeSmallWorld());
    const layer = createEntityLayer(normalized, 1);
    const fixed = layer.groups.find((group) => group.key === "固定标记")!;
    assert.equal(fixed.items.length, 7);
    assert.ok(fixed.items.every((item: LayerItem) => item.always));
    assert.deepEqual(layer.always.map((item) => item.prefab).sort(), fixed.items.map((item) => item.prefab).sort());
  });

  if (!UNIT_ONLY) {
    // 全新克隆 / 仅源码包可能不含 captures、build；测试前按确定性生成器补齐。
    if (!existsSync(path.join(ROOT, "captures", "manifest.json")) || !existsSync(path.join(ROOT, "build", "sandbox_411444463.json"))) {
      console.log("  未找到 captures/ 或 build/ 演示夹具，先运行 scripts/generate_fixtures.ts …");
      const gen = spawnSync(
        process.execPath,
        ["--disable-warning=ExperimentalWarning", path.join(ROOT, "scripts", "generate_fixtures.ts")],
        { cwd: ROOT, stdio: "inherit" },
      );
      if (gen.status !== 0) throw new Error(`演示夹具生成失败（${String(gen.status ?? gen.signal ?? "unknown")}）`);
    }

    // ── Fixtures ──────────────────────────────────────────────────────────
    section("离线夹具（captures / build / sample）");

    await test("captures/tiledefs.txt 与 150 条地块定义逐字节一致", async () => {
      const actual = await readFile(path.join(ROOT, "captures", "tiledefs.txt"), "utf8");
      assert.equal(actual.replace(/\r\n/g, "\n"), TILEDEFS_TEXT);
      assert.equal(actual.trim().split("\n").length, 150);
    });

    await test("captures 原始地块与捕获文件结构正确（VRSN、346×346、zlib、hash 后缀）", async () => {
      const raw = await readFile(path.join(ROOT, "captures", "sandbox_tiles_raw.bin"));
      assert.ok(raw.length >= 8 + 346 * 346 * 2);
      assert.equal(raw.subarray(0, 4).toString("ascii"), "VRSN");
      assert.equal(raw.readUInt16LE(4), 346);
      assert.equal(raw.readUInt16LE(6), 346);
      const text = await readFile(path.join(ROOT, "captures", "sandbox_enter_room_rsp.txt"), "utf8");
      assert.ok(text.length > 100_000 && text.length < 400_000, `EnterRoomRsp 大小接近真实捕获（实际 ${text.length} 字符）`);
      assert.match(text.trim(), /:\s*[0-9a-zA-Z_-]+\s*$/);
      const first = text.indexOf("{");
      const last = text.lastIndexOf("}");
      assert.ok(first >= 0 && last > first);
      const parsed = JSON.parse(text.slice(first, last + 1)) as any;
      assert.equal(String(parsed.masterroleid), "411444463");
      assert.equal(String(parsed.roomid), "411444463100001");
      assert.equal(parsed.roomtype, "World_Personal");
      assert.equal(typeof parsed.world.tiles, "string");
      const inflated = inflateSync(Buffer.from(parsed.world.tiles, "base64"));
      assert.equal(inflated.subarray(0, 4).toString("ascii"), "VRSN");
      assert.equal(inflated.readUInt16LE(4), 346);
      assert.equal(inflated.readUInt16LE(6), 346);
      assert.ok(inflated.equals(raw), "EnterRoomRsp 的 world.tiles 应解压为 sandbox_tiles_raw.bin");
      const ents = JSON.parse(await readFile(path.join(ROOT, "captures", "sandbox_world_ents.json"), "utf8")) as Record<string, unknown[]>;
      assert.ok(Array.isArray(ents.initial_portal) && ents.initial_portal.length === 1);
      assert.ok(Array.isArray(ents.deerclops));
    });

    await test("captures/sandbox_jhcap 四类原始捕获齐全且 WorldEntsInfoNtf 可解压", async () => {
      const dir = path.join(ROOT, "captures", "sandbox_jhcap");
      const files = await readdir(dir);
      for (const prefix of ["ChangeWorld_", "EnterRoomRsp_", "WorldEntsInfoNtf_", "TileNtf_"]) {
        assert.ok(files.some((file) => file.startsWith(prefix) && file.endsWith(".json")), `缺少 ${prefix}*.json`);
      }
      // The fixture deliberately contains an older discovery batch; select the latest by timestamp.
      const entsFile = files
        .filter((file) => file.startsWith("WorldEntsInfoNtf_") && file.endsWith(".json"))
        .sort()
        .at(-1)!;
      const entsPath = path.join(dir, entsFile);
      const entsStat = await stat(entsPath);
      assert.ok(entsStat.size > 40_000, `WorldEntsInfoNtf 体量偏小（${entsStat.size} bytes）`);
      const rawText = await readFile(entsPath, "utf8");
      const parsed = JSON.parse(rawText.slice(rawText.indexOf("{"), rawText.lastIndexOf("}") + 1)) as any;
      assert.equal(typeof parsed.dWorlddata, "string");
      const decoded = JSON.parse(inflateSync(Buffer.from(parsed.dWorlddata, "base64")).toString("utf8")) as Record<string, unknown[]>;
      assert.ok(Array.isArray(decoded.sapling));
      assert.ok(Array.isArray(decoded.initial_portal));
    });

    await test("build/sandbox_411444463.json：346×346、1730 输出、BOSS=5、portal=1、49 项全覆盖", async () => {
      const raw = JSON.parse(await readFile(path.join(ROOT, "build", "sandbox_411444463.json"), "utf8")) as WorldInput;
      const world = normalizeWorldInput(raw);
      assert.equal(world.room_id, "411444463");
      assert.equal(world.roomtype, "World_Personal");
      assert.equal(world.room_kind, "sandbox");
      assert.equal(world.tile_width, 346);
      assert.equal(world.tile_height, 346);
      assert.equal(world.rows.length, 346);
      assert.equal(world.rows[0]?.length, 346);
      const stats = computeStats(world);
      assert.equal(stats.width, 1730);
      assert.equal(stats.height, 1730);
      assert.equal(stats.scale, 1.25);
      assert.equal(stats.boss_count, 5);
      assert.equal(stats.initial_portal, 1);
      assert.equal(stats.always_count, 7);
      assert.equal(stats.out_of_bounds_entities, 0);
      // The converter strips unregistered prefabs; their existence is recorded in source.
      assert.equal(stats.unregistered_entities, 0, "build 已经过转换器过滤，只保留 CATALOG 实体");
      assert.ok(stats.entity_count >= 100 && stats.entity_count <= 400, `可见实体数量合理（实际 ${stats.entity_count}）`);
      assert.equal(stats.unique_prefabs, 49);
      for (const entry of CATALOG_ENTRIES) {
        assert.ok((stats.item_counts[entry.prefab] ?? 0) >= 1, `${entry.prefab}（${entry.name}）至少应有 1 个实体`);
      }
      const layer = createEntityLayer(world, 3);
      expectItems(stats, layer);
      assert.equal(layer.groups.find((group) => group.key === "世界 BOSS")?.entity_count, 5);
      assert.equal(layer.always.find((item) => item.prefab === "initial_portal")?.count, 1);
      // Raw capture rows are stored south→north; build rows[0] must be the last raw row.
      const rawBytes = await readFile(path.join(ROOT, "captures", "sandbox_tiles_raw.bin"));
      const lowByteAt = (rowFromSouth: number, col: number): number => rawBytes[8 + (rowFromSouth * 346 + col) * 2]!;
      for (const col of [0, 173, 345]) {
        assert.equal(world.rows[0]?.[col], lowByteAt(345, col), "rows[0] 对应最北（最南存储的最后一行）");
        assert.equal(world.rows[345]?.[col], lowByteAt(0, col), "rows[345] 对应最南");
      }
      assert.ok(raw.source && typeof raw.source === "object");
      const sourceInfo = raw.source as Record<string, any>;
      assert.ok(
        Number(sourceInfo.dropped_entities?.unregistered_prefab ?? 0) > 0,
        "source.dropped_entities.unregistered_prefab 应记录被过滤的未登记实体",
      );
      assert.ok(
        sourceInfo.unregistered_prefabs && Object.keys(sourceInfo.unregistered_prefabs).length > 0,
        "source.unregistered_prefabs 应列出被过滤的 prefab",
      );
      assert.ok(raw.world.tile_size === 4 && raw.world.pixel_per_tile === 5);
    });

    await test("sample/ 两份小样例：家园在前、地底在后，均有常显标记与实体", async () => {
      const files = (await readdir(path.join(ROOT, "sample"))).filter((name) => name.endsWith(".json")).sort();
      assert.ok(files.length >= 2, "至少两份样例");
      const homeName = files.find((name) => name.toLowerCase().includes("home"));
      const caveName = files.find((name) => name.toLowerCase().includes("cave"));
      assert.ok(homeName, "应有 home_*.json 样例");
      assert.ok(caveName, "应有 cave_*.json 样例");
      const home = normalizeWorldInput(JSON.parse(await readFile(path.join(ROOT, "sample", homeName!), "utf8")));
      const cave = normalizeWorldInput(JSON.parse(await readFile(path.join(ROOT, "sample", caveName!), "utf8")));
      assert.equal(home.room_kind, "home");
      assert.equal(cave.room_kind, "cave");
      assert.notEqual(home.room_id, cave.room_id);
      assert.notEqual(home.room_id, "411444463");
      for (const [world, label] of [
        [home, "家园"],
        [cave, "地底"],
      ] as const) {
        assert.ok(world.tile_width >= 60 && world.tile_width <= 100, `${label} 样例尺寸应在 60–100 格`);
        assert.ok(world.tile_width <= 100 && world.tile_height <= 100, `${label} 样例保持轻量`);
        const stats = computeStats(world);
        assert.equal(stats.always_count, 7, `${label} 样例应含 7 个常显标记`);
        assert.ok(stats.entity_count >= 20 && stats.entity_count <= 120, `${label} 样例实体数量合理（${stats.entity_count}）`);
        assert.equal(stats.out_of_bounds_entities, 0);
        assert.ok(stats.boss_count >= 1, `${label} 样例至少 1 个 BOSS`);
        const layer = createEntityLayer(world, 0);
        expectItems(stats, layer);
      }
    });

    // ── HTTP API integration ──────────────────────────────────────────────
    section("HTTP API 集成与持久化");

    const serverData = path.join(TMP_ROOT, "api-data");
    const serverIcons = path.join(TMP_ROOT, "api-icons");
    const buildPayload = JSON.parse(
      await readFile(path.join(ROOT, "build", "sandbox_411444463.json"), "utf8"),
    ) as WorldInput;
    const atlas = createAtlasServer({
      rootDir: ROOT,
      dataDir: serverData,
      iconsDir: serverIcons,
      samplesDir: path.join(ROOT, "sample"),
      staticDir: path.join(ROOT, "static"),
      port: 0,
      quiet: true,
      seed: true,
    });
    let baseUrl = "";
    try {
      const started = await atlas.start();
      baseUrl = started.url;

      await test("空库首次启动自动导入 2 份样例（id=1 家园，id=2 地底）", async () => {
        const metaResp = await jsonRequest(baseUrl, "/api/meta");
        assert.equal(metaResp.status, 200);
        const meta = await jsonBody(metaResp);
        assert.equal(meta.maps, 2);
        assert.equal(meta.rooms, 2);
        assert.equal(meta.map_count, 2);
        assert.equal(meta.room_count, 2);
        const listResp = await jsonRequest(baseUrl, "/api/maps");
        assert.equal(listResp.status, 200);
        const list = await jsonBody(listResp);
        assert.equal(list.total, 2);
        assert.equal(list.items.length, 2);
        assert.deepEqual(list.maps, list.items);
        assert.equal(list.totalPages, 1);
        assert.equal(list.items[0].id, 2, "列表按 updated_at / id 倒序");
        assert.equal(list.items[0].room_kind, "cave");
        assert.equal(list.items[1].id, 1);
        assert.equal(list.items[1].room_kind, "home");
        assert.match(list.items[0].thumb_url, /\/api\/maps\/2\/image\?kind=thumb/);
        assert.ok(list.items[0].images.clean && list.items[0].images.annotated);
      });

      await test("地图详情、metadata 与 entity-layer 结构", async () => {
        const detail = await jsonBody(await jsonRequest(baseUrl, "/api/maps/1"));
        assert.equal(detail.map.id, 1);
        assert.equal(detail.map.name, detail.map.world_name);
        assert.equal(detail.map.metadata.map_id, 1);
        assert.equal(detail.map.width, detail.map.tile_width * 5);
        const metadata = await jsonBody(await jsonRequest(baseUrl, "/api/maps/1/metadata"));
        assert.equal(metadata.map_id, 1);
        assert.equal(metadata.scale, 1.25);
        assert.equal(metadata.width, detail.map.width);
        assert.equal(metadata.height, detail.map.height);
        assert.equal(metadata.tile_width, detail.map.tile_width);
        assert.equal(metadata.coordinate_mapping.origin, "bottom-left");
        assert.equal(metadata.targets.length, 7 + metadata.boss_count);
        const layer = await jsonBody(await jsonRequest(baseUrl, "/api/maps/1/entity-layer"));
        assert.equal(layer.map_id, 1);
        assert.equal(layer.groups.length, 6);
        assert.equal(layer.group_item_count, 49);
        assert.equal(layer.always_count, 7);
        assert.equal(layer.always.length, 7);
        assert.equal(layer.total_entities, metadata.stats.entity_count);
        assert.equal(layer.groups.reduce((sum: number, group: any) => sum + group.items.length, 0), 49);
      });

      await test("样例图片（clean/annotated/preview/thumb）、下载头、ETag 304 与 HEAD", async () => {
        const detail = await jsonBody(await jsonRequest(baseUrl, "/api/maps/1"));
        const w = detail.map.width;
        const h = detail.map.height;
        const cleanResp = await jsonRequest(baseUrl, "/api/maps/1/image?kind=clean");
        assert.equal(cleanResp.status, 200);
        assert.equal(cleanResp.headers.get("content-type"), "image/png");
        const cleanBuf = Buffer.from(await cleanResp.arrayBuffer());
        pngSize(cleanBuf, { width: w, height: h });
        const annotatedResp = await jsonRequest(baseUrl, "/api/maps/1/image?kind=annotated");
        const annotatedBuf = Buffer.from(await annotatedResp.arrayBuffer());
        pngSize(annotatedBuf, { width: w, height: h });
        assert.ok(!cleanBuf.equals(annotatedBuf));
        const previewMeta = await sharp(Buffer.from(await (await jsonRequest(baseUrl, "/api/maps/1/image?kind=preview")).arrayBuffer())).metadata();
        assert.equal(Math.max(previewMeta.width ?? 0, previewMeta.height ?? 0), Math.min(960, Math.max(w, h)));
        const thumbMeta = await sharp(Buffer.from(await (await jsonRequest(baseUrl, "/api/maps/1/image?kind=thumb")).arrayBuffer())).metadata();
        assert.equal(Math.max(thumbMeta.width ?? 0, thumbMeta.height ?? 0), Math.min(320, Math.max(w, h)));
        const downloadResp = await jsonRequest(baseUrl, "/api/maps/1/image?kind=annotated&download=1");
        assert.match(downloadResp.headers.get("content-disposition") ?? "", /^attachment; filename="jh-atlas-.*-annotated\.png"/);
        const etag = annotatedResp.headers.get("etag");
        assert.ok(etag);
        const cached = await jsonRequest(baseUrl, "/api/maps/1/image?kind=annotated", { headers: { "If-None-Match": etag! } });
        assert.equal(cached.status, 304);
        await cached.arrayBuffer();
        const head = await fetch(`${baseUrl}/api/maps/1/image?kind=clean`, { method: "HEAD" });
        assert.equal(head.status, 200);
        assert.equal(Number(head.headers.get("content-length")), cleanBuf.length);
        assert.equal((await head.arrayBuffer()).byteLength, 0);
        const badKind = await jsonRequest(baseUrl, "/api/maps/1/image?kind=huge");
        assert.equal(badKind.status, 400);
        assert.match((await jsonBody(badKind)).error, /不支持的图片类型/);
      });

      await test("实体字标图标：prefab / 中文名均可，未知返回 404", async () => {
        const byPrefab = await jsonRequest(baseUrl, "/entity-icons/deerclops.png");
        assert.equal(byPrefab.status, 200);
        assert.equal(byPrefab.headers.get("content-type"), "image/png");
        pngSize(Buffer.from(await byPrefab.arrayBuffer()), { width: 128, height: 128 });
        const byName = await jsonRequest(baseUrl, `/entity-icons/${encodeURIComponent("独眼巨鹿")}.png`);
        assert.equal(byName.status, 200);
        pngSize(Buffer.from(await byName.arrayBuffer()), { width: 128, height: 128 });
        const missing = await jsonRequest(baseUrl, "/entity-icons/not-a-prefab.png");
        assert.equal(missing.status, 404);
        assert.equal(typeof (await jsonBody(missing)).error, "string");
      });

      await test("静态页面与 OSD 资源可访问；API 404/405、坏导入的错误格式", async () => {
        const home = await jsonRequest(baseUrl, "/");
        assert.equal(home.status, 200);
        assert.match(home.headers.get("content-type") ?? "", /text\/html/);
        const html = await home.text();
        assert.match(html, /app\.js|app\.css|openseadragon/);
        const css = await jsonRequest(baseUrl, "/app.css");
        assert.equal(css.status, 200);
        assert.match(css.headers.get("content-type") ?? "", /text\/css/);
        await css.arrayBuffer();
        const osd = await jsonRequest(baseUrl, "/openseadragon.min.js");
        assert.equal(osd.status, 200);
        assert.ok((await osd.text()).length > 100_000);
        const navImage = await jsonRequest(baseUrl, "/osd-images/zoomin_rest.png");
        assert.equal(navImage.status, 200);
        await navImage.arrayBuffer();
        const notFound = await jsonRequest(baseUrl, "/api/nope");
        assert.equal(notFound.status, 404);
        assert.equal(typeof (await jsonBody(notFound)).error, "string");
        const methodNotAllowed = await jsonRequest(baseUrl, "/api/meta", { method: "POST" });
        assert.equal(methodNotAllowed.status, 405);
        assert.equal(methodNotAllowed.headers.get("allow"), "GET");
        const badMethod = await jsonRequest(baseUrl, "/api/maps", { method: "PUT" });
        assert.equal(badMethod.status, 405);
        const noMap = await jsonRequest(baseUrl, "/api/maps/9999");
        assert.equal(noMap.status, 404);
        assert.equal(typeof (await jsonBody(noMap)).error, "string");
        const badId = await jsonRequest(baseUrl, "/api/maps/abc");
        assert.equal(badId.status, 400);
        const badJson = await postJson(baseUrl, "/api/maps/import", "{not json");
        assert.equal(badJson.status, 400);
        assert.equal(typeof (await jsonBody(badJson)).error, "string");
        const emptyBody = await fetch(`${baseUrl}/api/maps/import`, { method: "POST", body: "" });
        assert.equal(emptyBody.status, 400);
        const invalid = await postJson(baseUrl, "/api/maps/import", {});
        assert.equal(invalid.status, 400);
        const invalidBody = await jsonBody(invalid);
        assert.equal(typeof invalidBody.error, "string");
        assert.ok(Array.isArray(invalidBody.details) && invalidBody.details.length > 0);
        const traversal = await jsonRequest(baseUrl, "/..%2Fpackage.json");
        assert.equal(traversal.status, 404);
        assert.equal((await jsonBody(await jsonRequest(baseUrl, "/api/meta"))).maps, 2, "坏请求不应污染地图库");
      });

      await test("导入基准世界：201、map.id=3、width=1730、BOSS=5、portal=1", async () => {
        const response = await postJson(baseUrl, "/api/maps/import", buildPayload);
        assert.equal(response.status, 201);
        const body = await jsonBody(response);
        assert.equal(body.map.id, 3);
        assert.equal(body.map.room_id, "411444463");
        assert.equal(body.updated, false);
        assert.equal(body.width, 1730);
        assert.equal(body.height, 1730);
        assert.equal(body.boss_count, 5);
        assert.equal(body.initial_portal, 1);
        assert.equal(body.stats.width, 1730);
        assert.equal(body.map.metadata.map_id, 3);
        assert.equal(body.map.metadata.boss_count, 5);
        assert.equal(body.map.tile_width, 346);
        assert.equal(body.map.tile_height, 346);
        assert.equal(body.stats.raw_entity_count, buildPayload.entities.length);
        assert.equal(body.map.images.clean, "/api/maps/3/image?kind=clean");
        const layer = await jsonBody(await jsonRequest(baseUrl, "/api/maps/3/entity-layer"));
        assert.equal(layer.groups.length, 6);
        assert.equal(layer.group_item_count, 49);
        assert.equal(layer.always_count, 7);
        assert.equal(layer.map_id, 3);
        assert.equal(layer.total_entities, body.stats.entity_count);
        assert.equal(layer.groups.find((group: any) => group.key === "世界 BOSS").entity_count, 5);
        assert.equal(layer.always.find((item: any) => item.prefab === "initial_portal").count, 1);
        const allItems = layer.groups.flatMap((group: any) => group.items) as any[];
        assert.equal(allItems.length, 49);
        assert.ok(allItems.every((item) => item.count >= 1));
        assert.equal(allItems.reduce((sum, item) => sum + item.points.length, 0), layer.total_entities);
        for (const item of allItems) {
        for (const point of item.points as number[][]) {
          const x = point[0] ?? Number.NaN;
          const y = point[1] ?? Number.NaN;
          assert.ok(x >= 0 && x <= 1730 && y >= 0 && y <= 1730);
        }
        }
        const meta = await jsonBody(await jsonRequest(baseUrl, "/api/maps"));
        assert.equal(meta.total, 3);
        assert.equal(meta.items[0].id, 3);
        assert.equal(meta.totalPages, 1);
        const byRoom = await jsonBody(await jsonRequest(baseUrl, "/api/maps?room_id=411444463"));
        assert.equal(byRoom.total, 1);
        assert.equal(byRoom.items[0].id, 3);
        const byQuery = await jsonBody(await jsonRequest(baseUrl, `/api/maps?q=${encodeURIComponent("411444463")}`));
        assert.equal(byQuery.total, 1);
        const noMatch = await jsonBody(await jsonRequest(baseUrl, "/api/maps?room_id=000000"));
        assert.equal(noMatch.total, 0);
        assert.deepEqual(noMatch.items, []);
        const page1 = await jsonBody(await jsonRequest(baseUrl, "/api/maps?page=1&limit=1"));
        assert.equal(page1.total, 3);
        assert.equal(page1.totalPages, 3);
        assert.equal(page1.items.length, 1);
        assert.equal(page1.items[0].id, 3);
        const page2 = await jsonBody(await jsonRequest(baseUrl, "/api/maps?page=2&limit=1"));
        assert.equal(page2.items[0].id, 2);
        const metaAfter = await jsonBody(await jsonRequest(baseUrl, "/api/meta"));
        assert.equal(metaAfter.maps, 3);
        assert.equal(metaAfter.rooms, 3);
      });

      await test("基准 metadata：比例、地形尺寸、目标点（7 常显 + 5 BOSS）与像素对应", async () => {
        const metadata = await jsonBody(await jsonRequest(baseUrl, "/api/maps/3/metadata"));
        assert.equal(metadata.map_id, 3);
        assert.equal(metadata.width, 1730);
        assert.equal(metadata.height, 1730);
        assert.equal(metadata.tile_width, 346);
        assert.equal(metadata.tile_height, 346);
        assert.equal(metadata.tile_size, 4);
        assert.equal(metadata.pixel_per_tile, 5);
        assert.equal(metadata.scale, 1.25);
        assert.equal(metadata.room_id, "411444463");
        assert.deepEqual(metadata.terrain_size, { tile_width: 346, tile_height: 346, tile_count: 119716 });
        assert.equal(metadata.world_extent.min_x, -692);
        assert.equal(metadata.world_extent.max_x, 692);
        assert.equal(metadata.coordinate_mapping.scale, 1.25);
        assert.equal(metadata.coordinate_mapping.half_width, 692);
        assert.equal(metadata.coordinate_mapping.half_height, 692);
        assert.match(metadata.coordinate_mapping.site_x, /692/);
        assert.match(metadata.coordinate_mapping.pixel_x, /1\.25/);
        assert.equal(metadata.stats.width, 1730);
        assert.equal(metadata.stats.boss_count, 5);
        assert.equal(metadata.stats.initial_portal, 1);
        assert.equal(metadata.targets.length, 12);
        const kinds = metadata.targets.reduce((acc: Record<string, number>, target: any) => {
          acc[target.kind] = (acc[target.kind] ?? 0) + 1;
          return acc;
        }, {});
        assert.deepEqual(kinds, { initial_portal: 1, landmark: 6, boss: 5 });
        const layer = await jsonBody(await jsonRequest(baseUrl, "/api/maps/3/entity-layer"));
        for (const target of metadata.targets) {
          const item = layer.groups.flatMap((group: any) => group.items).find((candidate: any) => candidate.prefab === target.prefab);
          assert.ok(item, `layer 中应有 ${target.prefab}`);
          assert.ok(
            item.points.some((point: number[]) => {
              const x = point[0] ?? Number.NaN;
              const y = point[1] ?? Number.NaN;
              return Math.abs(x - target.px) < 0.011 && Math.abs(y - target.py) < 0.011;
            }),
            `${target.name} 的目标点应出现在动态图层`,
          );
          const expectedPx = (target.world_x + 692) * 1.25;
          const expectedPy = (692 - target.world_z) * 1.25;
          assert.ok(Math.abs(target.px - expectedPx) < 0.011, `${target.name} px 公式`);
          assert.ok(Math.abs(target.py - expectedPy) < 0.011, `${target.name} py 公式`);
        }
      });

      await test("基准图片四件套：1730/1730/960/320、标注与净图不同、下载与 304", async () => {
        const clean = Buffer.from(await (await jsonRequest(baseUrl, "/api/maps/3/image?kind=clean")).arrayBuffer());
        const annotated = Buffer.from(await (await jsonRequest(baseUrl, "/api/maps/3/image?kind=annotated")).arrayBuffer());
        const preview = Buffer.from(await (await jsonRequest(baseUrl, "/api/maps/3/image?kind=preview")).arrayBuffer());
        const thumb = Buffer.from(await (await jsonRequest(baseUrl, "/api/maps/3/image?kind=thumb")).arrayBuffer());
        pngSize(clean, { width: 1730, height: 1730 });
        pngSize(annotated, { width: 1730, height: 1730 });
        pngSize(preview, { width: 960, height: 960 });
        pngSize(thumb, { width: 320, height: 320 });
        assert.ok(!clean.equals(annotated), "标注图应叠加图标与标签");
        assert.ok(clean.length > 50_000 && annotated.length > 50_000);
        const cleanResp = await jsonRequest(baseUrl, "/api/maps/3/image?kind=clean&download=1");
        assert.match(cleanResp.headers.get("content-disposition") ?? "", /^attachment; filename="jh-atlas-411444463-clean\.png"/);
        await cleanResp.arrayBuffer();
        const annotatedResp = await jsonRequest(baseUrl, "/api/maps/3/image?kind=annotated");
        const etag = annotatedResp.headers.get("etag")!;
        await annotatedResp.arrayBuffer();
        const cached = await jsonRequest(baseUrl, "/api/maps/3/image?kind=annotated", { headers: { "If-None-Match": etag } });
        assert.equal(cached.status, 304);
        await cached.arrayBuffer();
        const hash = createHash("sha1").update(clean).update(annotated).digest("hex").slice(0, 12);
        const detail = await jsonBody(await jsonRequest(baseUrl, "/api/maps/3"));
        assert.equal(detail.map.version, hash);
        assert.ok(await stat(path.join(serverData, "images", "3", "annotated.png")));
        assert.ok(await stat(path.join(serverData, "layers", "3.json")));
      });

      await test("重复导入同一 roomid 执行更新，不新增 id", async () => {
        const before = await jsonBody(await jsonRequest(baseUrl, "/api/maps/3"));
        const response = await postJson(baseUrl, "/api/maps/import", buildPayload);
        assert.equal(response.status, 201);
        const body = await jsonBody(response);
        assert.equal(body.map.id, 3);
        assert.equal(body.updated, true);
        assert.equal(body.map.created_at, before.map.created_at);
        assert.ok(body.map.updated_at >= before.map.updated_at);
        assert.equal(body.map.metadata.imported_at, before.map.metadata.imported_at);
        assert.equal(body.map.width, 1730);
        const meta = await jsonBody(await jsonRequest(baseUrl, "/api/meta"));
        assert.equal(meta.maps, 3);
        const layer = await jsonBody(await jsonRequest(baseUrl, "/api/maps/3/entity-layer"));
        assert.equal(layer.group_item_count, 49);
        assert.equal(layer.always_count, 7);
        const img = await jsonRequest(baseUrl, "/api/maps/3/image?kind=annotated");
        assert.equal(img.status, 200);
        pngSize(Buffer.from(await img.arrayBuffer()), { width: 1730, height: 1730 });
        assert.equal((await readdir(path.join(serverData, "images"))).filter((name) => name.startsWith(".tmp-")).length, 0);
      });

      await test("P0：更新前自动归档快照，列表/回滚可还原旧记录与图片图层", async () => {
        const history = await jsonBody(await jsonRequest(baseUrl, "/api/maps/3/history"));
        assert.equal(history.map_id, 3);
        assert.ok(history.snapshots.length >= 1, "重复导入更新前应自动归档旧状态");
        const snap = history.snapshots[0];
        assert.equal(snap.reason, "before-update");
        assert.equal(snap.has_images, true);
        assert.equal(snap.entity_count, 197);
        assert.match(snap.snapshot_id, /^\d{8}-\d{6}-\d{3}/);
        const currentMap = (await jsonBody(await jsonRequest(baseUrl, "/api/maps/3"))).map;
        const rolled = await postJson(baseUrl, "/api/maps/3/rollback", { snapshot_id: snap.snapshot_id });
        assert.equal(rolled.status, 200);
        const rolledBody = await jsonBody(rolled);
        assert.equal(rolledBody.ok, true);
        assert.equal(rolledBody.restored_from, snap.snapshot_id);
        assert.equal(rolledBody.map.updated_at, snap.updated_at, "回滚应还原旧快照的快照时间");
        assert.notEqual(rolledBody.map.updated_at, currentMap.updated_at);
        const layer = await jsonBody(await jsonRequest(baseUrl, "/api/maps/3/entity-layer"));
        assert.equal(layer.group_item_count, 49);
        const img = await jsonRequest(baseUrl, "/api/maps/3/image?kind=annotated");
        assert.equal(img.status, 200);
        pngSize(Buffer.from(await img.arrayBuffer()), { width: 1730, height: 1730 });
        const after = await jsonBody(await jsonRequest(baseUrl, "/api/maps/3/history"));
        assert.ok(after.snapshots.some((item: any) => item.reason === "before-rollback"), "回滚前也自动备份，回滚可撤销");
        const bad = await postJson(baseUrl, "/api/maps/3/rollback", { snapshot_id: "../../etc" });
        assert.equal(bad.status, 400);
        const missing = await postJson(baseUrl, "/api/maps/3/rollback", { snapshot_id: "20990101-000000-000" });
        assert.equal(missing.status, 404);
      });

      await test("P0：连接设置持久化、体检失败可读且有修复提示", async () => {
        const initial = await jsonBody(await jsonRequest(baseUrl, "/api/live/settings"));
        assert.ok(initial.config.adbPath, "应返回默认 ADB 路径");
        assert.ok(Array.isArray(initial.candidates) && initial.candidates.length > 0);
        const put = await fetch(`${baseUrl}/api/live/settings`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ adbPath: "C:\\no-such-adb-dir\\adb.exe", adbDevice: "emulator-9998" }),
        });
        assert.equal(put.status, 200);
        const saved = await jsonBody(put);
        assert.equal(saved.config.adbPath, "C:\\no-such-adb-dir\\adb.exe");
        const again = await jsonBody(await jsonRequest(baseUrl, "/api/live/settings"));
        assert.equal(again.config.adbDevice, "emulator-9998");
        assert.equal(again.saved.adbPath, "C:\\no-such-adb-dir\\adb.exe");
        const onDisk = JSON.parse(await readFile(path.join(serverData, "settings.json"), "utf8"));
        assert.equal(onDisk.live.adbDevice, "emulator-9998");

        const preflight = await jsonBody(await postJson(baseUrl, "/api/live/preflight", {
          adbPath: "C:\\no-such-adb-dir\\adb.exe",
          device: "emulator-5554",
        }));
        assert.equal(preflight.ok, false);
        assert.equal(preflight.steps[0].id, "adb-path");
        assert.equal(preflight.steps[0].status, "fail");
        assert.match(preflight.steps[0].hint, /雷电|adb\.exe/);
        assert.ok(Array.isArray(preflight.candidates) && preflight.candidates.length > 0);

        const empty = await fetch(`${baseUrl}/api/live/settings`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ adbPath: "", adbDevice: "emulator-5554" }),
        });
        assert.equal(empty.status, 400);

        // 跨站请求（Origin 不匹配 / Sec-Fetch-Site: cross-site）必须被拒绝。
        const evilOrigin = await fetch(`${baseUrl}/api/live/preflight`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
          body: JSON.stringify({ adbPath: "C:\\no-such-adb-dir\\adb.exe" }),
        });
        assert.equal(evilOrigin.status, 403);
        const crossSite = await fetch(`${baseUrl}/api/meta`, { headers: { "Sec-Fetch-Site": "cross-site" } });
        assert.equal(crossSite.status, 403);
        const oldGet = await fetch(`${baseUrl}/api/live/preflight?adbPath=x`);
        assert.equal(oldGet.status, 405);
        assert.equal(evilOrigin.headers.get("content-type")?.includes("application/json"), true);
      });
    } finally {
      await atlas.close().catch(() => undefined);
    }

    await test("重启后索引、图片与动态图层仍可用（不会重复播种样例）", async () => {
      const restarted = createAtlasServer({
        rootDir: ROOT,
        dataDir: serverData,
        iconsDir: serverIcons,
        samplesDir: path.join(ROOT, "sample"),
        staticDir: path.join(ROOT, "static"),
        port: 0,
        quiet: true,
        seed: true,
      });
      try {
        const started = await restarted.start();
        const meta = await jsonBody(await jsonRequest(started.url, "/api/meta"));
        assert.equal(meta.maps, 3);
        assert.equal(meta.rooms, 3);
        const layer = await jsonBody(await jsonRequest(started.url, "/api/maps/3/entity-layer"));
        assert.equal(layer.group_item_count, 49);
        assert.equal(layer.always_count, 7);
        const image = await jsonRequest(started.url, "/api/maps/3/image?kind=clean");
        assert.equal(image.status, 200);
        pngSize(Buffer.from(await image.arrayBuffer()), { width: 1730, height: 1730 });
        const list = await jsonBody(await jsonRequest(started.url, "/api/maps?room_id=411444463"));
        assert.equal(list.total, 1);
        assert.equal(list.items[0].id, 3);
      } finally {
        await restarted.close().catch(() => undefined);
      }
    });

    await test("DELETE 删除地图、图片目录与图层；再次删除 404；重建可复用 id=3", async () => {
      const atlas2 = createAtlasServer({
        rootDir: ROOT,
        dataDir: serverData,
        iconsDir: serverIcons,
        samplesDir: path.join(ROOT, "sample"),
        staticDir: path.join(ROOT, "static"),
        port: 0,
        quiet: true,
        seed: true,
      });
      try {
        const started = await atlas2.start();
        const base = started.url;
        assert.ok(await stat(path.join(serverData, "images", "3", "clean.png")));
        const deleted = await fetch(`${base}/api/maps/3`, { method: "DELETE" });
        assert.equal(deleted.status, 200);
        const body = await jsonBody(deleted);
        assert.deepEqual(body, { ok: true, id: 3, deleted: "411444463" });
        const after = await jsonRequest(base, "/api/maps/3");
        assert.equal(after.status, 404);
        await assert.rejects(() => access(path.join(serverData, "images", "3")));
        await assert.rejects(() => access(path.join(serverData, "layers", "3.json")));
        const again = await fetch(`${base}/api/maps/3`, { method: "DELETE" });
        assert.equal(again.status, 404);
        assert.equal((await jsonBody(await jsonRequest(base, "/api/meta"))).maps, 2);
        const list = await jsonBody(await jsonRequest(base, "/api/maps"));
        assert.equal(list.total, 2);
        const reimport = await postJson(base, "/api/maps/import", buildPayload);
        assert.equal(reimport.status, 201);
        const imported = await jsonBody(reimport);
        assert.equal(imported.map.id, 3);
        assert.equal(imported.updated, false);
        assert.equal(imported.boss_count, 5);
      } finally {
        await atlas2.close().catch(() => undefined);
      }
    });
  }
} finally {
  await rm(TMP_ROOT, { recursive: true, force: true }).catch(() => undefined);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  process.exitCode = 1;
}
