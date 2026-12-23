/**
 * Entity placement for the 「饥困荒野地图查询」 demo fixtures.
 *
 * Entities are placed biome-aware on the painted grid:
 *   - the 7 固定标记 and 5 世界 BOSS use hand-picked anchor cells inside cleared
 *     plazas / arenas;
 *   - marble clues sit on the ruin paving;
 *   - resources, monsters and the unregistered ambient layer are rejection-
 *     sampled on matching biomes with a minimum spacing so badges rarely touch.
 *
 * All randomness is seeded from `worldId + prefab`, so the output is stable
 * across runs and machines.
 */
import type { WorldEntityInput } from "../src/types.ts";
import {
  hashString,
  mulberry32,
  paintFixtureWorld,
  type FixtureWorldId,
  type PaintedWorld,
} from "./map-painter.ts";

export interface FixtureEntities {
  id: FixtureWorldId;
  painted: PaintedWorld;
  /** All CATALOG prefabs (registered, visible). */
  visible: WorldEntityInput[];
  /** A handful of unregistered prefabs (boulder, bee, fish, …) used to verify filtering. */
  unregistered: WorldEntityInput[];
  /** Large deterministic pool of unregistered ambient clutter (sandbox capture size padding). */
  ambientPool: WorldEntityInput[];
  stats: {
    visible: number;
    unregistered: number;
    perPrefab: Record<string, number>;
    minPairTiles: number;
    minMarkerTiles: number;
    minBossTiles: number;
    minBossMarkerTiles: number;
  };
}

interface PlaceSpec {
  prefab: string;
  count: number;
  /** Allowed land families. Ignored when `aquatic` is set. */
  families?: number[];
  /** Allowed water tile ids for fish/kelp. */
  aquatic?: number[];
  minSpacing?: number;
  /** Max tile distance to the nearest water (reeds / frogs / swamp monsters live on the bank). */
  nearWater?: number;
  /** Min tile distance to the nearest water (dry highland species). */
  farFromWater?: number;
  /** Restrict x/y to [x0, y0, x1, y1] in tile space. */
  region?: [number, number, number, number];
  /** Exact-ish anchor points; placement jitters by `jitter` tiles and searches nearby if needed. */
  anchors?: Array<[number, number]>;
  /** Ring around a named anchor. */
  around?: { at: string; rMin: number; rMax: number };
  /** Skip spacing checks against previously placed entities (used for markers & bosses). */
  exact?: boolean;
  jitter?: number;
  /** Add a `build` field like `<build>_<n>`. */
  build?: string;
  /** Add a `data` field. */
  data?: "grow" | "boss" | "hive" | "marble" | "cave";
}

interface Placed {
  tx: number;
  ty: number;
  prefab: string;
  entity: WorldEntityInput;
}

const TAU = Math.PI * 2;
/** Extra breathing room (tiles) added to every spacing value so glyph badges never touch. */
const SPACING_PAD = 0.75;

function round2(value: number): number {
  const v = Math.round(value * 100) / 100;
  return Object.is(v, -0) ? 0 : v;
}

function makeRng(worldId: string, salt: string): () => number {
  return mulberry32(hashString(`${worldId}|${salt}`));
}

// ─────────────────────────────────────────────────────────────────────────────
// Sandbox «翠屿沙盒» — 346×346, ~197 visible entities + 43 featured unregistered
// ─────────────────────────────────────────────────────────────────────────────

const SANDBOX_MARKERS: PlaceSpec[] = [
  { prefab: "initial_portal", count: 1, anchors: [[165.5, 174.5]], exact: true, jitter: 0.2 },
  { prefab: "pig_king", count: 1, anchors: [[116.5, 140.5]], exact: true, jitter: 0.4 },
  { prefab: "touchstone", count: 1, anchors: [[94.5, 200.5]], exact: true, jitter: 0.4 },
  { prefab: "moonbase", count: 1, anchors: [[262.5, 90.5]], exact: true, jitter: 0.35 },
  { prefab: "cave_entrance", count: 1, anchors: [[190.5, 250.5]], exact: true, jitter: 0.4 },
  { prefab: "cave_exit", count: 1, anchors: [[78.5, 86.5]], exact: true, jitter: 0.4 },
  { prefab: "wormhole", count: 1, anchors: [[214.5, 198.5]], exact: true, jitter: 0.4 },
];

const SANDBOX_BOSSES: PlaceSpec[] = [
  { prefab: "deerclops", count: 1, families: [4, 6, 9, 1], anchors: [[166.5, 60.5]], exact: true, jitter: 0.9, data: "boss" },
  { prefab: "bearger", count: 1, families: [1, 0, 9, 6], anchors: [[112.5, 222.5]], exact: true, jitter: 0.9, data: "boss" },
  { prefab: "dragonfly", count: 1, families: [2, 4, 5, 9], anchors: [[282.5, 148.5]], exact: true, jitter: 0.9, data: "boss" },
  { prefab: "beequeen", count: 1, families: [1, 6, 7, 9], anchors: [[208.5, 162.5]], exact: true, jitter: 0.9, data: "boss" },
  { prefab: "klaus", count: 1, families: [8, 9, 1, 0], anchors: [[258.5, 227.5]], exact: true, jitter: 0.7, data: "boss" },
];

const SANDBOX_MARBLE: PlaceSpec[] = [
  {
    prefab: "marble_pillar",
    count: 3,
    families: [8, 9, 0, 1],
    anchors: [[243.5, 217.5], [273.5, 226.5], [250.5, 239.5]],
    jitter: 0.35,
    minSpacing: 4.2,
    build: "marble_pillar",
    data: "marble",
  },
  {
    prefab: "marble_statue",
    count: 2,
    families: [8, 9, 0, 1],
    anchors: [[266.5, 221.5], [246.5, 226.5]],
    jitter: 0.35,
    minSpacing: 4.2,
    build: "marble_statue",
    data: "marble",
  },
  {
    prefab: "marble_tree",
    count: 2,
    families: [8, 9, 0, 1, 7],
    anchors: [[223.5, 207.5], [283.5, 247.5]],
    jitter: 0.5,
    minSpacing: 4.4,
    build: "marble_tree",
  },
  {
    prefab: "marble_obelisk",
    count: 2,
    families: [8, 9, 0, 1],
    anchors: [[262.5, 209.5], [237.5, 232.5]],
    jitter: 0.5,
    minSpacing: 4.4,
    build: "marble_obelisk",
    data: "marble",
  },
];

const SANDBOX_RESOURCES: PlaceSpec[] = [
  { prefab: "sapling", count: 10, families: [0, 1, 6, 7, 9], minSpacing: 5.2, build: "sapling", data: "grow" },
  { prefab: "berrybush", count: 8, families: [1, 0, 6, 9], minSpacing: 5.2, data: "grow" },
  { prefab: "berrybush2", count: 5, families: [0, 1, 3], minSpacing: 5.4, data: "grow" },
  { prefab: "grass", count: 12, families: [1, 2, 6, 9], minSpacing: 4.8, data: "grow" },
  { prefab: "reeds", count: 9, families: [3, 9, 1], minSpacing: 4.8, nearWater: 4.2, data: "grow" },
  { prefab: "carrot_planted", count: 5, families: [1, 9], minSpacing: 4.8, data: "grow" },
  { prefab: "mushroom_red", count: 4, families: [0, 3, 9], minSpacing: 5.0, data: "grow" },
  { prefab: "mushroom_green", count: 4, families: [0, 6, 1, 9], minSpacing: 5.0, data: "grow" },
  { prefab: "mushroom_blue", count: 4, families: [3, 0], minSpacing: 5.0, nearWater: 7, data: "grow" },
  { prefab: "evergreen", count: 10, families: [0, 6, 4, 7], minSpacing: 5.8, build: "evergreen" },
  { prefab: "deciduoustree", count: 8, families: [1, 0, 7, 6, 9], minSpacing: 6.0, build: "deciduoustree" },
  { prefab: "marsh_tree", count: 7, families: [3], minSpacing: 5.6, build: "marsh_tree" },
  { prefab: "twiggy_tree", count: 5, families: [2, 1, 4], minSpacing: 5.6, build: "twiggy_tree" },
  { prefab: "pond", count: 5, families: [1, 0, 7, 6, 3], minSpacing: 6.0, nearWater: 9 },
  { prefab: "beehive", count: 4, families: [1, 6, 7], minSpacing: 6.0, data: "hive" },
  { prefab: "rock1", count: 10, families: [4, 2, 5, 0], minSpacing: 5.0, build: "rock1" },
];

const SANDBOX_MONSTERS: PlaceSpec[] = [
  { prefab: "spider", count: 6, families: [0, 3, 4, 7], minSpacing: 5.4 },
  { prefab: "spider_warrior", count: 3, families: [8, 0, 3, 7], minSpacing: 5.6 },
  { prefab: "hound", count: 4, families: [2, 4, 8, 0], minSpacing: 5.6 },
  { prefab: "firehound", count: 2, families: [8, 7, 2, 9], minSpacing: 5.8 },
  { prefab: "icehound", count: 2, families: [6, 4, 0], minSpacing: 5.8, region: [100, 20, 320, 128] },
  { prefab: "pigman", count: 6, families: [1, 9, 6], minSpacing: 5.4, region: [92, 108, 148, 172] },
  { prefab: "pigguard", count: 3, families: [1, 9, 6], minSpacing: 5.4, region: [92, 108, 148, 172] },
  { prefab: "bunnyman", count: 4, families: [6, 0, 1, 7], minSpacing: 5.4 },
  { prefab: "beefalo", count: 6, families: [2, 1, 6], minSpacing: 6.4 },
  { prefab: "tallbird", count: 3, families: [2, 5, 4], minSpacing: 6.4 },
  { prefab: "frog", count: 5, families: [1, 3, 0, 6], minSpacing: 5.2, nearWater: 4.0 },
  { prefab: "tentacle", count: 5, families: [3], minSpacing: 5.6, nearWater: 3.0 },
  { prefab: "walrus", count: 2, families: [4, 5, 2], anchors: [[303.5, 55.5], [218.5, 68.5]], jitter: 1.1, minSpacing: 5.5 },
  { prefab: "merm", count: 4, families: [3], minSpacing: 5.4, nearWater: 4.5 },
  { prefab: "rock_lobster", count: 4, families: [4, 5, 2], minSpacing: 5.4, nearWater: 8 },
];

const SANDBOX_OTHER: PlaceSpec[] = [
  {
    prefab: "gravestone",
    count: 4,
    families: [1, 9, 0],
    anchors: [[108.5, 161.5], [116.5, 162.5], [110.5, 168.5], [117.5, 167.5]],
    jitter: 0.35,
    minSpacing: 5.4,
  },
  {
    prefab: "skeleton",
    count: 3,
    families: [2, 5, 4, 9, 1],
    anchors: [[280.5, 122.5], [296.5, 158.5], [46.5, 290.5]],
    jitter: 0.6,
    minSpacing: 4.6,
  },
];

const SANDBOX_UNREGISTERED: PlaceSpec[] = [
  { prefab: "boulder", count: 3, families: [4, 0, 2], minSpacing: 5.2, build: "boulder" },
  { prefab: "bee", count: 4, families: [1, 6, 7], minSpacing: 4.0 },
  { prefab: "butterfly", count: 4, families: [1, 6], minSpacing: 4.0 },
  { prefab: "bird", count: 4, families: [2, 1, 0], minSpacing: 4.2 },
  { prefab: "rabbit", count: 4, families: [1, 6, 0], minSpacing: 4.2 },
  { prefab: "fish", count: 6, aquatic: [201, 202, 203, 204, 206], minSpacing: 4.2 },
  { prefab: "kelp", count: 3, aquatic: [201, 202, 203, 206], minSpacing: 4.2 },
  { prefab: "cactus", count: 2, families: [2, 5], minSpacing: 5.0, build: "cactus" },
  { prefab: "tumbleweed", count: 2, families: [2, 5], minSpacing: 5.0 },
  { prefab: "carrat", count: 2, families: [0, 6, 7], minSpacing: 4.5 },
  { prefab: "fireflies", count: 3, families: [3, 0, 7], minSpacing: 4.5, nearWater: 9 },
  { prefab: "flowers", count: 4, families: [1, 6], minSpacing: 3.8 },
  { prefab: "rabbit_hole", count: 2, families: [1, 6], minSpacing: 5.0 },
];

// ─────────────────────────────────────────────────────────────────────────────
// Home «晨露庭院» — 82×82, 67 visible + 9 unregistered
// ─────────────────────────────────────────────────────────────────────────────

const HOME_MARKERS: PlaceSpec[] = [
  { prefab: "initial_portal", count: 1, anchors: [[39.5, 44.5]], exact: true, jitter: 0.2 },
  { prefab: "pig_king", count: 1, anchors: [[31.5, 35.5]], exact: true, jitter: 0.35 },
  { prefab: "touchstone", count: 1, anchors: [[54.5, 34.5]], exact: true, jitter: 0.35 },
  { prefab: "moonbase", count: 1, anchors: [[65.5, 26.5]], exact: true, jitter: 0.35 },
  { prefab: "cave_entrance", count: 1, anchors: [[24.5, 69.5]], exact: true, jitter: 0.35 },
  { prefab: "cave_exit", count: 1, anchors: [[64.5, 68.5]], exact: true, jitter: 0.35 },
  { prefab: "wormhole", count: 1, anchors: [[47.5, 14.5]], exact: true, jitter: 0.35 },
];

const HOME_BOSSES: PlaceSpec[] = [
  { prefab: "bearger", count: 1, families: [1, 0, 9, 6], anchors: [[13.5, 55.5]], exact: true, jitter: 0.7, data: "boss" },
  { prefab: "beequeen", count: 1, families: [1, 6, 7, 9], anchors: [[66.5, 50.5]], exact: true, jitter: 0.7, data: "boss" },
];

const HOME_MARBLE: PlaceSpec[] = [
  {
    prefab: "marble_pillar",
    count: 1,
    families: [8, 9, 0, 1, 6],
    anchors: [[61.5, 25.5]],
    jitter: 0.35,
    minSpacing: 3.8,
    build: "marble_pillar",
    data: "marble",
  },
  {
    prefab: "marble_statue",
    count: 1,
    families: [8, 9, 0, 1, 6],
    anchors: [[66.5, 23.5]],
    jitter: 0.35,
    minSpacing: 3.8,
    build: "marble_statue",
    data: "marble",
  },
  {
    prefab: "marble_tree",
    count: 1,
    families: [8, 9, 0, 1, 6, 7],
    anchors: [[58.5, 24.5]],
    jitter: 0.4,
    minSpacing: 3.8,
    build: "marble_tree",
  },
  {
    prefab: "marble_obelisk",
    count: 1,
    families: [8, 9, 0, 1, 6],
    anchors: [[63.5, 31.5]],
    jitter: 0.4,
    minSpacing: 3.8,
    build: "marble_obelisk",
    data: "marble",
  },
];

const HOME_RESOURCES: PlaceSpec[] = [
  { prefab: "sapling", count: 3, families: [1, 6, 0, 9], minSpacing: 4.4, build: "sapling", data: "grow" },
  { prefab: "berrybush", count: 2, families: [1, 0, 6], minSpacing: 4.6, data: "grow" },
  { prefab: "berrybush2", count: 2, families: [0, 1, 9], minSpacing: 4.6, data: "grow" },
  { prefab: "grass", count: 3, families: [1, 2, 6, 9], minSpacing: 4.2, data: "grow" },
  { prefab: "reeds", count: 2, families: [3, 9, 1, 6], minSpacing: 4.2, nearWater: 3.5, data: "grow" },
  { prefab: "carrot_planted", count: 2, families: [1, 9], minSpacing: 4.2, data: "grow" },
  { prefab: "mushroom_red", count: 1, families: [0, 9], minSpacing: 4.4, data: "grow" },
  { prefab: "mushroom_green", count: 1, families: [0, 6, 9], minSpacing: 4.4, data: "grow" },
  { prefab: "mushroom_blue", count: 1, families: [3, 0], minSpacing: 4.4, nearWater: 5, data: "grow" },
  { prefab: "evergreen", count: 2, families: [0, 6, 4], minSpacing: 5.0, build: "evergreen" },
  { prefab: "deciduoustree", count: 2, families: [1, 0, 7, 6, 9], minSpacing: 5.2, build: "deciduoustree" },
  { prefab: "marsh_tree", count: 1, families: [3], minSpacing: 4.8, build: "marsh_tree" },
  { prefab: "twiggy_tree", count: 1, families: [2, 1, 4, 5], minSpacing: 4.8, build: "twiggy_tree" },
  { prefab: "pond", count: 2, families: [1, 0, 3, 7, 6], minSpacing: 5.0, nearWater: 8 },
  { prefab: "beehive", count: 1, families: [1, 6, 7], minSpacing: 5.0, data: "hive" },
  { prefab: "rock1", count: 2, families: [4, 2, 1], minSpacing: 4.4, build: "rock1" },
];

const HOME_MONSTERS: PlaceSpec[] = [
  { prefab: "pigman", count: 2, families: [1, 9, 6], minSpacing: 4.6, region: [20, 22, 44, 48] },
  { prefab: "pigguard", count: 1, families: [1, 9, 6], minSpacing: 4.6, region: [20, 22, 44, 48] },
  { prefab: "bunnyman", count: 1, families: [6, 0, 1], minSpacing: 4.6 },
  { prefab: "beefalo", count: 2, families: [2, 1, 6], minSpacing: 5.6 },
  { prefab: "tallbird", count: 1, families: [2, 4, 5, 1], minSpacing: 5.6 },
  { prefab: "frog", count: 1, families: [1, 3, 6, 0], minSpacing: 4.4, nearWater: 4.0 },
  { prefab: "merm", count: 1, families: [3], minSpacing: 4.8, nearWater: 4 },
  { prefab: "rock_lobster", count: 1, families: [4, 5, 2], minSpacing: 4.8, nearWater: 6 },
];

const HOME_OTHER: PlaceSpec[] = [
  {
    prefab: "gravestone",
    count: 1,
    families: [0, 1, 9],
    anchors: [[15.5, 39.5]],
    jitter: 0.5,
    minSpacing: 3.6,
  },
  { prefab: "skeleton", count: 1, families: [0, 6, 1, 9], minSpacing: 4.4, region: [30, 6, 55, 26] },
];

const HOME_UNREGISTERED: PlaceSpec[] = [
  { prefab: "boulder", count: 1, families: [4, 0], minSpacing: 4.6, build: "boulder" },
  { prefab: "bee", count: 2, families: [1, 6], minSpacing: 3.6 },
  { prefab: "butterfly", count: 2, families: [1, 6], minSpacing: 3.6 },
  { prefab: "rabbit", count: 1, families: [1, 6, 0], minSpacing: 3.6 },
  { prefab: "fish", count: 2, aquatic: [201, 202, 206], minSpacing: 3.6 },
  { prefab: "fireflies", count: 1, families: [3, 0, 7], minSpacing: 3.6, nearWater: 8 },
];

// ─────────────────────────────────────────────────────────────────────────────
// Cave «回声地底» — 78×78, 65 visible + 14 unregistered
// ─────────────────────────────────────────────────────────────────────────────

const CAVE_MARKERS: PlaceSpec[] = [
  { prefab: "initial_portal", count: 1, anchors: [[40.5, 43.5]], exact: true, jitter: 0.2 },
  { prefab: "pig_king", count: 1, anchors: [[24.5, 15.5]], exact: true, jitter: 0.35 },
  { prefab: "touchstone", count: 1, anchors: [[60.5, 18.5]], exact: true, jitter: 0.35 },
  { prefab: "moonbase", count: 1, anchors: [[66.5, 37.5]], exact: true, jitter: 0.35 },
  { prefab: "cave_entrance", count: 1, anchors: [[21.5, 29.5]], exact: true, jitter: 0.35 },
  { prefab: "cave_exit", count: 1, anchors: [[50.5, 62.5]], exact: true, jitter: 0.35 },
  { prefab: "wormhole", count: 1, anchors: [[18.5, 65.5]], exact: true, jitter: 0.35 },
];

const CAVE_BOSSES: PlaceSpec[] = [
  { prefab: "dragonfly", count: 1, families: [8, 9, 7, 4], anchors: [[54.5, 30.5]], exact: true, jitter: 0.8, data: "boss" },
];

const CAVE_MARBLE: PlaceSpec[] = [
  {
    prefab: "marble_pillar",
    count: 1,
    families: [8, 9, 0, 7, 4],
    anchors: [[48.5, 39.5]],
    jitter: 0.35,
    minSpacing: 3.8,
    build: "marble_pillar",
    data: "marble",
  },
  {
    prefab: "marble_statue",
    count: 1,
    families: [8, 9, 0, 7, 4],
    anchors: [[52.5, 36.5]],
    jitter: 0.35,
    minSpacing: 3.8,
    build: "marble_statue",
    data: "marble",
  },
  {
    prefab: "marble_tree",
    count: 1,
    families: [9, 8, 4, 0, 7],
    anchors: [[37.5, 37.5]],
    jitter: 0.6,
    minSpacing: 3.8,
    build: "marble_tree",
  },
  {
    prefab: "marble_obelisk",
    count: 1,
    families: [8, 9, 0, 7, 4],
    anchors: [[57.5, 36.5]],
    jitter: 0.35,
    minSpacing: 3.8,
    build: "marble_obelisk",
    data: "marble",
  },
];

const CAVE_RESOURCES: PlaceSpec[] = [
  { prefab: "sapling", count: 1, families: [0, 6, 7], minSpacing: 4.4, build: "sapling", data: "grow" },
  { prefab: "berrybush", count: 1, families: [0, 6, 9], minSpacing: 4.6, data: "grow" },
  { prefab: "berrybush2", count: 1, families: [3, 0], minSpacing: 4.6, data: "grow" },
  { prefab: "grass", count: 1, families: [1, 6, 9], minSpacing: 4.2, data: "grow" },
  { prefab: "reeds", count: 2, families: [3, 9, 0], minSpacing: 4.2, nearWater: 3.5, data: "grow" },
  { prefab: "mushroom_red", count: 3, families: [3, 0, 9, 7], minSpacing: 4.0, data: "grow" },
  { prefab: "mushroom_green", count: 3, families: [0, 6, 3, 9], minSpacing: 4.0, data: "grow" },
  { prefab: "mushroom_blue", count: 3, families: [3, 0, 9], minSpacing: 4.0, nearWater: 7, data: "grow" },
  { prefab: "evergreen", count: 2, families: [0, 4, 7], minSpacing: 4.8, build: "evergreen" },
  { prefab: "deciduoustree", count: 1, families: [7, 0, 9], minSpacing: 4.8, build: "deciduoustree" },
  { prefab: "marsh_tree", count: 2, families: [3], minSpacing: 4.6, build: "marsh_tree" },
  { prefab: "twiggy_tree", count: 1, families: [4, 9, 3], minSpacing: 4.6, build: "twiggy_tree" },
  { prefab: "pond", count: 1, families: [3, 9, 0, 7], minSpacing: 4.8, nearWater: 8 },
  { prefab: "rock1", count: 2, families: [4, 8, 9, 3], minSpacing: 4.4, build: "rock1" },
];

const CAVE_MONSTERS: PlaceSpec[] = [
  { prefab: "spider", count: 2, families: [0, 3, 4, 7], minSpacing: 4.6 },
  { prefab: "spider_warrior", count: 1, families: [8, 0, 3, 7], minSpacing: 4.8 },
  { prefab: "hound", count: 1, families: [8, 4, 9, 0], minSpacing: 5.0 },
  { prefab: "firehound", count: 1, families: [8, 7, 2, 9], minSpacing: 5.0 },
  { prefab: "icehound", count: 1, families: [4, 0, 6, 9], minSpacing: 5.0 },
  { prefab: "bunnyman", count: 1, families: [0, 6, 1], minSpacing: 4.8 },
  { prefab: "tallbird", count: 1, families: [4, 5, 9, 8], minSpacing: 5.2 },
  { prefab: "frog", count: 1, families: [3, 1, 9], minSpacing: 4.4, nearWater: 4.0 },
  { prefab: "tentacle", count: 1, families: [3], minSpacing: 4.8, nearWater: 3.0 },
  { prefab: "merm", count: 1, families: [3], minSpacing: 4.8, nearWater: 4.0 },
  { prefab: "rock_lobster", count: 1, families: [4, 5, 2, 9], minSpacing: 4.8, nearWater: 7 },
];

const CAVE_OTHER: PlaceSpec[] = [
  {
    prefab: "gravestone",
    count: 1,
    families: [8, 9, 4, 3],
    anchors: [[43.5, 35.5]],
    jitter: 0.4,
    minSpacing: 3.6,
  },
  {
    prefab: "skeleton",
    count: 1,
    families: [9, 4, 3, 0, 8],
    anchors: [[47.5, 56.5]],
    jitter: 0.9,
    minSpacing: 4.2,
  },
];

const CAVE_UNREGISTERED: PlaceSpec[] = [
  { prefab: "boulder", count: 2, families: [4, 8, 9], minSpacing: 4.6, build: "boulder" },
  { prefab: "fish", count: 3, aquatic: [201, 202, 207, 206], minSpacing: 3.8 },
  { prefab: "kelp", count: 2, aquatic: [201, 202, 207], minSpacing: 3.8 },
  { prefab: "fireflies", count: 2, families: [3, 0, 7, 9], minSpacing: 3.8 },
  { prefab: "spore", count: 3, families: [3, 0, 9], minSpacing: 3.6 },
  { prefab: "glowworm", count: 2, families: [4, 8, 3], minSpacing: 3.8 },
];

// ─────────────────────────────────────────────────────────────────────────────
// Layout descriptors per world
// ─────────────────────────────────────────────────────────────────────────────

interface WorldLayout {
  markers: PlaceSpec[];
  bosses: PlaceSpec[];
  marble: PlaceSpec[];
  resources: PlaceSpec[];
  monsters: PlaceSpec[];
  other: PlaceSpec[];
  unregistered: PlaceSpec[];
  idBase: number;
  ambientCount: number;
  ambientBase: number;
}

const LAYOUTS: Record<FixtureWorldId, WorldLayout> = {
  sandbox: {
    markers: SANDBOX_MARKERS,
    bosses: SANDBOX_BOSSES,
    marble: SANDBOX_MARBLE,
    resources: SANDBOX_RESOURCES,
    monsters: SANDBOX_MONSTERS,
    other: SANDBOX_OTHER,
    unregistered: SANDBOX_UNREGISTERED,
    idBase: 410001,
    ambientCount: 12000,
    ambientBase: 420001,
  },
  home: {
    markers: HOME_MARKERS,
    bosses: HOME_BOSSES,
    marble: HOME_MARBLE,
    resources: HOME_RESOURCES,
    monsters: HOME_MONSTERS,
    other: HOME_OTHER,
    unregistered: HOME_UNREGISTERED,
    idBase: 210001,
    ambientCount: 0,
    ambientBase: 230001,
  },
  cave: {
    markers: CAVE_MARKERS,
    bosses: CAVE_BOSSES,
    marble: CAVE_MARBLE,
    resources: CAVE_RESOURCES,
    monsters: CAVE_MONSTERS,
    other: CAVE_OTHER,
    unregistered: CAVE_UNREGISTERED,
    idBase: 220001,
    ambientCount: 0,
    ambientBase: 240001,
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// Ambient (unregistered) clutter for capture-size realism
// ─────────────────────────────────────────────────────────────────────────────

interface AmbientSpec {
  prefab: string;
  families: number[];
  weight: number;
}

const AMBIENT_SANDBOX: AmbientSpec[] = [
  { prefab: "flower", families: [1, 6, 7], weight: 6 },
  { prefab: "flower_evil", families: [3, 7, 8], weight: 3 },
  { prefab: "petal", families: [1, 6], weight: 3 },
  { prefab: "grass_tuft", families: [1, 2, 6], weight: 6 },
  { prefab: "fern", families: [0, 3, 9], weight: 5 },
  { prefab: "twig", families: [0, 2, 7, 9], weight: 4 },
  { prefab: "pinecone", families: [0, 6], weight: 3 },
  { prefab: "lichen", families: [4, 8], weight: 3 },
  { prefab: "pebble", families: [4, 5, 2], weight: 4 },
  { prefab: "sea_shell", families: [5], weight: 2 },
  { prefab: "rubble", families: [8, 4, 9], weight: 3 },
  { prefab: "moss", families: [3, 0, 9], weight: 3 },
  { prefab: "butterfly", families: [1, 6], weight: 3 },
  { prefab: "fireflies", families: [3, 0, 7], weight: 2 },
  { prefab: "bird", families: [2, 1, 0], weight: 2 },
];

// ─────────────────────────────────────────────────────────────────────────────
// Engine
// ─────────────────────────────────────────────────────────────────────────────

interface Engine {
  id: FixtureWorldId;
  painted: PaintedWorld;
  W: number;
  H: number;
  landByFamily: number[][];
  waterById: number[][];
  placed: Placed[];
}

function cellIndexAt(painted: PaintedWorld, tx: number, ty: number): number {
  const c = Math.min(painted.width - 1, Math.max(0, Math.floor(tx)));
  const r = Math.min(painted.height - 1, Math.max(0, Math.floor(ty)));
  return r * painted.width + c;
}

function toWorld(tx: number, ty: number, W: number, H: number): { x: number; z: number } {
  return { x: round2((tx - W / 2) * 4), z: round2((H / 2 - ty) * 4) };
}

function isCandidate(engine: Engine, spec: PlaceSpec, tx: number, ty: number, respectSpacing: boolean): boolean {
  const { W, H, painted } = engine;
  if (tx < 3 || tx > W - 3 || ty < 3 || ty > H - 3) return false;
  if (spec.region) {
    const [x0, y0, x1, y1] = spec.region;
    if (tx < x0 || tx > x1 || ty < y0 || ty > y1) return false;
  }
  const idx = cellIndexAt(painted, tx, ty);
  const r = Math.floor(idx / W);
  const c = idx % W;
  const fam = painted.families[r]![c]!;
  if (spec.aquatic) {
    if (fam >= 0) return false;
    if (!spec.aquatic.includes(painted.water[r]![c]!)) return false;
  } else {
    if (fam < 0) return false;
    if (spec.families && spec.families.length > 0 && !spec.families.includes(fam)) return false;
    const wd = painted.waterDistance[r]![c]!;
    if (spec.nearWater !== undefined && wd > spec.nearWater) return false;
    if (spec.farFromWater !== undefined && wd < spec.farFromWater) return false;
  }
  if (respectSpacing && !spec.exact) {
    const min = (spec.minSpacing ?? 4.6) + SPACING_PAD;
    const min2 = min * min;
    for (const p of engine.placed) {
      const dx = p.tx - tx;
      const dy = p.ty - ty;
      if (dx * dx + dy * dy < min2) return false;
    }
  }
  return true;
}

function candidateCells(engine: Engine, spec: PlaceSpec): number[] {
  const { painted, W, H } = engine;
  const out: number[] = [];
  if (spec.aquatic) {
    const seen = new Set<number>();
    for (const id of spec.aquatic) {
      for (const idx of engine.waterById[id] ?? []) {
        if (seen.has(idx)) continue;
        seen.add(idx);
        out.push(idx);
      }
    }
    out.sort((a, b) => a - b);
    return out;
  }
  for (const fam of spec.families ?? []) {
    for (const idx of engine.landByFamily[fam] ?? []) {
      const r = Math.floor(idx / W);
      const c = idx % W;
      if (c < 3 || c > W - 4 || r < 3 || r > H - 4) continue;
      if (spec.region) {
        const [x0, y0, x1, y1] = spec.region;
        if (c + 0.5 < x0 || c + 0.5 > x1 || r + 0.5 < y0 || r + 0.5 > y1) continue;
      }
      if (spec.nearWater !== undefined && painted.waterDistance[r]![c]! > spec.nearWater) continue;
      if (spec.farFromWater !== undefined && painted.waterDistance[r]![c]! < spec.farFromWater) continue;
      out.push(idx);
    }
  }
  out.sort((a, b) => a - b);
  return out;
}

function makeEntity(
  engine: Engine,
  spec: PlaceSpec,
  tx: number,
  ty: number,
  rng: () => number,
  id: string,
): WorldEntityInput {
  const { x, z } = toWorld(tx, ty, engine.W, engine.H);
  const entity: WorldEntityInput = {
    prefab: spec.prefab,
    x,
    z,
    id,
    exist: true,
  };
  if (spec.build) entity.build = `${spec.build}_${1 + Math.floor(rng() * 3)}`;
  if (spec.data === "grow") entity.data = { grow: round2(0.15 + rng() * 0.85) };
  else if (spec.data === "boss") entity.data = { phase: 1, tier: 3 };
  else if (spec.data === "hive") entity.data = { honey: round2(0.3 + rng() * 0.7), bees: 2 + Math.floor(rng() * 4) };
  else if (spec.data === "marble") entity.data = { rune: 1 + Math.floor(rng() * 5) };
  else if (spec.data === "cave") entity.data = { depth: 2 + Math.floor(rng() * 3) };
  return entity;
}

function placeSpec(engine: Engine, spec: PlaceSpec, id: string, rng: () => number): Placed[] {
  const { W, H, painted } = engine;
  const created: Placed[] = [];
  const jitter = spec.jitter ?? 0.35;

  const commit = (tx: number, ty: number): void => {
    const entity = makeEntity(engine, spec, tx, ty, rng, id);
    const placed: Placed = { tx, ty, prefab: spec.prefab, entity };
    engine.placed.push(placed);
    created.push(placed);
  };

  if (spec.anchors && spec.anchors.length > 0) {
    for (let k = 0; k < spec.count; k += 1) {
      const [ax, ay] = spec.anchors[k % spec.anchors.length]!;
      let ok = false;
      for (let attempt = 0; attempt < 240 && !ok; attempt += 1) {
        let tx: number;
        let ty: number;
        if (attempt === 0) {
          tx = ax + (rng() - 0.5) * 2 * jitter;
          ty = ay + (rng() - 0.5) * 2 * jitter;
        } else {
          const radius = 0.8 + attempt * 0.045;
          const angle = rng() * TAU;
          tx = ax + Math.cos(angle) * radius;
          ty = ay + Math.sin(angle) * radius;
        }
        if (isCandidate(engine, spec, tx, ty, true)) {
          commit(tx, ty);
          ok = true;
        }
      }
      if (!ok) throw new Error(`[${engine.id}] cannot place anchored ${spec.prefab} #${k + 1} near (${ax}, ${ay})`);
    }
    return created;
  }

  if (spec.around) {
    const anchor = painted.anchors[spec.around.at];
    if (!anchor) throw new Error(`[${engine.id}] unknown around anchor ${spec.around.at}`);
    for (let k = 0; k < spec.count; k += 1) {
      let ok = false;
      for (let attempt = 0; attempt < 900 && !ok; attempt += 1) {
        const angle = rng() * TAU;
        const rad = spec.around.rMin + (spec.around.rMax - spec.around.rMin) * Math.sqrt(rng());
        const tx = anchor.x + Math.cos(angle) * rad;
        const ty = anchor.y + Math.sin(angle) * rad;
        let spacingOk = true;
        if (!spec.exact) {
          const min = ((spec.minSpacing ?? 4.6) + SPACING_PAD) * (attempt > 500 ? 0.8 : 1);
          for (const p of engine.placed) {
            const dx = p.tx - tx;
            const dy = p.ty - ty;
            if (dx * dx + dy * dy < min * min) {
              spacingOk = false;
              break;
            }
          }
        }
        if (spacingOk && isCandidate(engine, spec, tx, ty, false)) {
          commit(tx, ty);
          ok = true;
        }
      }
      if (!ok) throw new Error(`[${engine.id}] cannot place ${spec.prefab} around ${spec.around.at}`);
    }
    return created;
  }

  const cellList = candidateCells(engine, spec);
  if (cellList.length === 0) {
    throw new Error(`[${engine.id}] no candidate cells for ${spec.prefab} (families ${(spec.families ?? []).join(",")})`);
  }
  const rngSpawn = mulberry32(hashString(`${engine.id}|cell|${spec.prefab}`));
  for (let k = 0; k < spec.count; k += 1) {
    let ok = false;
    for (let attempt = 0; attempt < 9000 && !ok; attempt += 1) {
      const relax = attempt > 6500 ? 0.7 : attempt > 3500 ? 0.85 : 1;
      const idx = cellList[Math.floor(rngSpawn() * cellList.length)]!;
      const tx = (idx % W) + 0.5 + (rngSpawn() - 0.5) * 0.76;
      const ty = Math.floor(idx / W) + 0.5 + (rngSpawn() - 0.5) * 0.76;
      const min = ((spec.minSpacing ?? 4.6) + SPACING_PAD) * relax;
      let spaced = true;
      for (const p of engine.placed) {
        const dx = p.tx - tx;
        const dy = p.ty - ty;
        if (dx * dx + dy * dy < min * min) {
          spaced = false;
          break;
        }
      }
      if (spaced && isCandidate(engine, spec, tx, ty, false)) {
        commit(tx, ty);
        ok = true;
      }
    }
    if (!ok) throw new Error(`[${engine.id}] failed to place ${spec.prefab} #${k + 1}/${spec.count}`);
  }
  return created;
}

function buildAmbientPool(engine: Engine, count: number, startId: number): WorldEntityInput[] {
  if (count <= 0) return [];
  const specs = AMBIENT_SANDBOX;
  const rng = makeRng(engine.id, "ambient-pool");
  const avail = specs
    .map((s) => ({ ...s, families: s.families.filter((f) => (engine.landByFamily[f] ?? []).length > 12) }))
    .filter((s) => s.families.length > 0);
  const weighted: AmbientSpec[] = [];
  for (const s of avail) for (let w = 0; w < s.weight; w += 1) weighted.push(s);
  // Deterministic shuffle so consecutive ambient entities are not grouped by prefab.
  for (let i = weighted.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = weighted[i]!;
    weighted[i] = weighted[j]!;
    weighted[j] = tmp;
  }
  const out: WorldEntityInput[] = [];
  for (let k = 0; k < count; k += 1) {
    const spec = weighted[k % weighted.length]!;
    // family weighted by available tile count
    let total = 0;
    for (const f of spec.families) total += engine.landByFamily[f]!.length;
    let roll = rng() * total;
    let fam = spec.families[0]!;
    for (const f of spec.families) {
      roll -= engine.landByFamily[f]!.length;
      if (roll <= 0) {
        fam = f;
        break;
      }
    }
    const cells = engine.landByFamily[fam]!;
    const idx = cells[Math.floor(rng() * cells.length)]!;
    const tx = (idx % engine.W) + 0.5 + (rng() - 0.5) * 0.8;
    const ty = Math.floor(idx / engine.W) + 0.5 + (rng() - 0.5) * 0.8;
    const { x, z } = toWorld(tx, ty, engine.W, engine.H);
    out.push({
      prefab: spec.prefab,
      x,
      z,
      id: String(startId + k),
      exist: true,
      build: `${spec.prefab}_${1 + Math.floor(rng() * 4)}`,
      data: { variant: 1 + Math.floor(rng() * 5), grow: round2(0.1 + rng() * 0.9) },
    });
  }
  return out;
}

/** Expected visible counts per prefab (matches the hand-written specs). */
export function expectedVisibleCounts(id: FixtureWorldId): Record<string, number> {
  const layout = LAYOUTS[id];
  const counts: Record<string, number> = {};
  for (const group of [layout.markers, layout.bosses, layout.marble, layout.resources, layout.monsters, layout.other]) {
    for (const spec of group) counts[spec.prefab] = (counts[spec.prefab] ?? 0) + spec.count;
  }
  return counts;
}

export function buildFixtureEntities(id: FixtureWorldId): FixtureEntities {
  const painted = paintFixtureWorld(id);
  const { width: W, height: H } = painted;
  const landByFamily: number[][] = Array.from({ length: 10 }, () => []);
  const waterById = new Map<number, number[]>();
  for (let r = 0; r < H; r += 1) {
    for (let c = 0; c < W; c += 1) {
      const idx = r * W + c;
      const fam = painted.families[r]![c]!;
      if (fam >= 0) {
        landByFamily[fam]!.push(idx);
      } else {
        const wid = painted.water[r]![c]!;
        const list = waterById.get(wid) ?? [];
        list.push(idx);
        waterById.set(wid, list);
      }
    }
  }
  const engine: Engine = {
    id,
    painted,
    W,
    H,
    landByFamily,
    waterById: Array.from(waterById.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, list]) => list),
    placed: [],
  };
  // waterById is indexed by tile id; expand into a dense lookup.
  const denseWater: number[][] = Array.from({ length: 256 }, () => []);
  for (const [wid, list] of waterById.entries()) denseWater[wid] = list;
  engine.waterById = denseWater;

  const layout = LAYOUTS[id];
  let nextId = layout.idBase;
  const allocId = (): string => String(nextId++);
  const usedRng = makeRng(id, "placement-v3");

  const visible: WorldEntityInput[] = [];
  let markerCount = 0;
  let bossCount = 0;
  for (const spec of [...layout.markers, ...layout.bosses, ...layout.marble, ...layout.resources, ...layout.monsters, ...layout.other]) {
    const perPrefabRng = makeRng(id, `place|${spec.prefab}`);
    const made = placeSpec(engine, spec, allocId(), perPrefabRng);
    for (const p of made) visible.push(p.entity);
    if (layout.markers.includes(spec)) markerCount += made.length;
    if (layout.bosses.includes(spec)) bossCount += made.length;
  }
  let unregisteredCount = 0;
  const unregistered: WorldEntityInput[] = [];
  for (const spec of layout.unregistered) {
    const perPrefabRng = makeRng(id, `unreg|${spec.prefab}`);
    const made = placeSpec(engine, spec, allocId(), perPrefabRng);
    for (const p of made) unregistered.push(p.entity);
    unregisteredCount += made.length;
  }
  const ambientPool = buildAmbientPool(engine, layout.ambientCount, layout.ambientBase);

  // ── validation & stats ────────────────────────────────────────────────────
  const perPrefab: Record<string, number> = {};
  for (const e of visible) perPrefab[e.prefab] = (perPrefab[e.prefab] ?? 0) + 1;
  const expected = expectedVisibleCounts(id);
  for (const [prefab, count] of Object.entries(expected)) {
    if (count > 0 && (perPrefab[prefab] ?? 0) !== count) {
      throw new Error(`[${id}] expected ${count} × ${prefab}, placed ${perPrefab[prefab] ?? 0}`);
    }
  }
  for (const e of [...visible, ...unregistered]) {
    const halfW = W * 2;
    const halfH = H * 2;
    if (Math.abs(e.x) > halfW - 8 || Math.abs(e.z) > halfH - 8) {
      throw new Error(`[${id}] entity ${e.prefab} out of safe bounds: (${e.x}, ${e.z})`);
    }
  }

  const byPrefab = (prefab: string): Placed[] => engine.placed.filter((p) => p.prefab === prefab);
  const markerPositions = layout.markers.flatMap((s) => byPrefab(s.prefab));
  const bossPositions = layout.bosses.flatMap((s) => byPrefab(s.prefab));
  const minDist = (a: Placed[], b: Placed[], same = false): number => {
    let best = Infinity;
    for (let i = 0; i < a.length; i += 1) {
      for (let j = same ? i + 1 : 0; j < b.length; j += 1) {
        const d = Math.hypot(a[i]!.tx - b[j]!.tx, a[i]!.ty - b[j]!.ty);
        if (d < best) best = d;
      }
    }
    return best;
  };
  let minPair = Infinity;
  for (let i = 0; i < engine.placed.length; i += 1) {
    for (let j = i + 1; j < engine.placed.length; j += 1) {
      const d = Math.hypot(engine.placed[i]!.tx - engine.placed[j]!.tx, engine.placed[i]!.ty - engine.placed[j]!.ty);
      if (d < minPair) minPair = d;
    }
  }
  const stats = {
    visible: visible.length,
    unregistered: unregisteredCount,
    perPrefab,
    minPairTiles: Math.round(minPair * 100) / 100,
    minMarkerTiles: Math.round(minDist(markerPositions, markerPositions, true) * 100) / 100,
    minBossTiles: Math.round(minDist(bossPositions, bossPositions, true) * 100) / 100,
    minBossMarkerTiles: Math.round(minDist(bossPositions, markerPositions) * 100) / 100,
  };
  void markerCount;
  void bossCount;
  void usedRng;
  return { id, painted, visible, unregistered, ambientPool, stats };
}

