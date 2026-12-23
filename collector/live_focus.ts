/**
 * collector/live_focus.ts — 地上世界「重点层」的纯函数提取。
 *
 * 只保留以下重点（月岛/企鹅岛不再显示，也不画区域椭圆）：
 *   0. 出生门（玩家出生点）：游戏原始 prefab 为 multiplayer_portal，bundle 里别名为 initial_portal
 *   0.5 沙漠绿洲：oasislake（绿洲湖）实体
 *   1. 世界 BOSS（目录中 group=世界 BOSS 的实体）
 *   2. 猪王（pigking）
 *   3. 暗影底座：把棋盘布景里的战车/骑士/主教三座雕像识别为一个地点（单点，像 BOSS 一样）
 *      与三块拼装部件
 *   4. 海上资源：水中木（3 片林）、猫尾草（1 处）、盐矿（8 处），按资源簇聚合为点位
 *   5. 变异生物：从数据自动识别，不依赖手工名单（沙拉蝾螈已明确排除展示）
 *
 * 变异体识别规则（全部从 prefab/build 自动推导）：
 *   - prefab 或 build 名含 mutation / mutant / mutated；
 *   - 个别具有独立变异 prefab 的生物（如沙拉蝾螈 fruitdragon）；
 *   - build 名含 icecream / totem / armored / crystal / possessed 等变体特征；
 *   - 同一 prefab 出现多种 build 时，偏离基础 build 的实体自动归为变体。
 *
 * 产出的坐标全部是最终图像像素坐标（与 EntityLayer.points 一致）；
 * 区域是图像空间里的椭圆（中心 px/py，半径 rx/ry）。
 */
import type { CreatureGroup, CreatureIndex, CreaturePoint, CreatureType, FocusCategory, FocusOverlay, FocusPoint } from "../src/types.ts";

type CatalogTuple = [string, string, string];

export interface FocusInput {
  rawWorld: Record<string, unknown>;
  catalog: Record<string, CatalogTuple>;
  tileWidth: number;
  tileHeight: number;
  tileSize?: number;
  pixelPerTile?: number;
}

interface RawCreature {
  prefab: string;
  x: number;
  z: number;
  build: string;
}

const DEFAULT_TILE_SIZE = 4;
const DEFAULT_PIXEL_PER_TILE = 5;

/** 明确不展示的“变异” prefab：沙拉蝾螈（fruitdragon）虽然数据上是独立 prefab，但用户已要求不显示。 */
const EXCLUDED_MUTANT_PREFABS = new Set(["fruitdragon"]);
// 明确的“普通怪 → 变异精英”关系（2026-12-22 困难地图 raw 实测）。
// 精英形态是独立 prefab，名字里常常没有 mutant，只能靠关系表；以下均为当前困难地图里
// 真实存在的特殊 prefab（beefalo_hard / lightninggoat_sp / 发条三件套 / 触手）。
const SPECIAL_MUTANT_PREFABS: Record<string, { name: string; color?: string; glyph?: string; basePrefab?: string }> = {
  tentacle_sp_sandbox: { name: "接地触手", color: "#875e90", glyph: "接", basePrefab: "tentacle" },
  beefalo_hard: { name: "稀有牛", color: "#b06a9f", glyph: "牛", basePrefab: "beefalo" },
  lightninggoat_sp: { name: "精英闪电羊", color: "#b06a9f", glyph: "羊", basePrefab: "lightninggoat" },
  bishop_sp_sandbox: { name: "精英发条主教", color: "#b06a9f", glyph: "主", basePrefab: "bishop" },
  knight_sp_sandbox: { name: "精英发条骑士", color: "#b06a9f", glyph: "骑", basePrefab: "knight" },
  damagedrook_hard: { name: "损坏的发条战车", color: "#b06a9f", glyph: "车", basePrefab: "rook" },
};
// 兜底：未来世界若出现未登记但按同一命名规则生成的精英形态（如 *_sp_sandbox / *_sp / *_hard /
// *_elite / *_mutant），也自动归入「变异生物」；名称优先目录中文名 +（精英），否则 prettify +（精英）。
const ELITE_PREFAB_RE = /(?:_sp(?:_|$)|_hard(?:_|$)|_elite(?:_|$)|_mutant(?:_|$))/i;

// 「全部生物」查询用的中文名/分组/颜色/徽标。当前困难地图 raw 里实际出现的生物全部登记；
// 未登记的目录生物（世界 BOSS / 生物·怪物组）与精英命名会走兜底。
const CREATURE_CATALOG: Record<string, { name: string; group: CreatureGroup; color: string; glyph: string; note?: string }> = {
  // 首领
  crabking: { name: "帝王蟹", group: "boss", color: "#d4513d", glyph: "蟹" },
  beequeenhive_sandbox: { name: "蜂后", group: "boss", color: "#d4a134", glyph: "蜂" },
  dragonfly_spawner: { name: "龙蝇", group: "boss", color: "#e06b44", glyph: "龙" },
  antlion_spawner: { name: "蚁狮", group: "boss", color: "#c6a04c", glyph: "蚁" },
  walrus_lord: { name: "霸主达格达", group: "boss", color: "#a85668", glyph: "霸" },
  giantflower_sandbox: { name: "蝶鸟", group: "boss", color: "#c77fb0", glyph: "蝶" },
  frogprince_statue: { name: "青蛙王子", group: "boss", color: "#79a86f", glyph: "蛙" },
  pigking: { name: "猪王", group: "boss", color: "#c9973f", glyph: "猪" },
  // 精英 / 变异
  tentacle_sp_sandbox: { name: "接地触手", group: "elite", color: "#875e90", glyph: "接", note: "触手 → 接地触手" },
  beefalo_hard: {
    name: "稀有牛",
    group: "elite",
    color: "#b06a9f",
    glyph: "牛",
    note: "具体变种待 build 确认（哞哞雪糕 / 图腾牛 / 铠甲牛）",
  },
  lightninggoat_sp: { name: "精英闪电羊", group: "elite", color: "#b06a9f", glyph: "羊", note: "闪电羊 → 精英闪电羊" },
  bishop_sp_sandbox: { name: "精英发条主教", group: "elite", color: "#b06a9f", glyph: "主", note: "发条主教 → 精英发条主教" },
  knight_sp_sandbox: { name: "精英发条骑士", group: "elite", color: "#b06a9f", glyph: "骑", note: "发条骑士 → 精英发条骑士" },
  damagedrook_hard: { name: "损坏的发条战车", group: "elite", color: "#b06a9f", glyph: "车", note: "发条战车 → 损坏的发条战车" },
  // 普通 / 其它
  beefalo: { name: "牛", group: "normal", color: "#b6a37c", glyph: "牛" },
  bishop: { name: "发条主教", group: "normal", color: "#8f8aa8", glyph: "主" },
  bishop_forest: { name: "发条主教（森林）", group: "normal", color: "#8f8aa8", glyph: "主" },
  knight: { name: "发条骑士", group: "normal", color: "#8f8aa8", glyph: "骑" },
  knight_forest: { name: "发条骑士（森林）", group: "normal", color: "#8f8aa8", glyph: "骑" },
  rook: { name: "发条战车", group: "normal", color: "#8f8aa8", glyph: "车" },
  butterfly: { name: "蝴蝶", group: "normal", color: "#d6a85a", glyph: "蝶" },
  catcoomanmercenary: { name: "猫猫佣兵", group: "normal", color: "#b38a6a", glyph: "猫" },
  fruitdragon: { name: "沙拉蝾螈", group: "normal", color: "#d47b52", glyph: "沙", note: "此前按要求不进入重点层；全生物查询可见" },
  leif: { name: "树精守卫", group: "normal", color: "#6e8a5e", glyph: "树" },
  livingtree: { name: "完全正常的树", group: "normal", color: "#6e8a5e", glyph: "树" },
  lightninggoat: { name: "闪电羊", group: "normal", color: "#dfbf5c", glyph: "羊" },
  penguin_citizen_creature: { name: "企鸥公民", group: "normal", color: "#6e9cb4", glyph: "企" },
  penguin_slave: { name: "企鸥运冰员", group: "normal", color: "#8eb3bd", glyph: "运" },
  penguin_king_creature: { name: "企鸥王", group: "normal", color: "#6e9cb4", glyph: "王" },
  rabbit: { name: "兔子", group: "normal", color: "#d5ad86", glyph: "兔" },
  walrus: { name: "海象", group: "normal", color: "#7d95b5", glyph: "象" },
  tentacle: { name: "触手", group: "normal", color: "#875e90", glyph: "触" },
  fireflies: { name: "萤火虫", group: "normal", color: "#e3c95c", glyph: "萤" },
  stagehand: { name: "舞台之手", group: "normal", color: "#b38a6a", glyph: "手" },
};

// 牛的特殊 build → 具体变种名（游戏里哞哞雪糕 / 图腾牛 / 铠甲牛）；加载后能读到 build 时自动区分。
const BEEFALO_BUILD_VARIANTS: Array<[RegExp, string, string]> = [
  [/ice|cream|slush/i, "哞哞雪糕", "#8bc7d9"],
  [/totem|nature|druid/i, "图腾牛", "#b06a9f"],
  [/armou?r|war|robot|beast/i, "铠甲牛", "#9b7f64"],
];

const MUTATION_NAME_RE = /(?:^|[_-])(?:mutat(?:ed|ion|ant)?|mutant)(?:[_-]|$)/i;
const VARIANT_BUILD_RE = /(?:^|[_-])(?:ice_?cream|totem|armou?red|crystal|possessed|mutat(?:ed|ion|ant)?|mutant)(?:[_-]|$)/i;

// 海上资源：按 70 世界单位的资源簇聚合，每个簇标一个点（不画区域圈）。
type SeaResourceKey = "water-tree" | "cattail" | "salt-mine";
const SEA_RESOURCES: Record<
  SeaResourceKey,
  { label: string; color: string; prefabs: string[]; pointPrefab: string; detail: string }
> = {
  "water-tree": {
    label: "水中木",
    color: "#4f8f6a",
    prefabs: ["watertree_root", "watertree_pillar"],
    pointPrefab: "watertree_root",
    detail: "水中木林（水中木根 / 树干 / 海树）",
  },
  cattail: {
    label: "猫尾草",
    color: "#9aa65a",
    prefabs: ["cattail_plant"],
    pointPrefab: "cattail_plant",
    detail: "香蒲（cattail_plant）",
  },
  "salt-mine": {
    label: "盐矿",
    color: "#c9b27a",
    prefabs: ["saltstack"],
    pointPrefab: "saltstack",
    detail: "盐堆（saltstack）",
  },
};
const SEA_CLUSTER_DISTANCE = 70;

// 当前世界级目录漏掉的两位地面 BOSS：蝶鸟的固定巢穴（巨型荧光花苞）与青蛙王子的雕像。
// 它们仍归入「世界 BOSS」分类、按 BOSS 规格显示；若未来目录已收录同名 prefab，则不会重复添加。
const EXTRA_BOSS_PREFABS: Record<string, { name: string; color: string }> = {
  giantflower_sandbox: { name: "蝶鸟", color: "#c77fb0" },
  frogprince_statue: { name: "青蛙王子", color: "#79a86f" },
};

const CLUSTER_DISTANCE = 60;

// 暗影三兄弟（Shadow Pieces）：西洋棋布景里的三座“缺头/缺鼻子”的大理石雕像，
// 分别用散落在世界各处的三块“可疑的大理石”修复；拼装点就是那组带前辈尸骨与鹤嘴锄的棋盘布景。
type ShadowStatueKind = "rook" | "knight" | "bishop";
const SHADOW_STATUE_PREFABS: Record<ShadowStatueKind, string> = {
  rook: "sculpture_rook",
  knight: "sculpture_knight",
  bishop: "sculpture_bishop",
};
const SHADOW_BASE_PREFAB = "shadow_base";
const SHADOW_BASE_COLOR = "#b88545";
const SHADOW_PART_META = [
  { prefab: "sculpture_rooknose", name: "战车鼻子" },
  { prefab: "sculpture_knighthead", name: "骑士头" },
  { prefab: "sculpture_bishophead", name: "主教头" },
] as const;
const SHADOW_STATUE_KEY = new Map<string, ShadowStatueKind>(
  (Object.entries(SHADOW_STATUE_PREFABS) as Array<[ShadowStatueKind, string]>).map(([kind, prefab]) => [prefab, kind]),
);
const SHADOW_SITE_EXTRA_PREFABS = new Set([
  "statue_marble_muse",
  "statue_marble_pawn",
  "marble",
  "skeleton",
  "pickaxe",
]);
const SHADOW_SITE_RADIUS = 26;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function prettifyPrefab(prefab: string): string {
  return (
    prefab
      .split(/[_-]+/)
      .filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(" ") || prefab
  );
}

function collectCreatures(rawWorld: Record<string, unknown>): RawCreature[] {
  const out: RawCreature[] = [];
  for (const [prefab, list] of Object.entries(rawWorld)) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      if (!isRecord(raw)) continue;
      if (raw.exist === false || raw.exist === 0) continue;
      if (typeof raw.x !== "number" || typeof raw.z !== "number") continue;
      if (!Number.isFinite(raw.x) || !Number.isFinite(raw.z)) continue;
      out.push({ prefab, x: raw.x, z: raw.z, build: typeof raw.build === "string" ? raw.build : "" });
    }
  }
  return out;
}

function clustersOf(points: RawCreature[], threshold = CLUSTER_DISTANCE): RawCreature[][] {
  const n = points.length;
  if (n === 0) return [];
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (i: number): number => {
    let root = i;
    while (parent[root] !== root) root = parent[root]!;
    while (parent[i] !== i) {
      const next = parent[i]!;
      parent[i] = root;
      i = next;
    }
    return root;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };
  const limit = threshold * threshold;
  for (let i = 0; i < n; i += 1) {
    const a = points[i]!;
    for (let j = i + 1; j < n; j += 1) {
      const b = points[j]!;
      const dx = a.x - b.x;
      const dz = a.z - b.z;
      if (dx * dx + dz * dz <= limit) union(i, j);
    }
  }
  const groups = new Map<number, RawCreature[]>();
  for (let i = 0; i < n; i += 1) {
    const root = find(i);
    const group = groups.get(root);
    if (group) group.push(points[i]!);
    else groups.set(root, [points[i]!]);
  }
  return [...groups.values()].sort((a, b) => b.length - a.length);
}

interface Geometry {
  scale: number;
  halfW: number;
  halfH: number;
}

function geometryOf(input: FocusInput): Geometry {
  const tileSize = input.tileSize ?? DEFAULT_TILE_SIZE;
  const pixelPerTile = input.pixelPerTile ?? DEFAULT_PIXEL_PER_TILE;
  return {
    scale: pixelPerTile / tileSize,
    halfW: (input.tileWidth * tileSize) / 2,
    halfH: (input.tileHeight * tileSize) / 2,
  };
}

function toPx(x: number, z: number, geo: Geometry): [number, number] {
  return [round2((x + geo.halfW) * geo.scale), round2((geo.halfH - z) * geo.scale)];
}

interface MutantFinding {
  prefab: string;
  name: string;
  color: string;
  glyph?: string;
  entities: RawCreature[];
  builds: string[];
  reason: string;
}

function detectMutants(creatures: RawCreature[], catalog: Record<string, CatalogTuple>): MutantFinding[] {
  const byPrefab = new Map<string, RawCreature[]>();
  for (const c of creatures) {
    const list = byPrefab.get(c.prefab);
    if (list) list.push(c);
    else byPrefab.set(c.prefab, [c]);
  }
  const findings: MutantFinding[] = [];
  for (const [prefab, all] of byPrefab) {
    if (EXCLUDED_MUTANT_PREFABS.has(prefab)) continue;
    const builds = [...new Set(all.map((e) => e.build).filter(Boolean))];
    const special = SPECIAL_MUTANT_PREFABS[prefab];
    const eliteByName = !special && ELITE_PREFAB_RE.test(prefab);
    const prefabIsMutant = Boolean(special) || MUTATION_NAME_RE.test(prefab);
    const buildCounts = new Map<string, number>();
    for (const e of all) if (e.build) buildCounts.set(e.build, (buildCounts.get(e.build) ?? 0) + 1);
    let variants: RawCreature[] = [];
    let reason = "";
    if (prefabIsMutant) {
      variants = all;
      reason = special ? (special.basePrefab ? `独立变异 prefab（${special.basePrefab} → ${prefab}）` : "独立变异 prefab") : "prefab 名含变异特征";
    } else if (eliteByName) {
      variants = all;
      reason = "精英/变异 prefab 命名";
    } else {
      const mutatedBuilds = builds.filter((b) => MUTATION_NAME_RE.test(b));
      const tokenBuilds = builds.filter((b) => VARIANT_BUILD_RE.test(b));
      if (builds.length > 1) {
        // 优先以「不含变异特征」的 build 作为基础形态；其余 build 视为变体。
        const base = builds
          .filter((b) => !VARIANT_BUILD_RE.test(b))
          .sort((a, b) => (buildCounts.get(b) ?? 0) - (buildCounts.get(a) ?? 0))[0];
        if (base) variants = all.filter((e) => e.build !== base);
        else variants = all.filter((e) => tokenBuilds.includes(e.build));
        reason = "同一 prefab 的非基础 build";
      } else if (mutatedBuilds.length > 0 || tokenBuilds.length > 0) {
        variants = all;
        reason = mutatedBuilds.length > 0 ? "build 名含变异特征" : "build 名含变体特征";
      }
    }
    if (variants.length === 0) continue;
    const tuple = catalog[prefab];
    let name = special?.name ?? tuple?.[0] ?? `${prettifyPrefab(prefab)}${eliteByName ? "" : "（变异）"}`;
    if (eliteByName) {
      const basePrefab = prefab.replace(ELITE_PREFAB_RE, "");
      const baseName = catalog[basePrefab]?.[0];
      name = tuple?.[0] ? `${tuple[0]}（精英）` : baseName ? `${baseName}（精英）` : `${prettifyPrefab(prefab)}（精英）`;
    }
    const color = special?.color ?? tuple?.[2] ?? "#b06a9f";
    findings.push({
      prefab,
      name,
      color,
      ...(special?.glyph ? { glyph: special.glyph } : {}),
      entities: variants,
      builds: [...new Set(variants.map((e) => e.build).filter(Boolean))],
      reason,
    });
  }
  return findings.sort((a, b) => b.entities.length - a.entities.length || a.prefab.localeCompare(b.prefab));
}

interface ShadowSite {
  /** 选中的拼装点内，战车/骑士/主教三座雕像（各一个）。 */
  statues: Array<{ kind: ShadowStatueKind; entity: RawCreature }>;
  /** 拼装点（棋盘布景）附近的全部实体，用于画椭圆与统计。 */
  context: RawCreature[];
  score: number;
}

/**
 * 找到真正的暗影三兄弟拼装点：不是任意一组大理石雕塑，而是同时具备
 * 战车/骑士/主教三座雕像 + 前辈尸骨 + 鹤嘴锄 + 两块大理石的“破碎棋盘”布景。
 * 当前世界有两组完整三雕像（棋盘与另一组大理石群），用这些伴随物可以准确区分。
 */
function detectShadowSite(creatures: RawCreature[]): ShadowSite | null {
  const statueCreatures = creatures.filter((c) => SHADOW_STATUE_KEY.has(c.prefab));
  const clusters = clustersOf(statueCreatures, 30);
  const candidates: ShadowSite[] = [];
  for (const group of clusters) {
    const kinds = new Set(group.map((c) => SHADOW_STATUE_KEY.get(c.prefab)!));
    if (kinds.size < 3) continue;
    const cx = group.reduce((sum, c) => sum + c.x, 0) / group.length;
    const cz = group.reduce((sum, c) => sum + c.z, 0) / group.length;
    const context = creatures.filter((c) => Math.hypot(c.x - cx, c.z - cz) <= SHADOW_SITE_RADIUS);
    const hasSkeleton = context.some((c) => c.prefab === "skeleton");
    const hasPickaxe = context.some((c) => c.prefab === "pickaxe");
    const marbles = context.filter((c) => c.prefab === "marble").length;
    const score = 100 + (hasSkeleton ? 20 : 0) + (hasPickaxe ? 20 : 0) + Math.min(marbles, 2) * 3;
    // 每类只取一座（若同簇有重复，按出现顺序）；三座雕像必须齐全。
    const statues: ShadowSite["statues"] = [];
    for (const kind of ["rook", "knight", "bishop"] as ShadowStatueKind[]) {
      const entity = group.find((c) => SHADOW_STATUE_KEY.get(c.prefab) === kind);
      if (entity) statues.push({ kind, entity });
    }
    candidates.push({ statues, context, score });
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0] ?? null;
}

/** Build the focused overworld overlay from the raw prefab → entities table. */
export function buildFocusOverlay(input: FocusInput): FocusOverlay {
  const geo = geometryOf(input);
  const creatures = collectCreatures(input.rawWorld);
  const catalog = input.catalog;
  const points: FocusPoint[] = [];

  // 0) 出生门（Florid Postern）：rawWorld 里叫 multiplayer_portal；旧 bundle / 已别名数据里叫 initial_portal。
  //    两者都认；若已存在 initial_portal 则不再重复读取 multiplayer_portal。
  const portalEntities = creatures.filter((c) => c.prefab === "initial_portal");
  if (portalEntities.length === 0) {
    for (const entity of creatures) if (entity.prefab === "multiplayer_portal") portalEntities.push(entity);
  }
  portalEntities.forEach((entity, idx) => {
    const [px, py] = toPx(entity.x, entity.z, geo);
    points.push({
      key: `spawn-portal:${idx}`,
      category: "spawn-portal",
      prefab: "initial_portal",
      name: "出生门",
      color: "#2f8f7a",
      px,
      py,
      wx: entity.x,
      wz: entity.z,
      show_label: true,
    });
  });

  // 0.5) 沙漠绿洲：oasislake（绿洲湖）在龙蝇沙漠里，是沙漠绿洲的核心地标；全图通常只有 1 个。
  //      用「泉」字徽标（无专属图标），标签朝左，避免和旁边蚁狮刷新点的标签挤在一起。
  const oasisEntities = creatures.filter((c) => c.prefab === "oasislake");
  oasisEntities.forEach((entity, idx) => {
    const [px, py] = toPx(entity.x, entity.z, geo);
    points.push({
      key: `oasis:${idx}`,
      category: "oasis",
      prefab: "oasislake",
      name: "沙漠绿洲",
      color: "#2e8ca3",
      glyph: "泉",
      px,
      py,
      wx: entity.x,
      wz: entity.z,
      show_label: true,
      label_side: "left",
    });
  });

  // 1) 世界 BOSS：与现有世界级目录保持一致（默认 5 类）。
  const bossEntries = Object.entries(catalog).filter(([, tuple]) => tuple[1] === "世界 BOSS");
  let bossIndex = 0;
  for (const [prefab, tuple] of bossEntries) {
    const entities = creatures.filter((c) => c.prefab === prefab);
    entities.forEach((entity, idx) => {
      const [px, py] = toPx(entity.x, entity.z, geo);
      points.push({
        key: `boss:${prefab}:${idx}:${bossIndex++}`,
        category: "boss",
        prefab,
        name: tuple[0],
        color: tuple[2].toLowerCase(),
        px,
        py,
        wx: entity.x,
        wz: entity.z,
        show_label: true,
        ...(entity.build ? { build: entity.build } : {}),
      });
    });
  }
  const catalogBossPrefabs = new Set(bossEntries.map(([prefab]) => prefab));
  for (const [prefab, info] of Object.entries(EXTRA_BOSS_PREFABS)) {
    if (catalogBossPrefabs.has(prefab)) continue;
    creatures
      .filter((c) => c.prefab === prefab)
      .forEach((entity, idx) => {
        const [px, py] = toPx(entity.x, entity.z, geo);
        points.push({
          key: `boss:${prefab}:${idx}:${bossIndex++}`,
          category: "boss",
          prefab,
          name: info.name,
          color: info.color,
          px,
          py,
          wx: entity.x,
          wz: entity.z,
          show_label: true,
        });
      });
  }

  // 2) 猪王。
  const pigTuple = catalog.pigking;
  const pigEntities = creatures.filter((c) => c.prefab === "pigking");
  pigEntities.forEach((entity, idx) => {
    const [px, py] = toPx(entity.x, entity.z, geo);
    points.push({
      key: `pigking:${idx}`,
      category: "pigking",
      prefab: "pigking",
      name: pigTuple?.[0] ?? "猪王",
      color: pigTuple?.[2]?.toLowerCase() ?? "#c9973f",
      px,
      py,
      wx: entity.x,
      wz: entity.z,
      show_label: true,
    });
  });

  // 3) 暗影底座：棋盘布景里的战车/骑士/主教三座雕像识别为一个地点（单点，像 BOSS 一样）；
  //    三块散落的拼装部件仍单独标出。
  const shadowSite = detectShadowSite(creatures);
  if (shadowSite) {
    const statues = shadowSite.statues;
    const cx = round2(statues.reduce((sum, item) => sum + item.entity.x, 0) / statues.length);
    const cz = round2(statues.reduce((sum, item) => sum + item.entity.z, 0) / statues.length);
    const [px, py] = toPx(cx, cz, geo);
    points.push({
      key: "shadow-base:0",
      category: "shadow-base",
      prefab: SHADOW_BASE_PREFAB,
      name: "暗影底座",
      color: SHADOW_BASE_COLOR,
      px,
      py,
      wx: cx,
      wz: cz,
      show_label: true,
    });
  }
  const shadowPartColor = "#c2a15b";
  for (const part of SHADOW_PART_META) {
    creatures
      .filter((c) => c.prefab === part.prefab)
      .forEach((entity, idx) => {
        const [px, py] = toPx(entity.x, entity.z, geo);
        points.push({
          key: `shadow-part:${part.prefab}:${idx}`,
          category: "shadow-part",
          prefab: part.prefab,
          name: part.name,
          color: shadowPartColor,
          px,
          py,
          wx: entity.x,
          wz: entity.z,
          show_label: true,
          ...(part.prefab === "sculpture_rooknose" ? { label_side: "top" as const } : {}),
        });
      });
  }

  // 4) 变异生物：完全由 prefab / build 数据自动识别，不需要人工维护名单；沙拉蝾螈被排除。
  const mutants = detectMutants(creatures, catalog);
  let mutantIndex = 0;
  for (const finding of mutants) {
    finding.entities.forEach((entity, idx) => {
      const [px, py] = toPx(entity.x, entity.z, geo);
      points.push({
        key: `mutant:${finding.prefab}:${idx}:${mutantIndex++}`,
        category: "mutant",
        prefab: finding.prefab,
        name: finding.name,
        color: finding.color,
        px,
        py,
        wx: entity.x,
        wz: entity.z,
        show_label: false,
        ...(finding.glyph ? { glyph: finding.glyph } : {}),
        ...(entity.build ? { build: entity.build } : {}),
      });
    });
  }

  // 5) 海上资源：水中木 / 猫尾草 / 盐矿，按 70 世界单位的资源簇各标一个点（不画区域圈）。
  //    月岛与企鹅岛已按要求完全去掉（无标签、无圆圈、无图例行）。
  const seaCounts: Record<SeaResourceKey, number> = { "water-tree": 0, cattail: 0, "salt-mine": 0 };
  for (const seaKey of Object.keys(SEA_RESOURCES) as SeaResourceKey[]) {
    const config = SEA_RESOURCES[seaKey];
    const seaCreatures = creatures.filter((c) => config.prefabs.includes(c.prefab));
    const clusters = clustersOf(seaCreatures, SEA_CLUSTER_DISTANCE);
    clusters.forEach((cluster, idx) => {
      const cx = round2(cluster.reduce((sum, item) => sum + item.x, 0) / cluster.length);
      const cz = round2(cluster.reduce((sum, item) => sum + item.z, 0) / cluster.length);
      const [px, py] = toPx(cx, cz, geo);
      points.push({
        key: `sea:${seaKey}:${idx}`,
        category: seaKey,
        prefab: config.pointPrefab,
        name: config.label,
        color: config.color,
        px,
        py,
        wx: cx,
        wz: cz,
        show_label: true,
      });
      seaCounts[seaKey] += 1;
    });
  }
  const areas: FocusOverlay["areas"] = [];

  const mutantCount = mutants.reduce((sum, m) => sum + m.entities.length, 0);
  const mutantDetail = mutants
    .slice(0, 3)
    .map((m) => `${m.name} ×${m.entities.length}`)
    .join("、") + (mutants.length > 3 ? ` 等 ${mutants.length} 类` : "");
  const shadowBaseCount = points.filter((p) => p.category === "shadow-base").length;
  const shadowPartCount = points.filter((p) => p.category === "shadow-part").length;

  const categories: FocusCategory[] = [
    {
      key: "spawn-portal",
      label: "出生门",
      count: portalEntities.length,
      unit: "处",
      color: "#2f8f7a",
      detail: portalEntities.length > 0 ? "初始传送门 · 玩家出生点（multiplayer_portal）" : "未找到",
    },
    {
      key: "oasis",
      label: "沙漠绿洲",
      count: oasisEntities.length,
      unit: "处",
      color: "#2e8ca3",
      detail: oasisEntities.length > 0 ? "沙漠中的绿洲湖（oasislake）" : "未找到",
    },
    {
      key: "boss",
      label: "世界 BOSS",
      count: points.filter((p) => p.category === "boss").length,
      unit: "处",
      color: "#c45f49",
      detail: "",
    },
    {
      key: "pigking",
      label: "猪王",
      count: pigEntities.length,
      unit: "处",
      color: "#c9973f",
      detail: pigEntities.length > 0 ? "" : "未找到",
    },
    {
      key: "shadow-base",
      label: "暗影底座",
      count: shadowBaseCount,
      unit: "处",
      color: SHADOW_BASE_COLOR,
      detail: shadowBaseCount > 0 ? "战车 · 骑士 · 主教 三座雕像（棋盘布景）" : "未找到",
    },
    {
      key: "shadow-part",
      label: "拼装部件",
      count: shadowPartCount,
      unit: "处",
      color: shadowPartColor,
      detail: SHADOW_PART_META.map((part) => part.name).join(" · "),
    },
    ...(Object.keys(SEA_RESOURCES) as SeaResourceKey[]).map((seaKey) => ({
      key: seaKey,
      label: SEA_RESOURCES[seaKey].label,
      count: seaCounts[seaKey],
      unit: "处" as const,
      color: SEA_RESOURCES[seaKey].color,
      detail: SEA_RESOURCES[seaKey].detail,
    })),
    ...(mutantCount > 0
      ? [
          {
            key: "mutant" as const,
            label: "变异生物",
            count: mutantCount,
            unit: "处" as const,
            color: "#b06a9f",
            detail: mutantDetail,
          },
        ]
      : []),
  ];

  return {
    version: 1,
    kind: "overworld-focus",
    categories,
    points,
    areas,
    total_points: points.length,
    total_areas: areas.length,
    mutant_detection: {
      rule:
        "识别顺序：① 明确的普通→精英/变异关系表（如 tentacle→接地触手、beefalo→精英牛、lightninggoat→精英闪电羊、发条主教/骑士/战车→对应精英）；② prefab/build 含 mutat/mutant/mutated，或 build 含 icecream/totem/armored/crystal/possessed 等变体特征；③ 同一 prefab 的非基础 build；④ 兜底：prefab 名按 *_sp/_sp_sandbox/_hard/_elite/_mutant 精英命名。沙拉蝾螈（fruitdragon）仍按用户要求排除展示。",
      prefabs: mutants.map((m) => ({
        prefab: m.prefab,
        name: m.name,
        count: m.entities.length,
        builds: m.builds,
        reason: m.reason,
      })),
      excluded_prefabs: [...EXCLUDED_MUTANT_PREFABS],
    },
  };
}

/**
 * 全部生物索引：当前地图 rawWorld 里所有生物（首领 / 精英·变异 / 普通）→ 点位。
 * 用于「全部生物」查询与筛选（不依赖重点层是否显示；被排除的 fruitdragon 也在这里可见）。
 */
export function buildCreatureIndex(input: FocusInput): CreatureIndex {
  const geo = geometryOf(input);
  const creatures = collectCreatures(input.rawWorld);
  const catalog = input.catalog;
  const byPrefab = new Map<string, RawCreature[]>();
  for (const creature of creatures) {
    const list = byPrefab.get(creature.prefab);
    if (list) list.push(creature);
    else byPrefab.set(creature.prefab, [creature]);
  }
  const out = new Map<string, CreatureType>();
  const addType = (key: string, prefab: string, name: string, group: CreatureGroup, color: string, glyph: string, note: string | undefined, entities: RawCreature[]): void => {
    if (entities.length === 0) return;
    const points: CreaturePoint[] = entities.map((entity) => {
      const [px, py] = toPx(entity.x, entity.z, geo);
      return { px, py, wx: entity.x, wz: entity.z, ...(entity.build ? { build: entity.build } : {}) };
    });
    out.set(key, {
      prefab,
      name,
      group,
      color,
      glyph,
      count: points.length,
      ...(note ? { note } : {}),
      points,
    });
  };

  for (const [prefab, entities] of byPrefab) {
    const meta = CREATURE_CATALOG[prefab];
    if (meta) {
      if (prefab === "beefalo") {
        const normal: RawCreature[] = [];
        const variants = new Map<string, { name: string; color: string; entities: RawCreature[] }>();
        for (const entity of entities) {
          const matched = BEEFALO_BUILD_VARIANTS.find(([re]) => re.test(entity.build));
          if (!matched) { normal.push(entity); continue; }
          const [, variantName, variantColor] = matched;
          const bucket = variants.get(variantName) ?? { name: variantName, color: variantColor, entities: [] };
          bucket.entities.push(entity);
          variants.set(variantName, bucket);
        }
        addType("beefalo", "beefalo", "牛", "normal", meta.color, meta.glyph, "普通牛（未显示特殊 build）", normal);
        for (const [variantName, bucket] of variants) {
          addType(`beefalo@${variantName}`, "beefalo", variantName, "elite", bucket.color, bucket.name.slice(0, 1), `牛的特殊 build 变种（${variantName}）`, bucket.entities);
        }
        continue;
      }
      addType(prefab, prefab, meta.name, meta.group, meta.color, meta.glyph, meta.note, entities);
      continue;
    }
    const special = SPECIAL_MUTANT_PREFABS[prefab];
    if (special) {
      const name = special.name;
      addType(prefab, prefab, name, "elite", special.color ?? "#b06a9f", special.glyph ?? Array.from(name)[0] ?? "·", special.basePrefab ? `${special.basePrefab} → ${prefab}` : "独立变异 prefab", entities);
      continue;
    }
    if (ELITE_PREFAB_RE.test(prefab)) {
      const basePrefab = prefab.replace(ELITE_PREFAB_RE, "");
      const baseName = catalog[basePrefab]?.[0];
      const name = baseName ? `${baseName}（精英）` : `${prettifyPrefab(prefab)}（精英）`;
      addType(prefab, prefab, name, "elite", "#b06a9f", Array.from(name)[0] ?? "·", `精英命名（${basePrefab} → ${prefab}）`, entities);
      continue;
    }
    const tuple = catalog[prefab];
    if (tuple && (tuple[1] === "世界 BOSS" || tuple[1] === "生物/怪物")) {
      addType(prefab, prefab, tuple[0], tuple[1] === "世界 BOSS" ? "boss" : "normal", tuple[2], Array.from(tuple[0])[0] ?? "·", undefined, entities);
    }
  }
  const order: Record<CreatureGroup, number> = { boss: 0, elite: 1, normal: 2 };
  const list = [...out.values()].sort((a, b) => order[a.group] - order[b.group] || b.count - a.count || a.name.localeCompare(b.name, "zh-CN"));
  return {
    version: 1,
    total_types: list.length,
    total_points: list.reduce((sum, item) => sum + item.count, 0),
    creatures: list,
  };
}
