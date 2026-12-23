/**
 * Shared data contracts for the atlas server, renderer, converters and tests.
 * See docs/CONTRACT.md for the HTTP-level documentation.
 */

export const SCHEMA_VERSION = "jh-world-v1" as const;

export const GROUPS = [
  "资源点",
  "生物/怪物",
  "大理石线索",
  "世界 BOSS",
  "固定标记",
  "其他",
] as const;

export type GroupName = (typeof GROUPS)[number];

export type RoomKind = "sandbox" | "home" | "cave" | "unknown";

/** One entry of the prefab catalogue: [Chinese name, group, hex colour]. */
export type CatalogTuple = readonly [name: string, group: GroupName, color: string];

export interface CatalogEntry {
  prefab: string;
  name: string;
  group: GroupName;
  color: string;
  /** Single CJK glyph printed on the generated entity badge. */
  glyph: string;
  /** True for 固定标记 entries: they are never hidden by the dynamic layer. */
  always: boolean;
}

export interface TileDefinition {
  id: number;
  name: string;
  color: string;
}

/**
 * Canonical import payload. Only `room_id` (or `masterroleid`), `world` and
 * `entities` are required; the remaining fields are descriptive metadata.
 */
export interface WorldInput {
  schema?: typeof SCHEMA_VERSION | string;
  room_id?: string | number;
  masterroleid?: string | number;
  roomid?: string | number;
  roomtype?: string;
  world_name?: string;
  name?: string;
  captured_at?: string;
  world: {
    width: number;
    height: number;
    tile_size?: number;
    pixel_per_tile?: number;
    /** Tile IDs. rows[0] is the northernmost row (max world Z). */
    rows: number[][];
  };
  /** World-space entities: x points east, z points north, one tile = 4 units. */
  entities: WorldEntityInput[];
  /**
   * Optional display catalogue for this world only (prefab → [中文名, 分组, "#颜色"]).
   * When present it replaces the demo CATALOG for this import; the offline demo
   * fixtures and tests remain on the built-in 49-entry catalogue.
   */
  catalog?: Record<string, CatalogTuple>;
  source?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface WorldEntityInput {
  prefab: string;
  x: number;
  z: number;
  id?: string | number;
  exist?: boolean;
  build?: string;
  data?: unknown;
  [key: string]: unknown;
}

export interface NormalizedEntity extends WorldEntityInput {
  prefab: string;
  x: number;
  z: number;
}

/** Validated, default-filled world ready for rendering. */
export interface NormalizedWorld {
  schema: typeof SCHEMA_VERSION;
  room_id: string;
  masterroleid: string;
  roomid: string | null;
  roomtype: string;
  room_kind: RoomKind;
  room_type_label: string;
  world_name: string;
  captured_at: string | null;
  tile_width: number;
  tile_height: number;
  tile_size: number;
  pixel_per_tile: number;
  scale: number;
  rows: number[][];
  entities: NormalizedEntity[];
  raw_entity_count: number;
  /** Per-world display catalogue; null means the built-in CATALOG. */
  catalog: CatalogEntry[] | null;
  source: Record<string, unknown>;
}

export interface Bounds {
  min_x: number;
  max_x: number;
  min_z: number;
  max_z: number;
  min_y: number;
  max_y: number;
}

export interface CoordinateMapping {
  origin: "bottom-left";
  world_units_per_tile: number;
  pixels_per_tile: number;
  scale: number;
  half_width: number;
  half_height: number;
  site_x: string;
  site_y: string;
  pixel_x: string;
  pixel_y: string;
  inverse: string;
}

export interface GroupCount {
  key: GroupName;
  name: GroupName;
  color: string;
  item_count: number;
  entity_count: number;
}

export interface LayerItem {
  prefab: string;
  name: string;
  group: GroupName;
  color: string;
  glyph: string;
  always: boolean;
  count: number;
  /** Pixel centres [px, py] in the full-resolution (clean / annotated) image. */
  points: number[][];
}

export interface LayerGroup {
  key: GroupName;
  name: GroupName;
  color: string;
  item_count: number;
  entity_count: number;
  items: LayerItem[];
}

/** 「地上重点」叠加层：只保留 BOSS、猪王、月岛、企鹅岛与变异生物。 */
export interface FocusPoint {
  key: string;
  category:
    | "spawn-portal"
    | "oasis"
    | "boss"
    | "pigking"
    | "mutant"
    | "shadow-base"
    | "shadow-part"
    | "water-tree"
    | "cattail"
    | "salt-mine"
    | "toadstool"
    | "toadstool-empty"
    | "lamassu"
    | "minotaur"
    | "lamassu-wormhole"
    | "archive"
    | "ornate-pedestal"
    | "blue-mushroom"
    | "green-mushroom"
    | "red-mushroom";
  prefab: string;
  name: string;
  color: string;
  /** Full-resolution image coordinates. */
  px: number;
  py: number;
  /** Raw game world coordinates, for reference and readouts. */
  wx: number;
  wz: number;
  /** Show a permanent label next to the marker at fit zoom. */
  show_label: boolean;
  /** Optional single-glyph override (defaults to the first character of name). */
  glyph?: string;
  /** Which side of the marker the permanent label sits on (default right / edge-aware left). */
  label_side?: "left" | "right" | "top" | "bottom";
  build?: string;
}

export interface FocusArea {
  key: "moon-island" | "penguin-island";
  name: string;
  color: string;
  /** Ellipse centre in full-resolution image coordinates. */
  px: number;
  py: number;
  /** Ellipse radii in image pixels. */
  rx: number;
  ry: number;
  entity_count: number;
  detail: string;
}

export interface FocusCategory {
  key:
    | "spawn-portal"
    | "oasis"
    | "boss"
    | "pigking"
    | "moon-island"
    | "penguin-island"
    | "mutant"
    | "shadow-base"
    | "shadow-part"
    | "water-tree"
    | "cattail"
    | "salt-mine"
    | "toadstool"
    | "toadstool-empty"
    | "lamassu"
    | "minotaur"
    | "lamassu-wormhole"
    | "archive"
    | "ornate-pedestal"
    | "blue-mushroom"
    | "green-mushroom"
    | "red-mushroom";
  label: string;
  count: number;
  unit: "处" | "区域";
  color: string;
  detail: string;
}

export interface FocusOverlay {
  version: 1;
  kind: "overworld-focus";
  categories: FocusCategory[];
  points: FocusPoint[];
  areas: FocusArea[];
  total_points: number;
  total_areas: number;
  mutant_detection: {
    rule: string;
    prefabs: Array<{ prefab: string; name: string; count: number; builds: string[]; reason: string }>;
    /** 明确不纳入变异生物展示的 prefab（例如沙拉蝾螈）。 */
    excluded_prefabs?: string[];
  };
}

export interface EntityLayer {
  map_id: number;
  room_id: string;
  width: number;
  height: number;
  image_width: number;
  image_height: number;
  tile_width: number;
  tile_height: number;
  tile_pixel_size: number;
  scale: number;
  groups: LayerGroup[];
  /** The seven 固定标记 prefabs (also present in `groups`; shown separately for convenience). */
  always: LayerItem[];
  group_item_count: number;
  always_count: number;
  total_entities: number;
  total_points: number;
  item_counts: Record<string, number>;
  /** Present on live overworld captures: the simplified focus overlay. */
  focus?: FocusOverlay;
  /** 全部生物索引（当前地图上所有生物类型 + 每个点位；供「全部生物」查询/筛选使用）。 */
  creatures?: CreatureIndex;
}

export type CreatureGroup = "boss" | "elite" | "normal";

export interface CreaturePoint {
  px: number;
  py: number;
  wx: number;
  wz: number;
  build?: string;
}

export interface CreatureType {
  prefab: string;
  name: string;
  group: CreatureGroup;
  color: string;
  glyph: string;
  count: number;
  /** 额外说明，例如「普通牛：38 只」「稀有牛：具体变种待 build 确认」。 */
  note?: string;
  points: CreaturePoint[];
}

export interface CreatureIndex {
  version: 1;
  total_types: number;
  total_points: number;
  creatures: CreatureType[];
}

export interface TargetPoint {
  kind: "initial_portal" | "boss" | "landmark";
  prefab: string;
  name: string;
  group: GroupName;
  color: string;
  /** Raw game world coordinates. */
  world_x: number;
  world_z: number;
  /** Shifted site coordinates: x = worldX + half_width, y = worldZ + half_height. */
  x: number;
  y: number;
  /** Full-resolution image coordinates. */
  px: number;
  py: number;
}

export interface WorldStats {
  width: number;
  height: number;
  tile_width: number;
  tile_height: number;
  tile_size: number;
  pixel_per_tile: number;
  scale: number;
  tile_count: number;
  land_tiles: number;
  water_tiles: number;
  unknown_tiles: number;
  raw_entity_count: number;
  entity_count: number;
  visible_entities: number;
  unregistered_entities: number;
  out_of_bounds_entities: number;
  boss_count: number;
  initial_portal: number;
  always_count: number;
  groups: GroupCount[];
  group_counts: Record<GroupName, number>;
  item_counts: Record<string, number>;
  unique_prefabs: number;
}

export interface MapMetadata {
  map_id: number;
  room_id: string;
  roomid: string | null;
  masterroleid: string;
  roomtype: string;
  room_kind: RoomKind;
  room_type_label: string;
  world_name: string;
  captured_at: string | null;
  imported_at: string;
  updated_at: string;
  /** Rendered image size in pixels (width = tile_width * pixel_per_tile). */
  width: number;
  height: number;
  image_width: number;
  image_height: number;
  tile_width: number;
  tile_height: number;
  tile_size: number;
  pixel_per_tile: number;
  tile_pixel_size: number;
  scale: number;
  terrain_size: { tile_width: number; tile_height: number; tile_count: number };
  world_extent: Bounds;
  coordinate_mapping: CoordinateMapping;
  boss_count: number;
  initial_portal: number;
  entity_count: number;
  always_count: number;
  stats: WorldStats;
  targets: TargetPoint[];
  source: Record<string, unknown>;
}

export interface MapImages {
  clean: string;
  annotated: string;
  preview: string;
  thumb: string;
}

/** The record persisted in data/maps.json and returned by the API. */
export interface MapRecord {
  id: number;
  room_id: string;
  roomid: string | null;
  masterroleid: string;
  roomtype: string;
  room_kind: RoomKind;
  room_type_label: string;
  name: string;
  world_name: string;
  created_at: string;
  updated_at: string;
  width: number;
  height: number;
  tile_width: number;
  tile_height: number;
  boss_count: number;
  initial_portal: number;
  entity_count: number;
  always_count: number;
  version: string;
  images: MapImages;
  metadata: MapMetadata;
  /** 实机地上重点图：默认走净图 + 客户端标记层，不再提供烘焙标注图模式。 */
  overlay?: "overworld-focus";
  /** 地下洞穴图使用岩洞配色（2026-12-21）。 */
  theme?: "cave";
}

export interface ImageSizes {
  clean: { width: number; height: number };
  annotated: { width: number; height: number };
  preview: { width: number; height: number };
  thumb: { width: number; height: number };
  icon_size: number;
}

export interface RenderResult {
  record: Omit<MapRecord, "id" | "created_at" | "updated_at" | "images" | "version">;
  layer: EntityLayer;
  buffers: {
    clean: Buffer;
    annotated: Buffer;
    preview: Buffer;
    thumb: Buffer;
  };
  imageSizes: ImageSizes;
}
