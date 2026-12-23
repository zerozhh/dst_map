import { createHash } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import {
  GROUPS,
  SCHEMA_VERSION,
  type CatalogEntry,
  type CatalogTuple,
  type CoordinateMapping,
  type EntityLayer,
  type GroupCount,
  type GroupName,
  type ImageSizes,
  type LayerGroup,
  type LayerItem,
  type MapMetadata,
  type MapRecord,
  type NormalizedEntity,
  type NormalizedWorld,
  type RenderResult,
  type RoomKind,
  type TargetPoint,
  type TileDefinition,
  type WorldEntityInput,
  type WorldInput,
  type WorldStats,
} from "./types.ts";
import {
  LAND_TILES,
  WATER_TILE_DEFS,
  getLiveTileColor,
  getTileColor,
  getTileDefinition,
  isKnownLiveTile,
  isKnownTile,
  isLiveWaterTile,
  isWaterTile,
  shadeHex,
} from "./tiles.ts";

/**
 * prefab → [中文名, 分组, "#颜色"].
 *
 * To annotate a new creature, boss or resource, add one row here. A group must
 * be one of GROUPS. Every `固定标记` entry is automatically "always visible"
 * in the dynamic layer.
 *
 * Counts verified by src/test.ts and the acceptance fixtures:
 *   资源点 16 + 生物/怪物 15 + 大理石线索 4 + 世界 BOSS 5 + 固定标记 7 + 其他 2 = 49
 *   固定标记 = 7 always-shown items.
 */
export const CATALOG: Readonly<Record<string, CatalogTuple>> = {
  // ── 资源点（16）───────────────────────────────────────────────
  sapling: ["树苗", "资源点", "#7fae65"],
  berrybush: ["浆果丛", "资源点", "#b56f88"],
  berrybush2: ["多汁浆果丛", "资源点", "#8f5d9e"],
  grass: ["草簇", "资源点", "#a9b765"],
  reeds: ["芦苇", "资源点", "#c2b278"],
  carrot_planted: ["胡萝卜", "资源点", "#d88a4e"],
  mushroom_red: ["红蘑菇", "资源点", "#c95b52"],
  mushroom_green: ["绿蘑菇", "资源点", "#5fa77c"],
  mushroom_blue: ["蓝蘑菇", "资源点", "#5d83c2"],
  evergreen: ["常青树", "资源点", "#3e7d60"],
  deciduoustree: ["落叶树", "资源点", "#b77b4f"],
  marsh_tree: ["沼泽树", "资源点", "#657b63"],
  twiggy_tree: ["多枝树", "资源点", "#9a8b55"],
  pond: ["池塘", "资源点", "#579bb0"],
  beehive: ["野生蜂巢", "资源点", "#d9aa4b"],
  rock1: ["岩石", "资源点", "#979186"],

  // ── 生物/怪物（15）────────────────────────────────────────────
  spider: ["蜘蛛", "生物/怪物", "#765b8a"],
  spider_warrior: ["蜘蛛战士", "生物/怪物", "#8e556b"],
  hound: ["猎犬", "生物/怪物", "#c0674f"],
  firehound: ["红猎犬", "生物/怪物", "#d9543f"],
  icehound: ["蓝猎犬", "生物/怪物", "#5a98c7"],
  pigman: ["猪人", "生物/怪物", "#c98b6b"],
  pigguard: ["猪人守卫", "生物/怪物", "#b27056"],
  bunnyman: ["兔人", "生物/怪物", "#d5ad86"],
  beefalo: ["皮弗娄牛", "生物/怪物", "#9a7558"],
  tallbird: ["高脚鸟", "生物/怪物", "#6e9cb4"],
  frog: ["青蛙", "生物/怪物", "#7da95b"],
  tentacle: ["触手", "生物/怪物", "#875e90"],
  walrus: ["海象", "生物/怪物", "#7d95b5"],
  merm: ["鱼人", "生物/怪物", "#4f9a8d"],
  rock_lobster: ["岩石龙虾", "生物/怪物", "#b9885b"],

  // ── 大理石线索（4）────────────────────────────────────────────
  marble_pillar: ["大理石柱", "大理石线索", "#c9b58b"],
  marble_statue: ["大理石雕像", "大理石线索", "#b8a479"],
  marble_tree: ["大理石树", "大理石线索", "#d2c29e"],
  marble_obelisk: ["大理石方尖碑", "大理石线索", "#a99a84"],

  // ── 世界 BOSS（5）─────────────────────────────────────────────
  deerclops: ["独眼巨鹿", "世界 BOSS", "#6da4c1"],
  bearger: ["熊獾", "世界 BOSS", "#b56f46"],
  dragonfly: ["龙蝇", "世界 BOSS", "#d4513d"],
  beequeen: ["蜂王", "世界 BOSS", "#d4a134"],
  klaus: ["克劳斯", "世界 BOSS", "#a85668"],

  // ── 固定标记（7，全部常显）───────────────────────────────────
  initial_portal: ["初始传送门", "固定标记", "#e8b34d"],
  cave_entrance: ["洞穴入口", "固定标记", "#7d9087"],
  cave_exit: ["洞穴出口", "固定标记", "#9c8b75"],
  wormhole: ["虫洞", "固定标记", "#a06aa4"],
  touchstone: ["试金石", "固定标记", "#d6955f"],
  pig_king: ["猪王", "固定标记", "#c78f99"],
  moonbase: ["月台", "固定标记", "#7ca3c9"],

  // ── 其他（2）──────────────────────────────────────────────────
  gravestone: ["墓碑", "其他", "#8d8a9c"],
  skeleton: ["骸骨", "其他", "#c1b8a4"],
};

export const ALWAYS_GROUP: GroupName = "固定标记";

export const GROUP_COLORS: Readonly<Record<GroupName, string>> = {
  资源点: "#9ab36b",
  "生物/怪物": "#d28a64",
  大理石线索: "#d6c39c",
  "世界 BOSS": "#dc6b5d",
  固定标记: "#e8bd68",
  其他: "#ad9bc4",
};

/** Curated single-character marks; falls back to the first CJK character of the name. */
const GLYPH_OVERRIDES: Readonly<Record<string, string>> = {
  sapling: "苗",
  berrybush: "莓",
  berrybush2: "浆",
  grass: "草",
  reeds: "苇",
  carrot_planted: "萝",
  mushroom_red: "红",
  mushroom_green: "绿",
  mushroom_blue: "蓝",
  evergreen: "杉",
  deciduoustree: "阔",
  marsh_tree: "沼",
  twiggy_tree: "枝",
  pond: "池",
  beehive: "蜂",
  rock1: "岩",
  spider: "蛛",
  spider_warrior: "战",
  hound: "犬",
  firehound: "炎",
  icehound: "冰",
  pigman: "猪",
  pigguard: "卫",
  bunnyman: "兔",
  beefalo: "牛",
  tallbird: "鸟",
  frog: "蛙",
  tentacle: "触",
  walrus: "象",
  merm: "鱼",
  rock_lobster: "虾",
  marble_pillar: "柱",
  marble_statue: "像",
  marble_tree: "树",
  marble_obelisk: "碑",
  deerclops: "鹿",
  bearger: "熊",
  dragonfly: "龙",
  beequeen: "王",
  klaus: "克",
  initial_portal: "门",
  cave_entrance: "入",
  cave_exit: "出",
  wormhole: "虫",
  touchstone: "石",
  pig_king: "猪",
  moonbase: "月",
  gravestone: "墓",
  skeleton: "骸",
};

function deriveGlyph(prefab: string, name: string): string {
  const curated = GLYPH_OVERRIDES[prefab];
  if (curated) return curated;
  const cjk = Array.from(name).find((char) => /[\u3400-\u9fff]/.test(char));
  return cjk ?? Array.from(name)[0] ?? "?";
}

export const CATALOG_ENTRIES: readonly CatalogEntry[] = Object.entries(CATALOG).map(([prefab, tuple]) => {
  const [name, group, color] = tuple;
  return {
    prefab,
    name,
    group,
    color,
    glyph: deriveGlyph(prefab, name),
    always: group === ALWAYS_GROUP,
  };
});

const ENTRY_BY_PREFAB = new Map(CATALOG_ENTRIES.map((entry) => [entry.prefab, entry]));
const ENTRY_BY_NAME = new Map(CATALOG_ENTRIES.map((entry) => [entry.name, entry]));

export function getCatalogEntry(prefab: string): CatalogEntry | undefined {
  return ENTRY_BY_PREFAB.get(prefab);
}

/** Resolve either a prefab key (case-insensitive) or a Chinese display name. */
export function resolveCatalogEntry(nameOrPrefab: string): CatalogEntry | undefined {
  const raw = nameOrPrefab.trim();
  return (
    ENTRY_BY_PREFAB.get(raw) ??
    ENTRY_BY_PREFAB.get(raw.toLowerCase()) ??
    ENTRY_BY_NAME.get(raw)
  );
}

export const ALWAYS_ENTRIES: readonly CatalogEntry[] = CATALOG_ENTRIES.filter((entry) => entry.always);

const WORLD_CATALOG_INDEX = new WeakMap<NormalizedWorld, Map<string, CatalogEntry>>();

function catalogEntriesFor(world: NormalizedWorld): readonly CatalogEntry[] {
  return world.catalog ?? CATALOG_ENTRIES;
}

function catalogEntryFor(world: NormalizedWorld, prefab: string): CatalogEntry | undefined {
  if (!world.catalog) return ENTRY_BY_PREFAB.get(prefab);
  let index = WORLD_CATALOG_INDEX.get(world);
  if (!index) {
    index = new Map(world.catalog.map((entry) => [entry.prefab, entry]));
    WORLD_CATALOG_INDEX.set(world, index);
  }
  return index.get(prefab);
}

function alwaysEntriesFor(world: NormalizedWorld): readonly CatalogEntry[] {
  return catalogEntriesFor(world).filter((entry) => entry.always);
}

// ─────────────────────────────────────────────────────────────────────────────
// Validation & normalization
// ─────────────────────────────────────────────────────────────────────────────

export class WorldValidationError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(issues[0] ?? "世界数据校验失败");
    this.name = "WorldValidationError";
    this.issues = issues;
  }
}

const MAX_ISSUES = 24;
const MAX_TILES_PER_SIDE = 1024;
const MAX_RENDER_SIDE = 8192;
const MAX_ENTITIES = 20_000;
/** prefab 名只允许 ASCII 字母数字与 `_ . -`，禁止路径分隔符和 `..`。 */
const PREFAB_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;

export function isValidPrefabName(value: string): boolean {
  return PREFAB_NAME_RE.test(value) && !value.includes("..");
}

/** 非内置目录的图标缓存文件名只用安全 slug + prefab 哈希，绝不使用原始 prefab 拼路径。 */
function safeIconSlug(prefab: string): string {
  const slug = prefab
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48) || "entity";
  return `${slug}-${createHash("sha1").update(prefab).digest("hex").slice(0, 12)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function scalarId(value: unknown): string | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

function safeInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) return null;
  return value;
}

export function roomKindFor(roomtype: string): RoomKind {
  const lower = roomtype.trim().toLowerCase();
  if (lower.includes("personal") || lower.includes("sandbox") || lower.includes("沙盒")) return "sandbox";
  if (lower.includes("home") || lower.includes("家园")) return "home";
  if (lower.includes("cave") || lower.includes("地底") || lower.includes("洞穴")) return "cave";
  return "unknown";
}

export function roomLabelFor(roomtype: string): string {
  switch (roomKindFor(roomtype)) {
    case "sandbox":
      return "沙盒世界";
    case "home":
      return "家园";
    case "cave":
      return "地底";
    default:
      return "未知世界";
  }
}

function pushIssue(issues: string[], message: string): void {
  if (issues.length < MAX_ISSUES) issues.push(message);
}

/**
 * Validate an untrusted JSON value and fill defaults. Throws
 * WorldValidationError with human-readable, field-specific Chinese messages.
 */
export function normalizeWorldInput(input: unknown): NormalizedWorld {
  const issues: string[] = [];
  if (!isRecord(input)) {
    throw new WorldValidationError(["世界数据必须是一个 JSON 对象"]);
  }

  if (input.schema !== undefined && input.schema !== SCHEMA_VERSION) {
    pushIssue(issues, `不支持的 schema：${String(input.schema)}（应为 ${SCHEMA_VERSION}）`);
  }

  const roomIdRaw = input.room_id ?? input.masterroleid;
  const roomId = scalarId(roomIdRaw);
  if (!roomId) {
    pushIssue(issues, "缺少 room_id（或 masterroleid），无法确定网站房间号");
  } else if (roomId.length > 64 || /[\u0000-\u001f\u007f]/.test(roomId)) {
    pushIssue(issues, "room_id 长度不能超过 64，且不能包含控制字符");
  }
  const masterroleid = scalarId(input.masterroleid) ?? roomId ?? "";

  let roomid: string | null = null;
  if (input.roomid !== undefined && input.roomid !== null) {
    roomid = scalarId(input.roomid);
    if (!roomid) pushIssue(issues, "roomid 必须是非空字符串或数字");
    else if (roomid.length > 96) pushIssue(issues, "roomid 长度不能超过 96");
  }

  let roomtype = "World_Unknown";
  if (input.roomtype !== undefined) {
    if (typeof input.roomtype !== "string" || input.roomtype.trim().length === 0) {
      pushIssue(issues, "roomtype 必须是非空字符串");
    } else {
      roomtype = input.roomtype.trim().slice(0, 64);
    }
  }
  const roomKind = roomKindFor(roomtype);
  const roomLabel = roomLabelFor(roomtype);

  // Canonical payload nests terrain in `world`; flat top-level fields are
  // accepted as a convenience. `tiles` is accepted as an alias of `rows`.
  const worldRaw: Record<string, unknown> | null = isRecord(input.world)
    ? input.world
    : Array.isArray(input.rows) || Array.isArray(input.tiles)
      ? input
      : null;
  if (!worldRaw) {
    pushIssue(issues, "缺少 world 对象（需包含 width、height、rows）");
  }

  const widthValue = safeInt(worldRaw?.width);
  const heightValue = safeInt(worldRaw?.height);
  let tileWidth = 0;
  let tileHeight = 0;
  if (widthValue === null || widthValue < 1 || widthValue > MAX_TILES_PER_SIDE) {
    pushIssue(issues, `world.width 必须是 1–${MAX_TILES_PER_SIDE} 的整数`);
  } else {
    tileWidth = widthValue;
  }
  if (heightValue === null || heightValue < 1 || heightValue > MAX_TILES_PER_SIDE) {
    pushIssue(issues, `world.height 必须是 1–${MAX_TILES_PER_SIDE} 的整数`);
  } else {
    tileHeight = heightValue;
  }

  const tileSize = worldRaw?.tile_size === undefined ? 4 : safeInt(worldRaw.tile_size);
  if (tileSize === null || tileSize < 1 || tileSize > 32) {
    pushIssue(issues, "world.tile_size 必须是 1–32 的整数（默认 4）");
  }
  const pixelPerTile = worldRaw?.pixel_per_tile === undefined ? 5 : safeInt(worldRaw.pixel_per_tile);
  if (pixelPerTile === null || pixelPerTile < 1 || pixelPerTile > 32) {
    pushIssue(issues, "world.pixel_per_tile 必须是 1–32 的整数（默认 5）");
  }
  const safeTileSize = tileSize ?? 4;
  const safePixelPerTile = pixelPerTile ?? 5;
  if (
    tileWidth > 0 &&
    tileHeight > 0 &&
    (tileWidth * safePixelPerTile > MAX_RENDER_SIDE || tileHeight * safePixelPerTile > MAX_RENDER_SIDE)
  ) {
    pushIssue(
      issues,
      `渲染尺寸过大（${tileWidth * safePixelPerTile}×${tileHeight * safePixelPerTile}），每边最多 ${MAX_RENDER_SIDE} 像素`,
    );
  }

  const rawRows = Array.isArray(worldRaw?.rows)
    ? worldRaw.rows
    : Array.isArray(worldRaw?.tiles)
      ? worldRaw.tiles
      : null;
  const rows: number[][] = [];
  if (!rawRows) {
    pushIssue(issues, "world.rows 必须是二维地块数组");
  } else if (tileWidth > 0 && tileHeight > 0) {
    if (rawRows.length !== tileHeight) {
      pushIssue(issues, `world.rows 行数 ${rawRows.length} 与 world.height ${tileHeight} 不一致`);
    }
    const rowsToCheck = Math.min(rawRows.length, tileHeight);
    for (let r = 0; r < rowsToCheck; r += 1) {
      const rawRow = rawRows[r];
      if (!Array.isArray(rawRow)) {
        pushIssue(issues, `world.rows[${r}] 必须是数组`);
        rows.push([]);
        continue;
      }
      if (rawRow.length !== tileWidth) {
        pushIssue(issues, `world.rows[${r}] 列数 ${rawRow.length} 与 world.width ${tileWidth} 不一致`);
      }
      const cleanRow: number[] = new Array<number>(tileWidth).fill(0);
      let firstBadColumn = -1;
      let firstBadValue: unknown;
      const columnsToCheck = Math.min(rawRow.length, tileWidth);
      for (let c = 0; c < columnsToCheck; c += 1) {
        const value: unknown = rawRow[c];
        if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 255) {
          if (firstBadColumn === -1) {
            firstBadColumn = c;
            firstBadValue = value;
          }
          continue;
        }
        cleanRow[c] = value;
      }
      if (firstBadColumn !== -1) {
        pushIssue(
          issues,
          `world.rows[${r}][${firstBadColumn}] 必须是 0–255 的整数（收到 ${JSON.stringify(firstBadValue)}）`,
        );
      }
      rows.push(cleanRow);
    }
    if (rawRows.length > tileHeight) {
      // Extra rows are already reported by the count mismatch above.
    }
  }

  const rawEntities = Array.isArray(input.entities) ? input.entities : null;
  const entities: NormalizedEntity[] = [];
  if (!rawEntities) {
    pushIssue(issues, "entities 必须为实体数组");
  } else {
    if (rawEntities.length > MAX_ENTITIES) {
      pushIssue(issues, `entities 数量 ${rawEntities.length} 超过上限 ${MAX_ENTITIES}`);
    }
    const countToCheck = Math.min(rawEntities.length, MAX_ENTITIES);
    for (let i = 0; i < countToCheck; i += 1) {
      const rawEntity = rawEntities[i];
      if (!isRecord(rawEntity)) {
        pushIssue(issues, `entities[${i}] 必须是对象`);
        continue;
      }
      const prefab = typeof rawEntity.prefab === "string" ? rawEntity.prefab.trim() : "";
      if (!prefab) {
        pushIssue(issues, `entities[${i}].prefab 必须是非空字符串`);
        continue;
      }
      if (!isValidPrefabName(prefab)) {
        pushIssue(issues, `entities[${i}].prefab 名称无效（只允许字母、数字、下划线、点和连字符，最多 80 字符，且不能包含 ".."）`);
        continue;
      }
      const x = rawEntity.x;
      const z = rawEntity.z;
      if (typeof x !== "number" || !Number.isFinite(x)) {
        pushIssue(issues, `entities[${i}].x 必须是有限数字`);
        continue;
      }
      if (typeof z !== "number" || !Number.isFinite(z)) {
        pushIssue(issues, `entities[${i}].z 必须是有限数字`);
        continue;
      }
      if (rawEntity.exist !== undefined && typeof rawEntity.exist !== "boolean") {
        pushIssue(issues, `entities[${i}].exist 必须是布尔值`);
        continue;
      }
      entities.push({ ...rawEntity, prefab, x, z });
    }
  }

  let capturedAt: string | null = null;
  if (input.captured_at !== undefined && input.captured_at !== null && input.captured_at !== "") {
    if (typeof input.captured_at !== "string") {
      pushIssue(issues, "captured_at 必须是 ISO 时间字符串");
    } else {
      const parsed = new Date(input.captured_at);
      if (Number.isNaN(parsed.getTime())) {
        pushIssue(issues, "captured_at 不是有效的时间字符串");
      } else {
        capturedAt = parsed.toISOString();
      }
    }
  }

  let worldName = "";
  const rawName = input.world_name ?? input.name;
  if (rawName !== undefined && rawName !== null) {
    if (typeof rawName !== "string") {
      pushIssue(issues, "world_name 必须是字符串");
    } else {
      worldName = rawName.trim();
      if (worldName.length > 80) {
        pushIssue(issues, "world_name 长度不能超过 80");
        worldName = worldName.slice(0, 80);
      }
    }
  }
  if (!worldName) {
    worldName = roomKind === "unknown" ? `未命名世界 · ${roomId ?? "未知房间"}` : `${roomLabel} · ${roomId ?? "未知房间"}`;
  }

  if (input.source !== undefined && !isRecord(input.source)) {
    pushIssue(issues, "source 必须是对象");
  }
  const source: Record<string, unknown> = isRecord(input.source) ? { ...input.source } : {};

  // Optional per-world display catalogue (used by the live-capture import so
  // the offline demo keeps its built-in 49-entry CATALOG unchanged).
  let catalog: CatalogEntry[] | null = null;
  if (input.catalog !== undefined) {
    if (!isRecord(input.catalog)) {
      pushIssue(issues, "catalog 必须为 prefab → [中文名, 分组, 颜色] 的对象");
    } else {
      const rawEntries = Object.entries(input.catalog);
      if (rawEntries.length === 0) pushIssue(issues, "catalog 不能为空");
      if (rawEntries.length > 500) pushIssue(issues, "catalog 条目过多（最多 500）");
      const parsedEntries: CatalogEntry[] = [];
      for (const [prefab, rawTuple] of rawEntries) {
        if (!prefab.trim() || prefab.length > 80 || !isValidPrefabName(prefab.trim())) {
          pushIssue(issues, `catalog 的 prefab 名无效：${JSON.stringify(prefab).slice(0, 60)}（只允许字母、数字、下划线、点和连字符，且不能包含 ".."）`);
          continue;
        }
        if (!Array.isArray(rawTuple) || rawTuple.length < 3) {
          pushIssue(issues, `catalog["${prefab}"] 必须是 [中文名, 分组, "#颜色"]`);
          continue;
        }
        const [rawName, rawGroup, rawColor] = rawTuple as unknown[];
        if (typeof rawName !== "string" || rawName.trim().length === 0) {
          pushIssue(issues, `catalog["${prefab}"] 的中文名必须是非空字符串`);
          continue;
        }
        if (typeof rawGroup !== "string" || !(GROUPS as readonly string[]).includes(rawGroup)) {
          pushIssue(issues, `catalog["${prefab}"] 的分组必须是 ${GROUPS.join(" / ")} 之一`);
          continue;
        }
        if (typeof rawColor !== "string" || !/^#[0-9a-fA-F]{6}$/.test(rawColor)) {
          pushIssue(issues, `catalog["${prefab}"] 的颜色必须是 #rrggbb`);
          continue;
        }
        const name = rawName.trim().slice(0, 24);
        parsedEntries.push({
          prefab,
          name,
          group: rawGroup as GroupName,
          color: rawColor.toLowerCase(),
          glyph: deriveGlyph(prefab, name),
          always: rawGroup === ALWAYS_GROUP,
        });
      }
      catalog = parsedEntries;
    }
  }

  if (issues.length > 0 || !roomId) {
    throw new WorldValidationError(issues.length > 0 ? issues : ["世界数据校验失败"]);
  }

  return {
    schema: SCHEMA_VERSION,
    room_id: roomId,
    masterroleid,
    roomid,
    roomtype,
    room_kind: roomKind,
    room_type_label: roomLabel,
    world_name: worldName,
    captured_at: capturedAt,
    tile_width: tileWidth,
    tile_height: tileHeight,
    tile_size: safeTileSize,
    pixel_per_tile: safePixelPerTile,
    scale: safePixelPerTile / safeTileSize,
    rows,
    entities,
    raw_entity_count: rawEntities?.length ?? 0,
    catalog,
    source,
  };
}

/** Backwards-friendly alias used by tests/tools. */
export const validateWorldData = normalizeWorldInput;

// ─────────────────────────────────────────────────────────────────────────────
// Coordinate math, statistics & dynamic layer
// ─────────────────────────────────────────────────────────────────────────────

export interface WorldGeometry {
  tile_width: number;
  tile_height: number;
  tile_size: number;
  pixel_per_tile: number;
}

export interface PixelPosition {
  /** Shifted website coordinates (origin bottom-left, y up). */
  x: number;
  y: number;
  /** Full-resolution image coordinates (origin top-left, y down). */
  px: number;
  py: number;
  world_x: number;
  world_z: number;
}

export function worldToPixel(geometry: WorldGeometry, worldX: number, worldZ: number): PixelPosition {
  const halfWidth = (geometry.tile_width * geometry.tile_size) / 2;
  const halfHeight = (geometry.tile_height * geometry.tile_size) / 2;
  const scale = geometry.pixel_per_tile / geometry.tile_size;
  const x = worldX + halfWidth;
  const y = worldZ + halfHeight;
  return {
    x,
    y,
    px: x * scale,
    py: (geometry.tile_height * geometry.tile_size - y) * scale,
    world_x: worldX,
    world_z: worldZ,
  };
}

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  const rounded = Math.round((value + Number.EPSILON) * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function geometryOf(world: NormalizedWorld): WorldGeometry {
  return {
    tile_width: world.tile_width,
    tile_height: world.tile_height,
    tile_size: world.tile_size,
    pixel_per_tile: world.pixel_per_tile,
  };
}

interface VisibleEntity {
  entity: NormalizedEntity;
  entry: CatalogEntry;
  x: number;
  y: number;
  px: number;
  py: number;
}

function visibleEntities(world: NormalizedWorld): VisibleEntity[] {
  const geometry = geometryOf(world);
  const halfWidth = (world.tile_width * world.tile_size) / 2;
  const halfHeight = (world.tile_height * world.tile_size) / 2;
  const visible: VisibleEntity[] = [];
  for (const entity of world.entities) {
    if (entity.exist === false) continue;
    const entry = catalogEntryFor(world, entity.prefab);
    if (!entry) continue;
    if (Math.abs(entity.x) > halfWidth + 1e-9 || Math.abs(entity.z) > halfHeight + 1e-9) continue;
    const position = worldToPixel(geometry, entity.x, entity.z);
    visible.push({ entity, entry, x: position.x, y: position.y, px: position.px, py: position.py });
  }
  return visible;
}

export function computeStats(world: NormalizedWorld): WorldStats {
  const livePalette = isLivePaletteWorld(world);
  let landTiles = 0;
  let waterTiles = 0;
  let unknownTiles = 0;
  for (const row of world.rows) {
    for (const id of row) {
      if (livePalette ? isKnownLiveTile(id) : isKnownTile(id)) {
        if (livePalette ? isLiveWaterTile(id) : isWaterTile(id)) waterTiles += 1;
        else landTiles += 1;
      } else {
        unknownTiles += 1;
      }
    }
  }

  const halfWidth = (world.tile_width * world.tile_size) / 2;
  const halfHeight = (world.tile_height * world.tile_size) / 2;
  const itemCounts: Record<string, number> = {};
  const catalogEntries = catalogEntriesFor(world);
  for (const entry of catalogEntries) itemCounts[entry.prefab] = 0;

  let visibleCount = 0;
  let unregistered = 0;
  let outOfBounds = 0;
  let bosses = 0;
  let portal = 0;
  let alwaysCount = 0;
  const groupCounts = Object.fromEntries(GROUPS.map((group) => [group, 0])) as Record<GroupName, number>;

  for (const entity of world.entities) {
    const entry = catalogEntryFor(world, entity.prefab);
    if (!entry) {
      unregistered += 1;
      continue;
    }
    if (entity.exist === false) continue;
    if (Math.abs(entity.x) > halfWidth + 1e-9 || Math.abs(entity.z) > halfHeight + 1e-9) {
      outOfBounds += 1;
      continue;
    }
    visibleCount += 1;
    itemCounts[entry.prefab] = (itemCounts[entry.prefab] ?? 0) + 1;
    groupCounts[entry.group] += 1;
    if (entry.group === "世界 BOSS") bosses += 1;
    if (entry.prefab === "initial_portal") portal += 1;
    if (entry.always) alwaysCount += 1;
  }

  const groups: GroupCount[] = GROUPS.map((group) => ({
    key: group,
    name: group,
    color: GROUP_COLORS[group],
    item_count: catalogEntries.filter((entry) => entry.group === group).length,
    entity_count: groupCounts[group],
  }));
  const uniquePrefabs = Object.values(itemCounts).filter((count) => count > 0).length;
  const width = world.tile_width * world.pixel_per_tile;
  const height = world.tile_height * world.pixel_per_tile;

  return {
    width,
    height,
    tile_width: world.tile_width,
    tile_height: world.tile_height,
    tile_size: world.tile_size,
    pixel_per_tile: world.pixel_per_tile,
    scale: world.scale,
    tile_count: world.tile_width * world.tile_height,
    land_tiles: landTiles,
    water_tiles: waterTiles,
    unknown_tiles: unknownTiles,
    raw_entity_count: world.raw_entity_count,
    entity_count: visibleCount,
    visible_entities: visibleCount,
    unregistered_entities: unregistered,
    out_of_bounds_entities: outOfBounds,
    boss_count: bosses,
    initial_portal: portal,
    always_count: alwaysCount,
    groups,
    group_counts: groupCounts,
    item_counts: itemCounts,
    unique_prefabs: uniquePrefabs,
  };
}

/**
 * Dynamic layer payload: 6 groups / 49 grouped items (including the 7
 * always-visible 固定标记 items, which are also returned in `always`).
 */
export function createEntityLayer(world: NormalizedWorld, mapId: number): EntityLayer {
  const itemsByPrefab = new Map<string, LayerItem>();
  const catalogEntries = catalogEntriesFor(world);
  for (const entry of catalogEntries) {
    itemsByPrefab.set(entry.prefab, {
      prefab: entry.prefab,
      name: entry.name,
      group: entry.group,
      color: entry.color,
      glyph: entry.glyph,
      always: entry.always,
      count: 0,
      points: [],
    });
  }

  let totalEntities = 0;
  for (const visible of visibleEntities(world)) {
    const item = itemsByPrefab.get(visible.entry.prefab);
    if (!item) continue;
    item.points.push([roundTo(visible.px, 2), roundTo(visible.py, 2)]);
    item.count += 1;
    totalEntities += 1;
  }

  const groups: LayerGroup[] = GROUPS.map((group) => {
    const items = catalogEntries.filter((entry) => entry.group === group)
      .map((entry) => itemsByPrefab.get(entry.prefab))
      .filter((item): item is LayerItem => Boolean(item));
    return {
      key: group,
      name: group,
      color: GROUP_COLORS[group],
      item_count: items.length,
      entity_count: items.reduce((sum, item) => sum + item.count, 0),
      items,
    };
  });

  const always = (groups.find((group) => group.key === ALWAYS_GROUP)?.items ?? []).slice();
  const itemCounts: Record<string, number> = {};
  for (const item of itemsByPrefab.values()) itemCounts[item.prefab] = item.count;
  const width = world.tile_width * world.pixel_per_tile;
  const height = world.tile_height * world.pixel_per_tile;
  const groupItemCount = groups.reduce((sum, group) => sum + group.items.length, 0);

  return {
    map_id: mapId,
    room_id: world.room_id,
    width,
    height,
    image_width: width,
    image_height: height,
    tile_width: world.tile_width,
    tile_height: world.tile_height,
    tile_pixel_size: world.pixel_per_tile,
    scale: world.scale,
    groups,
    always,
    group_item_count: groupItemCount,
    always_count: always.length,
    total_entities: totalEntities,
    total_points: totalEntities,
    item_counts: itemCounts,
  };
}

/** Bosses and always-on landmarks, in full-resolution pixel and world coordinates. */
export function collectTargets(world: NormalizedWorld): TargetPoint[] {
  const visible = visibleEntities(world);
  const catalogEntries = catalogEntriesFor(world);
  const targetPrefabs = [
    ...alwaysEntriesFor(world).map((entry) => entry.prefab),
    ...catalogEntries.filter((entry) => entry.group === "世界 BOSS").map((entry) => entry.prefab),
  ];
  const targets: TargetPoint[] = [];
  for (const prefab of targetPrefabs) {
    for (const item of visible) {
      if (item.entry.prefab !== prefab) continue;
      const kind: TargetPoint["kind"] =
        item.entry.prefab === "initial_portal" ? "initial_portal" : item.entry.group === "世界 BOSS" ? "boss" : "landmark";
      targets.push({
        kind,
        prefab: item.entry.prefab,
        name: item.entry.name,
        group: item.entry.group,
        color: item.entry.color,
        world_x: item.entity.x,
        world_z: item.entity.z,
        x: roundTo(item.x, 3),
        y: roundTo(item.y, 3),
        px: roundTo(item.px, 2),
        py: roundTo(item.py, 2),
      });
    }
  }
  return targets;
}

function coordinateMappingOf(world: NormalizedWorld): CoordinateMapping {
  const halfWidth = (world.tile_width * world.tile_size) / 2;
  const halfHeight = (world.tile_height * world.tile_size) / 2;
  return {
    origin: "bottom-left",
    world_units_per_tile: world.tile_size,
    pixels_per_tile: world.pixel_per_tile,
    scale: world.scale,
    half_width: halfWidth,
    half_height: halfHeight,
    site_x: `x = worldX + ${halfWidth}`,
    site_y: `y = worldZ + ${halfHeight}`,
    pixel_x: `px = x * ${world.scale}`,
    pixel_y: `py = (${world.tile_height * world.tile_size} - y) * ${world.scale}`,
    inverse: `worldX = px / ${world.scale} - ${halfWidth}; worldZ = (${world.tile_height * world.pixel_per_tile} - py) / ${world.scale} - ${halfHeight}`,
  };
}

export function computeWorldVersion(world: NormalizedWorld): string {
  const hash = createHash("sha1");
  hash.update(world.room_id);
  hash.update("\n");
  hash.update(world.roomtype);
  hash.update("\n");
  hash.update(world.world_name);
  hash.update("\n");
  hash.update(`${world.tile_width}x${world.tile_height}/${world.tile_size}/${world.pixel_per_tile}\n`);
  for (const row of world.rows) hash.update(Buffer.from(row));
  hash.update("\n");
  for (const entity of world.entities) {
    hash.update(
      JSON.stringify([
        entity.prefab,
        entity.x,
        entity.z,
        entity.id ?? null,
        entity.exist ?? null,
        entity.build ?? null,
      ]),
    );
    hash.update("\n");
  }
  return hash.digest("hex").slice(0, 12);
}

interface BuildMetadataOptions {
  mapId: number;
  importedAt: string;
  updatedAt: string;
  stats?: WorldStats;
  targets?: TargetPoint[];
}

export function buildMetadata(world: NormalizedWorld, options: BuildMetadataOptions): MapMetadata {
  const stats = options.stats ?? computeStats(world);
  const targets = options.targets ?? collectTargets(world);
  const halfWidth = (world.tile_width * world.tile_size) / 2;
  const halfHeight = (world.tile_height * world.tile_size) / 2;
  return {
    map_id: options.mapId,
    room_id: world.room_id,
    roomid: world.roomid,
    masterroleid: world.masterroleid,
    roomtype: world.roomtype,
    room_kind: world.room_kind,
    room_type_label: world.room_type_label,
    world_name: world.world_name,
    captured_at: world.captured_at,
    imported_at: options.importedAt,
    updated_at: options.updatedAt,
    width: stats.width,
    height: stats.height,
    image_width: stats.width,
    image_height: stats.height,
    tile_width: world.tile_width,
    tile_height: world.tile_height,
    tile_size: world.tile_size,
    pixel_per_tile: world.pixel_per_tile,
    tile_pixel_size: world.pixel_per_tile,
    scale: world.scale,
    terrain_size: {
      tile_width: world.tile_width,
      tile_height: world.tile_height,
      tile_count: world.tile_width * world.tile_height,
    },
    world_extent: {
      min_x: -halfWidth,
      max_x: halfWidth,
      min_z: -halfHeight,
      max_z: halfHeight,
      min_y: -halfHeight,
      max_y: halfHeight,
    },
    coordinate_mapping: coordinateMappingOf(world),
    boss_count: stats.boss_count,
    initial_portal: stats.initial_portal,
    entity_count: stats.entity_count,
    always_count: stats.always_count,
    stats,
    targets,
    source: world.source,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Entity icon badges (SVG → PNG, cached in static/icons)
// ─────────────────────────────────────────────────────────────────────────────

const DEFAULT_ICONS_DIR = fileURLToPath(new URL("../static/icons/", import.meta.url));
export const ICON_SIZE = 128;
const iconBufferCache = new Map<string, Buffer>();

function parseTileColor(hex: string): [number, number, number] {
  const value = hex.replace("#", "");
  return [
    Number.parseInt(value.slice(0, 2), 16),
    Number.parseInt(value.slice(2, 4), 16),
    Number.parseInt(value.slice(4, 6), 16),
  ];
}

function inkFor(color: string): string {
  const [r, g, b] = parseTileColor(color);
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.6 ? "#16221d" : "#fff8e9";
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/**
 * Vector source for an entity "字标" badge. Shapes encode the group:
 * circle (resources), rounded square (creatures), hexagon (marble clues),
 * shield (world bosses), diamond (always-on landmarks), ringed circle (other).
 * Keeping this pure makes it easy to test without writing files.
 */
export function buildEntityIconSvg(entry: CatalogEntry): string {
  const shadow = "#06130f";
  const cream = "#fff2d8";
  const ink = inkFor(entry.color);
  const color = entry.color;
  const glyphSize =
    entry.group === "世界 BOSS" ? 45 : entry.group === "固定标记" ? 46 : entry.group === "其他" ? 48 : 51;
  const pieces: string[] = [];

  switch (entry.group) {
    case "资源点":
      pieces.push(
        `<circle cx="64" cy="67" r="47" fill="${shadow}" fill-opacity="0.36"/>`,
        `<circle cx="64" cy="62" r="47" fill="${color}" stroke="${cream}" stroke-width="5.5"/>`,
        `<circle cx="64" cy="62" r="39" fill="none" stroke="#ffffff" stroke-opacity="0.16" stroke-width="2"/>`,
      );
      break;
    case "生物/怪物":
      pieces.push(
        `<rect x="18" y="21" width="92" height="92" rx="26" fill="${shadow}" fill-opacity="0.36"/>`,
        `<rect x="18" y="16" width="92" height="92" rx="26" fill="${color}" stroke="${cream}" stroke-width="5.5"/>`,
        `<rect x="27" y="25" width="74" height="74" rx="19" fill="none" stroke="#ffffff" stroke-opacity="0.14" stroke-width="2"/>`,
      );
      break;
    case "大理石线索":
      pieces.push(
        `<path d="M64 12 L110 39 L110 87 L64 114 L18 87 L18 39 Z" transform="translate(0 4)" fill="${shadow}" fill-opacity="0.36"/>`,
        `<path d="M64 9 L110 36 L110 86 L64 113 L18 86 L18 36 Z" fill="${color}" stroke="${cream}" stroke-width="5.5" stroke-linejoin="round"/>`,
        `<path d="M64 21 L99 40 L99 82 L64 101 L29 82 L29 40 Z" fill="none" stroke="#ffffff" stroke-opacity="0.24" stroke-width="2" stroke-linejoin="round"/>`,
      );
      break;
    case "世界 BOSS":
      pieces.push(
        `<path d="M64 11 L108 27 L108 67 L95 92 L64 117 L33 92 L20 67 L20 27 Z" transform="translate(0 4)" fill="${shadow}" fill-opacity="0.42"/>`,
        `<path d="M64 8 L108 24 L108 64 L95 89 L64 114 L33 89 L20 64 L20 24 Z" fill="${color}" stroke="#ffe9b8" stroke-width="6" stroke-linejoin="round"/>`,
        `<path d="M64 18 L99 31 L99 61 L88 82 L64 102 L40 82 L29 61 L29 31 Z" fill="none" stroke="#ffffff" stroke-opacity="0.2" stroke-width="2.2" stroke-linejoin="round"/>`,
      );
      break;
    case "固定标记":
      pieces.push(
        `<path d="M64 12 L116 61 L64 114 L12 61 Z" transform="translate(0 4)" fill="${shadow}" fill-opacity="0.42"/>`,
        `<path d="M64 8 L116 60 L64 112 L12 60 Z" fill="${color}" stroke="#fff1cb" stroke-width="6" stroke-linejoin="round"/>`,
        `<path d="M64 20 L103 60 L64 100 L25 60 Z" fill="none" stroke="#ffffff" stroke-opacity="0.25" stroke-width="2.2" stroke-linejoin="round"/>`,
      );
      break;
    default:
      pieces.push(
        `<circle cx="64" cy="67" r="47" fill="${shadow}" fill-opacity="0.36"/>`,
        `<circle cx="64" cy="62" r="47" fill="${color}" stroke="#eee4d0" stroke-width="5.5"/>`,
        `<circle cx="64" cy="62" r="38" fill="none" stroke="#ffffff" stroke-opacity="0.22" stroke-width="2.2" stroke-dasharray="5 5"/>`,
      );
  }

  pieces.push(
    `<text x="64" y="62" text-anchor="middle" dominant-baseline="central" font-family="'Microsoft YaHei','SimHei','Noto Sans SC','PingFang SC',sans-serif" font-weight="800" font-size="${glyphSize}" fill="${ink}">${escapeXml(entry.glyph)}</text>`,
  );

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${ICON_SIZE}" height="${ICON_SIZE}" viewBox="0 0 128 128">`,
    pieces.join(""),
    "</svg>",
  ].join("");
}

export interface EntityIcon {
  prefab: string;
  name: string;
  entry: CatalogEntry;
  buffer: Buffer;
  filePath: string;
}

/**
 * Return the PNG badge for a prefab or Chinese name, generating and caching it
 * in static/icons on first use.
 */
export async function ensureEntityIcon(
  nameOrPrefab: string | CatalogEntry,
  iconsDir: string = DEFAULT_ICONS_DIR,
): Promise<EntityIcon> {
  const entry = typeof nameOrPrefab === "string" ? resolveCatalogEntry(nameOrPrefab) : nameOrPrefab;
  if (!entry) {
    throw new Error(`未知实体：${String(nameOrPrefab)}`);
  }
  const directory = path.resolve(iconsDir);
  // Prefer the canonical demo filename when the badge matches the built-in
  // CATALOG; per-world live entries with different name/colour/group use a
  // content-hashed filename so the demo cache is never overwritten.
  const builtin = ENTRY_BY_PREFAB.get(entry.prefab);
  const sameAsBuiltin =
    builtin !== undefined &&
    builtin.name === entry.name &&
    builtin.group === entry.group &&
    builtin.color === entry.color &&
    builtin.glyph === entry.glyph;
  const fileBase = sameAsBuiltin
    ? entry.prefab
    : `${safeIconSlug(entry.prefab)}__${createHash("sha1")
        .update(`${entry.name}|${entry.group}|${entry.color}|${entry.glyph}`)
        .digest("hex")
        .slice(0, 10)}`;
  const filePath = path.resolve(directory, `${fileBase}.png`);
  const relativeToIcons = path.relative(directory, filePath);
  if (!relativeToIcons || relativeToIcons.startsWith("..") || path.isAbsolute(relativeToIcons)) {
    throw new Error(`非法实体图标文件名：${entry.prefab}`);
  }
  const cacheKey = `${directory}|${fileBase}`;
  let buffer = iconBufferCache.get(cacheKey);
  if (!buffer) {
    try {
      buffer = await readFile(filePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") throw error;
      buffer = await sharp(Buffer.from(buildEntityIconSvg(entry)), { density: 192 })
        .resize(ICON_SIZE, ICON_SIZE)
        .png({ compressionLevel: 9 })
        .toBuffer();
      await mkdir(directory, { recursive: true });
      const temporary = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
      await writeFile(temporary, buffer);
      try {
        await rename(temporary, filePath);
      } catch (renameError) {
        // Another concurrent request may have populated the cache first.
        try {
          buffer = await readFile(filePath);
        } catch {
          throw renameError;
        }
      }
    }
    iconBufferCache.set(cacheKey, buffer);
  }
  return { prefab: entry.prefab, name: entry.name, entry, buffer, filePath };
}

/** Used by tests clean-up / cache invalidation. */
export function clearIconMemoryCache(): void {
  iconBufferCache.clear();
}

// ─────────────────────────────────────────────────────────────────────────────
// Terrain painting
// ─────────────────────────────────────────────────────────────────────────────

const TILE_RGB: Array<[number, number, number]> = Array.from({ length: 256 }, (_, id) => parseTileColor(getTileColor(id)));
const TILE_LUM: number[] = TILE_RGB.map(([r, g, b]) => 0.299 * r + 0.587 * g + 0.114 * b);
const TILE_IS_WATER: boolean[] = Array.from({ length: 256 }, (_, id) => isWaterTile(id));
const TILE_FAMILY: number[] = Array.from({ length: 256 }, (_, id) => {
  if (id >= 1 && id <= LAND_TILES.length) return Math.floor((id - 1) / 15);
  if (TILE_IS_WATER[id]) return 20 + (id - 201);
  return 100 + id;
});

/** 实机图使用游戏真实 GROUND 枚举；演示夹具继续用合成 150 色调色板。 */
function isLivePaletteWorld(world: NormalizedWorld): boolean {
  return world.source?.kind === "live-memory-extraction" || world.source?.tile_palette === "dst-ground";
}
const LIVE_TILE_RGB: Array<[number, number, number]> = Array.from({ length: 256 }, (_, id) => parseTileColor(getLiveTileColor(id)));
const LIVE_TILE_LUM: number[] = LIVE_TILE_RGB.map(([r, g, b]) => 0.299 * r + 0.587 * g + 0.114 * b);
const LIVE_TILE_IS_WATER: boolean[] = Array.from({ length: 256 }, (_, id) => isLiveWaterTile(id));
const LIVE_TILE_FAMILY: number[] = Array.from({ length: 256 }, (_, id) => (id >= 201 && id <= 230 ? 20 + id : id));

// 地下洞穴配色（2026-12-21 15:3x 提亮）：用户反馈原岩洞配色“灰灰的、不如地上明亮”。
// 改为与地表同一亮度与饱和度的清爽配色：空腔用青绿—蓝绿渐变（不再是近黑），
// 洞厅/遗迹用嫩绿、金黄、沙色、珊瑚、薰衣草等鲜明色；仍保留 cavern 的冷色基调与家族区分。
const CAVE_LAND_FAMILIES: Array<[number, number, number]> = [
  [88, 138, 118], // 森林洞厅：清新松绿
  [112, 162, 110], // 苔藓草地：明亮嫩绿
  [188, 166, 102], // 金褐色洞土
  [88, 140, 150], // 潮湿蓝绿
  [142, 148, 156], // 浅岩灰
  [202, 182, 138], // 沙色洞道
  [120, 162, 136], // 青绿
  [178, 124, 124], // 珊瑚/枫色
  [162, 140, 186], // 薰衣草遗迹
  [128, 106, 136], // 紫褐腐殖
];
// 空腔按 tile id 做青绿→深青的层次（类似地表浅湾→深海），整体亮度接近地表海水。
const CAVE_WATER_RGB: Record<number, [number, number, number]> = {
  201: [112, 184, 176],
  202: [84, 158, 162],
  203: [64, 132, 146],
  204: [48, 108, 128],
  205: [78, 138, 144],
  206: [138, 204, 190],
  207: [106, 158, 176],
  230: [44, 88, 108],
};
const CAVE_RIM_RGB: [number, number, number] = [190, 236, 220];

const FOAM_RGB: [number, number, number] = [213, 234, 221];

/** Deterministic 2D hash → [0, 1). */
function hash01(x: number, y: number, seed: number): number {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(seed | 0, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function clampChannel(value: number): number {
  return value < 0 ? 0 : value > 255 ? 255 : Math.round(value);
}

export interface TerrainRaster {
  data: Buffer;
  width: number;
  height: number;
}

/**
 * Paint tile rows into an RGBA raster. Each game tile becomes a
 * pixel_per_tile² block with directional relief, fine grain, coast glints and
 * water foam along land edges. This keeps the map crisp while giving it the
 * painted, tactile character of an expedition chart.
 */
export function renderTerrainBuffer(world: NormalizedWorld, theme: "surface" | "cave" = "surface"): TerrainRaster {
  const cave = theme === "cave";
  const liveSurface = !cave && isLivePaletteWorld(world);
  const tileRgb = liveSurface ? LIVE_TILE_RGB : TILE_RGB;
  const tileLum = liveSurface ? LIVE_TILE_LUM : TILE_LUM;
  const tileIsWater = liveSurface ? LIVE_TILE_IS_WATER : TILE_IS_WATER;
  const tileFamily = liveSurface ? LIVE_TILE_FAMILY : TILE_FAMILY;
  const columns = world.tile_width;
  const rowsCount = world.tile_height;
  const cell = world.pixel_per_tile;
  const width = columns * cell;
  const height = rowsCount * cell;
  const data = Buffer.allocUnsafe(width * height * 4);
  const rows = world.rows;
  const mapSeed = Number.parseInt(computeWorldVersion(world).slice(0, 6), 16) || 1;

  for (let tr = 0; tr < rowsCount; tr += 1) {
    const row = rows[tr] ?? [];
    const rowNorth = tr > 0 ? (rows[tr - 1] ?? []) : null;
    const rowSouth = tr + 1 < rowsCount ? (rows[tr + 1] ?? []) : null;
    for (let tc = 0; tc < columns; tc += 1) {
      const id = row[tc] ?? 0;
      const water = tileIsWater[id] ?? false;
      const family = tileFamily[id] ?? 0;
      let base: [number, number, number];
      if (cave) {
        if (water) {
          base = CAVE_WATER_RGB[id] ?? [64, 132, 146];
        } else {
          const familyColor = CAVE_LAND_FAMILIES[Math.max(0, Math.min(9, family))] ?? CAVE_LAND_FAMILIES[0]!;
          const variant = id >= 1 && id <= 150 ? (id - 1) % 15 : 7;
          const lift = (variant - 7) * 2.2;
          base = [familyColor[0] + lift, familyColor[1] + lift, familyColor[2] + lift];
        }
      } else {
        base = tileRgb[id] ?? tileRgb[0]!;
      }

      const idN = rowNorth ? (rowNorth[tc] ?? id) : id;
      const idS = rowSouth ? (rowSouth[tc] ?? id) : id;
      const idW = tc > 0 ? (row[tc - 1] ?? id) : id;
      const idE = tc + 1 < columns ? (row[tc + 1] ?? id) : id;
      const waterN = tileIsWater[idN] ?? false;
      const waterS = tileIsWater[idS] ?? false;
      const waterW = tileIsWater[idW] ?? false;
      const waterE = tileIsWater[idE] ?? false;

      // Directional light: north/west neighbours read as higher ground.
      const shade =
        ((tileLum[idN] ?? 0) - (tileLum[idS] ?? 0)) * 0.15 +
        ((tileLum[idW] ?? 0) - (tileLum[idE] ?? 0)) * 0.1;
      const tileGrain = (hash01(tc, tr, mapSeed ^ 0x51ed) - 0.5) * 4.2;
      const diffEast = !water && !waterE && tileFamily[idE] !== family;
      const diffSouth = !water && !waterS && tileFamily[idS] !== family;

      for (let ly = 0; ly < cell; ly += 1) {
        const py = tr * cell + ly;
        for (let lx = 0; lx < cell; lx += 1) {
          const px = tc * cell + lx;
          const offset = (py * width + px) * 4;
          const noise = hash01(px, py, mapSeed ^ 0x2f6b) - 0.5;
          let r: number;
          let g: number;
          let b: number;

          if (water) {
            const ripple = Math.sin(px * 0.105 + py * 0.068 + tc * 0.43) * 1.7 + noise * 4.4;
            r = base[0] + ripple;
            g = base[1] + ripple * 1.05;
            b = base[2] + ripple * 0.9;

            // Pale surf hugging every land edge.
            let foam = 0;
            if (!waterN) foam = Math.max(foam, ly === 0 ? 0.68 : ly === 1 ? 0.39 : ly === 2 ? 0.14 : 0);
            if (!waterS) foam = Math.max(foam, ly === cell - 1 ? 0.68 : ly === cell - 2 ? 0.39 : ly === cell - 3 ? 0.14 : 0);
            if (!waterW) foam = Math.max(foam, lx === 0 ? 0.64 : lx === 1 ? 0.35 : lx === 2 ? 0.12 : 0);
            if (!waterE) foam = Math.max(foam, lx === cell - 1 ? 0.64 : lx === cell - 2 ? 0.35 : lx === cell - 3 ? 0.12 : 0);
            if (foam > 0) {
              const strength = cave ? foam * 0.46 : foam;
              const rim = cave ? CAVE_RIM_RGB : FOAM_RGB;
              r += (rim[0] - r) * strength;
              g += (rim[1] - g) * strength;
              b += (rim[2] - b) * strength;
            }
          } else {
            r = base[0] + shade + tileGrain + noise * 8.8;
            g = base[1] + shade + tileGrain + noise * 8.8;
            b = base[2] + shade * 0.9 + tileGrain + noise * 8.0;

            // A thin dark seam where two land families meet, like ink under
            // watercolour. Kept very subtle so it reads as relief, not a grid.
            const seam =
              (lx === cell - 1 && diffEast) || (ly === cell - 1 && diffSouth)
                ? 0.94
                : 1;
            if (seam !== 1) {
              r *= seam;
              g *= seam;
              b *= seam;
            }

            // Sun-bleached coastal rim on the land side.
            let coast = 0;
            if (waterN) coast = Math.max(coast, ly === 0 ? 1 : ly === 1 ? 0.32 : 0);
            if (waterS) coast = Math.max(coast, ly === cell - 1 ? 1 : ly === cell - 2 ? 0.32 : 0);
            if (waterW) coast = Math.max(coast, lx === 0 ? 1 : lx === 1 ? 0.32 : 0);
            if (waterE) coast = Math.max(coast, lx === cell - 1 ? 1 : lx === cell - 2 ? 0.32 : 0);
            if (coast > 0) {
              if (cave) {
                r += 16 * coast;
                g += 22 * coast;
                b += 18 * coast;
              } else {
                r += 20 * coast;
                g += 19 * coast;
                b += 11 * coast;
              }
            }
          }

          data[offset] = clampChannel(r);
          data[offset + 1] = clampChannel(g);
          data[offset + 2] = clampChannel(b);
          data[offset + 3] = 255;
        }
      }
    }
  }

  return { data, width, height };
}

// ─────────────────────────────────────────────────────────────────────────────
// Annotated overlay & full render pipeline
// ─────────────────────────────────────────────────────────────────────────────

function iconSizeFor(entry: CatalogEntry): number {
  if (entry.group === "世界 BOSS") return 52;
  if (entry.always) return 44;
  if (entry.group === "其他") return 32;
  return 30;
}

function priorityFor(entry: CatalogEntry): number {
  if (entry.always) return 3;
  if (entry.group === "世界 BOSS") return 2;
  if (entry.group === "大理石线索") return 1;
  return 0;
}

function formatSvgNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
}

function buildAnnotatedSvg(
  world: NormalizedWorld,
  visible: VisibleEntity[],
  icons: Map<string, Buffer>,
): string {
  const width = world.tile_width * world.pixel_per_tile;
  const height = world.tile_height * world.pixel_per_tile;
  const lr = 6;
  const tb = 6;
  const normalLayer: string[] = [];
  const labelLayer: string[] = [];
  const countByPrefab = new Map<string, number>();
  for (const item of visible) {
    countByPrefab.set(item.entry.prefab, (countByPrefab.get(item.entry.prefab) ?? 0) + 1);
  }

  const ordered = [...visible].sort((a, b) => priorityFor(a.entry) - priorityFor(b.entry));
  for (const item of ordered) {
    const icon = icons.get(item.entry.prefab);
    if (!icon) continue;
    const size = iconSizeFor(item.entry);
    const x = item.px - size / 2;
    const y = item.py - size / 2;
    normalLayer.push(
      `<image x="${formatSvgNumber(x)}" y="${formatSvgNumber(y)}" width="${size}" height="${size}" xlink:href="data:image/png;base64,${icon.toString("base64")}" preserveAspectRatio="xMidYMid meet"/>`,
    );
  }

  // Name pills for the key targets (bosses and always-visible landmarks).
  for (const item of visible) {
    if (!item.entry.always && item.entry.group !== "世界 BOSS") continue;
    // Live worlds can contain many copies of a landmark (e.g. 10 cave
    // entrances); only label the unique ones so the chart stays legible.
    if (item.entry.always && (countByPrefab.get(item.entry.prefab) ?? 0) > 1) continue;
    const size = iconSizeFor(item.entry);
    const isBoss = item.entry.group === "世界 BOSS";
    const fontSize = isBoss ? 17 : 16;
    const labelHeight = isBoss ? 26 : 24;
    const glyphCount = Array.from(item.entry.name).length;
    const labelWidth = glyphCount * fontSize + (isBoss ? 32 : 30);
    let lx = Math.round(item.px - labelWidth / 2);
    lx = Math.max(lr, Math.min(lx, width - labelWidth - lr));
    let ly = Math.round(item.py + size / 2 + 4);
    if (ly + labelHeight > height - tb) {
      ly = Math.round(item.py - size / 2 - labelHeight - 4);
    }
    ly = Math.max(tb, Math.min(ly, height - labelHeight - tb));
    const centerY = ly + labelHeight / 2;
    labelLayer.push(
      [
        `<g class="target-label">`,
        `<rect x="${lx}" y="${ly}" width="${labelWidth}" height="${labelHeight}" rx="8" fill="#0e211b" fill-opacity="0.9" stroke="${item.entry.color}" stroke-opacity="0.72" stroke-width="1.15"/>`,
        `<circle cx="${lx + 11}" cy="${centerY}" r="3.1" fill="${item.entry.color}"/>`,
        `<text x="${lx + 19}" y="${formatSvgNumber(centerY)}" dominant-baseline="central" font-family="'Microsoft YaHei','SimHei','Noto Sans SC',sans-serif" font-weight="700" font-size="${fontSize}" fill="#fff6e3">${escapeXml(item.entry.name)}</text>`,
        `</g>`,
      ].join(""),
    );
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    normalLayer.join(""),
    labelLayer.join(""),
    "</svg>",
  ].join("");
}

function fitDimensions(width: number, height: number, maxSide: number): { width: number; height: number } {
  const scale = Math.min(1, maxSide / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

export interface RenderOptions {
  mapId?: number;
  iconsDir?: string;
  /** Defaults to now (ISO). */
  importedAt?: string;
  updatedAt?: string;
  /** Alias for importedAt when updatedAt is omitted. */
  now?: string;
  /** 地下洞穴配色；默认地表调色板。 */
  theme?: "surface" | "cave";
}

export interface WorldSnapshot {
  record: Omit<MapRecord, "id" | "created_at" | "updated_at" | "images" | "version">;
  layer: EntityLayer;
  metadata: MapMetadata;
}

/**
 * 校验世界、生成图层/元数据/记录，但不渲染任何 PNG。
 * 供热区快刷新使用：当内存里的地形与上一次完全一致时，只需更新重点层与元数据，
 * 复用已经写好的 clean/preview/thumb 图片即可，无需再跑 sharp。
 */
export function buildWorldSnapshot(input: unknown, options: RenderOptions = {}): WorldSnapshot {
  const world = normalizeWorldInput(input);
  const mapId = options.mapId ?? 0;
  const now = options.now ?? new Date().toISOString();
  const importedAt = options.importedAt ?? now;
  const updatedAt = options.updatedAt ?? now;
  const stats = computeStats(world);
  const targets = collectTargets(world);
  const layer = createEntityLayer(world, mapId);
  const metadata = buildMetadata(world, { mapId, importedAt, updatedAt, stats, targets });
  const record: WorldSnapshot["record"] = {
    room_id: world.room_id,
    roomid: world.roomid,
    masterroleid: world.masterroleid,
    roomtype: world.roomtype,
    room_kind: world.room_kind,
    room_type_label: world.room_type_label,
    name: world.world_name,
    world_name: world.world_name,
    width: metadata.width,
    height: metadata.height,
    tile_width: world.tile_width,
    tile_height: world.tile_height,
    boss_count: stats.boss_count,
    initial_portal: stats.initial_portal,
    entity_count: stats.entity_count,
    always_count: stats.always_count,
    metadata,
  };
  return { record, layer, metadata };
}

/**
 * Validate + render every image kind, build the dynamic layer & metadata.
 * Pure with respect to persistence: nothing is written outside the icon cache.
 */
export async function renderWorld(input: unknown, options: RenderOptions = {}): Promise<RenderResult> {
  const world = normalizeWorldInput(input);
  const mapId = options.mapId ?? 0;
  const now = options.now ?? new Date().toISOString();
  const importedAt = options.importedAt ?? now;
  const updatedAt = options.updatedAt ?? now;
  const stats = computeStats(world);
  const targets = collectTargets(world);
  const layer = createEntityLayer(world, mapId);
  const metadata = buildMetadata(world, { mapId, importedAt, updatedAt, stats, targets });

  const visible = visibleEntities(world);
  const iconsDir = options.iconsDir;
  const iconBuffers = new Map<string, Buffer>();
  const neededPrefabs = Array.from(new Set(visible.map((item) => item.entry.prefab)));
  const entryByPrefab = new Map(visible.map((item) => [item.entry.prefab, item.entry]));
  await Promise.all(
    neededPrefabs.map(async (prefab) => {
      const entry = entryByPrefab.get(prefab);
      if (!entry) return;
      const icon = await ensureEntityIcon(entry, iconsDir);
      iconBuffers.set(prefab, icon.buffer);
    }),
  );

  const raster = renderTerrainBuffer(world, options.theme ?? "surface");
  const rawOptions = {
    raw: { width: raster.width, height: raster.height, channels: 4 as const },
  };
  const clean = await sharp(raster.data, rawOptions)
    .png({ compressionLevel: 8, adaptiveFiltering: true })
    .toBuffer();

  let annotated = clean;
  if (visible.length > 0) {
    const overlaySvg = buildAnnotatedSvg(world, visible, iconBuffers);
    annotated = await sharp(raster.data, rawOptions)
      .composite([{ input: Buffer.from(overlaySvg), top: 0, left: 0 }])
      .png({ compressionLevel: 8, adaptiveFiltering: true })
      .toBuffer();
  }

  const previewSize = fitDimensions(raster.width, raster.height, 960);
  const thumbSize = fitDimensions(raster.width, raster.height, 320);
  const preview = await sharp(annotated)
    .resize({ width: previewSize.width, height: previewSize.height, fit: "inside", withoutEnlargement: true })
    .png({ compressionLevel: 8 })
    .toBuffer();
  const thumb = await sharp(annotated)
    .resize({ width: thumbSize.width, height: thumbSize.height, fit: "inside", withoutEnlargement: true })
    .png({ compressionLevel: 8 })
    .toBuffer();

  const record: RenderResult["record"] = {
    room_id: world.room_id,
    roomid: world.roomid,
    masterroleid: world.masterroleid,
    roomtype: world.roomtype,
    room_kind: world.room_kind,
    room_type_label: world.room_type_label,
    name: world.world_name,
    world_name: world.world_name,
    width: metadata.width,
    height: metadata.height,
    tile_width: world.tile_width,
    tile_height: world.tile_height,
    boss_count: stats.boss_count,
    initial_portal: stats.initial_portal,
    entity_count: stats.entity_count,
    always_count: stats.always_count,
    metadata,
  };

  return {
    record,
    layer,
    buffers: { clean, annotated, preview, thumb },
    imageSizes: {
      clean: { width: raster.width, height: raster.height },
      annotated: { width: raster.width, height: raster.height },
      preview: previewSize,
      thumb: thumbSize,
      icon_size: ICON_SIZE,
    },
  };
}
