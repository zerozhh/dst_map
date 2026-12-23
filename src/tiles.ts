import type { TileDefinition } from "./types.ts";

/**
 * Terrain palette. IDs 1–150 are land (10 families × 15 shade variants);
 * 201–207 and 230 are water. The same table is exported to
 * captures/tiledefs.txt by scripts/generate_fixtures.ts.
 */
const LAND_FAMILIES = [
  { label: "森林地皮", color: "#3e5c49" },
  { label: "草地地皮", color: "#708a54" },
  { label: "热带草原", color: "#a69855" },
  { label: "沼泽地皮", color: "#56614f" },
  { label: "岩石地皮", color: "#78776e" },
  { label: "沙地地皮", color: "#bda978" },
  { label: "桦树林地", color: "#87945b" },
  { label: "枫林地皮", color: "#9b6847" },
  { label: "遗迹地砖", color: "#6d6c77" },
  { label: "腐殖泥地", color: "#6c5845" },
] as const;

const ROMAN = [
  "I",
  "II",
  "III",
  "IV",
  "V",
  "VI",
  "VII",
  "VIII",
  "IX",
  "X",
  "XI",
  "XII",
  "XIII",
  "XIV",
  "XV",
] as const;

/** Lightness offsets for the 15 variants: subtle, so biomes stay readable. */
const SHADE_STEPS = [-0.105, -0.078, -0.052, -0.03, -0.012, 0.012, 0.028, 0.046, 0.065, 0.086, 0.108, 0.132, -0.132, 0.154, -0.156] as const;

function parseHex(hex: string): [number, number, number] {
  const value = hex.replace("#", "");
  return [
    Number.parseInt(value.slice(0, 2), 16),
    Number.parseInt(value.slice(2, 4), 16),
    Number.parseInt(value.slice(4, 6), 16),
  ];
}

function toHex(rgb: readonly number[]): string {
  return `#${rgb
    .map((channel) => Math.max(0, Math.min(255, Math.round(channel))).toString(16).padStart(2, "0"))
    .join("")}`;
}

/** amount > 0 warms/lifts the colour, amount < 0 deepens it toward ink green. */
export function shadeHex(hex: string, amount: number): string {
  const [r, g, b] = parseHex(hex);
  if (amount >= 0) {
    // Warm parchment rather than pure white keeps the map painterly.
    return toHex([
      r + (245 - r) * amount * 0.82,
      g + (232 - g) * amount * 0.82,
      b + (196 - b) * amount * 0.66,
    ]);
  }
  const t = -amount;
  return toHex([r * (1 - t * 0.9) + 8 * t, g * (1 - t * 0.9) + 16 * t, b * (1 - t * 0.9) + 17 * t]);
}

export const LAND_TILES: TileDefinition[] = LAND_FAMILIES.flatMap((family, familyIndex) =>
  ROMAN.map((roman, variantIndex) => ({
    id: familyIndex * ROMAN.length + variantIndex + 1,
    name: `${family.label}·${roman}`,
    color: shadeHex(family.color, SHADE_STEPS[variantIndex] ?? 0),
  })),
);

/**
 * Water is deliberately a little desaturated so the land and entity badges
 * carry the visual energy of the atlas.
 */
export const WATER_TILE_DEFS: TileDefinition[] = [
  { id: 201, name: "浅湾", color: "#6aa4a2" },
  { id: 202, name: "近海", color: "#4b8997" },
  { id: 203, name: "远海", color: "#367486" },
  { id: 204, name: "深海", color: "#275d72" },
  { id: 205, name: "暗礁", color: "#426c78" },
  { id: 206, name: "潮汐池", color: "#7eb5b0" },
  { id: 207, name: "月光水域", color: "#638ea7" },
  { id: 230, name: "虚空水域", color: "#18364a" },
];

export const TILE_DEFS: TileDefinition[] = [...LAND_TILES, ...WATER_TILE_DEFS];

const TILE_BY_ID = new Map<number, TileDefinition>(TILE_DEFS.map((tile) => [tile.id, tile]));
const WATER_IDS = new Set(WATER_TILE_DEFS.map((tile) => tile.id));
export const UNKNOWN_TILE_COLOR = "#48524f";

export function isWaterTile(id: number): boolean {
  return WATER_IDS.has(id);
}

export function isKnownTile(id: number): boolean {
  return TILE_BY_ID.has(id);
}

export function getTileDefinition(id: number): TileDefinition | undefined {
  return TILE_BY_ID.get(id);
}

export function getTileColor(id: number): string {
  return TILE_BY_ID.get(id)?.color ?? UNKNOWN_TILE_COLOR;
}

/** Tab-separated catalogue written to captures/tiledefs.txt (150 land rows). */
export const TILEDEFS_TEXT: string = `${LAND_TILES.map((tile) => `${tile.id}\t${tile.name}\t${tile.color}`).join("\n")}\n`;

/** Convenience lookup used by the fixture generator and tests. */
export function landTileId(familyIndex: number, variantIndex: number): number {
  return familyIndex * ROMAN.length + variantIndex + 1;
}

/**
 * 实机地图的真正地块枚举：游戏 raw tiles 的低字节是 Don't Starve Together 的
 * `GROUND` id（1 无法通行、2 路、3 岩石、4 泥土、5 热带草原、6 草地、7 森林、
 * 8 沼泽、10 木地板、11 地毯、12 棋盘、16 地下岩、30 落叶林、31 沙漠、
 * 42 卵石滩、43 陨石、44 贝壳滩、47 耕地；201+ 为海洋）。
 * 演示夹具继续使用上面的 150 色合成调色板；实机图用这张按真实地皮的地图。
 */
export const LIVE_TILE_DEFS: TileDefinition[] = [
  { id: 1, name: "无法通行", color: "#222b2c" },
  { id: 2, name: "石子路", color: "#96846d" },
  // 颜色从游戏 assets/tile/1000.ab 的对应地皮贴图（rocky/dirt/grass/forest/marsh_tiles/
  // yellowgrass/desert_dirt/meteor 等）取色后按游戏内观感校正；这些贴图是带透明度的
  // 叠加层，直接取平均会偏白偏灰，不能代表游戏里看到的地面主色。
  { id: 3, name: "岩石地皮", color: "#77736a" }, // rocky
  { id: 4, name: "泥土地皮", color: "#6a523d" }, // dirt
  { id: 5, name: "热带草原地皮", color: "#9c8b4f" }, // yellowgrass
  { id: 6, name: "草地地皮", color: "#57883f" }, // grass
  { id: 7, name: "森林地皮", color: "#355331" }, // forest
  { id: 8, name: "沼泽地皮", color: "#46344d" }, // marsh_tiles
  { id: 9, name: "蛛网地皮", color: "#76786f" }, // web
  { id: 10, name: "木地板", color: "#ad8756" }, // turf_victoria01
  { id: 11, name: "地毯", color: "#843f4a" }, // carpet_tiles
  { id: 12, name: "棋盘地皮", color: "#77756d" }, // CHESSBOARD_BLACK + WHITE
  { id: 13, name: "洞穴地皮", color: "#535b58" },
  { id: 14, name: "菌类地皮", color: "#606247" },
  { id: 15, name: "落水洞地皮", color: "#61564e" },
  { id: 16, name: "地下岩层", color: "#514e47" },
  { id: 17, name: "泥泞地皮", color: "#514039" },
  { id: 30, name: "落叶林地皮", color: "#7d5638" }, // deciduous
  { id: 31, name: "沙漠地皮", color: "#b98a4e" }, // desert_dirt
  // 42/43 都只出现在月岛（月树/月光玻璃/月裂隙同岛，42 在岛西、43 覆盖月之祭坛）：
  // meteor 贴图是浅蓝色系，beach 在月岛表现为蓝灰岸边——二者共同构成游戏里的蓝色月岛。
  { id: 42, name: "月岛地皮·蓝灰岸边", color: "#6fb2cf" }, // 月岛西半
  { id: 43, name: "月岛地皮（月球环形山）", color: "#5a9bc0" }, // meteor
  { id: 44, name: "贝壳沙滩", color: "#cbb88e" },
  { id: 45, name: "档案馆地砖", color: "#77726f" },
  { id: 47, name: "耕地", color: "#5d4633" },
  // 寒带冰原地皮：企鹅、极地花、月岩区域。颜色取自 ground_ice / icefield 贴图。
  { id: 93, name: "冰原地皮·浅", color: "#79adc0" }, // ground_ice
  { id: 113, name: "冰原地皮", color: "#5d9fb8" }, // icefield
  // 猫人村（catcooman）专属的 6 种地面，颜色取自对应 catcooman 贴图。
  { id: 75, name: "猫人村地面", color: "#616b44" }, // catcoomanvillage
  { id: 81, name: "猫人村泥地", color: "#5c4222" }, // catcooman_mud
  { id: 82, name: "猫人村砖路", color: "#4c3e31" }, // catcooman_road2
  { id: 84, name: "猫人村草坪", color: "#426b43" }, // catcooman_lawn
  { id: 87, name: "猫人村落叶地", color: "#7b5721" }, // catcooman_deciduous
  { id: 88, name: "猫人村草原", color: "#51511d" }, // catcooman_savanna
  // 竹林（crane）区域地面，颜色取自 crane_road 贴图。
  { id: 114, name: "竹林地面", color: "#453e2f" }, // crane_road
  { id: 201, name: "近岸浅海", color: "#6aa4a2" },
  { id: 202, name: "近岸浅滩", color: "#72aaa0" },
  { id: 203, name: "涌浪海", color: "#4b8997" },
  { id: 204, name: "怒海", color: "#367486" },
  { id: 205, name: "盐泉海", color: "#426c78" },
  { id: 206, name: "盐泉浅滩", color: "#57969a" },
  { id: 207, name: "危险海域", color: "#2a5e70" },
  { id: 208, name: "浮木海域", color: "#3d6f67" },
  { id: 230, name: "深渊水域", color: "#18364a" },
];
const LIVE_TILE_BY_ID = new Map(LIVE_TILE_DEFS.map((tile) => [tile.id, tile]));
const LIVE_WATER_IDS = new Set([201, 202, 203, 204, 205, 206, 207, 208, 230]);
export const LIVE_UNKNOWN_TILE_COLOR = "#58635d";

export function getLiveTileDefinition(id: number): TileDefinition | undefined {
  return LIVE_TILE_BY_ID.get(id);
}
export function getLiveTileColor(id: number): string {
  return LIVE_TILE_BY_ID.get(id)?.color ?? LIVE_UNKNOWN_TILE_COLOR;
}
export function isKnownLiveTile(id: number): boolean {
  return LIVE_TILE_BY_ID.has(id);
}
export function isLiveWaterTile(id: number): boolean {
  return LIVE_WATER_IDS.has(id);
}

export { LAND_FAMILIES };
