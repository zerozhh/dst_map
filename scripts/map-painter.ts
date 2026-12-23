/**
 * Procedural cartography for the 「饥困荒野地图查询」 demo fixtures.
 *
 * Everything here is deterministic: fixed seeds, fixed recipes and integer
 * hashing only — no Date, no Math.random, no file-system state. The painter
 * builds three hand-tuned worlds:
 *
 *   sandbox  «翠屿沙盒»  346×346  main continent + peninsulas + islands + rivers/lakes/ruins
 *   home     «晨露庭院»   82×82   bright meadow, orchard brooks and a spring lake
 *   cave     «回声地底»   78×78   moonlit cavern, fungal groves, ruins and a chasm
 *
 * The result of `paintFixtureWorld(id)` is a north-first tile grid plus biome
 * metadata used by `scripts/map-entities.ts` to place entities sensibly.
 */
import { LAND_TILES } from "../src/tiles.ts";

export type FixtureWorldId = "sandbox" | "home" | "cave";

export interface Point {
  x: number;
  y: number;
}

export interface PaintedWorld {
  id: FixtureWorldId;
  width: number;
  height: number;
  /** Tile ids, rows[0] is the northernmost row. */
  rows: number[][];
  /** Land family 0–9 per tile, -1 for water. rows[0] = north. */
  families: number[][];
  /** Water tile id per tile (0 on land). rows[0] = north. */
  water: number[][];
  /** Approximate tile distance from each land cell to the nearest water cell (0 on water). */
  waterDistance: number[][];
  /** Named points in continuous tile space (tile centres are *.5). */
  anchors: Record<string, Point>;
  /** Tile id histogram. */
  tileCounts: Record<number, number>;
  familyCounts: Record<number, number>;
  /** Number of cells turned into stone bridges where a trail crosses water. */
  bridgeCells: number;
  /** Non-fatal layout warnings collected while painting (expected to be empty). */
  issues: string[];
}

/** Land family indices, matching `LAND_FAMILIES` in src/tiles.ts. */
export const FAMILY = {
  forest: 0,
  grass: 1,
  savanna: 2,
  swamp: 3,
  rock: 4,
  sand: 5,
  birch: 6,
  maple: 7,
  ruins: 8,
  loam: 9,
} as const;

const FAMILY_LABELS = [
  "森林地皮",
  "草地地皮",
  "热带草原",
  "沼泽地皮",
  "岩石地皮",
  "沙地地皮",
  "桦树林地",
  "枫林地皮",
  "遗迹地砖",
  "腐殖泥地",
];

const TAU = Math.PI * 2;
const INF = 1e9;

// ─────────────────────────────────────────────────────────────────────────────
// Deterministic noise helpers
// ─────────────────────────────────────────────────────────────────────────────

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hashString(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function hash2(ix: number, iy: number, seed: number): number {
  let h = Math.imul(ix | 0, 374761393) + Math.imul(iy | 0, 668265263) + Math.imul(seed | 0, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** Smooth value noise in [-1, 1]. */
function noise2(x: number, y: number, seed: number): number {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const ux = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
  const uy = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
  const a = hash2(x0, y0, seed);
  const b = hash2(x0 + 1, y0, seed);
  const c = hash2(x0, y0 + 1, seed);
  const d = hash2(x0 + 1, y0 + 1, seed);
  const top = a + (b - a) * ux;
  const bottom = c + (d - c) * ux;
  return (top + (bottom - top) * uy) * 2 - 1;
}

/** Fractal value noise in [-1, 1]. */
function fbm(x: number, y: number, octaves: number, seed: number, gain = 0.5, lacunarity = 2): number {
  let amp = 1;
  let freq = 1;
  let sum = 0;
  let norm = 0;
  for (let o = 0; o < octaves; o += 1) {
    sum += amp * noise2(x * freq, y * freq, seed + o * 1013);
    norm += amp;
    amp *= gain;
    freq *= lacunarity;
  }
  return sum / norm;
}

/** Ridged fractal noise in [0, 1]; bright ridges make good mountain crests. */
function ridge(x: number, y: number, octaves: number, seed: number): number {
  let amp = 1;
  let freq = 1;
  let sum = 0;
  let norm = 0;
  for (let o = 0; o < octaves; o += 1) {
    const n = 1 - Math.abs(noise2(x * freq, y * freq, seed + o * 771));
    sum += amp * n * n;
    norm += amp;
    amp *= 0.5;
    freq *= 2;
  }
  return sum / norm;
}

function clamp(value: number, lo: number, hi: number): number {
  return value < lo ? lo : value > hi ? hi : value;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function smoothstep(edge0: number, edge1: number, value: number): number {
  const t = clamp((value - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

// ─────────────────────────────────────────────────────────────────────────────
// Recipe types
// ─────────────────────────────────────────────────────────────────────────────

interface Blob {
  x: number;
  y: number;
  rx: number;
  ry: number;
  w: number;
}

interface Bay {
  x: number;
  y: number;
  rx: number;
  ry: number;
  s: number;
}

/** Biome attraction zone: family `f` wants cells near (x, y) within (rx, ry), weight `w`. */
interface Zone {
  f: number;
  x: number;
  y: number;
  rx: number;
  ry: number;
  w: number;
}

interface LakeSpec {
  x: number;
  y: number;
  rx: number;
  ry: number;
  angle: number;
}

interface PoolSpec {
  x: number;
  y: number;
  r: number;
  id: number;
}

interface RiverSpec {
  pts: Array<[number, number]>;
  w0: number;
  w1: number;
  kind?: "river" | "chasm";
}

interface RuinRect {
  x: number;
  y: number;
  hx: number;
  hy: number;
  angle: number;
  /** 0 = mostly intact; larger values let more vegetation grow through the pavement. */
  overgrow?: number;
}

interface PlazaSpec {
  x: number;
  y: number;
  r: number;
}

interface ClearingSpec {
  at: string;
  r: number;
  family: number;
}

interface PaintRecipe {
  id: FixtureWorldId;
  width: number;
  height: number;
  seed: number;
  blobs: Blob[];
  bays: Bay[];
  zones: Zone[];
  rivers: RiverSpec[];
  lakes: LakeSpec[];
  pools: PoolSpec[];
  ruins: RuinRect[];
  plazas: PlazaSpec[];
  clearings: ClearingSpec[];
  paths: Array<Array<[number, number]>>;
  anchors: Record<string, [number, number]>;
  beach: { min: number; max: number } | null;
  bankLoam: number;
  rockPatches: { threshold: number; fieldMin: number } | null;
  reefs: { zones: Array<{ x: number; y: number; r: number }>; threshold: number } | null;
  tidePools: { threshold: number } | null;
  waterBands: { shallow: number; near: number; far: number; deep: number; voidId: number };
  lakeStyle: "ocean" | "spring" | "moon";
  defaultFamily: number;
  toneBias: number[];
  toneGain: number[];
  /** Extra per-family colour modulation for the cave walls. */
  emberPockets?: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// Sandbox recipe — «翠屿沙盒» 346×346
// ─────────────────────────────────────────────────────────────────────────────

const SANDBOX_ANCHORS: Record<string, [number, number]> = {
  portal: [165.5, 174.5],
  pig_king: [116.5, 140.5],
  touchstone: [94.5, 200.5],
  moonbase: [262.5, 90.5],
  cave_entrance: [190.5, 250.5],
  cave_exit: [78.5, 86.5],
  wormhole: [214.5, 198.5],
  deerclops: [166.5, 60.5],
  bearger: [112.5, 222.5],
  dragonfly: [282.5, 148.5],
  beequeen: [208.5, 162.5],
  klaus: [258.5, 227.5],
  walrus_north: [218.5, 68.5],
  walrus_island: [303.5, 55.5],
  graveyard: [112.5, 164.5],
};

const SANDBOX_RECIPE: PaintRecipe = {
  id: "sandbox",
  width: 346,
  height: 346,
  seed: 0x5a4d_0c01,
  anchors: SANDBOX_ANCHORS,
  blobs: [
    // Heartland of the main continent
    { x: 176, y: 178, rx: 104, ry: 90, w: 1.0 },
    // Western forest bulge
    { x: 124, y: 140, rx: 54, ry: 48, w: 0.84 },
    // North-east highlands
    { x: 240, y: 132, rx: 58, ry: 48, w: 0.84 },
    // South-west lowland (swamp delta)
    { x: 104, y: 226, rx: 50, ry: 44, w: 0.86 },
    // South-east ruins country
    { x: 244, y: 232, rx: 48, ry: 40, w: 0.86 },
    // North-west highland peninsula
    { x: 88, y: 94, rx: 42, ry: 38, w: 0.84 },
    // Northern crag (Deerclops)
    { x: 166, y: 64, rx: 30, ry: 22, w: 0.88 },
    // North cape where walruses haul out
    { x: 220, y: 72, rx: 22, ry: 15, w: 0.86 },
    // North-east birch plateau (moonbase)
    { x: 266, y: 88, rx: 42, ry: 34, w: 0.86 },
    // Eastern savanna / Dragonfly flats
    { x: 284, y: 152, rx: 34, ry: 34, w: 0.84 },
    // Southern shore
    { x: 186, y: 268, rx: 48, ry: 30, w: 0.86 },
    // Support for the ruins pavement
    { x: 258, y: 227, rx: 25, ry: 20, w: 0.78 },
    { x: 276, y: 246, rx: 11, ry: 10, w: 0.8 },
    // Offshore islands
    { x: 303, y: 55, rx: 19, ry: 15, w: 0.92 }, // walrus island (NE)
    { x: 47, y: 168, rx: 19, ry: 21, w: 0.92 }, // west forest island
    { x: 45, y: 291, rx: 17, ry: 14, w: 0.92 }, // SW sandbar island
    { x: 306, y: 271, rx: 19, ry: 17, w: 0.92 }, // SE maple/rock island
    { x: 146, y: 35, rx: 15, ry: 12, w: 0.92 }, // north birch island
    { x: 324, y: 182, rx: 10, ry: 13, w: 0.92 }, // east reef skerry
    { x: 224, y: 36, rx: 13, ry: 10, w: 0.9 }, // NE garden islet
  ],
  bays: [
    { x: 150, y: 298, rx: 26, ry: 16, s: 0.52 }, // south bay
    { x: 310, y: 122, rx: 20, ry: 20, s: 0.46 }, // east bay
    { x: 44, y: 118, rx: 20, ry: 17, s: 0.46 }, // west bay
    { x: 196, y: 38, rx: 20, ry: 13, s: 0.46 }, // northern sound
    { x: 60, y: 254, rx: 16, ry: 14, s: 0.4 }, // south-west inlet
    { x: 306, y: 220, rx: 16, ry: 14, s: 0.46 }, // crescent bay
    { x: 90, y: 34, rx: 16, ry: 12, s: 0.38 }, // north-west cove
    { x: 330, y: 70, rx: 14, ry: 14, s: 0.4 }, // far north-east bay
  ],
  zones: [
    // ── grass meadows (heartland, pig king, touchstone, beequeen) ──────────
    { f: 1, x: 168, y: 178, rx: 40, ry: 36, w: 1.05 },
    { f: 1, x: 116, y: 152, rx: 20, ry: 20, w: 0.9 },
    { f: 1, x: 96, y: 196, rx: 24, ry: 20, w: 0.95 },
    { f: 1, x: 206, y: 170, rx: 26, ry: 24, w: 0.95 },
    { f: 1, x: 186, y: 246, rx: 18, ry: 14, w: 0.85 },
    { f: 1, x: 170, y: 222, rx: 20, ry: 16, w: 0.8 },
    // ── deep forest ────────────────────────────────────────────────────────
    { f: 0, x: 146, y: 110, rx: 42, ry: 32, w: 1.0 },
    { f: 0, x: 96, y: 160, rx: 26, ry: 30, w: 0.92 },
    { f: 0, x: 222, y: 126, rx: 24, ry: 22, w: 0.82 },
    { f: 0, x: 228, y: 196, rx: 24, ry: 22, w: 0.88 },
    { f: 0, x: 122, y: 214, rx: 24, ry: 24, w: 0.86 },
    { f: 0, x: 180, y: 292, rx: 30, ry: 14, w: 0.8 },
    { f: 0, x: 44, y: 166, rx: 22, ry: 24, w: 0.95 },
    // ── savanna (east + dry islands) ───────────────────────────────────────
    { f: 2, x: 286, y: 112, rx: 36, ry: 30, w: 1.0 },
    { f: 2, x: 284, y: 160, rx: 30, ry: 28, w: 0.98 },
    { f: 2, x: 250, y: 112, rx: 18, ry: 16, w: 0.76 },
    { f: 2, x: 46, y: 290, rx: 20, ry: 16, w: 0.95 },
    { f: 2, x: 320, y: 182, rx: 12, ry: 14, w: 0.9 },
    { f: 2, x: 292, y: 220, rx: 18, ry: 16, w: 0.82 },
    { f: 2, x: 224, y: 36, rx: 15, ry: 11, w: 0.88 },
    // ── swamp (south-west delta) ───────────────────────────────────────────
    { f: 3, x: 102, y: 252, rx: 44, ry: 36, w: 1.05 },
    { f: 3, x: 64, y: 274, rx: 24, ry: 20, w: 0.9 },
    { f: 3, x: 118, y: 286, rx: 22, ry: 16, w: 0.85 },
    { f: 3, x: 148, y: 262, rx: 12, ry: 12, w: 0.72 },
    // ── rock / highlands ───────────────────────────────────────────────────
    { f: 4, x: 88, y: 96, rx: 32, ry: 28, w: 1.08 },
    { f: 4, x: 266, y: 88, rx: 22, ry: 16, w: 0.98 },
    { f: 4, x: 270, y: 174, rx: 20, ry: 26, w: 0.95 },
    { f: 4, x: 166, y: 60, rx: 20, ry: 14, w: 1.05 },
    { f: 4, x: 190, y: 250, rx: 16, ry: 14, w: 1.05 },
    { f: 4, x: 218, y: 68, rx: 14, ry: 10, w: 1.0 },
    { f: 4, x: 303, y: 55, rx: 16, ry: 13, w: 1.05 },
    { f: 4, x: 306, y: 271, rx: 12, ry: 12, w: 0.95 },
    { f: 4, x: 78, y: 86, rx: 14, ry: 12, w: 0.96 },
    { f: 4, x: 324, y: 182, rx: 10, ry: 13, w: 1.05 },
    // ── birch groves ───────────────────────────────────────────────────────
    { f: 6, x: 232, y: 84, rx: 36, ry: 26, w: 0.98 },
    { f: 6, x: 146, y: 34, rx: 16, ry: 12, w: 0.98 },
    { f: 6, x: 184, y: 104, rx: 18, ry: 16, w: 0.76 },
    { f: 6, x: 224, y: 36, rx: 14, ry: 10, w: 0.94 },
    // ── maple woods ────────────────────────────────────────────────────────
    { f: 7, x: 236, y: 250, rx: 36, ry: 28, w: 0.98 },
    { f: 7, x: 306, y: 271, rx: 15, ry: 14, w: 0.95 },
    { f: 7, x: 190, y: 280, rx: 22, ry: 14, w: 0.8 },
    { f: 7, x: 286, y: 242, rx: 16, ry: 14, w: 0.82 },
    { f: 7, x: 47, y: 168, rx: 20, ry: 22, w: 0.92 },
    // ── loam corridors (river banks, graveyard grove, south shore) ─────────
    { f: 9, x: 148, y: 178, rx: 16, ry: 26, w: 0.82 },
    { f: 9, x: 150, y: 238, rx: 18, ry: 16, w: 0.8 },
    { f: 9, x: 240, y: 204, rx: 12, ry: 14, w: 0.82 },
    { f: 9, x: 202, y: 286, rx: 14, ry: 10, w: 0.8 },
    { f: 9, x: 196, y: 120, rx: 16, ry: 12, w: 0.74 },
    { f: 9, x: 110, y: 164, rx: 10, ry: 12, w: 0.78 },
  ],
  rivers: [
    // A — 西溪: NW highland spring → 镜湖 → SW swamp delta
    {
      pts: [
        [94, 80], [103, 84], [107, 94], [104, 103], [113, 108], [118, 118], [116, 127], [127, 126],
        [132, 134], [139, 135], [143.5, 141.5],
      ],
      w0: 2.6,
      w1: 3.4,
    },
    {
      pts: [
        [143.5, 141.5], [146, 150], [140, 157], [136, 163], [141, 169], [147, 176], [144, 185], [140, 193],
        [146, 200], [144, 208], [138, 215], [134, 223], [126, 230], [124, 239], [117, 247], [118, 256],
        [112, 265], [107, 275], [106, 284], [103, 292], [102, 300],
      ],
      w0: 3.4,
      w1: 4.8,
    },
    // B — 东溪: east ridge → between heartland and ruins → south sea
    {
      pts: [
        [274, 166], [267, 173], [259, 176], [251, 184], [243, 188], [236, 197], [237, 206], [229, 213],
        [221, 221], [218, 231], [211, 239], [206, 249], [208, 259], [201, 267], [197, 277], [198, 287],
        [195, 298],
      ],
      w0: 2.4,
      w1: 4.4,
    },
    // C — 北溪: NE birch plateau → heartland lake
    {
      pts: [
        [234, 76], [228, 84], [230, 94], [220, 100], [218, 110], [208, 116], [204, 126], [194, 128],
        [190, 135], [180, 138], [174, 146], [162, 146], [154, 144], [148, 142],
      ],
      w0: 2.2,
      w1: 3.0,
    },
    // D — northern tributary from the crag
    {
      pts: [[152, 64], [158, 72], [156, 84], [164, 92], [162, 102], [170, 110], [168, 120], [176, 128], [174, 136], [180, 140]],
      w0: 1.8,
      w1: 2.4,
    },
    // E — south lake outlet
    { pts: [[239, 272], [242, 278], [246, 283], [247, 290], [250, 296]], w0: 2.0, w1: 3.2 },
    // F — east tarn outflow
    { pts: [[284, 117], [291, 120], [297, 117], [304, 121], [311, 125], [318, 128]], w0: 1.8, w1: 2.8 },
  ],
  lakes: [
    { x: 143.5, y: 141.5, rx: 15, ry: 10, angle: -0.25 }, // 镜湖
    { x: 190.5, y: 82.5, rx: 7, ry: 5.5, angle: 0.2 },
    { x: 278, y: 116, rx: 6.5, ry: 4.5, angle: 0.1 },
    { x: 236, y: 266, rx: 9, ry: 6.5, angle: -0.15 },
    { x: 86, y: 207, rx: 4.2, ry: 3.2, angle: 0.2 }, // touchstone pond
    { x: 224, y: 136, rx: 3.4, ry: 2.8, angle: -0.2 },
  ],
  pools: [
    { x: 86, y: 260, r: 4.4, id: 206 },
    { x: 108, y: 263, r: 3.4, id: 206 },
    { x: 70, y: 246, r: 2.8, id: 206 },
    { x: 122, y: 277, r: 2.5, id: 206 },
    { x: 60, y: 282, r: 2.2, id: 206 },
    { x: 296, y: 150, r: 2.6, id: 206 },
    { x: 150, y: 228, r: 2.2, id: 206 },
    { x: 190, y: 144, r: 2.0, id: 206 },
  ],
  ruins: [
    { x: 258.5, y: 227.5, hx: 22, hy: 16.5, angle: -0.14, overgrow: 0.0 },
    { x: 278, y: 246, hx: 6.5, hy: 5.5, angle: 0.3, overgrow: 0.1 },
  ],
  plazas: [
    { x: 165.5, y: 174.5, r: 3.6 },
    { x: 262.5, y: 90.5, r: 3.0 },
  ],
  clearings: [
    { at: "portal", r: 6.8, family: 1 },
    { at: "pig_king", r: 6.6, family: 1 },
    { at: "touchstone", r: 6.0, family: 1 },
    { at: "moonbase", r: 6.6, family: 4 },
    { at: "cave_entrance", r: 6.4, family: 4 },
    { at: "cave_exit", r: 6.4, family: 4 },
    { at: "wormhole", r: 5.2, family: 1 },
    { at: "deerclops", r: 7.6, family: 4 },
    { at: "bearger", r: 6.6, family: 1 },
    { at: "dragonfly", r: 8.2, family: 2 },
    { at: "beequeen", r: 7.8, family: 1 },
    { at: "klaus", r: 8.5, family: 8 },
    { at: "walrus_north", r: 4.2, family: 4 },
    { at: "walrus_island", r: 5.0, family: 4 },
    { at: "graveyard", r: 5.2, family: 1 },
  ],
  paths: [
    // 1: portal → pig king (crosses 西溪 at the lake foot)
    [
      [165.5, 174.5], [157, 167], [150, 161], [143, 156], [136, 153], [129, 150], [123, 146], [116.5, 140.5],
    ],
    // 2: portal → touchstone
    [
      [165.5, 174.5], [158, 179], [150, 182], [143, 184], [134, 187], [124, 189], [114, 192], [104, 196], [94.5, 200.5],
    ],
    // 3: portal → beequeen meadow → dragonfly flats
    [
      [165.5, 174.5], [170, 168], [176, 162], [184, 158], [192, 156], [200, 158], [208.5, 162.5], [218, 160],
      [230, 156], [240, 152], [250, 148], [262, 148], [272, 148], [282.5, 148.5],
    ],
    // 4: portal → north-east highlands → moonbase
    [
      [165.5, 174.5], [172, 166], [180, 158], [188, 150], [196, 142], [204, 136], [212, 132], [222, 128],
      [232, 122], [240, 114], [247, 106], [254, 99], [262.5, 90.5],
    ],
    // 5: portal → wormhole → ruin bridge → Klaus
    [
      [165.5, 174.5], [170, 181], [177, 187], [186, 192], [196, 195], [205, 197], [214.5, 198.5], [219, 204],
      [222, 210], [226, 216], [232, 219], [240, 221], [248, 223], [255, 225], [258.5, 227.5],
    ],
    // 6: portal → cave entrance (south)
    [
      [165.5, 174.5], [167, 184], [169, 194], [171, 204], [174, 214], [178, 224], [182, 234], [187, 243], [190.5, 250.5],
    ],
    // 7: bearger branch from the touchstone trail
    [[134, 187], [128, 194], [124, 202], [120, 210], [116, 217], [112.5, 222.5]],
    // 8: pig king → cave exit (NW highland)
    [
      [116.5, 140.5], [110, 134], [104, 125], [99, 116], [95, 106], [89, 97], [83, 90], [78.5, 86.5],
    ],
    // 9: Klaus → dragonfly (east ridge trail)
    [
      [258.5, 227.5], [266, 218], [272, 208], [276, 198], [279, 186], [281, 174], [282, 160], [282.5, 148.5],
    ],
    // 10: moonbase → north cape → Deerclops crag
    [
      [254, 99], [248, 91], [242, 83], [238, 74], [232, 67], [224, 66], [218, 68], [208, 67], [196, 64], [184, 63],
      [175, 62], [166.5, 60.5],
    ],
  ],
  beach: { min: 1.2, max: 3.5 },
  bankLoam: 1.35,
  rockPatches: null,
  reefs: {
    zones: [
      { x: 303, y: 55, r: 30 },
      { x: 306, y: 271, r: 28 },
      { x: 310, y: 132, r: 22 },
      { x: 47, y: 168, r: 28 },
      { x: 45, y: 291, r: 24 },
      { x: 324, y: 182, r: 18 },
    ],
    threshold: 0.34,
  },
  tidePools: { threshold: 0.36 },
  waterBands: { shallow: 2.3, near: 5.4, far: 10.8, deep: 18.5, voidId: 230 },
  lakeStyle: "ocean",
  defaultFamily: 1,
  toneBias: [0.0, 0.0, 0.06, -0.08, 0.08, 0.26, 0.12, 0.04, 0.0, 0.0],
  toneGain: [1.16, 1.08, 0.96, 0.96, 1.55, 0.62, 0.96, 0.98, 1.0, 0.95],
};

// ─────────────────────────────────────────────────────────────────────────────
// Home recipe — «晨露庭院» 82×82
// ─────────────────────────────────────────────────────────────────────────────

const HOME_ANCHORS: Record<string, [number, number]> = {
  portal: [39.5, 44.5],
  pig_king: [31.5, 35.5],
  touchstone: [54.5, 34.5],
  moonbase: [65.5, 26.5],
  cave_entrance: [24.5, 69.5],
  cave_exit: [64.5, 68.5],
  wormhole: [47.5, 14.5],
  bearger: [13.5, 55.5],
  beequeen: [66.5, 50.5],
};

const HOME_RECIPE: PaintRecipe = {
  id: "home",
  width: 82,
  height: 82,
  seed: 0x40ae_2201,
  anchors: HOME_ANCHORS,
  blobs: [
    { x: 41, y: 43, rx: 45, ry: 43, w: 1.0 },
    { x: 24, y: 20, rx: 20, ry: 16, w: 0.86 },
    { x: 62, y: 62, rx: 20, ry: 16, w: 0.86 },
    { x: 72, y: 64, rx: 7, ry: 5.5, w: 0.92 },
  ],
  bays: [
    { x: 78, y: 10, rx: 16, ry: 12, s: 0.5 },
    { x: 6, y: 76, rx: 16, ry: 12, s: 0.5 },
    { x: 4, y: 28, rx: 10, ry: 12, s: 0.4 },
    { x: 80, y: 78, rx: 12, ry: 10, s: 0.46 },
    { x: 42, y: 84, rx: 14, ry: 8, s: 0.42 },
    { x: 10, y: 48, rx: 9, ry: 10, s: 0.32 },
  ],
  zones: [
    // bright meadow heartland
    { f: 1, x: 38, y: 45, rx: 26, ry: 24, w: 1.08 },
    { f: 1, x: 26, y: 60, rx: 16, ry: 12, w: 0.9 },
    { f: 1, x: 48, y: 36, rx: 16, ry: 12, w: 0.9 },
    { f: 1, x: 38, y: 66, rx: 14, ry: 10, w: 0.86 },
    { f: 1, x: 52, y: 72, rx: 12, ry: 8, w: 0.82 },
    { f: 1, x: 66, y: 51, rx: 12, ry: 11, w: 0.92 },
    // forest groves
    { f: 0, x: 44, y: 15, rx: 16, ry: 10, w: 0.98 },
    { f: 0, x: 14, y: 42, rx: 12, ry: 13, w: 0.94 },
    { f: 0, x: 32, y: 74, rx: 12, ry: 8, w: 0.86 },
    { f: 0, x: 58, y: 26, rx: 12, ry: 10, w: 0.88 },
    { f: 0, x: 72, y: 68, rx: 8, ry: 6, w: 0.9 },
    // birch groves
    { f: 6, x: 19, y: 24, rx: 14, ry: 11, w: 0.98 },
    { f: 6, x: 68, y: 40, rx: 10, ry: 10, w: 0.9 },
    { f: 6, x: 56, y: 14, rx: 10, ry: 7, w: 0.82 },
    { f: 6, x: 47, y: 12, rx: 9, ry: 7, w: 0.84 },
    // maple corners
    { f: 7, x: 67, y: 19, rx: 10, ry: 8, w: 0.96 },
    { f: 7, x: 66, y: 62, rx: 11, ry: 9, w: 0.92 },
    { f: 7, x: 74, y: 34, rx: 7, ry: 7, w: 0.82 },
    // rock garden / grotto outcrops
    { f: 4, x: 64, y: 27, rx: 7, ry: 5.5, w: 0.96 },
    { f: 4, x: 20, y: 70, rx: 7, ry: 6, w: 0.96 },
    { f: 4, x: 62, y: 67, rx: 6, ry: 5, w: 0.94 },
    { f: 4, x: 12, y: 12, rx: 6, ry: 6, w: 0.84 },
    { f: 4, x: 72, y: 62, rx: 5, ry: 4, w: 0.9 },
    // sandy garden edge
    { f: 5, x: 46, y: 73, rx: 9, ry: 5, w: 0.78 },
    { f: 5, x: 70, y: 50, rx: 7, ry: 6, w: 0.7 },
    // loam garden beds / orchard floor
    { f: 9, x: 44, y: 52, rx: 10, ry: 8, w: 0.84 },
    { f: 9, x: 60, y: 58, rx: 8, ry: 7, w: 0.8 },
    { f: 9, x: 33, y: 40, rx: 8, ry: 6, w: 0.76 },
    { f: 9, x: 51, y: 32, rx: 8, ry: 7, w: 0.76 },
    // small water-meadow / marsh bayou around the west pond and its outflow
    { f: 3, x: 21, y: 58, rx: 8, ry: 7, w: 0.9 },
    { f: 3, x: 15, y: 67, rx: 5, ry: 4, w: 0.8 },
  ],
  rivers: [
    // North stream → spring lake
    {
      pts: [[52, 3], [55, 9], [53, 15], [56, 21], [53, 27], [50, 32], [52, 38], [49, 43], [53, 47], [54, 50]],
      w0: 2.0,
      w1: 3.0,
    },
    // Spring lake outflow → south sea
    { pts: [[54, 61], [53, 65], [55, 69], [52, 73], [49, 77], [47, 81], [46, 84]], w0: 3.0, w1: 3.8 },
    // Garden brook → west pond → SW bay
    { pts: [[14, 8], [17, 15], [20, 22], [23, 28], [24, 33], [25, 39], [26, 44], [25, 48]], w0: 1.6, w1: 2.2 },
    { pts: [[23, 54], [22, 55], [19, 60], [16, 65], [12, 71], [9, 76]], w0: 2.2, w1: 2.6 },
  ],
  lakes: [
    { x: 54, y: 56, rx: 8.5, ry: 6.5, angle: -0.15 }, // 晨露池
    { x: 24, y: 52, rx: 4.2, ry: 3.2, angle: 0.2 }, // 西园小池
    { x: 64, y: 33, rx: 3.5, ry: 3, angle: 0.1 }, // 睡莲池
    { x: 33, y: 24, rx: 2.8, ry: 2.3, angle: 0.1 }, // 林间水洼
  ],
  pools: [
    { x: 46, y: 20, r: 1.8, id: 206 },
    { x: 28, y: 43, r: 1.5, id: 206 },
  ],
  ruins: [{ x: 65.5, y: 26.5, hx: 8, hy: 6, angle: 0.12, overgrow: 0.16 }],
  plazas: [
    { x: 39.5, y: 44.5, r: 3.4 },
    { x: 54.5, y: 34.5, r: 2.5 },
  ],
  clearings: [
    { at: "portal", r: 7.0, family: 1 },
    { at: "pig_king", r: 6.2, family: 1 },
    { at: "touchstone", r: 5.6, family: 1 },
    { at: "moonbase", r: 6.2, family: 8 },
    { at: "cave_entrance", r: 5.6, family: 4 },
    { at: "cave_exit", r: 5.6, family: 4 },
    { at: "wormhole", r: 5.2, family: 6 },
    { at: "bearger", r: 6.4, family: 1 },
    { at: "beequeen", r: 6.8, family: 1 },
  ],
  paths: [
    // 1: portal → pig king
    [[39.5, 44.5], [37, 41], [34, 38], [31.5, 35.5]],
    // 2: portal → touchstone → moonbase patio
    [[39.5, 44.5], [43, 41], [46, 38], [50, 36], [54.5, 34.5], [58, 32], [62, 29], [65.5, 26.5]],
    // 3: portal → cave entrance (south-west)
    [[39.5, 44.5], [38, 49], [36, 53], [34, 57], [31, 61], [28, 65], [24.5, 69.5]],
    // 4: portal → east footbridge → beequeen → cave exit
    [
      [39.5, 44.5], [44, 44], [48, 44], [52, 44], [56, 44], [60, 46], [64, 48], [66.5, 50.5], [67, 56],
      [67, 61], [65.5, 65], [64.5, 68.5],
    ],
    // 5: bearger branch from trail 1
    [[34, 38], [30, 41], [26, 44], [21, 48], [17, 52], [13.5, 55.5]],
    // 6: portal → north birch grove → wormhole
    [[39.5, 44.5], [40, 40], [40, 35], [41, 30], [43, 25], [45, 20], [47, 16], [47.5, 14.5]],
    // 7: cave exit connects to the east trail
    [[66.5, 50.5], [67, 56], [67, 61], [65.5, 65], [64.5, 68.5]],
  ],
  beach: { min: 1.0, max: 2.6 },
  bankLoam: 1.2,
  rockPatches: null,
  reefs: null,
  tidePools: { threshold: 0.3 },
  waterBands: { shallow: 1.8, near: 4.0, far: 7.5, deep: 12.0, voidId: 230 },
  lakeStyle: "spring",
  defaultFamily: 1,
  toneBias: [0.02, 0.03, 0.08, -0.06, 0.07, 0.28, 0.12, 0.05, 0.0, 0.0],
  toneGain: [1.1, 1.06, 0.92, 0.92, 1.45, 0.58, 0.95, 0.95, 1.0, 0.92],
};

// ─────────────────────────────────────────────────────────────────────────────
// Cave recipe — «回声地底» 78×78
// ─────────────────────────────────────────────────────────────────────────────

const CAVE_ANCHORS: Record<string, [number, number]> = {
  portal: [40.5, 43.5],
  dragonfly: [54.5, 30.5],
  cave_entrance: [21.5, 29.5],
  cave_exit: [50.5, 62.5],
  wormhole: [18.5, 65.5],
  touchstone: [60.5, 18.5],
  pig_king: [24.5, 15.5],
  moonbase: [66.5, 37.5],
  ruins: [51.5, 32.5],
};

const CAVE_RECIPE: PaintRecipe = {
  id: "cave",
  width: 78,
  height: 78,
  seed: 0xca7e_3301,
  anchors: CAVE_ANCHORS,
  blobs: [
    { x: 39, y: 40, rx: 36, ry: 34, w: 1.0 },
    { x: 24, y: 17, rx: 17, ry: 12, w: 0.92 }, // north fungal grove
    { x: 61, y: 35, rx: 13, ry: 16, w: 0.92 }, // east chamber
    { x: 49, y: 61, rx: 17, ry: 11, w: 0.92 }, // south chamber
    { x: 20, y: 55, rx: 14, ry: 13, w: 0.92 }, // west lake chamber
    { x: 58, y: 14, rx: 9, ry: 8, w: 0.9 }, // north-east pocket
    { x: 57, y: 19, rx: 8, ry: 7, w: 0.82 }, // corridor to the pocket
    { x: 33, y: 52, rx: 8, ry: 6, w: 0.86 }, // lake shore support
    { x: 52, y: 33, rx: 18, ry: 14, w: 0.86 }, // ruined hall support
    { x: 21, y: 63, rx: 10, ry: 8, w: 0.82 }, // wormhole ledge
  ],
  bays: [
    { x: 9, y: 10, rx: 16, ry: 14, s: 0.5 },
    { x: 68, y: 10, rx: 14, ry: 12, s: 0.5 },
    { x: 8, y: 40, rx: 10, ry: 14, s: 0.42 },
    { x: 71, y: 62, rx: 12, ry: 12, s: 0.46 },
    { x: 40, y: 77, rx: 14, ry: 8, s: 0.42 },
    { x: 43, y: 6, rx: 10, ry: 8, s: 0.44 },
    { x: 68, y: 48, rx: 8, ry: 9, s: 0.36 },
  ],
  zones: [
    // bare cavern rock
    { f: 4, x: 40, y: 40, rx: 36, ry: 34, w: 0.64 },
    { f: 4, x: 50, y: 33, rx: 18, ry: 13, w: 0.7 },
    { f: 4, x: 66, y: 37, rx: 8, ry: 10, w: 0.96 },
    { f: 4, x: 50, y: 62, rx: 13, ry: 8, w: 0.92 },
    { f: 4, x: 21, y: 29, rx: 9, ry: 8, w: 0.96 },
    { f: 4, x: 60, y: 18, rx: 8, ry: 7, w: 0.96 },
    { f: 4, x: 38, y: 34, rx: 8, ry: 7, w: 0.86 },
    // loam around portal / lake / wormhole / south caves
    { f: 9, x: 38, y: 45, rx: 15, ry: 10, w: 0.96 },
    { f: 9, x: 43, y: 59, rx: 10, ry: 8, w: 0.86 },
    { f: 9, x: 30, y: 26, rx: 8, ry: 7, w: 0.84 },
    { f: 9, x: 20, y: 64, rx: 8, ry: 7, w: 0.94 },
    { f: 9, x: 58, y: 50, rx: 8, ry: 8, w: 0.82 },
    // fungal mire
    { f: 3, x: 24, y: 17, rx: 15, ry: 11, w: 1.0 },
    { f: 3, x: 36, y: 27, rx: 7, ry: 6, w: 0.84 },
    { f: 3, x: 12, y: 45, rx: 7, ry: 6, w: 0.82 },
    // dark roots / forest patches
    { f: 0, x: 18, y: 31, rx: 9, ry: 8, w: 0.88 },
    { f: 0, x: 55, y: 20, rx: 7, ry: 6, w: 0.78 },
    { f: 0, x: 45, y: 67, rx: 8, ry: 6, w: 0.84 },
    // moss
    { f: 6, x: 26, y: 22, rx: 6, ry: 5, w: 0.82 },
    { f: 6, x: 63, y: 14, rx: 5, ry: 4, w: 0.8 },
    { f: 1, x: 34, y: 20, rx: 5, ry: 4, w: 0.78 },
    // ember maples
    { f: 7, x: 57, y: 58, rx: 8, ry: 6, w: 0.9 },
    { f: 7, x: 12, y: 35, rx: 6, ry: 6, w: 0.8 },
    // bone-dry sand pockets
    { f: 5, x: 46, y: 63, rx: 7, ry: 4, w: 0.84 },
    { f: 5, x: 30, y: 19, rx: 5, ry: 4, w: 0.76 },
  ],
  rivers: [
    // North chasm: surface crack → drops into the moon lake
    {
      pts: [[52, 4], [50, 10], [47, 15], [48, 20], [43, 25], [38, 29], [34, 33], [29, 36], [27, 40], [24, 44], [24, 47]],
      w0: 2.2,
      w1: 3.2,
      kind: "chasm",
    },
    // South outflow of the lake
    { pts: [[28, 61], [30, 66], [32, 72], [35, 78]], w0: 3.0, w1: 2.4, kind: "chasm" },
    // East chasm: splits the east chamber from the southern hall
    {
      pts: [[66, 44], [64, 47], [60, 50], [58, 54], [57, 59], [59, 64], [60, 70], [62, 77]],
      w0: 1.8,
      w1: 2.4,
      kind: "chasm",
    },
  ],
  lakes: [
    { x: 27, y: 54, rx: 13, ry: 9, angle: -0.12 }, // 沉星湖
    { x: 48, y: 34, rx: 3.2, ry: 2.2, angle: 0.1 }, // ruin reflecting pool
  ],
  pools: [
    { x: 34, y: 60, r: 1.8, id: 206 },
    { x: 20, y: 48, r: 1.6, id: 206 },
    { x: 60, y: 58, r: 1.6, id: 206 },
  ],
  ruins: [
    { x: 51.5, y: 32.5, hx: 13, hy: 10, angle: 0.1, overgrow: 0.05 },
    { x: 59, y: 27, hx: 4.5, hy: 4, angle: 0.25, overgrow: 0.14 },
  ],
  plazas: [
    { x: 40.5, y: 43.5, r: 3.8 },
    { x: 60.5, y: 18.5, r: 2.4 },
    { x: 24.5, y: 15.5, r: 2.5 },
    { x: 66.5, y: 37.5, r: 2.7 },
  ],
  clearings: [
    { at: "portal", r: 6.4, family: 9 },
    { at: "dragonfly", r: 7.2, family: 8 },
    { at: "cave_entrance", r: 5.6, family: 4 },
    { at: "cave_exit", r: 5.6, family: 4 },
    { at: "wormhole", r: 5.2, family: 9 },
    { at: "touchstone", r: 5.6, family: 4 },
    { at: "pig_king", r: 6.2, family: 3 },
    { at: "moonbase", r: 6.2, family: 4 },
  ],
  paths: [
    // portal → ruined hall → dragonfly
    [[40.5, 43.5], [43, 41], [46, 39], [49, 37], [51, 35], [54.5, 30.5]],
    // dragonfly → moonbase
    [[54.5, 30.5], [58, 33], [61, 35], [64, 36], [66.5, 37.5]],
    // dragonfly → touchstone
    [[54.5, 30.5], [56, 27], [57, 24], [58, 21], [60.5, 18.5]],
    // portal → cave entrance (fork west)
    [[40.5, 43.5], [37, 39], [34, 36], [31, 33], [27, 31], [24, 30], [21.5, 29.5]],
    // fork → pig king grove
    [[40.5, 43.5], [38, 39], [37, 34], [38, 29], [40, 25], [44, 22], [40, 20], [35, 18], [30, 17], [24.5, 15.5]],
    // portal → south hall (cave exit)
    [[40.5, 43.5], [41, 48], [42, 52], [44, 56], [47, 59], [50.5, 62.5]],
    // portal → lake causeway → wormhole ledge
    [
      [40.5, 43.5], [41, 48], [40, 52], [41, 56], [39, 60], [36, 63], [32, 64], [28, 65], [23, 66], [18.5, 65.5],
    ],
  ],
  beach: null,
  bankLoam: 1.25,
  rockPatches: null,
  reefs: null,
  tidePools: null,
  waterBands: { shallow: 1.4, near: 3.0, far: 5.2, deep: 8.2, voidId: 230 },
  lakeStyle: "moon",
  defaultFamily: 4,
  toneBias: [-0.04, 0.02, 0.04, -0.1, 0.02, 0.12, 0.04, -0.02, 0.0, -0.04],
  toneGain: [1.0, 0.9, 0.9, 0.96, 1.55, 0.82, 0.9, 0.96, 0.96, 0.92],
  emberPockets: true,
};

const RECIPES: Record<FixtureWorldId, PaintRecipe> = {
  sandbox: SANDBOX_RECIPE,
  home: HOME_RECIPE,
  cave: CAVE_RECIPE,
};

// ─────────────────────────────────────────────────────────────────────────────
// Palette helpers
// ─────────────────────────────────────────────────────────────────────────────

function luminance(hex: string): number {
  const value = hex.replace("#", "");
  const r = Number.parseInt(value.slice(0, 2), 16);
  const g = Number.parseInt(value.slice(2, 4), 16);
  const b = Number.parseInt(value.slice(4, 6), 16);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** For each family, variant indices sorted from darkest to lightest. */
const VARIANT_ORDER: number[][] = Array.from({ length: 10 }, (_, family) => {
  const variants = Array.from({ length: 15 }, (_, variant) => ({
    variant,
    lum: luminance(LAND_TILES[family * 15 + variant]!.color),
  }));
  variants.sort((a, b) => a.lum - b.lum || a.variant - b.variant);
  return variants.map((item) => item.variant);
});

function landTileId(family: number, variantIndex: number): number {
  const order = VARIANT_ORDER[family]!;
  const variant = order[clamp(variantIndex, 0, 14)]!;
  return LAND_TILES[family * 15 + variant]!.id;
}

// ─────────────────────────────────────────────────────────────────────────────
// Raster helpers
// ─────────────────────────────────────────────────────────────────────────────

function distanceTransform(width: number, height: number, isSource: (index: number) => boolean): Float32Array {
  const total = width * height;
  const dist = new Float32Array(total);
  for (let i = 0; i < total; i += 1) dist[i] = isSource(i) ? 0 : INF;
  const diag = 1.41421356;
  for (let r = 0; r < height; r += 1) {
    for (let c = 0; c < width; c += 1) {
      const i = r * width + c;
      let v = dist[i]!;
      if (r > 0) {
        v = Math.min(v, dist[i - width]! + 1);
        if (c > 0) v = Math.min(v, dist[i - width - 1]! + diag);
        if (c < width - 1) v = Math.min(v, dist[i - width + 1]! + diag);
      }
      if (c > 0) v = Math.min(v, dist[i - 1]! + 1);
      dist[i] = v;
    }
  }
  for (let r = height - 1; r >= 0; r -= 1) {
    for (let c = width - 1; c >= 0; c -= 1) {
      const i = r * width + c;
      let v = dist[i]!;
      if (r < height - 1) {
        v = Math.min(v, dist[i + width]! + 1);
        if (c < width - 1) v = Math.min(v, dist[i + width + 1]! + diag);
        if (c > 0) v = Math.min(v, dist[i + width - 1]! + diag);
      }
      if (c < width - 1) v = Math.min(v, dist[i + 1]! + 1);
      dist[i] = v;
    }
  }
  return dist;
}

interface SegmentDistance {
  dist: number;
  t: number;
  widthHere: number;
}

/** Minimum distance from point (px, py) to the polyline, plus the interpolated width at the closest point. */
function distanceToPolyline(px: number, py: number, pts: Array<[number, number]>, w0: number, w1: number): SegmentDistance {
  let best = INF;
  let bestT = 0;
  let bestWidth = w0;
  // cumulative lengths for width interpolation
  const lengths: number[] = [0];
  let total = 0;
  for (let i = 1; i < pts.length; i += 1) {
    total += Math.hypot(pts[i]![0] - pts[i - 1]![0], pts[i]![1] - pts[i - 1]![1]);
    lengths.push(total);
  }
  for (let i = 0; i + 1 < pts.length; i += 1) {
    const [ax, ay] = pts[i]!;
    const [bx, by] = pts[i + 1]!;
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
    t = clamp(t, 0, 1);
    const qx = ax + dx * t;
    const qy = ay + dy * t;
    const d = Math.hypot(px - qx, py - qy);
    if (d < best) {
      best = d;
      const along = lengths[i]! + (lengths[i + 1]! - lengths[i]!) * t;
      bestT = total > 0 ? along / total : 0;
      bestWidth = lerp(w0, w1, bestT);
    }
  }
  return { dist: best, t: bestT, widthHere: bestWidth };
}

interface RasterPolyline {
  dist: Float32Array;
  ratio: Float32Array;
  width: Float32Array;
}

/**
 * Carve a river/chasm/trail into a distance buffer. `mark` decides which cells
 * become water (or simply collect distances when `mark` is null).
 */
function rasterizePolyline(
  width: number,
  height: number,
  pts: Array<[number, number]>,
  w0: number,
  w1: number,
  pad: number,
  mark: ((x: number, y: number, dist: number, halfWidth: number, ratio: number) => boolean) | null,
): RasterPolyline {
  const total = width * height;
  const dist = new Float32Array(total).fill(INF);
  const ratio = new Float32Array(total).fill(9);
  const widthHere = new Float32Array(total);
  const lengths: number[] = [0];
  let lengthTotal = 0;
  for (let i = 1; i < pts.length; i += 1) {
    lengthTotal += Math.hypot(pts[i]![0] - pts[i - 1]![0], pts[i]![1] - pts[i - 1]![1]);
    lengths.push(lengthTotal);
  }
  for (let i = 0; i + 1 < pts.length; i += 1) {
    const [ax, ay] = pts[i]!;
    const [bx, by] = pts[i + 1]!;
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const halfMax = Math.max(w0, w1) / 2 + pad;
    const c0 = Math.max(0, Math.floor(Math.min(ax, bx) - halfMax - 1));
    const c1 = Math.min(width - 1, Math.ceil(Math.max(ax, bx) + halfMax + 1));
    const r0 = Math.max(0, Math.floor(Math.min(ay, by) - halfMax - 1));
    const r1 = Math.min(height - 1, Math.ceil(Math.max(ay, by) + halfMax + 1));
    for (let r = r0; r <= r1; r += 1) {
      for (let c = c0; c <= c1; c += 1) {
        const x = c + 0.5;
        const y = r + 0.5;
        let t = len2 > 0 ? ((x - ax) * dx + (y - ay) * dy) / len2 : 0;
        t = clamp(t, 0, 1);
        const qx = ax + dx * t;
        const qy = ay + dy * t;
        const d = Math.hypot(x - qx, y - qy);
        const i2 = r * width + c;
        const along = lengths[i]! + (lengths[i + 1]! - lengths[i]!) * t;
        const wAt = lerp(w0, w1, lengthTotal > 0 ? along / lengthTotal : 0);
        const halfW = Math.max(0.35, wAt / 2);
        const rr = d / halfW;
        if (rr < ratio[i2]!) ratio[i2] = rr;
        if (wAt > widthHere[i2]!) widthHere[i2] = wAt;
        if (d < dist[i2]!) dist[i2] = d;
        if (mark && mark(x, y, d, halfW, rr)) mark(x, y, d, halfW, rr);
      }
    }
  }
  return { dist, ratio, width: widthHere };
}

// ─────────────────────────────────────────────────────────────────────────────
// Variant patterns
// ─────────────────────────────────────────────────────────────────────────────

function ruinTarget(u: number, v: number, tone: number): number {
  const row = Math.floor(v / 3);
  const uu = u + (row % 2 === 0 ? 0 : 1.5);
  const mh = ((v % 3) + 3) % 3;
  const mv = ((uu % 3) + 3) % 3;
  const grout = mh < 0.95 || mv < 0.95;
  if (grout) return -0.9 + 0.25 * tone;
  const block = (Math.floor(uu / 3) + row) % 2 === 0 ? 0.1 : 0.52;
  return block + 0.3 * tone;
}

function plazaTarget(x: number, y: number, pl: PlazaSpec, tone: number): number {
  const dx = x - pl.x;
  const dy = y - pl.y;
  const rad = Math.sqrt(dx * dx + dy * dy);
  if (rad < 1.05) return 0.58 + 0.2 * tone;
  const ang = Math.atan2(dy, dx);
  const seg = (ang + Math.PI) / (Math.PI / 4);
  const spokeDist = Math.abs(seg - Math.round(seg)) * (Math.PI / 4) * rad;
  const ring = Math.floor(rad / 1.18);
  if (spokeDist < 0.62 && rad > 1.15) return -0.55 + 0.18 * tone;
  return (ring % 2 === 0 ? 0.26 : -0.18) + 0.28 * tone;
}

function bridgeTarget(c: number, r: number, tone: number): number {
  const band = (((c + r) % 4) + 4) % 4;
  const base = band === 0 ? -0.62 : band === 2 ? 0.36 : 0.04;
  return base + 0.25 * tone;
}

function toneToVariant(target: number): number {
  return Math.round(clamp(target * 0.8 + 0.5, 0, 1) * 14);
}

// ─────────────────────────────────────────────────────────────────────────────
// Painter
// ─────────────────────────────────────────────────────────────────────────────

export function paintFixtureWorld(id: FixtureWorldId): PaintedWorld {
  const recipe = RECIPES[id];
  const { width: W, height: H, seed } = recipe;
  const total = W * H;
  const debug = (label: string): void => {
    if (process.env.PAINT_DEBUG) console.error(`[paint:${id}] ${label} ${Date.now()}`);
  };
  debug("start");
  const field = new Float32Array(total);

  // 1. Continental potential: metaballs + bays + warped coast noise.
  const blobAt = (x: number, y: number): number => {
    let best = -2;
    for (const b of recipe.blobs) {
      const dx = (x - b.x) / b.rx;
      const dy = (y - b.y) / b.ry;
      const q = dx * dx + dy * dy;
      if (q < 4) best = Math.max(best, b.w * (1 - q));
    }
    return best;
  };

  for (let r = 0; r < H; r += 1) {
    for (let c = 0; c < W; c += 1) {
      const x = c + 0.5;
      const y = r + 0.5;
      let base = blobAt(x, y);
      let bay = 0;
      for (const b of recipe.bays) {
        const dx = (x - b.x) / b.rx;
        const dy = (y - b.y) / b.ry;
        const q = dx * dx + dy * dy;
        if (q < 5) bay = Math.max(bay, b.s * Math.exp(-q * 1.5));
      }
      const wx = 20 * fbm(x * 0.013 + 3.1, y * 0.013 - 1.7, 2, seed + 11);
      const wy = 20 * fbm(x * 0.013 - 8.3, y * 0.013 + 4.2, 2, seed + 29);
      const coast =
        0.3 * fbm((x + wx) * 0.023, (y + wy) * 0.023, 4, seed + 101) +
        0.1 * fbm(x * 0.068, y * 0.068, 3, seed + 211) +
        0.03 * fbm(x * 0.19, y * 0.19, 2, seed + 307);
      field[r * W + c] = base - bay + coast - 0.055;
    }
  }

  // Anchor safety net: gently lift the terrain under every named place so no
  // landmark can accidentally end up in the sea.
  debug("field done");
  for (const [ax, ay] of Object.values(recipe.anchors)) {
    const addBump = (amp: number): void => {
      const r0 = Math.max(0, Math.floor(ay - 26));
      const r1 = Math.min(H - 1, Math.ceil(ay + 26));
      const c0 = Math.max(0, Math.floor(ax - 28));
      const c1 = Math.min(W - 1, Math.ceil(ax + 28));
      for (let r = r0; r <= r1; r += 1) {
        for (let c = c0; c <= c1; c += 1) {
          const q = ((c + 0.5 - ax) / 10) ** 2 + ((r + 0.5 - ay) / 9) ** 2;
          if (q > 6) continue;
          field[r * W + c] = field[r * W + c]! + amp * Math.exp(-q * 1.5);
        }
      }
    };
    addBump(0.16);
    const ai = clamp(Math.floor(ay), 0, H - 1) * W + clamp(Math.floor(ax), 0, W - 1);
    if (field[ai]! < 0.14) addBump(0.14 - field[ai]! + 0.18);
  }

  // 2. Water masks: lakes, pools, rivers & chasms.
  debug("anchors done");
  const waterMask = new Uint8Array(total);
  for (let i = 0; i < total; i += 1) {
    if (field[i]! <= 0) waterMask[i] = 1;
  }
  const lakeMask = new Uint8Array(total);
  const riverMask = new Uint8Array(total);
  const lakeQ = new Float32Array(total).fill(99);
  const poolId = new Uint16Array(total);
  const chasmMask = new Uint8Array(total);
  const chasmRatio = new Float32Array(total).fill(9);
  const chasmWidth = new Float32Array(total);

  for (const lake of recipe.lakes) {
    const cs = Math.cos(lake.angle);
    const sn = Math.sin(lake.angle);
    const extent = Math.max(lake.rx, lake.ry) * 1.5 + 4;
    const r0 = Math.max(0, Math.floor(lake.y - extent));
    const r1 = Math.min(H - 1, Math.ceil(lake.y + extent));
    const c0 = Math.max(0, Math.floor(lake.x - extent));
    const c1 = Math.min(W - 1, Math.ceil(lake.x + extent));
    for (let r = r0; r <= r1; r += 1) {
      for (let c = c0; c <= c1; c += 1) {
        const dx = c + 0.5 - lake.x;
        const dy = r + 0.5 - lake.y;
        const u = dx * cs + dy * sn;
        const v = -dx * sn + dy * cs;
        const q = (u / lake.rx) ** 2 + (v / lake.ry) ** 2;
        const jag = 0.17 * fbm((c + 0.5) * 0.11 + lake.x, (r + 0.5) * 0.11 - lake.y, 2, seed + 501);
        if (q < 1 + jag) {
          const i = r * W + c;
          waterMask[i] = 1;
          lakeMask[i] = 1;
          if (q < lakeQ[i]!) lakeQ[i] = q;
        }
      }
    }
  }

  for (let pi = 0; pi < recipe.pools.length; pi += 1) {
    const pool = recipe.pools[pi]!;
    const extent = pool.r * 1.5 + 2;
    const r0 = Math.max(0, Math.floor(pool.y - extent));
    const r1 = Math.min(H - 1, Math.ceil(pool.y + extent));
    const c0 = Math.max(0, Math.floor(pool.x - extent));
    const c1 = Math.min(W - 1, Math.ceil(pool.x + extent));
    for (let r = r0; r <= r1; r += 1) {
      for (let c = c0; c <= c1; c += 1) {
        const x = c + 0.5;
        const y = r + 0.5;
        const d = Math.hypot(x - pool.x, y - pool.y);
        if (d < pool.r * (1 + 0.2 * noise2(x * 0.24 + pi * 3.1, y * 0.24 - pi * 1.7, seed + 520 + pi))) {
          const i = r * W + c;
          waterMask[i] = 1;
          poolId[i] = pool.id;
        }
      }
    }
  }

  for (let ri = 0; ri < recipe.rivers.length; ri += 1) {
    const river = recipe.rivers[ri]!;
    const noiseSeed = seed + 600 + ri * 37;
    rasterizePolyline(W, H, river.pts, river.w0, river.w1, 2.2, (x, y, _d, halfW, ratio) => {
      const wobble = 0.22 + 0.3 * noise2(x * 0.12 + 4.3, y * 0.12 - 2.7, noiseSeed);
      if (ratio < 1 + wobble) {
        const i = Math.floor(y) * W + Math.floor(x);
        waterMask[i] = 1;
        riverMask[i] = 1;
        if (river.kind === "chasm") {
          chasmMask[i] = 1;
          if (ratio < chasmRatio[i]!) chasmRatio[i] = ratio;
          if (halfW > chasmWidth[i]!) chasmWidth[i] = halfW;
        }
        return true;
      }
      return false;
    });
  }

  // 3. Distance fields: water→land and land→water (chamfer approximation).
  debug("masks done");
  const dLand = distanceTransform(W, H, (i) => waterMask[i] === 0);
  const dWater = distanceTransform(W, H, (i) => waterMask[i] === 1);
  // "Sea" excludes rivers, lakes, pools and chasms so only the outer coast
  // gets a sandy beach ring; inland water is bordered by dark loam instead.
  const dSea = distanceTransform(
    W,
    H,
    (i) => waterMask[i] === 1 && lakeMask[i] === 0 && riverMask[i] === 0 && poolId[i] === 0,
  );

  // 4. Trails (computed up-front so bridges can be cut through rivers).
  debug("distances done");
  const pathDist = new Float32Array(total).fill(INF);
  {
    const allPoints: Array<Array<[number, number]>> = recipe.paths;
    for (const pts of allPoints) {
      for (let i = 0; i + 1 < pts.length; i += 1) {
        const [ax, ay] = pts[i]!;
        const [bx, by] = pts[i + 1]!;
        const dx = bx - ax;
        const dy = by - ay;
        const len2 = dx * dx + dy * dy;
        const r0 = Math.max(0, Math.floor(Math.min(ay, by) - 6));
        const r1 = Math.min(H - 1, Math.ceil(Math.max(ay, by) + 6));
        const c0 = Math.max(0, Math.floor(Math.min(ax, bx) - 6));
        const c1 = Math.min(W - 1, Math.ceil(Math.max(ax, bx) + 6));
        for (let r = r0; r <= r1; r += 1) {
          for (let c = c0; c <= c1; c += 1) {
            const x = c + 0.5;
            const y = r + 0.5;
            let t = len2 > 0 ? ((x - ax) * dx + (y - ay) * dy) / len2 : 0;
            t = clamp(t, 0, 1);
            const d = Math.hypot(x - (ax + dx * t), y - (ay + dy * t));
            const idx = r * W + c;
            if (d < pathDist[idx]!) pathDist[idx] = d;
          }
        }
      }
    }
  }

  // 5. Biome assignment.
  debug("paths done");
  const familyGrid = new Int8Array(total).fill(-1);
  const isBridge = new Uint8Array(total);
  const NO_ZONE = -1e9;
  const zoneScore = new Float32Array(10);

  for (let r = 0; r < H; r += 1) {
    for (let c = 0; c < W; c += 1) {
      const i = r * W + c;
      const x = c + 0.5;
      const y = r + 0.5;
      if (waterMask[i] === 1) {
        const bridgeHalf = 2.65 + 0.25 * noise2(x * 0.3 + 2, y * 0.3 - 5, seed + 909);
        if (pathDist[i]! <= bridgeHalf) {
          isBridge[i] = 1;
          familyGrid[i] = 8;
        }
        continue;
      }

      // ── biome zones ──────────────────────────────────────────────────────
      zoneScore.fill(NO_ZONE);
      for (const z of recipe.zones) {
        const q = ((x - z.x) / z.rx) ** 2 + ((y - z.y) / z.ry) ** 2;
        if (q > 5.5) continue;
        const s = z.w * Math.exp(-1.35 * q);
        if (s > zoneScore[z.f]!) zoneScore[z.f] = s;
      }
      const bwx = 8 * fbm(x * 0.021 + 1.3, y * 0.021 - 2.1, 2, seed + 41);
      const bwy = 8 * fbm(x * 0.021 - 6.7, y * 0.021 + 3.9, 2, seed + 47);
      let f = recipe.defaultFamily;
      let best = NO_ZONE;
      for (let fam = 0; fam < 10; fam += 1) {
        if (zoneScore[fam]! <= NO_ZONE / 2) continue;
        const s =
          zoneScore[fam]! +
          0.26 * fbm((x + bwx) * 0.034 + fam * 3.17, (y + bwy) * 0.034 - fam * 1.91, 3, seed + 900 + fam * 37 + 900) +
          0.1 * fbm(x * 0.085 + 5.1 + fam * 1.7, y * 0.085 - 3.2, 2, seed + 1700 + fam * 23);
        if (s > best) {
          best = s;
          f = fam;
        }
      }

      // ── ridged rock outcrops in highlands ────────────────────────────────
      if (recipe.rockPatches) {
        const fieldHere = field[i]!;
        if (fieldHere > recipe.rockPatches.fieldMin) {
          const rg = ridge((x + bwx) * 0.04, (y + bwy) * 0.04, 4, seed + 1210);
          if (rg > recipe.rockPatches.threshold) f = 4;
        }
      }

      // ── loam banks along rivers/lakes ────────────────────────────────────
      if (recipe.bankLoam > 0 && dWater[i]! <= recipe.bankLoam + 0.7 * noise2(x * 0.13 + 1.7, y * 0.13 - 0.9, seed + 613)) {
        f = 9;
      }

      // ── ruins ────────────────────────────────────────────────────────────
      for (let ri = 0; ri < recipe.ruins.length; ri += 1) {
        const rect = recipe.ruins[ri]!;
        const cs = Math.cos(rect.angle);
        const sn = Math.sin(rect.angle);
        const dx = x - rect.x;
        const dy = y - rect.y;
        const u = dx * cs + dy * sn;
        const v = -dx * sn + dy * cs;
        const edge =
          Math.max(Math.abs(u) / rect.hx, Math.abs(v) / rect.hy) + 0.065 * noise2(x * 0.13, y * 0.13, seed + 400 + ri * 7);
        if (edge < 1) {
          const grow = fbm((x + rect.x * 0.17) * 0.075, (y + rect.y * 0.23) * 0.075, 2, seed + 450 + ri * 11);
          if (!(grow * 0.8 + edge * 0.65 > 0.8 + (rect.overgrow ?? 0))) {
            f = 8;
            break;
          }
        }
      }

      // ── sandy beach ring ─────────────────────────────────────────────────
      if (recipe.beach && f !== 3 && f !== 4 && f !== 8) {
        const bw =
          recipe.beach.min +
          (recipe.beach.max - recipe.beach.min) * (0.5 + 0.5 * noise2(x * 0.06 + 9, y * 0.06 - 4, seed + 777));
        if (dSea[i]! <= bw + 0.35 * noise2(x * 0.2, y * 0.2, seed + 779)) f = 5;
      }

      // ── landmark clearings ───────────────────────────────────────────────
      for (const cl of recipe.clearings) {
        const a = recipe.anchors[cl.at]!;
        const rr = cl.r * (1 + 0.16 * noise2(x * 0.14 + a[0] * 0.7, y * 0.14 - a[1] * 0.7, seed + 830));
        if (Math.hypot(x - a[0], y - a[1]) < rr) {
          f = cl.family;
          break;
        }
      }

      // ── trails wear the turf into loam ───────────────────────────────────
      if (f !== 8 && pathDist[i]! <= 0.9 + 0.28 * noise2(x * 0.2 + 3.1, y * 0.2 - 1.7, seed + 733)) {
        f = 9;
      }

      // ── stone plazas / daises ────────────────────────────────────────────
      for (const pl of recipe.plazas) {
        const dd = Math.hypot(x - pl.x, y - pl.y);
        if (dd < pl.r * (1 + 0.14 * noise2(x * 0.25 + pl.x, y * 0.25 - pl.y, seed + 880))) {
          f = 8;
          break;
        }
      }

      familyGrid[i] = f;
    }
  }

  // 6. Water colours, variants and final tile rows.
  debug("biomes done");
  const rows: number[][] = [];
  const families: number[][] = [];
  const waterRows: number[][] = [];
  const waterDistanceRows: number[][] = [];
  const tileCounts: Record<number, number> = {};
  const familyCounts: Record<number, number> = {};

  for (let r = 0; r < H; r += 1) {
    const row: number[] = [];
    const famRow: number[] = [];
    const watRow: number[] = [];
    const wdRow: number[] = [];
    for (let c = 0; c < W; c += 1) {
      const i = r * W + c;
      const x = c + 0.5;
      const y = r + 0.5;
      const fam = familyGrid[i]!;
      let tileId = 0;
      let waterId = 0;

      if (fam < 0) {
        let id: number;
        if (poolId[i]! > 0) {
          id = poolId[i]!;
        } else if (lakeMask[i] === 1 && recipe.lakeStyle === "moon") {
          const q = lakeQ[i]! + 0.16 * fbm(x * 0.15 + 3, y * 0.15 - 2, 2, seed + 941);
          id = q < 0.24 ? 207 : q < 0.62 ? 202 : 201;
        } else if (lakeMask[i] === 1 && recipe.lakeStyle === "spring") {
          const q = lakeQ[i]! + 0.18 * fbm(x * 0.16 - 4, y * 0.16 + 5, 2, seed + 943);
          id = q < 0.3 ? 206 : q < 0.68 ? 201 : 202;
        } else if (chasmMask[i] === 1) {
          const core = 0.42 + 0.16 * noise2(x * 0.2 + 1.3, y * 0.2 - 7.1, seed + 947);
          id = chasmRatio[i]! < core ? 230 : 204;
        } else {
          const dEff =
            dLand[i]! +
            0.75 * noise2(x * 0.075 + 2.1, y * 0.075 - 5.3, seed + 951) +
            0.35 * fbm(x * 0.03 - 5.1, y * 0.03 + 2.7, 2, seed + 953);
          let reef = false;
          if (recipe.reefs) {
            let zoneScoreR = 0;
            for (const z of recipe.reefs.zones) {
              const q = ((x - z.x) / z.r) ** 2 + ((y - z.y) / z.r) ** 2;
              if (q < 4) zoneScoreR = Math.max(zoneScoreR, Math.exp(-q * 1.2));
            }
            const rn = fbm(x * 0.085 + 7.3, y * 0.085 - 3.9, 2, seed + 957) + 0.35 * zoneScoreR;
            if (dEff > 2.4 && dEff < 9 && rn > recipe.reefs.threshold) reef = true;
          }
          let tide = false;
          if (!reef && recipe.tidePools) {
            const pd = (x - 165.5) * 0.07;
            const pn = fbm(x * 0.07 + 13.7, y * 0.07 - 8.1, 2, seed + 961);
            void pd;
            if (dEff < 2.0 && pn > recipe.tidePools.threshold) tide = true;
          }
          if (reef) id = 205;
          else if (tide) id = 206;
          else if (dEff < recipe.waterBands.shallow) id = 201;
          else if (dEff < recipe.waterBands.near) id = 202;
          else if (dEff < recipe.waterBands.far) id = 203;
          else if (dEff < recipe.waterBands.deep) id = 204;
          else id = recipe.waterBands.voidId;
        }
        waterId = id;
        tileId = id;
        row.push(tileId);
        famRow.push(-1);
        watRow.push(waterId);
        wdRow.push(0);
        tileCounts[tileId] = (tileCounts[tileId] ?? 0) + 1;
        familyCounts[-1] = (familyCounts[-1] ?? 0) + 1;
        continue;
      }

      // ── tone field (smooth low-frequency shading + NW hillshade) ──────────
      const sx = field[r * W + Math.min(W - 1, c + 2)]! - field[r * W + Math.max(0, c - 2)]!;
      const sy = field[Math.min(H - 1, r + 2) * W + c]! - field[Math.max(0, r - 2) * W + c]!;
      const hill = clamp((sx + sy) * 3.4, -1, 1);
      const low = fbm(x * 0.052 + 11.3, y * 0.052 + 7.1, 3, seed + 3);
      const mid = fbm(x * 0.118 - 4.2, y * 0.118 + 9.6, 2, seed + 57);
      const grain = fbm(x * 0.21 + 3.3, y * 0.21 - 1.1, 2, seed + 71);
      let tone = 0.7 * low + 0.28 * mid + 0.1 * grain + 0.9 * hill;

      // Family-specific texture.
      if (fam === 5) {
        tone = tone * 0.55 + 0.22 + 0.2 * Math.sin(x * 0.52 + y * 0.24 + 2.4 * low);
      } else if (fam === 3) {
        tone =
          tone * 0.85 -
          0.08 -
          0.3 * smoothstep(0.08, 0.5, fbm(x * 0.09 + 3.1, y * 0.09 - 5.2, 2, seed + 1103)) +
          0.18 * smoothstep(0.3, 0.62, fbm(x * 0.16 - 7.3, y * 0.16 + 2.4, 2, seed + 1109));
      } else if (fam === 4) {
        tone =
          tone * 0.95 +
          0.04 +
          0.3 * Math.sin(x * 0.27 - y * 0.2 + 2.6 * low) +
          0.26 * smoothstep(0.08, 0.5, fbm(x * 0.11 + 7.1, y * 0.11 - 3.4, 2, seed + 1111)) -
          0.2 * smoothstep(0.16, 0.58, fbm(x * 0.065 - 5.3, y * 0.065 + 2.2, 2, seed + 1117));
      } else if (fam === 0) {
        // dappled light through the canopy
        tone += 0.24 * smoothstep(0.1, 0.55, fbm(x * 0.17 + 2.4, y * 0.17 - 4.2, 2, seed + 1101));
      } else if (fam === 1) {
        // sunlit meadow pockets + faint darker tufts
        tone +=
          0.18 * smoothstep(0.12, 0.6, fbm(x * 0.12 - 3.6, y * 0.12 + 5.1, 2, seed + 1105)) -
          0.08 * smoothstep(0.2, 0.6, fbm(x * 0.2 + 6.3, y * 0.2 - 1.8, 2, seed + 1107));
      } else if (fam === 6) {
        tone += 0.2 * smoothstep(0.12, 0.55, fbm(x * 0.16 + 5.2, y * 0.16 - 7.1, 2, seed + 1131));
      } else if (fam === 7) {
        tone += 0.2 * smoothstep(0.12, 0.55, fbm(x * 0.15 - 2.8, y * 0.15 + 6.4, 2, seed + 1137));
        if (recipe.emberPockets) {
          tone += 0.1 * smoothstep(0.05, 0.45, fbm(x * 0.11 + 6.2, y * 0.11 - 3.8, 2, seed + 1123));
        }
      } else if (fam === 2) {
        tone +=
          0.2 * smoothstep(0.12, 0.55, fbm(x * 0.15 + 4.4, y * 0.15 - 6.2, 2, seed + 1129)) -
          0.1 * smoothstep(0.2, 0.6, fbm(x * 0.075 - 4.1, y * 0.075 + 3.3, 2, seed + 1133));
      } else if (fam === 9) {
        tone += 0.12 * smoothstep(0.15, 0.6, fbm(x * 0.19 + 1.7, y * 0.19 - 5.9, 2, seed + 1141));
      }

      let target: number;
      if (fam === 8) {
        let pattern: number | null = null;
        for (let ri = 0; ri < recipe.ruins.length; ri += 1) {
          const rect = recipe.ruins[ri]!;
          const cs = Math.cos(rect.angle);
          const sn = Math.sin(rect.angle);
          const dx = x - rect.x;
          const dy = y - rect.y;
          const u = dx * cs + dy * sn;
          const v = -dx * sn + dy * cs;
          if (Math.abs(u) <= rect.hx * 1.02 && Math.abs(v) <= rect.hy * 1.02) {
            pattern = ruinTarget(u, v, tone);
            break;
          }
        }
        if (pattern === null) {
          for (const pl of recipe.plazas) {
            if (Math.hypot(x - pl.x, y - pl.y) < pl.r * 1.2) {
              pattern = plazaTarget(x, y, pl, tone);
              break;
            }
          }
        }
        target = pattern ?? (isBridge[i] === 1 ? bridgeTarget(c, r, tone) : tone);
      } else {
        target = tone * recipe.toneGain[fam]! + recipe.toneBias[fam]!;
      }
      const variantIndex = toneToVariant(target);
      tileId = landTileId(fam, variantIndex);
      row.push(tileId);
      famRow.push(fam);
      watRow.push(0);
      wdRow.push(Math.round((dWater[i] ?? 0) * 100) / 100);
      tileCounts[tileId] = (tileCounts[tileId] ?? 0) + 1;
      familyCounts[fam] = (familyCounts[fam] ?? 0) + 1;
    }
    rows.push(row);
    families.push(famRow);
    waterRows.push(watRow);
    waterDistanceRows.push(wdRow);
  }

  const anchors: Record<string, Point> = {};
  debug("tiles done");
  for (const [name, [ax, ay]] of Object.entries(recipe.anchors)) anchors[name] = { x: ax, y: ay };
  const issues: string[] = [];
  for (const [name, a] of Object.entries(anchors)) {
    const ix = clamp(Math.floor(a.x), 0, W - 1);
    const iy = clamp(Math.floor(a.y), 0, H - 1);
    if (waterMask[iy * W + ix] === 1) issues.push(`anchor ${name} sits on water at (${a.x}, ${a.y})`);
  }
  let bridgeCells = 0;
  for (let i = 0; i < total; i += 1) {
    if (isBridge[i] === 1) {
      bridgeCells += 1;
      if (waterMask[i] === 1 && familyGrid[i] !== 8) issues.push(`bridge cell ${i} has family ${familyGrid[i]}`);
    }
  }
  // Every trail centreline pixel must be dry or bridged.
  for (let pi = 0; pi < recipe.paths.length; pi += 1) {
    const pts = recipe.paths[pi]!;
    for (let si = 0; si + 1 < pts.length; si += 1) {
      const [ax, ay] = pts[si]!;
      const [bx, by] = pts[si + 1]!;
      const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / 0.4));
      let wet = 0;
      for (let k = 0; k <= steps; k += 1) {
        const x = ax + ((bx - ax) * k) / steps;
        const y = ay + ((by - ay) * k) / steps;
        const ix = clamp(Math.floor(x), 0, W - 1);
        const iy = clamp(Math.floor(y), 0, H - 1);
        const idx = iy * W + ix;
        if (waterMask[idx] === 1 && isBridge[idx] !== 1) wet += 1;
      }
      if (wet > 0) issues.push(`trail ${pi} crosses ${wet} unbridged water samples near (${ax}, ${ay})->(${bx}, ${by})`);
    }
  }

  return {
    id: recipe.id,
    width: W,
    height: H,
    rows,
    families,
    water: waterRows,
    waterDistance: waterDistanceRows,
    anchors,
    tileCounts,
    familyCounts,
    bridgeCells,
    issues,
  };
}

export function familyLabel(family: number): string {
  return family < 0 ? "水域" : (FAMILY_LABELS[family] ?? "未知");
}

export const FIXTURE_RECIPES = RECIPES;
export const FIXTURE_ANCHORS: Record<FixtureWorldId, Record<string, [number, number]>> = {
  sandbox: SANDBOX_ANCHORS,
  home: HOME_ANCHORS,
  cave: CAVE_ANCHORS,
};

// Keep `TAU` referenced for helpers that may be added later (tree-shaking noise).
void TAU;
void distanceToPolyline;

