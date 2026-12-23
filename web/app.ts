/* ══════════════════════════════════════════════════════════════════════════
   饥困荒野地图查询 — 前端应用
   单页应用：地图档案库 / OpenSeadragon 查看器 / 动态实体图层 / 导入导出
   接口与字段约定见 docs/CONTRACT.md。所有后端字段一律通过 DOM API / textContent
   写入页面，不使用 innerHTML，避免不可信名称与房间号注入。
   ══════════════════════════════════════════════════════════════════════════ */

/* ────────────────────────────── 1. 类型定义 ────────────────────────────── */

type Mode = 'annotated' | 'clean';
type KindFilter = 'all' | 'sandbox' | 'home' | 'cave';
type RoomKindKey = 'sandbox' | 'home' | 'cave' | 'unknown';
type LibraryStatus = 'idle' | 'loading' | 'ready' | 'error';
type StateKind = 'loading' | 'empty' | 'invalid-map' | 'invalid-room' | 'error';

interface MapImages {
  clean?: string;
  annotated?: string;
  preview?: string;
  thumb?: string;
}

interface GroupCount {
  key: string;
  name: string;
  color?: string;
  item_count?: number;
  entity_count?: number;
}

interface MapSummary {
  id: number;
  room_id: string;
  roomid?: string | null;
  roomtype?: string;
  room_kind?: string;
  room_type_label?: string;
  name: string;
  world_name?: string;
  created_at?: string;
  updated_at?: string;
  captured_at?: string | null;
  width?: number;
  height?: number;
  tile_width?: number;
  tile_height?: number;
  boss_count?: number;
  initial_portal?: number;
  entity_count?: number;
  always_count?: number;
  version?: string;
  thumb_url?: string;
  preview_url?: string;
  images?: MapImages;
  metadata?: MapMetadata;
  overlay?: string;
  theme?: string;
  }

interface TargetPoint {
  kind?: string;
  prefab?: string;
  name?: string;
  group?: string;
  color?: string;
  world_x?: number;
  world_z?: number;
  x?: number;
  y?: number;
  px?: number;
  py?: number;
}

interface LiveCaptureJob {
  id: string;
  status: 'running' | 'succeeded' | 'failed';
  stage: string;
  message: string;
  percent: number;
  map_id: number | null;
  result: Record<string, unknown> | null;
  error: { message: string; details: string[]; code?: string; hint?: string[] } | null;
}

interface WorldStats {
  groups?: GroupCount[];
  entity_count?: number;
  boss_count?: number;
  initial_portal?: number;
  always_count?: number;
  [key: string]: unknown;
}

interface MapMetadata {
  width?: number;
  height?: number;
  image_width?: number;
  image_height?: number;
  tile_width?: number;
  tile_height?: number;
  tile_size?: number;
  pixel_per_tile?: number;
  tile_pixel_size?: number;
  scale?: number;
  captured_at?: string | null;
  terrain_size?: { tile_width?: number; tile_height?: number; tile_count?: number };
  world_extent?: { min_x?: number; max_x?: number; min_y?: number; max_y?: number; min_z?: number; max_z?: number };
  coordinate_mapping?: { scale?: number; half_width?: number; half_height?: number; pixels_per_tile?: number; world_units_per_tile?: number; [key: string]: unknown };
  boss_count?: number;
  initial_portal?: number;
  entity_count?: number;
  always_count?: number;
  stats?: WorldStats;
  targets?: TargetPoint[];
  [key: string]: unknown;
}

interface MapRecord extends MapSummary {
  metadata?: MapMetadata;
}

interface Meta {
  maps?: number;
  rooms?: number;
  map_count?: number;
  room_count?: number;
  entities?: number;
  boss_count?: number;
  [key: string]: unknown;
}

interface ApiLayerItem {
  prefab?: string;
  name?: string;
  group?: string;
  color?: string;
  glyph?: string;
  always?: boolean;
  count?: number;
  points?: unknown;
}

interface ApiLayerGroup {
  key?: string;
  name?: string;
  color?: string;
  item_count?: number;
  entity_count?: number;
  items?: ApiLayerItem[];
}

interface EntityLayerRaw {
  map_id?: number;
  room_id?: string;
  width?: number;
  height?: number;
  image_width?: number;
  image_height?: number;
  tile_width?: number;
  tile_height?: number;
  tile_pixel_size?: number;
  scale?: number;
  groups?: ApiLayerGroup[];
  always?: ApiLayerItem[];
  group_item_count?: number;
  always_count?: number;
  total_entities?: number;
  total_points?: number;
  item_counts?: Record<string, number>;
  focus?: unknown;
  creatures?: unknown;
  [key: string]: unknown;
}

/** 规范化后的图层条目（坐标一定为有效的 [px, py] 数值对）。 */
interface LayerItemN {
  prefab: string;
  name: string;
  groupKey: string;
  groupName: string;
  color: string;
  glyph: string;
  always: boolean;
  count: number;
  points: Array<[number, number]>;
  /** 地上重点层专用：显示专用标记样式与永久名称标签。 */
  focus?: boolean;
  focusLabel?: boolean;
  focusCategory?: FocusPointN["category"];
  /** 「全部生物」查询临时 marker（不参与重点层统计）。 */
  query?: boolean;
  labelSide?: FocusPointN["labelSide"];
  /** 同一 prefab 多个点位时，每个点各自可指定标签方向（例：蟾蜍菇）。 */
  pointLabelSides?: Array<FocusPointN["labelSide"]>;
}

interface LayerGroupN {
  key: string;
  name: string;
  color: string;
  items: LayerItemN[];
  pointCount: number;
}

interface LayerModel {
  raw: EntityLayerRaw;
  groups: LayerGroupN[];
  always: LayerItemN[];
  totalItems: number;
  totalPoints: number;
  focus: FocusModelN | null;
  creatures: CreatureIndexN | null;
}

interface CreaturePointN {
  px: number;
  py: number;
  wx: number;
  wz: number;
  build?: string;
}

interface CreatureTypeN {
  prefab: string;
  name: string;
  group: "boss" | "elite" | "normal";
  color: string;
  glyph: string;
  count: number;
  note?: string;
  points: CreaturePointN[];
}

interface CreatureIndexN {
  creatures: CreatureTypeN[];
  totalTypes: number;
  totalPoints: number;
}

interface FocusPointN {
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
  px: number;
  py: number;
  showLabel: boolean;
  glyph?: string;
  labelSide?: "left" | "right" | "top" | "bottom";
}

interface FocusAreaN {
  key: "moon-island" | "penguin-island";
  name: string;
  color: string;
  px: number;
  py: number;
  rx: number;
  ry: number;
  detail: string;
}

interface FocusCategoryN {
  key: string;
  label: string;
  count: number;
  unit: string;
  color: string;
  detail: string;
}

interface FocusModelN {
  categories: FocusCategoryN[];
  points: FocusPointN[];
  areas: FocusAreaN[];
  totalPoints: number;
  totalAreas: number;
  mutantRule: string;
  mutantPrefabs: Array<{ prefab: string; name: string; count: number; reason: string }>;
}

interface Geo {
  imageWidth: number;
  imageHeight: number;
  tileW: number;
  tileH: number;
  tileSize: number;
  pxPerTile: number;
  scale: number;
  halfW: number;
  halfH: number;
}

interface CurrentView {
  map: MapRecord;
  mode: Mode;
  geo: Geo;
  retryNonce: number;
}

type ParsedRoute =
  | { type: 'none' }
  | { type: 'map'; raw: string; id: number | null; mode: Mode }
  | { type: 'room'; raw: string; mode: Mode };

interface LayerViewState {
  mapId: number;
  status: 'idle' | 'loading' | 'ready' | 'error';
  error: string;
  model: LayerModel | null;
  enabled: Set<string>;
  collapsed: Set<string>;
  token: number;
  initialized: boolean;
  groupsBuilt: boolean;
}

interface MarkerEntry {
  key: string;
  item: LayerItemN;
  px: number;
  py: number;
  idx: number;
  btn: HTMLButtonElement;
  wrapper: HTMLElement | null;
  baseZ: string;
}

interface ToastOptions {
  type?: 'info' | 'success' | 'error' | 'loading';
  title: string;
  message?: string;
  duration?: number;
}

interface ToastHandle {
  el: HTMLElement;
  update: (next: Partial<ToastOptions>) => void;
  dismiss: () => void;
}

interface StateAction {
  label: string;
  kind?: 'primary' | 'secondary';
  icon?: string;
  href?: string;
  onClick?: () => void;
}

interface StateSpec {
  kicker?: string;
  title: string;
  desc?: string;
  stamp?: string;
  foot?: string;
  actions?: StateAction[];
  mode?: Mode;
  crumbKind?: string;
  crumbCurrent?: string;
  edition?: string;
  docTitle?: string;
}

/* OpenSeadragon 5.0.1 的最小类型声明（全局脚本在模块前加载）。 */
interface OsdPoint {
  x: number;
  y: number;
}
interface OsdRect {
  x: number;
  y: number;
  width: number;
  height: number;
}
interface OsdViewport {
  getZoom(immediately?: boolean): number;
  getHomeZoom(): number;
  getMaxZoom(): number;
  getBounds(immediately?: boolean): OsdRect;
  getContainerSize(): OsdPoint;
  zoomBy(factor: number, refPoint?: OsdPoint | null, immediately?: boolean): void;
  zoomTo(zoom: number, refPoint?: OsdPoint | null, immediately?: boolean): void;
  panTo(center: OsdPoint, immediately?: boolean): void;
  panBy(delta: OsdPoint, immediately?: boolean): void;
  goHome(immediately?: boolean): void;
  fitBounds(bounds: OsdRect, immediately?: boolean): void;
  applyConstraints(immediately?: boolean): void;
  viewerElementToImageCoordinates(point: OsdPoint): OsdPoint;
  viewportToImageRectangle(rect: OsdRect): OsdRect;
}
interface OsdTiledImage {
  getBounds(): OsdRect;
  getContentSize(): OsdPoint;
  imageToViewportCoordinates(x: number | OsdPoint, y?: number): OsdPoint;
  }
interface OsdWorld {
  getItemAt(index: number): OsdTiledImage | null;
  getItemCount(): number;
}
interface OsdViewer {
  element: HTMLElement;
  viewport: OsdViewport;
  world: OsdWorld;
  open(tileSource: Record<string, unknown>): void;
  close(): void;
  addOverlay(options: { element: HTMLElement; location: unknown; placement?: unknown }): unknown;
  clearOverlays(): void;
  removeOverlay(element: HTMLElement | string): void;
  addHandler(event: string, handler: (event: unknown) => void): unknown;
  removeHandler(event: string, handler: (event: unknown) => void): void;
}
interface OsdStatic {
  (options: Record<string, unknown>): OsdViewer;
  Point: new (x: number, y: number) => OsdPoint;
  Rect: new (x: number, y: number, width: number, height: number) => OsdRect;
  Placement: Record<string, unknown>;
}

/* ────────────────────────────── 2. 常量与工具 ──────────────────────────── */

const LIBRARY_LIMIT = 100;
const MAX_IMPORT_BYTES = 32 * 1024 * 1024;

const GROUP_ORDER = ['资源点', '生物/怪物', '大理石线索', '世界 BOSS', '固定标记', '其他'];
const GROUP_FALLBACK_COLORS: Record<string, string> = {
  资源点: '#9ab36b',
  '生物/怪物': '#d28a64',
  大理石线索: '#d6c39c',
  '世界 BOSS': '#dc6b5d',
  固定标记: '#e8bd68',
  其他: '#ad9bc4',
};

const KIND_EN: Record<RoomKindKey, string> = { sandbox: 'SANDBOX', home: 'HOMESTEAD', cave: 'UNDERGROUND', unknown: 'UNCHARTED' };
const KIND_SHORT: Record<RoomKindKey, string> = { sandbox: '沙盒', home: '家园', cave: '地底', unknown: '未知' };
const KIND_FULL: Record<RoomKindKey, string> = { sandbox: '沙盒世界', home: '家园世界', cave: '地底世界', unknown: '未知世界' };

function str(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}
function num(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
function pad2(value: number): string {
  return String(Math.max(0, Math.trunc(value))).padStart(2, '0');
}
function safeColor(value: unknown, fallback: string): string {
  const raw = str(value).trim();
  if (/^#[0-9a-fA-F]{3,8}$/.test(raw)) return raw;
  return fallback;
}
function fmtNum(value: number): string {
  if (!Number.isFinite(value)) return '—';
  if (Number.isInteger(value)) return String(value);
  return String(Math.round(value * 100) / 100);
}
function fmtCoord(value: number): string {
  if (!Number.isFinite(value)) return '—';
  return String(Math.round(value * 100) / 100);
}
function fmtWorld(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const rounded = Math.round(value * 10) / 10;
  return (rounded < 0 ? '' : '') + rounded.toFixed(1);
}
function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
function fmtDate(iso: unknown): string {
  const raw = str(iso);
  if (!raw) return '—';
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw.length > 10 ? raw.slice(0, 10) : raw;
  return `${date.getFullYear()}.${pad2(date.getMonth() + 1)}.${pad2(date.getDate())}`;
}
function fmtShortDate(iso: unknown): string {
  const raw = str(iso);
  if (!raw) return '';
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw.length > 10 ? raw.slice(5, 10).replace('-', '.') : '';
  return `${pad2(date.getMonth() + 1)}.${pad2(date.getDate())}`;
}
function timeValue(iso: unknown): number {
  const raw = str(iso);
  if (!raw) return 0;
  const t = Date.parse(raw);
  return Number.isNaN(t) ? 0 : t;
}
function truncate(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return `${chars.slice(0, Math.max(1, max - 1)).join('')}…`;
}
function errMsg(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return '发生未知错误，请稍后重试。';
}

class ApiError extends Error {
  status: number;
  details: string[];
  code: string;
  constructor(message: string, status = 0, details: string[] = [], code = '') {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.details = details;
    this.code = code;
  }
}

function normalizeDetails(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw.slice(0, 24)) {
    let text = '';
    if (typeof item === 'string') text = item;
    else if (isRecord(item)) {
      const path = str(item.path ?? item.field ?? item.loc ?? item.key);
      const msg = str(item.message ?? item.error ?? item.msg ?? item.detail);
      if (path && msg) text = `${path}：${msg}`;
      else if (msg) text = msg;
      else {
        try { text = JSON.stringify(item); } catch { text = String(item); }
      }
    } else if (item !== null && item !== undefined) text = String(item);
    text = text.trim();
    if (!text) continue;
    out.push(text.length > 280 ? `${text.slice(0, 277)}…` : text);
  }
  return out;
}

/* ────────────────────────────── 3. DOM 小工具 ──────────────────────────── */

type Child = Node | string | number | null | undefined | false;
type AttrValue = string | number | boolean | null | undefined;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, AttrValue> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') { node.className = String(value); continue; }
    if (key === 'text') { node.textContent = String(value); continue; }
    if (key === 'style') { node.setAttribute('style', String(value)); continue; }
    if (value === true) { node.setAttribute(key, ''); continue; }
    node.setAttribute(key, String(value));
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    node.append(typeof child === 'number' ? String(child) : child);
  }
  return node;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
function icon(name: string, cls = 'icon'): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', cls);
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.appendChild(use);
  return svg;
}

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`页面结构缺失：#${id}`);
  return node as T;
}

const dom = {
  app: byId('app'),
  library: byId('library'),
  mapSwitcher: byId<HTMLButtonElement>('map-switcher'),
  libraryClose: byId<HTMLButtonElement>('library-close'),
  libraryBackdrop: byId<HTMLDivElement>('library-backdrop'),
  inspectorToggle: byId<HTMLButtonElement>('inspector-toggle'),
  inspectorClose: byId<HTMLButtonElement>('inspector-close'),
  exportMenu: byId<HTMLDetailsElement>('export-menu'),
  importBtn: byId<HTMLButtonElement>('import-btn'),
  importBtnLabel: byId('import-btn-label'),
  importBtnSub: byId('import-btn-sub'),
  importAlert: byId('import-alert'),
  liveBtn: byId<HTMLButtonElement>('live-btn'),
  liveBtnLabel: byId('live-btn-label'),
  liveBtnSub: byId('live-btn-sub'),
  liveAlert: byId('live-alert'),
  fileInput: byId<HTMLInputElement>('file-input'),
  searchInput: byId<HTMLInputElement>('search-input'),
  searchClear: byId<HTMLButtonElement>('search-clear'),
  typePills: Array.from(document.querySelectorAll<HTMLButtonElement>('.type-pill')),
  mapList: byId('map-list'),
  libraryCount: byId('library-count'),
  statMaps: byId('stat-maps'),
  statRooms: byId('stat-rooms'),
  statEntities: byId('stat-entities'),
  statBosses: byId('stat-bosses'),
  refreshBtn: byId<HTMLButtonElement>('refresh-btn'),
  crumbKind: byId('crumb-kind'),
  crumbCurrent: byId('crumb-current'),
  editionNo: byId('edition-no'),
  view: byId('view'),
  heroKindEn: byId('hero-kind-en'),
  mapTitle: byId('map-title'),
  mapMeta: byId('map-meta'),
  dlAnnotated: byId<HTMLAnchorElement>('dl-annotated'),
  dlClean: byId<HTMLAnchorElement>('dl-clean'),
  dlLayer: byId<HTMLButtonElement>('dl-layer'),
  dlLayerLabel: byId('dl-layer-label'),
  deleteBtn: byId<HTMLButtonElement>('delete-btn'),
  stageCard: byId('stage-card'),
  modeTabs: Array.from(document.querySelectorAll<HTMLButtonElement>('.mode-tab')),
  viewerWrap: byId('viewer-wrap'),
  viewerEl: byId('viewer'),
  plateNo: byId('plate-no'),
  plateLabel: byId('plate-label'),
  zoomIn: byId<HTMLButtonElement>('zoom-in'),
  zoomOut: byId<HTMLButtonElement>('zoom-out'),
  zoomReset: byId<HTMLButtonElement>('zoom-reset'),
  fullscreenBtn: byId<HTMLButtonElement>('fullscreen-btn'),
  tooltip: byId('map-tooltip'),
  stageLoader: byId('stage-loader'),
  stageLoaderText: byId('stage-loader-text'),
  stageLoaderSub: byId('stage-loader-sub'),
  stageError: byId('stage-error'),
  stageErrorDesc: byId('stage-error-desc'),
  stageErrorRetry: byId<HTMLButtonElement>('stage-error-retry'),
  stageErrorBack: byId<HTMLButtonElement>('stage-error-back'),
  scaleNote: byId('scale-note'),
  inspector: byId('inspector'),
  paneOverview: byId('pane-overview'),
  paneLayers: byId('pane-layers'),
  paneLayersTitle: byId('pane-layers-title'),
  focusPanel: byId('focus-panel'),
  modeTabsWrap: document.querySelector<HTMLElement>('.mode-tabs'),
  ovTerrain: byId('ov-terrain'),
  ovImage: byId('ov-image'),
  ovScale: byId('ov-scale'),
  ovExtent: byId('ov-extent'),
  ovScaleNote: byId('ov-scale-note'),
  ovEntities: byId('ov-entities'),
  ovBoss: byId('ov-boss'),
  ovPortal: byId('ov-portal'),
  ovAlways: byId('ov-always'),
  ovGroups: byId('ov-groups'),
  ovAlwaysList: byId('ov-always-list'),
  ovTargets: byId('ov-targets'),
  ovTargetsEmpty: byId('ov-targets-empty'),
  ovToLayers: byId<HTMLButtonElement>('ov-to-layers'),
  layerLoading: byId('layer-loading'),
  layerError: byId('layer-error'),
  layerErrorMsg: byId('layer-error-msg'),
  layerErrorRetry: byId<HTMLButtonElement>('layer-error-retry'),
  layerContent: byId('layer-content'),
  layerShown: byId('layer-shown'),
  layerTotal: byId('layer-total'),
  layerTypes: byId('layer-types'),
  layerProgress: byId('layer-progress'),
  layerProgressBar: byId('layer-progress-bar'),
  btnSelectAll: byId<HTMLButtonElement>('btn-select-all'),
  btnSelectNone: byId<HTMLButtonElement>('btn-select-none'),
  btnSelectAlways: byId<HTMLButtonElement>('btn-select-always'),
  alwaysCountLabel: byId('always-count-label'),
  alwaysList: byId('always-list'),
  groupsCountLabel: byId('groups-count-label'),
  layerGroups: byId('layer-groups'),
  stateView: byId('state-view'),
  stateStamp: byId('state-stamp'),
  stateKicker: byId('state-kicker'),
  stateTitle: byId('state-title'),
  stateDesc: byId('state-desc'),
  stateActions: byId('state-actions'),
  stateFoot: byId('state-foot'),
  deleteDialog: byId<HTMLDialogElement>('delete-dialog'),
  deleteName: byId('delete-name'),
  deleteRoom: byId('delete-room'),
  deleteError: byId('delete-error'),
  deleteCancel: byId<HTMLButtonElement>('delete-cancel'),
  deleteConfirm: byId<HTMLButtonElement>('delete-confirm'),
  deleteConfirmLabel: byId('delete-confirm-label'),
  connectionBtn: byId<HTMLButtonElement>('connection-btn'),
  connectionDialog: byId<HTMLDialogElement>('connection-dialog'),
  connAdb: byId<HTMLInputElement>('conn-adb'),
  connDevice: byId<HTMLInputElement>('conn-device'),
  connDetect: byId<HTMLButtonElement>('conn-detect'),
  connCheck: byId<HTMLButtonElement>('conn-check'),
  connCheckLabel: byId('conn-check-label'),
  connHint: byId('conn-hint'),
  connSummary: byId('conn-summary'),
  connSteps: byId<HTMLOListElement>('conn-steps'),
  connClose: byId<HTMLButtonElement>('conn-close'),
  connSave: byId<HTMLButtonElement>('conn-save'),
  creatureBtn: byId<HTMLButtonElement>('creature-btn'),
  creatureDialog: byId<HTMLDialogElement>('creature-dialog'),
  creatureSearch: byId<HTMLInputElement>('creature-search'),
  creatureSearchClear: byId<HTMLButtonElement>('creature-search-clear'),
  creatureFilters: byId('creature-filters'),
  creatureList: byId('creature-list'),
  creatureEmpty: byId('creature-empty'),
  creatureSummary: byId('creature-summary'),
  creatureClear: byId<HTMLButtonElement>('creature-clear'),
  creatureClose: byId<HTMLButtonElement>('creature-close'),
  creatureClose2: byId<HTMLButtonElement>('creature-close-2'),
  toasts: byId('toasts'),
  liveRegion: byId('live-region'),
  dropVeil: byId('drop-veil'),
};
const searchBox = document.querySelector<HTMLElement>('.search');

function announce(text: string): void {
  dom.liveRegion.textContent = '';
  window.setTimeout(() => { dom.liveRegion.textContent = text; }, 30);
}

/* ────────────────────────────── 4. API 层 ──────────────────────────────── */

async function fetchJson<T>(url: string, init: RequestInit = {}, timeoutMs = 25000): Promise<T> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await fetch(url, { ...init, signal: controller.signal, headers: { Accept: 'application/json', ...(init.headers ?? {}) } });
  } catch (error) {
    window.clearTimeout(timer);
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new ApiError('请求超时，请稍后重试。', 0);
    }
    throw new ApiError('无法连接图志服务，请确认服务已启动后重试。', 0);
  }
  window.clearTimeout(timer);
  const contentType = response.headers.get('content-type') ?? '';
  let payload: unknown = null;
  let textBody = '';
  try {
    if (contentType.includes('json')) payload = await response.json();
    else {
      textBody = await response.text();
      try { payload = JSON.parse(textBody); } catch { payload = null; }
    }
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const rec = isRecord(payload) ? payload : {};
    const message = str(rec.error) || str(rec.message) || (response.status === 404 ? '请求的内容不存在。' : `请求失败（HTTP ${response.status}）。`);
    throw new ApiError(message, response.status, normalizeDetails(rec.details), str(rec.code));
  }
  if (payload === null || payload === undefined) {
    throw new ApiError('服务返回了无法解析的响应。', response.status);
  }
  return payload as T;
}

function apiListMaps(): Promise<{ items?: unknown; maps?: unknown; total?: unknown }> {
  return fetchJson(`/api/maps?limit=${LIBRARY_LIMIT}`);
}
function apiMeta(): Promise<Meta> {
  return fetchJson('/api/meta');
}
function apiMapDetail(id: number): Promise<unknown> {
  return fetchJson(`/api/maps/${encodeURIComponent(String(id))}`);
}
function apiMetadata(id: number): Promise<MapMetadata> {
  return fetchJson(`/api/maps/${encodeURIComponent(String(id))}/metadata`);
}
function apiLayer(id: number): Promise<EntityLayerRaw> {
  return fetchJson(`/api/maps/${encodeURIComponent(String(id))}/entity-layer`, {}, 30000);
}
function apiDelete(id: number): Promise<unknown> {
  return fetchJson(`/api/maps/${encodeURIComponent(String(id))}`, { method: 'DELETE' });
}
function apiImport(body: string): Promise<Record<string, unknown>> {
  return fetchJson('/api/maps/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  }, 150000);
}
function apiStartLiveCapture(target: 'surface' | 'underground'): Promise<{ job?: unknown; reused?: unknown }> {
  return fetchJson(`/api/live/capture?target=${target}`, { method: 'POST' }, 25000);
}
function apiLiveJob(jobId: string): Promise<{ job?: unknown }> {
  return fetchJson(`/api/live/capture/${encodeURIComponent(jobId)}`, {}, 15000);
}
function apiLiveSettings(): Promise<Record<string, unknown>> {
  return fetchJson('/api/live/settings', {}, 15000);
}
function apiLivePreflight(params?: { adbPath?: string; device?: string }): Promise<Record<string, unknown>> {
  return fetchJson('/api/live/preflight', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ adbPath: params?.adbPath ?? '', device: params?.device ?? '' }),
  }, 30000);
}
function apiSaveLiveSettings(adbPath: string, adbDevice: string): Promise<Record<string, unknown>> {
  return fetchJson('/api/live/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ adbPath, adbDevice }),
  }, 15000);
}
function apiMapHistory(mapId: number): Promise<Record<string, unknown>> {
  return fetchJson(`/api/maps/${encodeURIComponent(String(mapId))}/history`, {}, 15000);
}
function apiMapRollback(mapId: number, snapshotId: string): Promise<Record<string, unknown>> {
  return fetchJson(`/api/maps/${encodeURIComponent(String(mapId))}/rollback`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ snapshot_id: snapshotId }),
  }, 60000);
}

/* ────────────────────────────── 5. 应用状态 ────────────────────────────── */

let allMaps: MapSummary[] = [];
let meta: Meta | null = null;
let libraryStatus: LibraryStatus = 'idle';
let libraryError = '';
let query = '';
let kindFilter: KindFilter = 'all';

let activeMapId: number | null = null;
let activeMode: Mode = 'annotated';
let activeRoute: ParsedRoute = { type: 'none' };
let current: CurrentView | null = null;

let routeSeq = 0;
let lastHandledHash: string | null = null;
let pendingMobileScroll = false;

let layerView: LayerViewState | null = null;
let layerFetch: { mapId: number; promise: Promise<void> } | null = null;
const groupRefs = new Map<string, { root: HTMLElement; input: HTMLInputElement; toggle: HTMLButtonElement; body: HTMLElement }>();
const itemRefs = new Map<string, { input: HTMLInputElement; cell: HTMLElement; item: LayerItemN }>();

let osdLib: OsdStatic | null = null;
let osd: OsdViewer | null = null;
let stageLoadSeq = 0;
let currentImageKind: Mode | null = null;
let openAttempt = 0;
let cancelPendingOpen: (() => void) | null = null;

let markers: MarkerEntry[] = [];
const markerByKey = new Map<string, MarkerEntry>();
let focusAreaEls: Array<{ el: HTMLElement; rx: number; ry: number }> = [];
let pinnedKey: string | null = null;
let hoveredKey: string | null = null;

let viewportSyncQueued = false;
let importing = false;
let liveCapturing = false;
let liveJobId: string | null = null;
let queryCreature: { prefab: string; name: string; color: string; glyph: string; points: Array<{ px: number; py: number }> } | null = null;
let selectedCreatureIndex: number | null = null;
let creatureGroupFilter: 'all' | 'boss' | 'elite' | 'normal' = 'all';
const creatureCursor = new Map<string, number>();
let livePollToken = 0;
let liveLoadingToast: ToastHandle | null = null;
/** 点击查询后是否已先把上一次的实机图显示出来（缓存秒开）。 */
let liveCachedPreview = false;
let deleting = false;
let dlBusy = false;
let booting = false;
let libraryOpen = false;
let inspectorOpen = true;
let lastFocusBeforeLibrary: HTMLElement | null = null;

function getLib(): OsdStatic {
  if (osdLib) return osdLib;
  const holder = window as unknown as { OpenSeadragon?: OsdStatic };
  if (!holder.OpenSeadragon) throw new Error('OpenSeadragon 查看器库未能载入，请刷新页面重试。');
  osdLib = holder.OpenSeadragon;
  return osdLib;
}

/* ────────────────────────────── 6. 数据规范化 ──────────────────────────── */

function kindOf(map: MapSummary): RoomKindKey {
  const kind = str(map.room_kind).toLowerCase();
  if (kind === 'sandbox' || kind === 'home' || kind === 'cave') return kind;
  const rt = str(map.roomtype).toLowerCase();
  if (rt.includes('cave')) return 'cave';
  if (rt.includes('home')) return 'home';
  if (rt.includes('personal') || rt.includes('sandbox')) return 'sandbox';
  return 'unknown';
}
function kindLabel(map: MapSummary): string {
  return KIND_SHORT[kindOf(map)];
}
function kindFull(map: MapSummary): string {
  const label = str(map.room_type_label);
  if (label && /[\u3400-\u9fff]/.test(label)) return label;
  return KIND_FULL[kindOf(map)];
}

function normalizeSummary(raw: unknown): MapSummary | null {
  if (!isRecord(raw)) return null;
  const id = num(raw.id, NaN);
  if (!Number.isFinite(id)) return null;
  const roomId = str(raw.room_id ?? raw.masterroleid);
  const name = str(raw.name) || str(raw.world_name) || `第 ${pad2(id)} 号图幅`;
  const summary = { ...(raw as unknown as MapSummary), id, room_id: roomId, name };
  return summary;
}

function coerceMapRecord(raw: Record<string, unknown>, fallbackId: number): MapRecord {
  const id = num(raw.id, fallbackId);
  const roomId = str(raw.room_id ?? raw.masterroleid);
  const name = str(raw.name) || str(raw.world_name) || `第 ${pad2(Number.isFinite(id) ? id : fallbackId)} 号图幅`;
  return { ...(raw as unknown as MapRecord), id: Number.isFinite(id) ? id : fallbackId, room_id: roomId, name };
}

function buildGeo(map: MapRecord): Geo {
  const md: MapMetadata = isRecord(map.metadata) ? map.metadata : {};
  const cm = isRecord(md.coordinate_mapping) ? md.coordinate_mapping : {};
  const tileW = num(md.tile_width ?? map.tile_width ?? md.terrain_size?.tile_width, 0);
  const tileH = num(md.tile_height ?? map.tile_height ?? md.terrain_size?.tile_height, 0);
  let pxPerTile = num(md.pixel_per_tile ?? md.tile_pixel_size ?? cm.pixels_per_tile, 0);
  if (!pxPerTile && tileW > 0) pxPerTile = num(md.width ?? md.image_width ?? map.width, 0) / tileW;
  if (!pxPerTile) pxPerTile = 5;
  const imageW = num(md.image_width ?? md.width ?? map.width, 0) || tileW * pxPerTile || 1;
  const imageH = num(md.image_height ?? md.height ?? map.height, 0) || tileH * pxPerTile || 1;
  let tileSize = num(md.tile_size ?? cm.world_units_per_tile, 0);
  let scale = num(cm.scale ?? md.scale, 0);
  if (!tileSize && scale > 0 && pxPerTile > 0) tileSize = pxPerTile / scale;
  if (!tileSize) tileSize = 4;
  if (!scale) scale = pxPerTile / tileSize || 1.25;
  let halfW = num(cm.half_width, 0);
  let halfH = num(cm.half_height, 0);
  const ext = isRecord(md.world_extent) ? md.world_extent : null;
  if (!halfW && ext) halfW = Math.max(Math.abs(num(ext.min_x, 0)), Math.abs(num(ext.max_x, 0)));
  if (!halfH && ext) halfH = Math.max(Math.abs(num(ext.min_z, 0)), Math.abs(num(ext.max_z, 0)));
  if (!halfW) halfW = (tileW * tileSize) / 2;
  if (!halfH) halfH = (tileH * tileSize) / 2;
  if (!Number.isFinite(halfW)) halfW = 0;
  if (!Number.isFinite(halfH)) halfH = 0;
  return { imageWidth: imageW, imageHeight: imageH, tileW, tileH, tileSize, pxPerTile, scale: scale || 1, halfW, halfH };
}

function pixelToWorld(px: number, py: number, geo: Geo): { x: number; z: number } {
  const scale = geo.scale || 1;
  return { x: px / scale - geo.halfW, z: geo.halfH - py / scale };
}

function normalizeCreatures(raw: unknown): CreatureIndexN | null {
  if (!isRecord(raw) || !Array.isArray(raw.creatures)) return null;
  const creatures: CreatureTypeN[] = [];
  for (const c of raw.creatures) {
    if (!isRecord(c)) continue;
    const prefab = str(c.prefab);
    const name = str(c.name);
    const groupRaw = str(c.group);
    if (!prefab || !name || (groupRaw !== "boss" && groupRaw !== "elite" && groupRaw !== "normal")) continue;
    const points: CreaturePointN[] = [];
    const rawPoints = Array.isArray(c.points) ? c.points : [];
    for (const p of rawPoints) {
      if (!isRecord(p)) continue;
      const px = num(p.px, NaN);
      const py = num(p.py, NaN);
      if (!Number.isFinite(px) || !Number.isFinite(py)) continue;
      points.push({ px, py, wx: num(p.wx, 0), wz: num(p.wz, 0), ...(str(p.build) ? { build: str(p.build) } : {}) });
    }
    if (points.length === 0) continue;
    creatures.push({
      prefab,
      name,
      group: groupRaw,
      color: safeColor(c.color, "#b06a9f"),
      glyph: str(c.glyph) || Array.from(name)[0] || "·",
      count: points.length,
      ...(str(c.note) ? { note: str(c.note) } : {}),
      points,
    });
  }
  if (creatures.length === 0) return null;
  return { creatures, totalTypes: creatures.length, totalPoints: creatures.reduce((sum, c) => sum + c.count, 0) };
}

function normalizeLayer(raw: EntityLayerRaw): LayerModel {
  const rawGroups = Array.isArray(raw.groups) ? raw.groups : [];
  const groups: LayerGroupN[] = [];
  rawGroups.forEach((g, gi) => {
    const key = str(g.key) || `group-${gi}`;
    const name = str(g.name) || key;
    const color = safeColor(g.color, GROUP_FALLBACK_COLORS[key] ?? '#e8bd6b');
    const rawItems = Array.isArray(g.items) ? g.items : [];
    const items: LayerItemN[] = [];
    rawItems.forEach((it, ii) => {
      const prefab = str(it.prefab) || `item-${ii}`;
      const itemName = str(it.name) || prefab;
      const always = it.always === true || (it.always === undefined && key === '固定标记');
      let points: Array<[number, number]> = [];
      let hadPointsArray = false;
      if (Array.isArray(it.points)) {
        hadPointsArray = true;
        for (const p of it.points) {
          if (!Array.isArray(p) || p.length < 2) continue;
          const px = num(p[0], NaN);
          const py = num(p[1], NaN);
          if (Number.isFinite(px) && Number.isFinite(py)) points.push([px, py]);
        }
      }
      const count = hadPointsArray ? points.length : Math.max(0, num(it.count, 0));
      items.push({
        prefab,
        name: itemName,
        groupKey: key,
        groupName: name,
        color: safeColor(it.color, color),
        glyph: str(it.glyph) || Array.from(itemName)[0] || '·',
        always,
        count,
        points,
      });
    });
    const pointCount = items.reduce((sum, item) => sum + item.count, 0);
    groups.push({ key, name, color, items, pointCount });
  });

  const always: LayerItemN[] = [];
  for (const g of groups) for (const it of g.items) if (it.always) always.push(it);
  const totalItems = groups.reduce((sum, g) => sum + g.items.length, 0);
  const totalPoints = groups.reduce((sum, g) => sum + g.pointCount, 0);
  const focus = normalizeFocus(raw.focus);
  const creatures = normalizeCreatures(raw.creatures);
  if (!focus) return { raw, groups, always, totalItems, totalPoints, focus: null, creatures };

  // 地上重点层：把 focus.points 转成三个「组」交给现有 OSD marker 渲染，
  // 只是不再走 40 项目录/全选筛选；月岛、企鹅岛另画区域椭圆。
  const focusGroups: LayerGroupN[] = [];
  const pointGroups: Array<{ key: string; name: string; color: string; category: FocusPointN["category"] }> = [
    { key: "出生门", name: "出生门", color: "#2f8f7a", category: "spawn-portal" },
    { key: "沙漠绿洲", name: "沙漠绿洲", color: "#2e8ca3", category: "oasis" },
    { key: "世界 BOSS", name: "世界 BOSS", color: "#c45f49", category: "boss" },
    { key: "猪王", name: "猪王", color: "#c9973f", category: "pigking" },
    { key: "暗影底座", name: "暗影底座", color: "#b88545", category: "shadow-base" },
    { key: "拼装部件", name: "拼装部件", color: "#c2a15b", category: "shadow-part" },
    { key: "水中木", name: "水中木", color: "#4f8f6a", category: "water-tree" },
    { key: "猫尾草", name: "猫尾草", color: "#9aa65a", category: "cattail" },
    { key: "盐矿", name: "盐矿", color: "#c9b27a", category: "salt-mine" },
    { key: "蟾蜍", name: "蟾蜍", color: "#b07bc9", category: "toadstool" },
    { key: "蟾蜍（空）", name: "蟾蜍（空）", color: "#8a8498", category: "toadstool-empty" },
    { key: "拉莫克斯", name: "拉莫克斯", color: "#c25a7a", category: "lamassu" },
    { key: "远古犀牛", name: "远古犀牛", color: "#b08a5a", category: "minotaur" },
    { key: "档案馆", name: "档案馆", color: "#7f9fc9", category: "archive" },
    { key: "华丽基座", name: "华丽基座", color: "#c9a15b", category: "ornate-pedestal" },
    { key: "拉莫克斯虫洞", name: "拉莫克斯虫洞", color: "#9b7fd4", category: "lamassu-wormhole" },
    { key: "蓝蘑菇林", name: "蓝蘑菇林", color: "#4f93d9", category: "blue-mushroom" },
    { key: "绿蘑菇林", name: "绿蘑菇林", color: "#62b96f", category: "green-mushroom" },
    { key: "红蘑菇林", name: "红蘑菇林", color: "#d86a72", category: "red-mushroom" },
    { key: "变异生物", name: "变异生物", color: "#b06a9f", category: "mutant" },
  ];
  for (const groupDef of pointGroups) {
    const byPrefab = new Map<string, LayerItemN>();
    for (const point of focus.points) {
      if (point.category !== groupDef.category) continue;
      let item = byPrefab.get(point.prefab);
      if (!item) {
        const created: LayerItemN = {
          prefab: point.prefab,
          name: point.name,
          groupKey: groupDef.key,
          groupName: groupDef.name,
          color: point.color,
          glyph: point.glyph || Array.from(point.name)[0] || "·",
          always: false,
          count: 0,
          points: [],
          focus: true,
          focusLabel: point.showLabel,
          focusCategory: point.category,
          labelSide: point.labelSide,
        };
        byPrefab.set(point.prefab, created);
        item = created;
      }
      const target = item;
      if (!target.pointLabelSides) target.pointLabelSides = [];
      target.pointLabelSides[target.points.length] = point.labelSide;
      target.points.push([point.px, point.py]);
      target.count += 1;
    }
    const items = [...byPrefab.values()];
    if (items.length > 0) {
      focusGroups.push({
        key: groupDef.key,
        name: groupDef.name,
        color: groupDef.color,
        items,
        pointCount: items.reduce((sum, item) => sum + item.count, 0),
      });
    }
  }
  const focusTotalPoints = focusGroups.reduce((sum, group) => sum + group.pointCount, 0);
  return {
    raw,
    groups: focusGroups,
    always: [],
    totalItems: focusGroups.reduce((sum, group) => sum + group.items.length, 0),
    totalPoints: focusTotalPoints,
    focus: { ...focus, totalPoints: focusTotalPoints },
    creatures,
  };
}

function normalizeFocus(raw: unknown): FocusModelN | null {
  if (!isRecord(raw) || raw.kind !== "overworld-focus") return null;
  const rawCategories = Array.isArray(raw.categories) ? raw.categories : [];
  const categories: FocusCategoryN[] = [];
  for (const c of rawCategories) {
    if (!isRecord(c)) continue;
    const key = str(c.key);
    const label = str(c.label);
    if (!key || !label) continue;
    categories.push({
      key,
      label,
      count: Math.max(0, num(c.count, 0)),
      unit: str(c.unit) || "处",
      color: safeColor(c.color, "#c45f49"),
      detail: str(c.detail),
    });
  }
  const rawAreas = Array.isArray(raw.areas) ? raw.areas : [];
  const areas: FocusAreaN[] = [];
  for (const a of rawAreas) {
    if (!isRecord(a)) continue;
    const key = str(a.key);
    if (key !== "moon-island" && key !== "penguin-island") continue;
    const px = num(a.px, NaN);
    const py = num(a.py, NaN);
    const rx = num(a.rx, NaN);
    const ry = num(a.ry, NaN);
    if (![px, py, rx, ry].every(Number.isFinite)) continue;
    areas.push({
      key,
      name: str(a.name) || (key === "moon-island" ? "月岛" : "企鹅岛"),
      color: safeColor(a.color, key === "moon-island" ? "#9b86d9" : "#4fa4bd"),
      px,
      py,
      rx: Math.max(8, rx),
      ry: Math.max(8, ry),
      detail: str(a.detail),
    });
  }
  const rawPoints = Array.isArray(raw.points) ? raw.points : [];
  const points: FocusPointN[] = [];
  for (const p of rawPoints) {
    if (!isRecord(p)) continue;
    const category = str(p.category);
    const validCategories: FocusPointN["category"][] = [
      "spawn-portal",
      "oasis",
      "boss",
      "pigking",
      "mutant",
      "shadow-base",
      "shadow-part",
      "water-tree",
      "cattail",
      "salt-mine",
      "toadstool",
      "toadstool-empty",
      "lamassu",
      "minotaur",
      "lamassu-wormhole",
      "archive",
      "ornate-pedestal",
      "blue-mushroom",
      "green-mushroom",
      "red-mushroom",
    ];
    if (!validCategories.includes(category as FocusPointN["category"])) continue;
    const px = num(p.px, NaN);
    const py = num(p.py, NaN);
    const prefab = str(p.prefab);
    if (!prefab || !Number.isFinite(px) || !Number.isFinite(py)) continue;
    const rawSide = str(p.label_side);
    const labelSide =
      rawSide === "left" || rawSide === "right" || rawSide === "top" || rawSide === "bottom" ? rawSide : undefined;
    const glyph = str(p.glyph);
    points.push({
      key: str(p.key) || `${category}:${prefab}:${points.length}`,
      category: category as FocusPointN["category"],
      prefab,
      name: str(p.name) || prefab,
      color: safeColor(
        p.color,
        category === "pigking"
          ? "#c9973f"
          : category === "spawn-portal"
            ? "#2f8f7a"
          : category === "oasis"
            ? "#2e8ca3"
          : category === "shadow-base"
            ? "#b88545"
            : category === "shadow-part"
              ? "#c2a15b"
              : category === "water-tree"
                ? "#4f8f6a"
                : category === "cattail"
                  ? "#9aa65a"
                  : category === "salt-mine"
                    ? "#c9b27a"
                    : category === "toadstool"
                      ? "#b07bc9"
                    : category === "toadstool-empty"
                      ? "#8a8498"
                      : category === "lamassu"
                        ? "#c25a7a"
                        : category === "minotaur"
                          ? "#b08a5a"
                          : category === "lamassu-wormhole"
                            ? "#9b7fd4"
                      : category === "archive"
                        ? "#7f9fc9"
                        : category === "ornate-pedestal"
                          ? "#c9a15b"
                          : category === "blue-mushroom"
                            ? "#4f93d9"
                            : category === "green-mushroom"
                              ? "#62b96f"
                              : category === "red-mushroom"
                                ? "#d86a72"
                                : "#c45f49",
      ),
      px,
      py,
      showLabel: p.show_label === true,
      ...(glyph ? { glyph: Array.from(glyph)[0] } : {}),
      ...(labelSide ? { labelSide } : {}),
    });
  }
  const mutantRule = isRecord(raw.mutant_detection) ? str(raw.mutant_detection.rule) : "";
  const mutantRaw = isRecord(raw.mutant_detection) && Array.isArray(raw.mutant_detection.prefabs) ? raw.mutant_detection.prefabs : [];
  const mutantPrefabs: FocusModelN["mutantPrefabs"] = [];
  for (const m of mutantRaw) {
    if (!isRecord(m)) continue;
    mutantPrefabs.push({
      prefab: str(m.prefab),
      name: str(m.name),
      count: Math.max(0, num(m.count, 0)),
      reason: str(m.reason),
    });
  }
  return {
    categories,
    points,
    areas,
    totalPoints: points.length,
    totalAreas: areas.length,
    mutantRule,
    mutantPrefabs,
  };
}

/* ────────────────────────────── 7. 路由 ────────────────────────────────── */

function parseHash(): ParsedRoute {
  const rawHash = location.hash.replace(/^#\/?/, '');
  if (!rawHash) return { type: 'none' };
  const params = new URLSearchParams(rawHash);
  const mode: Mode = params.get('mode') === 'clean' ? 'clean' : 'annotated';
  if (params.has('map')) {
    const raw = (params.get('map') ?? '').trim();
    const id = /^\d+$/.test(raw) ? Number(raw) : null;
    return { type: 'map', raw, id: id !== null && Number.isFinite(id) ? id : null, mode };
  }
  if (params.has('room')) {
    return { type: 'room', raw: (params.get('room') ?? '').trim(), mode };
  }
  return { type: 'none' };
}

function hashForMapId(id: number): string {
  return `#map=${id}${activeMode === 'clean' ? '&mode=clean' : ''}`;
}

function updateCardHrefs(): void {
  dom.mapList.querySelectorAll<HTMLAnchorElement>('.map-card[data-map-id]').forEach((a) => {
    const id = Number(a.dataset.mapId);
    if (Number.isFinite(id)) a.setAttribute('href', hashForMapId(id));
  });
}

function updateActiveCard(): void {
  dom.mapList.querySelectorAll<HTMLAnchorElement>('.map-card[data-map-id]').forEach((a) => {
    const active = activeMapId !== null && Number(a.dataset.mapId) === activeMapId;
    a.classList.toggle('is-active', active);
    if (active) a.setAttribute('aria-current', 'true');
    else a.removeAttribute('aria-current');
  });
}

function setMode(mode: Mode): void {
  if (!current && activeRoute.type !== 'room') return;
  if (current && current.mode === mode && activeMode === mode) return;
  let target = '';
  if (activeRoute.type === 'room') target = `#room=${encodeURIComponent(activeRoute.raw)}${mode === 'clean' ? '&mode=clean' : ''}`;
  else if (current) target = `#map=${current.map.id}${mode === 'clean' ? '&mode=clean' : ''}`;
  if (!target) return;
  if (location.hash === target) {
    lastHandledHash = null;
    void handleRoute({ force: true });
  } else {
    location.hash = target;
  }
}

/* ────────────────────────────── 8. 左侧图库渲染 ────────────────────────── */

function filteredMaps(): MapSummary[] {
  const q = query.trim().toLowerCase();
  return allMaps.filter((m) => {
    if (kindFilter !== 'all' && kindOf(m) !== kindFilter) return false;
    if (!q) return true;
    const hay = [m.name, m.world_name, m.room_id, m.roomid, m.roomtype, m.room_type_label, kindLabel(m)]
      .map((v) => str(v).toLowerCase())
      .join('\n');
    return hay.includes(q);
  });
}

function syncSearchChrome(): void {
  const has = dom.searchInput.value.length > 0;
  if (searchBox) searchBox.classList.toggle('has-value', has);
  dom.searchClear.hidden = !has;
}

function makeThumb(map: MapSummary): HTMLElement {
  const wrap = h('span', { class: 'map-card__thumb' });
  wrap.append(h('span', { class: 'map-card__thumb-fallback', 'aria-hidden': 'true' }, icon('map')));
  const v = encodeURIComponent(map.version || map.updated_at || '1');
  const img = h('img', { src: `/api/maps/${map.id}/image?kind=thumb&v=${v}`, alt: '', loading: 'lazy', decoding: 'async', draggable: 'false' });
  img.addEventListener('error', () => { img.classList.add('is-broken'); }, { once: true });
  wrap.append(img);
  return wrap;
}

function makeMapCard(map: MapSummary): HTMLAnchorElement {
  const kind = kindOf(map);
  const a = h('a', { class: 'map-card', href: hashForMapId(map.id), title: `${map.name} · ${kindFull(map)} · 房间 ${map.room_id || '—'} · 最近编修 ${fmtDate(map.updated_at || map.created_at)}` });
  a.dataset.mapId = String(map.id);
  if (activeMapId !== null && map.id === activeMapId) {
    a.classList.add('is-active');
    a.setAttribute('aria-current', 'true');
  }
  const body = h('span', { class: 'map-card__body' });
  const top = h('span', { class: 'map-card__top' },
    h('span', { class: 'map-card__title', text: map.name }),
    h('span', { class: 'map-card__no', text: `NO.${pad2(map.id)}` }),
  );
  const meta1 = h('span', { class: 'map-card__meta' },
    h('i', { class: `kind-dot kind-dot--${kind}`, 'aria-hidden': 'true' }),
    h('span', { text: kindLabel(map) }),
    h('span', { class: 'map-card__sep', text: '·' }),
    h('span', { text: `${fmtNum(num(map.entity_count, 0))} 实体` }),
    h('span', { class: 'map-card__sep', text: '·' }),
    h('span', { text: `${fmtNum(num(map.boss_count, 0))} BOSS` }),
  );
  const datePart = fmtShortDate(map.updated_at || map.created_at);
  const meta2 = h('span', { class: 'map-card__meta map-card__meta--dim' },
    datePart ? h('span', { text: `更新 ${datePart}` }) : null,
  );
  body.append(top, meta1, meta2);
  a.append(makeThumb(map), body, icon('arrow-right', 'icon map-card__chev'));
  return a;
}

function makeSkeletonCard(): HTMLElement {
  return h('div', { class: 'map-card map-card--skeleton', 'aria-hidden': 'true' },
    h('span', { class: 'map-card__thumb sk-shimmer' }),
    h('span', { class: 'map-card__body' },
      h('span', { class: 'sk-line sk-shimmer', style: 'width:62%;height:12px;' }),
      h('span', { class: 'sk-line sk-shimmer', style: 'width:88%;' }),
      h('span', { class: 'sk-line sk-shimmer', style: 'width:70%;' }),
    ),
  );
}

function makeLibState(opts: { kind: 'empty' | 'error' | 'noresult'; iconName: string; title: string; text: string; actionLabel?: string; onAction?: () => void; secondaryLabel?: string; onSecondary?: () => void }): HTMLElement {
  const wrap = h('div', { class: `lib-state lib-state--${opts.kind}` , role: opts.kind === 'error' ? 'alert' : undefined });
  wrap.append(
    h('span', { class: 'lib-state__icon', 'aria-hidden': 'true' }, icon(opts.iconName)),
    h('p', { class: 'lib-state__title', text: opts.title }),
    h('p', { class: 'lib-state__text', text: opts.text }),
  );
  if (opts.actionLabel || opts.secondaryLabel) {
    const actions = h('div', { class: 'lib-state__actions' });
    if (opts.actionLabel && opts.onAction) {
      const b = h('button', { class: 'link-btn', type: 'button' }, icon(opts.kind === 'error' ? 'refresh' : 'upload'), opts.actionLabel);
      b.addEventListener('click', opts.onAction);
      actions.append(b);
    }
    if (opts.secondaryLabel && opts.onSecondary) {
      const b = h('button', { class: 'link-btn', type: 'button' }, opts.secondaryLabel);
      b.addEventListener('click', opts.onSecondary);
      actions.append(b);
    }
    wrap.append(actions);
  }
  return wrap;
}

function renderLibrary(): void {
  // 类型计数 + 选中态
  const counts: Record<KindFilter, number> = { all: allMaps.length, sandbox: 0, home: 0, cave: 0 };
  for (const m of allMaps) {
    const k = kindOf(m);
    if (k === 'sandbox' || k === 'home' || k === 'cave') counts[k] += 1;
  }
  dom.typePills.forEach((pill) => {
    const k = (pill.dataset.kind ?? 'all') as KindFilter;
    const active = k === kindFilter;
    pill.classList.toggle('is-active', active);
    pill.setAttribute('aria-pressed', String(active));
    const countEl = pill.querySelector<HTMLElement>('.type-pill__count');
    if (countEl) countEl.textContent = libraryStatus === 'loading' && allMaps.length === 0 ? '·' : String(counts[k] ?? 0);
  });

  // 标题右侧状态
  const hasFilter = query.trim() !== '' || kindFilter !== 'all';
  if (libraryStatus === 'loading' && allMaps.length === 0) dom.libraryCount.textContent = '正在读取图幅库…';
  else if (libraryStatus === 'error' && allMaps.length === 0) dom.libraryCount.textContent = '图幅库读取失败';
  else if (hasFilter) dom.libraryCount.textContent = `筛得 ${filteredMaps().length} / ${allMaps.length} 幅`;
  else dom.libraryCount.textContent = '按编修时间 · 由近及远';

  syncSearchChrome();
  dom.mapList.replaceChildren();

  if (libraryStatus === 'loading' && allMaps.length === 0) {
    for (let i = 0; i < 3; i += 1) dom.mapList.append(makeSkeletonCard());
    return;
  }
  if (libraryStatus === 'error' && allMaps.length === 0) {
    dom.mapList.append(makeLibState({
      kind: 'error',
      iconName: 'warn',
      title: '地图库读取失败',
      text: libraryError || '无法连接图志服务，请确认服务已启动。',
      actionLabel: '重新读取',
      onAction: () => { void retryBoot(); },
    }));
    return;
  }
  if (allMaps.length === 0) {
    dom.mapList.append(makeLibState({
      kind: 'empty',
      iconName: 'map',
      title: '还没有图幅',
      text: '点「查询当前地图」读取你正在游玩的世界，或导入一份世界快照。',
      actionLabel: '导入快照',
      onAction: () => { dom.fileInput.click(); },
    }));
    return;
  }
  const list = filteredMaps();
  if (list.length === 0) {
    dom.mapList.append(makeLibState({
      kind: 'noresult',
      iconName: 'search',
      title: '没有相符的图幅',
      text: query.trim() ? `未找到与「${truncate(query.trim(), 18)}」匹配的图幅。试试别的关键词，或放宽类型筛选。` : '该类型下暂无图幅，试试其他类型。',
      actionLabel: '清除筛选',
      onAction: () => { clearFilters(); },
    }));
    return;
  }
  const fragment = document.createDocumentFragment();
  for (const map of list) fragment.append(makeMapCard(map));
  dom.mapList.append(fragment);
  updateCardHrefs();
}

function computeStats(): { maps: number | string; rooms: number | string; entities: number | string; bosses: number | string } {
  if (libraryStatus === 'error' && allMaps.length === 0) return { maps: '—', rooms: '—', entities: '—', bosses: '—' };
  if (libraryStatus === 'loading' && allMaps.length === 0) return { maps: '—', rooms: '—', entities: '—', bosses: '—' };
  const derivedRooms = new Set(allMaps.map((m) => m.room_id || `#${m.id}`)).size;
  const derivedEntities = allMaps.reduce((sum, m) => sum + num(m.entity_count, 0), 0);
  const derivedBosses = allMaps.reduce((sum, m) => sum + num(m.boss_count, 0), 0);
  if (meta) {
    const maps = num(meta.maps ?? meta.map_count, allMaps.length);
    const rooms = num(meta.rooms ?? meta.room_count, derivedRooms);
    const entities = num(meta.entities, derivedEntities);
    const bosses = num(meta.boss_count, derivedBosses);
    return { maps, rooms, entities, bosses };
  }
  return { maps: allMaps.length, rooms: derivedRooms, entities: derivedEntities, bosses: derivedBosses };
}

function renderStats(): void {
  const stats = computeStats();
  dom.statMaps.textContent = String(stats.maps);
  dom.statRooms.textContent = String(stats.rooms);
  dom.statEntities.textContent = String(stats.entities);
  dom.statBosses.textContent = String(stats.bosses);
}

function clearFilters(): void {
  query = '';
  kindFilter = 'all';
  dom.searchInput.value = '';
  syncSearchChrome();
  renderLibrary();
}

function onSearchInput(): void {
  query = dom.searchInput.value;
  syncSearchChrome();
  renderLibrary();
}

/* ────────────────────────────── 9. 通告状态页 ──────────────────────────── */

let stateDefaultFoot = 'JH WORLD ATLAS · FIELD ARCHIVE';

function resetStageForState(): void {
  stageLoadSeq += 1;
  openAttempt += 1;
  if (cancelPendingOpen) { const cancel = cancelPendingOpen; cancelPendingOpen = null; cancel(); }
  try { osd?.close(); } catch { /* ignore */ }
  clearOverlaysOnly();
  current = null;
  currentImageKind = null;
  layerView = null;
  layerFetch = null;
    groupRefs.clear();
    itemRefs.clear();
    focusQuery = '';
    focusCycle.clear();
    queryCreature = null;
    selectedCreatureIndex = null;
    creatureCursor.clear();
    creatureGroupFilter = 'all';
    try { dom.creatureBtn.hidden = true; } catch { /* ignore */ }
    try { dom.creatureDialog.close(); } catch { /* ignore */ }
    dom.stageLoader.hidden = true;
  dom.stageError.hidden = true;
}

function enterState(kind: StateKind, spec: StateSpec): void {
  resetStageForState();
  dom.app.classList.add('no-map');
  closeLibraryDrawer({ restoreFocus: false });
  dom.mapTitle.textContent = '图幅库';
  dom.mapMeta.replaceChildren();
  activeMapId = null;
  activeMode = spec.mode ?? 'annotated';
  activeRoute = { type: 'none' };
  dom.view.hidden = true;
  dom.stateView.hidden = false;
  dom.stateView.dataset.kind = kind;
  dom.stateStamp.textContent = spec.stamp ?? '';
  dom.stateKicker.textContent = spec.kicker ?? 'ARCHIVE NOTICE';
  dom.stateTitle.textContent = spec.title;
  dom.stateDesc.textContent = spec.desc ?? '';
  dom.stateFoot.textContent = spec.foot ?? stateDefaultFoot;
  dom.stateActions.replaceChildren();
  for (const action of spec.actions ?? []) {
    const cls = `btn ${action.kind === 'primary' ? 'btn--amber' : 'btn--paper'}`;
    const content: Child[] = [];
    if (action.icon) content.push(icon(action.icon));
    content.push(h('span', { text: action.label }));
    if (action.href) {
      dom.stateActions.append(h('a', { class: cls, href: action.href }, ...content));
    } else {
      const btn = h('button', { class: cls, type: 'button' }, ...content);
      btn.addEventListener('click', () => { action.onClick?.(); });
      dom.stateActions.append(btn);
    }
  }
  dom.crumbKind.textContent = spec.crumbKind ?? '档案通告';
  dom.crumbCurrent.textContent = spec.crumbCurrent ?? '—';
  dom.editionNo.textContent = spec.edition ?? 'NO. —';
  document.title = spec.docTitle ?? '饥困荒野地图查询';
  updateActiveCard();
  updateCardHrefs();
  stateDefaultFoot = 'JH WORLD ATLAS · FIELD ARCHIVE';
}

function loadingSpec(title: string, kicker = 'OPENING THE ARCHIVE', desc = '', crumbKind = '查阅中', crumbCurrent = '正在读取图志…', docTitle = '饥困荒野地图查询', mode: Mode = 'annotated'): StateSpec {
  return { kicker, title, desc, stamp: '', foot: stateDefaultFoot, actions: [], mode, crumbKind, crumbCurrent, edition: 'NO. —', docTitle };
}

function showEmptyState(): void {
  enterState('empty', {
    kicker: 'ARCHIVE AWAITS',
    title: '还没有地图',
    desc: '进入游戏世界后点「查询当前地图」，直接读取你正在游玩的沙盒；也可以导入一份世界快照 JSON。',
    stamp: '待录',
    foot: '支持 jh-world-v1 · 单文件 ≤ 32 MB',
    crumbKind: '档案通告',
    crumbCurrent: '图幅库为空',
    docTitle: '还没有图幅 — 饥困荒野地图查询',
    actions: [
      { label: '查询当前地图', kind: 'primary', icon: 'refresh', onClick: () => { void startLiveCapture(); } },
      { label: '导入快照', kind: 'secondary', icon: 'upload', onClick: () => dom.fileInput.click() },
    ],
  });
}

function latestMap(): MapSummary | null {
  return allMaps[0] ?? null;
}

function modeHashFor(id: number, mode: Mode): string {
  return `#map=${id}${mode === 'clean' ? '&mode=clean' : ''}`;
}

function showInvalidMap(raw: string, mode: Mode): void {
  const latest = latestMap();
  const hasMaps = allMaps.length > 0;
  const actions: StateAction[] = [];
  if (latest) actions.push({ label: '查看最新图幅', kind: 'primary', icon: 'arrow-right', href: modeHashFor(latest.id, mode) });
  actions.push({ label: '导入快照', kind: latest ? 'secondary' : 'primary', icon: 'upload', onClick: () => dom.fileInput.click() });
  const title = raw ? `未找到第 ${truncate(raw, 16)} 号图幅` : '图幅编号无效';
  const desc = raw
    ? (hasMaps
      ? '该图幅可能已被移除，或编号有误。请从图幅库重新选择，或导入一份新的世界快照。'
      : '图幅库还是空的。导入一份世界快照，即可开始编修图志。')
    : '地址中的 map 参数不是有效的图幅编号。请从图幅库选择图幅，或查看最新地图。';
  enterState('invalid-map', {
    kicker: 'PLATE NOT FOUND',
    title,
    desc,
    stamp: '未见',
    foot: `REQUESTED PLATE · ${raw ? truncate(raw, 24) : '—'}`,
    actions,
    mode,
    crumbKind: '查无此卷',
    crumbCurrent: raw ? `第 ${truncate(raw, 18)} 号` : '无效编号',
    docTitle: `${title} — 饥困荒野地图查询`,
  });
}

function showInvalidRoom(raw: string, mode: Mode): void {
  const latest = latestMap();
  const actions: StateAction[] = [];
  if (latest) actions.push({ label: '查看最新图幅', kind: 'primary', icon: 'arrow-right', href: modeHashFor(latest.id, mode) });
  actions.push({ label: '导入快照', kind: latest ? 'secondary' : 'primary', icon: 'upload', onClick: () => dom.fileInput.click() });
  const title = raw ? `房间 ${truncate(raw, 20)} 尚未收录` : '房间号无效';
  const desc = raw
    ? (allMaps.length > 0
      ? '没有与这个房间号匹配的图幅。请确认房间号是否正确；也可以先导入该世界的快照，再按房间号检索。'
      : '图幅库还是空的。导入世界快照后，即可按房间号检索你的世界。')
    : '地址中的 room 参数为空。请从图幅库选择图幅，或返回最新地图。';
  enterState('invalid-room', {
    kicker: 'ROOM NOT FOUND',
    title,
    desc,
    stamp: '未录',
    foot: `ROOM LOOKUP · ${raw ? truncate(raw, 24) : '—'}`,
    actions,
    mode,
    crumbKind: '房间检索',
    crumbCurrent: raw ? `房间 ${truncate(raw, 18)}` : '无效房间号',
    docTitle: `${title} — 饥困荒野地图查询`,
  });
}

function showRouteError(error: unknown, route: ParsedRoute): void {
  const mode: Mode = route.type === 'none' ? 'annotated' : route.mode;
  const latest = latestMap();
  const isRoom = route.type === 'room';
  const message = errMsg(error);
  const actions: StateAction[] = [
    { label: '重新尝试', kind: 'primary', icon: 'refresh', onClick: () => { lastHandledHash = null; void handleRoute({ force: true }); } },
  ];
  if (latest) actions.push({ label: '查看最新图幅', kind: 'secondary', icon: 'arrow-right', href: modeHashFor(latest.id, mode) });
  enterState('error', {
    kicker: isRoom ? 'LOOKUP INTERRUPTED' : 'PLATE UNAVAILABLE',
    title: isRoom ? '房间检索失败' : '图幅读取失败',
    desc: `${message}。请确认图志服务可用，然后重试。`,
    stamp: '失联',
    foot: 'JH FIELD ARCHIVE · CONNECTION INTERRUPTED',
    actions,
    mode,
    crumbKind: isRoom ? '房间检索' : '图幅读取',
    crumbCurrent: route.type === 'map' ? `第 ${truncate(route.raw || '—', 18)} 号` : (route.type === 'room' ? `房间 ${truncate(route.raw, 18)}` : '读取受阻'),
    docTitle: '读取受阻 — 饥困荒野地图查询',
  });
}

function showBootError(): void {
  enterState('error', {
    kicker: 'CONNECTION LOST',
    title: '无法读取图志档案',
    desc: `${libraryError || '无法连接图志服务'}。请确认图志服务已启动（默认 127.0.0.1:8765），然后重试；已导入的图幅不会丢失。`,
    stamp: '失联',
    foot: 'JH FIELD ARCHIVE · CONNECTION REQUIRED',
    crumbKind: '档案通告',
    crumbCurrent: '连接中断',
    docTitle: '连接中断 — 饥困荒野地图查询',
    actions: [
      { label: '重新连接', kind: 'primary', icon: 'refresh', onClick: () => { void retryBoot(); } },
      { label: '刷新页面', kind: 'secondary', icon: 'refresh', onClick: () => { location.reload(); } },
    ],
  });
}

/* ────────────────────────────── 10. OpenSeadragon 查看器 ───────────────── */

function ensureViewer(): OsdViewer {
  if (osd) return osd;
  const OSD = getLib();
  osd = OSD({
    id: 'viewer',
    prefix: '/osd-images/',
    showNavigationControl: false,
    showNavigator: false,
    showRotationControl: false,
    showSequenceControl: false,
    showFullPageControl: false,
    showHomeControl: false,
    showZoomControl: false,
    showReferenceStrip: false,
    gestureSettingsMouse: { scrollToZoom: true, clickToZoom: false, dblClickToZoom: true, dragToPan: true, flickEnabled: false, pinchToZoom: true },
    gestureSettingsTouch: { scrollToZoom: true, clickToZoom: false, dblClickToZoom: true, dragToPan: true, flickEnabled: true, flickMomentum: 0.22, pinchToZoom: true },
    gestureSettingsPen: { scrollToZoom: true, clickToZoom: false, dblClickToZoom: true, dragToPan: true, flickEnabled: false, pinchToZoom: true },
    animationTime: 0.85,
    springStiffness: 7.5,
    zoomPerScroll: 1.28,
    zoomPerDblClick: 2,
    zoomPerClick: 2,
    minZoomImageRatio: 1,
    maxZoomPixelRatio: 3.2,
    visibilityRatio: 0.85,
    constrainDuringPan: true,
    preserveViewport: false,
    preserveOverlays: false,
    wrapHorizontal: false,
    wrapVertical: false,
    backgroundColor: 'rgba(0,0,0,0)',
    imageLoaderLimit: 6,
    timeout: 45000,
    crossOriginPolicy: false,
    autoResize: true,
  } as Record<string, unknown>);
  osd.addHandler('update-viewport', scheduleViewportSync);
  osd.addHandler('animation', scheduleViewportSync);
  osd.addHandler('open', scheduleViewportSync);
  osd.addHandler('resize', scheduleViewportSync);
  return osd;
}

function scheduleViewportSync(): void {
  if (viewportSyncQueued) return;
  viewportSyncQueued = true;
  window.requestAnimationFrame(() => {
    viewportSyncQueued = false;
    syncViewportUi();
  });
}

  function syncViewportUi(): void {
    updateMarkerScale();
    applyFocusAreaSizes();
    repositionTooltip();
}

function imageUrlFor(map: MapRecord, mode: Mode, nonce = 0): string {
  // 优先用图片内容 version：热区快刷新复用旧图片时 URL 保持稳定，不触发底图重载。
  const version = encodeURIComponent(str(map.version || map.updated_at || Date.now()));
  const retry = nonce > 0 ? `&r=${nonce}` : '';
  return `/api/maps/${map.id}/image?kind=${mode}&v=${version}${retry}`;
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => { window.clearTimeout(timer); resolve(value); },
      (error) => { window.clearTimeout(timer); reject(error instanceof Error ? error : new Error(message)); },
    );
  });
}

function preloadImage(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => resolve();
    img.onerror = () => reject(new Error('图像请求失败，请确认服务与图幅文件可用后重试。'));
    img.src = url;
  });
}

function setStageLoader(mode: Mode): void {
  dom.stageError.hidden = true;
  dom.stageLoaderText.textContent = mode === 'clean' ? '正在展开净图与实体图层…' : '正在展开标注图幅…';
  dom.stageLoaderSub.textContent = mode === 'clean' ? 'CLEAN PLATE + LIVE ENTITY LAYER' : 'UNFOLDING THE ANNOTATED PLATE';
  dom.stageLoader.hidden = false;
}

function hideStageLoader(): void {
  dom.stageLoader.hidden = true;
}

function showStageError(message: string): void {
  hideStageLoader();
  dom.stageErrorDesc.textContent = message;
  dom.stageError.hidden = false;
}

function hideStageError(): void {
  dom.stageError.hidden = true;
}

function openPlate(url: string, preserveBounds: OsdRect | null): Promise<void> {
  // 若上一次打开仍在等待，先取消它，避免旧 Promise 悬空。
  if (cancelPendingOpen) {
    const cancelPrevious = cancelPendingOpen;
    cancelPendingOpen = null;
    cancelPrevious();
  }
  const viewer = ensureViewer();
  const attempt = ++openAttempt;
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let timer = 0;
    const cleanup = (): void => {
      window.clearTimeout(timer);
      try {
        viewer.removeHandler('open', onOpen);
        viewer.removeHandler('open-failed', onFail);
      } catch { /* ignore */ }
    };
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (cancelPendingOpen === cancel) cancelPendingOpen = null;
      fn();
    };
    const cancel = (): void => {
      settle(() => reject(new Error('图幅载入被新的请求中断。')));
    };
    cancelPendingOpen = cancel;
    timer = window.setTimeout(() => {
      settle(() => reject(new Error('图幅载入超时，请稍后重试。')));
    }, 30000);
    function onOpen(): void {
      if (attempt !== openAttempt) return;
      settle(() => {
        try {
          if (preserveBounds) {
            viewer.viewport.fitBounds(preserveBounds, true);
            viewer.viewport.applyConstraints(true);
          }
        } catch { /* ignore */ }
        resolve();
      });
    }
    function onFail(event: unknown): void {
      if (attempt !== openAttempt) return;
      const rec = isRecord(event) ? event : {};
      const detail = str(rec.message);
      settle(() => reject(new Error(detail ? `图像载入失败：${truncate(detail, 120)}` : '图像载入失败，请稍后重试。')));
    }
    viewer.addHandler('open', onOpen);
    viewer.addHandler('open-failed', onFail);
    try {
      // 注意：OSD 的 open() 会先同步调用 close() 并触发 close 事件，因此绝不能监听 close 来判定失败。
      viewer.open({ type: 'image', url });
      if (attempt !== openAttempt) cancel();
    } catch (error) {
      settle(() => reject(error instanceof Error ? error : new Error('无法打开图幅图像。')));
    }
  });
}

async function loadStage(preserveView: boolean): Promise<void> {
  const cv = current;
  if (!cv) return;
  const seq = ++stageLoadSeq;
  const map = cv.map;
  const mode = cv.mode;
  hideStageError();
  clearPinnedAndHover();
  try { osd?.clearOverlays(); } catch { /* ignore */ }
  markers = [];
  markerByKey.clear();
  setStageLoader(mode);

  const url = imageUrlFor(map, mode, cv.retryNonce);
  let preserved: OsdRect | null = null;
  if (preserveView && osd && osd.world.getItemCount() > 0) {
    try { preserved = osd.viewport.getBounds(); } catch { preserved = null; }
  }
  const imagePromise = withTimeout(preloadImage(url), 50000, '图幅图像载入超时，请稍后重试。');
  try {
    await imagePromise;
    if (seq !== stageLoadSeq || current !== cv) return;
    if (mode === 'clean' && layerFetch && layerFetch.mapId === map.id) {
      await layerFetch.promise;
      if (seq !== stageLoadSeq || current !== cv) return;
    }
    ensureViewer();
    await openPlate(url, preserved);
    if (seq !== stageLoadSeq || current !== cv) return;
    currentImageKind = mode;
    hideStageLoader();
    hideStageError();
    if (mode === 'clean') {
      syncOverlays();
    } else {
      clearOverlaysOnly();
    }
    updateMarkerScale();
    window.requestAnimationFrame(() => { scheduleViewportSync(); });
  } catch (error) {
    if (seq !== stageLoadSeq || current !== cv) return;
    currentImageKind = null;
    showStageError(errMsg(error));
  }
}

function retryStage(): void {
  if (!current) return;
  current.retryNonce += 1;
  hideStageError();
  void loadStage(false);
}

/* 缩放 / 全屏 */
function zoomBy(factor: number): void {
  if (!osd || osd.world.getItemCount() === 0) return;
  try { osd.viewport.zoomBy(factor); } catch { /* ignore */ }
}
function resetZoom(): void {
  if (!osd || osd.world.getItemCount() === 0) return;
  try { osd.viewport.goHome(); } catch { /* ignore */ }
}

let fullscreenBound = false;
function toggleFullscreen(): void {
  const stage = dom.stageCard;
  try {
    if (document.fullscreenElement === stage) {
      void document.exitFullscreen();
      return;
    }
    if (!document.fullscreenEnabled || typeof stage.requestFullscreen !== 'function') {
      showToast({ type: 'info', title: '当前浏览器不支持全屏', message: '可以尝试按 F11 进入浏览器全屏模式。' });
      return;
    }
    const result = stage.requestFullscreen();
    if (result && typeof result.catch === 'function') {
      result.catch(() => showToast({ type: 'error', title: '无法进入全屏', message: '浏览器未允许全屏，请重试或按 F11。' }));
    }
  } catch {
    showToast({ type: 'error', title: '无法进入全屏', message: '浏览器未允许全屏，请重试或按 F11。' });
  }
}
function syncFullscreenUi(): void {
  const active = document.fullscreenElement === dom.stageCard;
  dom.fullscreenBtn.classList.toggle('is-active', active);
  dom.fullscreenBtn.setAttribute('aria-pressed', String(active));
  const label = active ? '退出全屏' : '全屏查看';
  dom.fullscreenBtn.title = label;
  dom.fullscreenBtn.setAttribute('aria-label', label);
  const use = dom.fullscreenBtn.querySelector('use');
  if (use) use.setAttribute('href', active ? '#i-collapse' : '#i-expand');
  window.requestAnimationFrame(() => {
    window.dispatchEvent(new Event('resize'));
    scheduleViewportSync();
    window.setTimeout(scheduleViewportSync, 220);
    window.setTimeout(scheduleViewportSync, 520);
  });
}

/* 标记缩放因子：适应图幅时 0.56（普通 25px → ~14px，地形清晰可读），
   放大到约 2.8× 适应倍率时增至 0.98；在 OSD 的 open / resize / home / 动画事件后都会重算。 */
function updateMarkerScale(): void {
  if (!osd || osd.world.getItemCount() === 0) {
    dom.viewerWrap.style.setProperty('--mk-scale', '0.56');
    return;
  }
  try {
    const zoom = osd.viewport.getZoom(true);
    const home = osd.viewport.getHomeZoom() || zoom || 1;
    const t = clamp((zoom / home - 1) / 1.8, 0, 1);
    dom.viewerWrap.style.setProperty('--mk-scale', (0.56 + 0.42 * t).toFixed(3));
  } catch {
    dom.viewerWrap.style.setProperty('--mk-scale', '0.56');
  }
}

/* ── 实体浮层 tooltip 与固定 ─────────────────────────────────────────────── */

// 1×1 透明 GIF：暗影雕像/部件没有字标 PNG，用 glyph 徽标替代，避免任何隐藏图层发起 404。
const TRANSPARENT_ICON = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';

function isGlyphOnlyPrefab(prefab: string): boolean {
  return (
    prefab.startsWith('sculpture_') ||
    prefab === 'shadow_base' ||
    prefab === 'watertree_root' ||
    prefab === 'cattail_plant' ||
    prefab === 'saltstack' ||
    prefab === 'giantflower_sandbox' ||
    prefab === 'frogprince_statue' ||
    prefab === 'toadstool_cap' ||
    prefab === 'archive_portal' ||
    prefab === 'archive_switch' ||
    prefab === 'blue_mushroom' ||
    prefab === 'green_mushroom' ||
    prefab === 'red_mushroom'
    || prefab === 'lamassu_spawner'
    || prefab === 'minotaur_spawner'
    || prefab === 'wormhole'
  );
}

function iconUrl(prefab: string): string {
  if (isGlyphOnlyPrefab(prefab)) return TRANSPARENT_ICON;
  return `/entity-icons/${encodeURIComponent(prefab)}.png`;
}

function hideTooltipEl(): void {
  dom.tooltip.hidden = true;
  dom.tooltip.classList.remove('is-pinned');
  dom.tooltip.setAttribute('aria-hidden', 'true');
  dom.tooltip.replaceChildren();
}

function positionTooltip(entry: MarkerEntry): void {
  const tip = dom.tooltip;
  if (tip.hidden) return;
  const wrap = dom.viewerWrap;
  const wr = wrap.getBoundingClientRect();
  const ar = entry.btn.getBoundingClientRect();
  if (wr.width <= 0 || wr.height <= 0) return;
  const tipW = tip.offsetWidth;
  const tipH = tip.offsetHeight;
  const margin = 8;
  const anchorX = ar.left + ar.width / 2 - wr.left;
  const anchorY = ar.top - wr.top;
  let side: 'top' | 'bottom' = 'top';
  let top = anchorY - tipH - 13;
  if (top < margin) {
    side = 'bottom';
    top = ar.bottom - wr.top + 13;
  }
  if (top + tipH > wr.height - margin) top = Math.max(margin, wr.height - tipH - margin);
  if (top < margin) top = margin;
  let left = anchorX - tipW / 2;
  left = clamp(left, margin, Math.max(margin, wr.width - tipW - margin));
  tip.style.left = `${Math.round(left)}px`;
  tip.style.top = `${Math.round(top)}px`;
  tip.dataset.side = side;
  const arrowX = clamp(anchorX - left, 16, Math.max(17, tipW - 16));
  tip.style.setProperty('--tip-arrow-x', `${Math.round(arrowX)}px`);
}

function buildTooltipContent(entry: MarkerEntry, pinned: boolean): void {
  const { item, px, py } = entry;
  const cv = current;
  const geo = cv?.geo ?? { imageWidth: 1, imageHeight: 1, tileW: 0, tileH: 0, tileSize: 4, pxPerTile: 5, scale: 1.25, halfW: 0, halfH: 0 };
  const world = pixelToWorld(px, py, geo);
  const isBoss = item.groupKey === '世界 BOSS';
  const tip = dom.tooltip;

  const iconWrap = h('span', { class: 'map-tooltip__icon', 'aria-hidden': 'true' });
  const focusGlyphOnly =
    item.focus === true &&
    (item.query === true ||
      item.focusCategory === 'oasis' ||
      item.focusCategory === 'mutant' ||
      item.focusCategory === 'water-tree' ||
      item.focusCategory === 'cattail' ||
      item.focusCategory === 'salt-mine' ||
      item.focusCategory === 'toadstool' ||
      item.focusCategory === 'toadstool-empty' ||
      item.focusCategory === 'lamassu' ||
      item.focusCategory === 'minotaur' ||
      item.focusCategory === 'lamassu-wormhole' ||
      item.focusCategory === 'archive' ||
      item.focusCategory === 'ornate-pedestal' ||
      item.focusCategory === 'blue-mushroom' ||
      item.focusCategory === 'green-mushroom' ||
      item.focusCategory === 'red-mushroom' ||
      (typeof item.focusCategory === 'string' && item.focusCategory.startsWith('shadow-')));
  if (isGlyphOnlyPrefab(item.prefab) || focusGlyphOnly) {
    iconWrap.classList.add('is-fallback');
    iconWrap.textContent = item.glyph || '·';
    iconWrap.style.background = item.color;
    iconWrap.style.color = '#fff8ea';
  } else {
    const img = h('img', { src: iconUrl(item.prefab), alt: '', draggable: 'false', decoding: 'async' });
    img.addEventListener('error', () => {
      img.remove();
      iconWrap.classList.add('is-fallback');
      iconWrap.textContent = item.glyph || '·';
    }, { once: true });
    iconWrap.append(img);
  }
  const titles = h('span', { class: 'map-tooltip__titles' },
    h('strong', { class: 'map-tooltip__name', text: item.name }),
    h('span', { class: 'map-tooltip__prefab', text: item.prefab }),
  );
  const tag = item.always
    ? h('span', { class: 'map-tooltip__tag map-tooltip__tag--always', text: '常显' })
    : isBoss
      ? h('span', { class: 'map-tooltip__tag map-tooltip__tag--boss', text: '世界 BOSS' })
      : null;
  const head = h('div', { class: 'map-tooltip__head' }, iconWrap, titles, tag);

  const row = (label: string, value: Child): HTMLElement => h('div', { class: 'map-tooltip__row' }, h('dt', { text: label }), h('dd', {}, value));
  const rows = h('dl', { class: 'map-tooltip__rows' },
    row('分组', h('span', {}, h('i', { class: 'kind-dot', style: `background:${item.color}` }), item.groupName)),
    row('像素坐标', h('span', { class: 'mono', text: `X ${fmtCoord(px)} · Y ${fmtCoord(py)}` })),
    row('世界坐标', h('span', { class: 'mono', text: `X ${fmtWorld(world.x)} · Z ${fmtWorld(world.z)}` })),
  );
  const foot = h('div', { class: 'map-tooltip__foot' },
    h('span', { text: pinned ? '点击标记或按 Esc 取消固定' : '点击标记固定详情' }),
    h('span', { class: 'map-tooltip__state', text: '● 已固定' }),
  );

  tip.replaceChildren(head, rows, foot);
  tip.classList.toggle('is-pinned', pinned);
  tip.hidden = false;
  tip.setAttribute('aria-hidden', 'false');
  positionTooltip(entry);
}

function showTooltipFor(entry: MarkerEntry, pinned: boolean): void {
  buildTooltipContent(entry, pinned);
}

function raiseMarker(entry: MarkerEntry): void {
  if (entry.wrapper) entry.wrapper.style.zIndex = '80';
}
function restoreMarkerZ(entry: MarkerEntry): void {
  if (entry.wrapper) entry.wrapper.style.zIndex = entry.baseZ || '10';
}

function onMarkerHover(entry: MarkerEntry): void {
  hoveredKey = entry.key;
  raiseMarker(entry);
  showTooltipFor(entry, pinnedKey === entry.key);
}

function onMarkerLeave(entry: MarkerEntry): void {
  if (hoveredKey === entry.key) hoveredKey = null;
  if (pinnedKey !== entry.key) restoreMarkerZ(entry);
  const pinned = pinnedKey ? markerByKey.get(pinnedKey) : null;
  if (pinned) {
    raiseMarker(pinned);
    showTooltipFor(pinned, true);
  } else {
    hideTooltipEl();
  }
}

function onMarkerClick(entry: MarkerEntry): void {
  if (pinnedKey === entry.key) {
    entry.btn.classList.remove('is-pinned');
    restoreMarkerZ(entry);
    pinnedKey = null;
    hoveredKey = null;
    hideTooltipEl();
    announce('已取消固定实体。');
    return;
  }
  const previous = pinnedKey ? markerByKey.get(pinnedKey) : null;
  if (previous) {
    previous.btn.classList.remove('is-pinned');
    restoreMarkerZ(previous);
  }
  pinnedKey = entry.key;
  hoveredKey = entry.key;
  entry.btn.classList.add('is-pinned');
  raiseMarker(entry);
  showTooltipFor(entry, true);
  const cv = current;
  const geo = cv?.geo;
  if (geo) {
    const w = pixelToWorld(entry.px, entry.py, geo);
    announce(`${entry.item.name}，${entry.item.groupName}，像素坐标 ${fmtCoord(entry.px)}，${fmtCoord(entry.py)}；世界坐标 ${fmtWorld(w.x)}，${fmtWorld(w.z)}。已固定显示。`);
  }
}

function pinMarker(key: string, shouldAnnounce: boolean): void {
  const entry = markerByKey.get(key);
  if (!entry) return;
  const previous = pinnedKey && pinnedKey !== key ? markerByKey.get(pinnedKey) : null;
  if (previous) { previous.btn.classList.remove('is-pinned'); restoreMarkerZ(previous); }
  pinnedKey = key;
  entry.btn.classList.add('is-pinned');
  raiseMarker(entry);
  showTooltipFor(entry, true);
  if (shouldAnnounce) announce(`${entry.item.name} 已固定显示。`);
}

function clearPinnedAndHover(): void {
  const prev = pinnedKey ? markerByKey.get(pinnedKey) : null;
  if (prev) { prev.btn.classList.remove('is-pinned'); restoreMarkerZ(prev); }
  pinnedKey = null;
  hoveredKey = null;
  hideTooltipEl();
}

function clearOverlaysOnly(): void {
  try { osd?.clearOverlays(); } catch { /* ignore */ }
  markers = [];
  focusAreaEls = [];
  markerByKey.clear();
  pinnedKey = null;
  hoveredKey = null;
  hideTooltipEl();
}

function unpinFromBackground(): void {
  if (!pinnedKey) return;
  const prev = markerByKey.get(pinnedKey);
  if (prev) { prev.btn.classList.remove('is-pinned'); restoreMarkerZ(prev); }
  pinnedKey = null;
  hoveredKey = null;
  hideTooltipEl();
  announce('已取消固定实体。');
}

function repositionTooltip(): void {
  if (dom.tooltip.hidden) return;
  const activeKey = hoveredKey ?? pinnedKey;
  const entry = activeKey ? markerByKey.get(activeKey) : null;
  if (entry) positionTooltip(entry);
  else hideTooltipEl();
}

function buildMarkerButton(entry: MarkerEntry): HTMLButtonElement {
  const item = entry.item;
  const isBoss = item.groupKey === '世界 BOSS';
  const isFocus = item.focus === true;
  // 暗影底座按 BOSS 规格显示：46px 徽标 + 常驻名称标签（与龙蝇/蜂后同级）。
  const isShadowBase = item.focusCategory === 'shadow-base';
  const landmarkCategory =
    item.focusCategory === 'toadstool' ||
    item.focusCategory === 'lamassu' ||
    item.focusCategory === 'minotaur' ||
    item.focusCategory === 'archive' ||
    item.focusCategory === 'ornate-pedestal' ||
    item.focusCategory === 'lamassu-wormhole';
  const bossStyle = isBoss || isShadowBase || landmarkCategory;
  const edgeLeft = !!current && entry.px > current.geo.imageWidth * 0.8;
  const pointLabelSide =
    item.pointLabelSides && entry.idx < item.pointLabelSides.length ? item.pointLabelSides[entry.idx] : item.labelSide;
  const labelSide =
    isFocus && item.focusLabel === true ? pointLabelSide ?? (edgeLeft ? 'left' : 'right') : null;
  const resourceCategory =
    item.focusCategory === 'water-tree' ||
    item.focusCategory === 'cattail' ||
       item.focusCategory === 'salt-mine' ||
       item.focusCategory === 'toadstool-empty' ||
       item.focusCategory === 'blue-mushroom' ||
    item.focusCategory === 'green-mushroom' ||
    item.focusCategory === 'red-mushroom';
  // 暗影雕像/部件/海上资源在字标缓存里没有专属 PNG：直接用颜色 + 单字徽标，避免无意义的 404。
  const glyphOnly =
    isFocus &&
    (item.query === true ||
      item.focusCategory === 'oasis' ||
      item.focusCategory === 'mutant' ||
      resourceCategory ||
      landmarkCategory ||
      (typeof item.focusCategory === 'string' && item.focusCategory.startsWith('shadow-')) ||
      (isBoss && isGlyphOnlyPrefab(item.prefab)));
  const cls = `entity-marker${item.always ? ' entity-marker--always' : bossStyle ? ' entity-marker--boss' : ''}${isFocus ? ' entity-marker--focus' : ''}${item.query ? ' entity-marker--query' : ''}${resourceCategory ? ' entity-marker--resource' : ''}${glyphOnly ? ' is-fallback' : ''}${labelSide ? ` entity-marker--label-${labelSide}` : ''}`;
  const btn = h('button', {
    class: cls,
    type: 'button',
    'aria-label': `${item.name}，${item.groupName}${item.always ? '，常显' : ''}，像素 X ${fmtCoord(entry.px)}，Y ${fmtCoord(entry.py)}；按回车固定查看详情`,
  });
  btn.dataset.prefab = item.prefab;
  btn.dataset.index = String(entry.idx);
  btn.dataset.key = entry.key;
  if (isFocus && item.focusCategory) btn.dataset.focusCategory = item.focusCategory;
  btn.style.setProperty('--mk-color', item.color);
  // 纯文字徽标（oasis / 暗影 / 海上资源等）不要创建 <img>：即使不挂进 DOM，设置 src 也会发请求造成 404。
  const img = glyphOnly ? null : h('img', { class: 'entity-marker__img', src: iconUrl(item.prefab), alt: '', draggable: 'false', decoding: 'async' });
  if (img) img.addEventListener('error', () => { btn.classList.add('is-fallback'); }, { once: true });
  const glyph = h('span', { class: 'entity-marker__glyph', 'aria-hidden': 'true', text: item.glyph || Array.from(item.name)[0] || '·' });
  if (glyphOnly) btn.append(glyph);
  else if (img) btn.append(img, glyph);
  if (isFocus && item.focusLabel) {
    btn.append(h('span', { class: 'entity-marker__label', 'aria-hidden': 'true', text: item.name }));
  }
  btn.addEventListener('pointerdown', (event) => { event.stopPropagation(); });
  btn.addEventListener('pointerenter', () => { onMarkerHover(entry); });
  btn.addEventListener('pointerleave', () => { onMarkerLeave(entry); });
  btn.addEventListener('focus', () => { onMarkerHover(entry); });
  btn.addEventListener('blur', () => { onMarkerLeave(entry); });
  btn.addEventListener('click', (event) => { event.preventDefault(); event.stopPropagation(); onMarkerClick(entry); });
  return btn;
}

function colorWithAlpha(hex: string, alpha: number): string {
  const match = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!match) return `rgba(196, 95, 73, ${alpha})`;
  const value = Number.parseInt(match[1]!, 16);
  return `rgba(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255}, ${alpha})`;
}

function priorityOf(item: LayerItemN): number {
  if (item.always) return 3;
  if (item.groupKey === '世界 BOSS') return 2;
  return 1;
}

function countVisible(lv: LayerViewState): number {
  const model = lv.model;
  if (!model) return 0;
  let shown = 0;
  for (const g of model.groups) {
    for (const it of g.items) {
      if (it.always || lv.enabled.has(it.prefab)) shown += it.count;
    }
  }
  return shown;
}

/** 右侧面板标题：地上重点 / 地下重点 / 地下初览。 */
function focusPaneTitle(): string {
  const lv = layerView;
  const cv = current;
  const hasFocus = !!cv && !!lv && lv.mapId === cv.map.id && !!lv.model?.focus;
  if (!hasFocus) return '图层';
  if (cv?.map.theme === 'cave') return (lv?.model?.focus?.categories.length ?? 0) > 0 ? '地下重点' : '地下初览';
  return '地上重点';
}

/**
 * 按当前筛选状态重建全部 OSD overlays —— 只操作覆盖层，不重新打开图片。
 * 若此前固定的标记在重建后仍可见，会自动恢复固定状态。
 */
function syncOverlays(): void {
  const viewer = osd;
  if (!viewer) return;
  const cv = current;
  const lv = layerView;
  if (!cv || cv.mode !== 'clean' || !lv || lv.mapId !== cv.map.id || lv.status !== 'ready' || !lv.model || currentImageKind !== 'clean') {
    clearOverlaysOnly();
    return;
  }
  try { viewer.clearOverlays(); } catch { /* ignore */ }
  const prevPinnedKey = pinnedKey;
  markers = [];
  focusAreaEls = [];
  markerByKey.clear();
  pinnedKey = null;
  hoveredKey = null;
  hideTooltipEl();

  let item: OsdTiledImage | null = null;
  try { item = viewer.world.getItemAt(0); } catch { item = null; }
  if (!item) return;

  const pending: Array<{ key: string; item: LayerItemN; px: number; py: number; idx: number }> = [];
  for (const g of lv.model.groups) {
    for (const it of g.items) {
      if (!it.always && !lv.enabled.has(it.prefab)) continue;
      it.points.forEach((pt, idx) => {
      pending.push({ key: `${it.groupKey}:${it.prefab}#${idx}`, item: it, px: pt[0], py: pt[1], idx });
      });
    }
  }
  // 「全部生物」查询选中的类型：把它的所有点位作为临时小徽标叠加（不写入重点层/不改变统计）。
  if (queryCreature && queryCreature.points.length > 0) {
    const q = queryCreature;
    const qItem: LayerItemN = {
      prefab: q.prefab,
      name: q.name,
      groupKey: '生物查询',
      groupName: '生物查询',
      color: q.color,
      glyph: q.glyph,
      always: false,
      count: q.points.length,
      points: q.points.map((p) => [p.px, p.py] as [number, number]),
      focus: true,
      focusLabel: false,
      query: true,
    };
    q.points.forEach((p, idx) => {
      pending.push({ key: `生物查询:${q.prefab}#${idx}`, item: qItem, px: p.px, py: p.py, idx });
    });
  }
  pending.sort((a, b) => priorityOf(a.item) - priorityOf(b.item));

  for (const p of pending) {
    const entry: MarkerEntry = { ...p, btn: null as unknown as HTMLButtonElement, wrapper: null, baseZ: '10' };
    const btn = buildMarkerButton(entry);
    entry.btn = btn;
    let location: OsdPoint;
    try {
      location = item.imageToViewportCoordinates(p.px, p.py);
    } catch {
      continue;
    }
    try {
      viewer.addOverlay({ element: btn, location: new (getLib().Point)(location.x, location.y), placement: getLib().Placement.CENTER });
    } catch {
      continue;
    }
    const wrapper = btn.parentElement instanceof HTMLElement ? btn.parentElement : null;
    if (wrapper) {
      const z = p.item.always ? '30' : p.item.groupKey === '世界 BOSS' ? '20' : '10';
      wrapper.style.zIndex = z;
      entry.wrapper = wrapper;
      entry.baseZ = z;
    }
    markers.push(entry);
    markerByKey.set(entry.key, entry);
  }
  // 月岛 / 企鹅岛：区域椭圆放在点位标记下层，标签跟随区域中心。
  const areas = lv.model.focus?.areas ?? [];
  for (const area of areas) {
    const el = h('div', { class: 'focus-area', 'aria-hidden': 'true' },
      h('span', { class: 'focus-area__label', text: area.name }),
    );
    el.style.borderColor = colorWithAlpha(area.color, 0.86);
    el.style.backgroundColor = colorWithAlpha(area.color, 0.19);
    el.style.setProperty('--fa-color', area.color);
    let location: OsdPoint;
    try {
      location = item.imageToViewportCoordinates(area.px, area.py);
    } catch {
      continue;
    }
    try {
      viewer.addOverlay({ element: el, location: new (getLib().Point)(location.x, location.y), placement: getLib().Placement.CENTER });
    } catch {
      continue;
    }
    const wrapper = el.parentElement instanceof HTMLElement ? el.parentElement : null;
    if (wrapper) {
      wrapper.style.zIndex = '4';
      wrapper.style.pointerEvents = 'none';
    }
    focusAreaEls.push({ el, rx: area.rx, ry: area.ry });
  }
  applyFocusAreaSizes();
  updateMarkerScale();
  if (prevPinnedKey && markerByKey.has(prevPinnedKey)) {
    pinMarker(prevPinnedKey, false);
  }
}

/** 区域椭圆按当前缩放换算成屏幕像素；OSD overlay 只移动中心，不缩放元素。 */
function applyFocusAreaSizes(): void {
  if (focusAreaEls.length === 0 || !osd) return;
  let cssPerImage = 1;
  try {
    if (osd.world.getItemCount() > 0) {
      // OSD 的 getZoom() 在竖屏/横屏 fit 时的单位不同；直接由视口 bounds 反推
      // “1 个图像像素 = 多少屏幕像素”，保证移动端与桌面端的区域大小都与图像同步。
      const bounds = osd.viewport.getBounds();
      const item = osd.world.getItemAt(0);
      if (item) {
        const content = item.getContentSize();
        const viewerWidth = osd.viewport.getContainerSize().x || dom.viewerWrap.clientWidth || 1;
        if (bounds.width > 0 && content.x > 0) cssPerImage = viewerWidth / (bounds.width * content.x);
      }
    }
  } catch {
    cssPerImage = 1;
  }
  cssPerImage = clamp(cssPerImage, 0.05, 8);
  for (const area of focusAreaEls) {
    area.el.style.width = `${Math.max(26, Math.round(area.rx * 2 * cssPerImage))}px`;
    area.el.style.height = `${Math.max(22, Math.round(area.ry * 2 * cssPerImage))}px`;
  }
}

/* ────────────────────────────── 11. 图层筛选面板 ───────────────────────── */

function ensureLayerView(mapId: number): LayerViewState {
  if (layerView && layerView.mapId === mapId) return layerView;
  layerView = {
    mapId,
    status: 'idle',
    error: '',
    model: null,
    enabled: new Set<string>(),
    collapsed: new Set<string>(),
    token: 0,
    initialized: false,
    groupsBuilt: false,
  };
  groupRefs.clear();
  itemRefs.clear();
  return layerView;
}

function renderLayerPanel(rebuild = false): void {
  const cv = current;
  const lv = layerView;
  if (!cv || cv.mode !== 'clean' || !lv || lv.mapId !== cv.map.id) return;
  const isLoading = lv.status === 'loading' || lv.status === 'idle';
  const focus = lv.status === 'ready' && lv.model?.focus ? lv.model.focus : null;
  const cave = cv.map.theme === 'cave';
  dom.paneLayers.classList.toggle('is-focus', !!focus);
  dom.paneLayersTitle.textContent = focus ? focusPaneTitle() : '图层';
  dom.focusPanel.hidden = !focus;
  dom.layerLoading.hidden = focus ? true : !isLoading;
  dom.layerError.hidden = lv.status !== 'error';
  dom.layerContent.hidden = !!focus || lv.status !== 'ready';
  if (lv.status === 'error') {
    dom.layerErrorMsg.textContent = lv.error || '请稍后重试。';
    return;
  }
  if (isLoading) {
    return;
  }
  const model = lv.model;
  if (!model) return;
  if (model.focus) {
    renderFocusPanel(model.focus);
    return;
  }
  if (rebuild || !lv.groupsBuilt) buildLayerDom(lv, model);
  refreshFilterUi(lv);
}

let focusQuery = '';
const focusCycle = new Map<string, number>();

function formatLocalDateTime(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '未知时间';
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function snapshotAge(iso: string): { text: string; stale: boolean } {
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return { text: '', stale: false };
  const minutes = Math.max(0, Math.round((Date.now() - t) / 60000));
  if (minutes < 1) return { text: '刚刚', stale: false };
  if (minutes < 60) return { text: `${minutes} 分钟前`, stale: minutes > 45 };
  const hours = Math.round(minutes / 60);
  if (hours < 24) return { text: `${hours} 小时前`, stale: true };
  return { text: `${Math.round(hours / 24)} 天前`, stale: true };
}

async function loadFocusHistory(host: HTMLElement, mapId: number): Promise<void> {
  try {
    const raw = await apiMapHistory(mapId);
    const snaps = Array.isArray(raw.snapshots) ? raw.snapshots.filter(isRecord) : [];
    host.replaceChildren();
    if (snaps.length === 0) {
      host.append(h('p', { class: 'focus-history__empty', text: '还没有历史快照。每次「查询当前地图」或导入更新前都会自动备份上一版（最多保留 5 份）。' }));
      return;
    }
    host.append(h('p', { class: 'focus-history__tip', text: '更新或回滚前会自动备份；「恢复」会把当时的图片 + 图层 + 重点一起还原。' }));
    for (const snap of snaps) {
      const snapshotId = str(snap.snapshot_id);
      const archivedAt = str(snap.archived_at);
      const time = formatLocalDateTime(str(snap.updated_at) || archivedAt);
      const reason = str(snap.reason) === 'before-rollback' ? '回滚前自动备份' : '更新前自动备份';
      const restoreBtn = h('button', { class: 'history-row__restore', type: 'button', title: '恢复到这个快照（当前状态会先备份）' }, icon('refresh'), h('span', { text: '恢复' }));
      const row = h('div', { class: 'history-row' },
        h('div', { class: 'history-row__main' },
          h('strong', { class: 'history-row__time', text: time }),
          h('span', { class: 'history-row__meta', text: `${reason} · ${fmtNum(num(snap.entity_count, 0))} 实体 · ${fmtNum(num(snap.focus_points, 0))} 点位` }),
          h('span', { class: 'history-row__ver', text: `version ${str(snap.version).slice(0, 10)}` }),
        ),
        restoreBtn,
      );
      const mapIdSafe = mapId;
      restoreBtn.addEventListener('click', () => { void restoreMapSnapshot(mapIdSafe, snapshotId, restoreBtn); });
      host.append(row);
    }
  } catch (error) {
    host.replaceChildren(h('p', { class: 'focus-history__empty', text: `读取快照历史失败：${errMsg(error)}` }));
  }
}

async function restoreMapSnapshot(mapId: number, snapshotId: string, btn: HTMLButtonElement): Promise<void> {
  if (btn.disabled) return;
  const ok = window.confirm('恢复到这个快照？\n\n当前的地图图片、图层和重点会先自动备份成一份历史快照，之后仍可再恢复回来。');
  if (!ok) return;
  btn.disabled = true;
  const label = btn.querySelector('span');
  if (label) label.textContent = '恢复中…';
  try {
    await apiMapRollback(mapId, snapshotId);
    showToast({ type: 'success', title: '已恢复快照', message: '正在重新载入地图…', duration: 1800 });
    window.setTimeout(() => { window.location.reload(); }, 500);
  } catch (error) {
    btn.disabled = false;
    if (label) label.textContent = '恢复';
    showToast({ type: 'error', title: '恢复失败', message: errMsg(error) });
  }
}

function focusSearchText(...parts: Array<string | number | null | undefined>): string {
  return parts.filter((part) => part !== null && part !== undefined && String(part).length > 0).join(' ').toLowerCase();
}

function markerEntryForFocusPoint(point: FocusPointN): MarkerEntry | null {
  let fallback: MarkerEntry | null = null;
  for (const entry of markerByKey.values()) {
    if (entry.item.focusCategory !== point.category || entry.item.prefab !== point.prefab) continue;
    if (Math.abs(entry.px - point.px) < 0.05 && Math.abs(entry.py - point.py) < 0.05) return entry;
    if (!fallback) fallback = entry;
  }
  return fallback;
}

function setActiveFocus(categoryKey: string, pointIndex: number): void {
  dom.focusPanel.querySelectorAll<HTMLElement>('.focus-cat').forEach((el) => {
    el.classList.toggle('is-active', el.dataset.focusCat === categoryKey);
  });
  dom.focusPanel.querySelectorAll<HTMLElement>('.focus-point').forEach((el) => {
    const active = el.dataset.focusCat === categoryKey && el.dataset.focusIndex === String(pointIndex);
    el.classList.toggle('is-active', active);
    if (active) el.setAttribute('aria-current', 'true');
    else el.removeAttribute('aria-current');
  });
}

function applyFocusFilter(): void {
  const q = focusQuery.trim().toLowerCase();
  let categoriesShown = 0;
  let pointsShown = 0;
  dom.focusPanel.querySelectorAll<HTMLElement>('.focus-cat').forEach((catEl) => {
    const categoryMatch = !q || (catEl.dataset.search ?? '').includes(q);
    let anyPoint = false;
    catEl.querySelectorAll<HTMLElement>('.focus-point').forEach((pointEl) => {
      const match = categoryMatch || !q || (pointEl.dataset.search ?? '').includes(q);
      pointEl.hidden = !match;
      if (match) {
        anyPoint = true;
        pointsShown += 1;
      }
    });
    const show = categoryMatch || anyPoint;
    catEl.hidden = !show;
    if (show) categoriesShown += 1;
  });
  const emptyEl = dom.focusPanel.querySelector<HTMLElement>('.focus-empty');
  if (emptyEl) emptyEl.hidden = categoriesShown > 0;
  const countEl = dom.focusPanel.querySelector<HTMLElement>('.focus-result-count');
  if (countEl) countEl.textContent = q ? `匹配 ${categoriesShown} 类 · ${pointsShown} 个点位` : `全部 ${categoriesShown} 类 · ${pointsShown} 个点位`;
}

/** 点击右侧实体类型 / 点位：飞到地图像素位置，并固定该标记的坐标 tooltip。 */
function locateFocusPoint(point: FocusPointN, categoryKey: string, pointIndex: number): void {
  flyToPixel(point.px, point.py);
  setActiveFocus(categoryKey, pointIndex);
  if (window.matchMedia('(max-width: 1080px)').matches) setInspectorOpen(false);
  window.setTimeout(() => {
    const entry = markerEntryForFocusPoint(point);
    if (!entry || !entry.btn) return;
    if (pinnedKey === entry.key) {
      showTooltipFor(entry, true);
    } else {
      if (pinnedKey) clearPinnedAndHover();
      entry.btn.click();
    }
  }, 760);
}

function renderFocusPanel(focus: FocusModelN): void {
  const signature = focusSignature(focus);
  const mapKey = `${current?.map.id ?? ''}:${current?.map.updated_at ?? ''}`;
  const mapChanged = dom.focusPanel.dataset.mapId !== mapKey;
  if (!mapChanged && dom.focusPanel.dataset.signature === signature) return;
  if (mapChanged) {
    focusQuery = '';
    focusCycle.clear();
  }
  dom.focusPanel.dataset.signature = signature;
  dom.focusPanel.dataset.mapId = mapKey;
  if (current?.map.theme === 'cave' && focus.categories.length === 0) {
    dom.focusPanel.replaceChildren(
      h('div', { class: 'focus-notes focus-notes--cave' },
        h('p', { class: 'focus-preview__title', text: '地下净图初览' }),
        h('p', { text: '当前先绘制洞穴地形；重点标记等你确认后再加。' }),
        h('p', { text: '可以用地图右上角的缩放 / 适配按钮查看地形与通道。' }),
        h('p', { text: '后续会按地上同样的方式补充 BOSS、资源与遗迹点位。' }),
      ),
    );
    return;
  }

  // 搜索框：按类型名称 / 说明 / prefab / 点位名称 / 坐标过滤右侧实体索引。
  const searchInput = h('input', {
    class: 'focus-search__input',
    type: 'search',
    placeholder: '搜索实体类型 / 名称 / prefab…',
    'aria-label': '搜索当前地图的实体类型',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  searchInput.value = focusQuery;
  const clearBtn = h('button', { class: 'focus-search__clear', type: 'button', title: '清除搜索', 'aria-label': '清除搜索' }, icon('close'));
  clearBtn.hidden = !focusQuery;
  const searchWrap = h('div', { class: 'focus-search', role: 'search' },
    h('span', { class: 'focus-search__icon', 'aria-hidden': 'true' }, icon('search')),
    searchInput,
    clearBtn,
  );
  searchInput.addEventListener('input', () => {
    focusQuery = searchInput.value;
    clearBtn.hidden = !focusQuery;
    applyFocusFilter();
  });
  searchInput.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      searchInput.value = '';
      focusQuery = '';
      clearBtn.hidden = true;
      applyFocusFilter();
    }
  });
  clearBtn.addEventListener('click', () => {
    searchInput.value = '';
    focusQuery = '';
    clearBtn.hidden = true;
    applyFocusFilter();
    searchInput.focus();
  });

  const catBlocks = focus.categories.map((category) => {
    const points = focus.points.filter((point) => point.category === category.key);
    const catEl = h('section', {
      class: `focus-cat focus-cat--${category.key}`,
      'data-focus-cat': category.key,
      'data-search': focusSearchText(category.label, category.detail, category.key, ...points.flatMap((point) => [point.name, point.prefab])),
    });
    const dot = h('span', { class: 'focus-row__dot', 'aria-hidden': 'true' });
    dot.style.setProperty('--fc', category.color);
    const copy = h('div', { class: 'focus-row__copy' },
      h('span', { class: 'focus-row__name', text: category.label }),
      category.detail ? h('span', { class: 'focus-row__detail', text: category.detail, title: category.detail }) : null,
    );
    const count = h('span', { class: 'focus-row__count' },
      h('strong', { text: String(category.count) }),
      h('small', { text: category.unit }),
    );
    const row = h('button', {
      class: `focus-row focus-row--${category.key}`,
      type: 'button',
      title: points.length > 1
        ? `定位到「${category.label}」（共 ${points.length} 个点位，重复点击依次定位）`
        : `定位到「${category.label}」`,
      'aria-label': `定位到${category.label}，${category.count}${category.unit}`,
    },
      dot,
      copy,
      count,
      h('span', { class: 'focus-row__locate', 'aria-hidden': 'true' }, icon('locate')),
    );
    row.addEventListener('click', () => {
      if (points.length === 0) return;
      const idx = (focusCycle.get(category.key) ?? 0) % points.length;
      focusCycle.set(category.key, idx + 1);
      locateFocusPoint(points[idx]!, category.key, idx);
    });
    catEl.append(row);

    if (points.length > 0) {
      const list = h('div', { class: 'focus-points', role: 'group', 'aria-label': `${category.label}的实体点位` });
      points.forEach((point, idx) => {
        const pointBtn = h('button', {
          class: 'focus-point',
          type: 'button',
          title: `定位到「${point.name}」 · ${point.prefab} · 像素 X ${Math.round(point.px)}，Y ${Math.round(point.py)}`,
          'aria-label': `定位到${point.name}，${point.prefab}`,
          'data-focus-cat': category.key,
          'data-focus-index': String(idx),
          'data-search': focusSearchText(point.name, point.prefab, category.label),
        },
          h('span', { class: 'focus-point__name', text: point.name }),
          h('span', { class: 'focus-point__meta', text: point.prefab }),
          h('span', { class: 'focus-point__locate', 'aria-hidden': 'true' }, icon('locate')),
        );
        pointBtn.style.setProperty('--fc', category.color);
        pointBtn.addEventListener('click', () => {
          focusCycle.set(category.key, (idx + 1) % points.length);
          locateFocusPoint(point, category.key, idx);
        });
        list.append(pointBtn);
      });
      catEl.append(list);
    }
    return catEl;
  });

  const summary = h('div', { class: 'focus-result-count', role: 'status' });
  const empty = h('div', { class: 'focus-empty', hidden: true }, '没有匹配的实体类型或点位。');
  const updatedAt = current?.map.updated_at ?? '';
  const age = snapshotAge(updatedAt);
  const freshness = h('div', {
    class: `focus-freshness${age.stale ? ' is-stale' : ''}`,
    title: `快照时间 ${formatLocalDateTime(updatedAt)}（本机时间）。蟾蜍真/空、BOSS 刷新等实时状态可能已变化；点右上角「查询当前地图」可刷新。`,
  },
    icon('refresh'),
    h('span', { text: `快照 ${formatLocalDateTime(updatedAt)} · ${age.text}${age.stale ? ' · 可能已变化，建议重新查询' : ''}` }),
  );
  const historyBody = h('div', { class: 'focus-history__body', text: '正在读取快照历史…' });
  const historyDetails = h('details', { class: 'focus-history' },
    h('summary', { text: '快照历史与回滚' }),
    historyBody,
  );
  const hasMutant = focus.categories.some((category) => category.key === 'mutant' && category.count > 0);
  const hasShadowBase = focus.categories.some((category) => category.key === 'shadow-base' && category.count > 0);
  const hasSea = focus.categories.some(
    (category) => (category.key === 'water-tree' || category.key === 'cattail' || category.key === 'salt-mine') && category.count > 0,
  );
  if (current?.map.theme === 'cave') {
    dom.focusPanel.replaceChildren(
      searchWrap,
      summary,
      freshness,
      ...catBlocks,
      empty,
      historyDetails,
      h('div', { class: 'focus-notes focus-notes--cave' },
        h('p', { text: '蟾蜍：3 个点里仅 1 个真 BOSS（紫色「蟾」）；2 个空点（灰色「空」）。砍开真点召出，脱战钻回。' }),
        h('p', { text: '档案馆：标在入口 archive_portal；华丽基座是馆内相连的 3 个基座。' }),
        h('p', { text: '蘑菇林：每种颜色只标最大的一片；其余小簇/散生不算。' }),
        h('p', { text: '虫洞：入口在商业区/鼹鼠村旁 (246.5, 249)，跳入直达拉莫克斯；远古犀牛在右下迷宫最深处。' }),
      ),
    );
  } else {
    const notes = h('div', { class: 'focus-notes' },
      hasMutant ? h('p', { text: '变异生物按 prefab / build 自动识别', title: focus.mutantRule }) : null,
      hasShadowBase ? h('p', { text: '暗影底座 = 战车 / 骑士 / 主教 三座雕像 + 前辈尸骨与鹤嘴锄' }) : null,
      hasSea ? h('p', { text: '海上资源按资源簇聚合：水中木 / 猫尾草 / 盐矿' }) : null,
      h('p', { text: '地下世界后续开放' }),
    );
    dom.focusPanel.replaceChildren(searchWrap, summary, freshness, ...catBlocks, empty, historyDetails, notes);
  }
  applyFocusFilter();
  if (current) void loadFocusHistory(historyBody, current.map.id);
  syncCreatureButton();
}

function focusSignature(focus: FocusModelN): string {
  return focus.categories
    .map((category) => `${category.key}:${category.count}:${category.detail}`)
    .concat(focus.points.map((point) => `${point.key}:${point.prefab}:${point.px}:${point.py}:${point.name}`))
    .concat(focus.areas.map((area) => `${area.key}:${Math.round(area.px)}:${Math.round(area.py)}`))
    .join('|');
}

function makeBadgeIcon(prefab: string, glyph: string, color: string, extraClass = ''): HTMLElement {
  const wrap = h('span', { class: `badge-icon${extraClass ? ` ${extraClass}` : ''}`, 'aria-hidden': 'true' });
  // 暗影雕像/拼装部件不在字标缓存里：直接显示单字徽标，避免隐藏图层里的 404 请求。
  if (isGlyphOnlyPrefab(prefab)) {
    wrap.classList.add('is-fallback');
    wrap.textContent = glyph || '·';
    wrap.style.background = color;
    wrap.style.color = '#fff8ea';
    return wrap;
  }
  const img = h('img', { src: iconUrl(prefab), alt: '', loading: 'lazy', decoding: 'async', draggable: 'false' });
  img.addEventListener('error', () => {
    img.remove();
    wrap.classList.add('is-fallback');
    wrap.textContent = glyph || '·';
    wrap.style.background = color;
    wrap.style.color = '#fff8ea';
  }, { once: true });
  wrap.append(img);
  return wrap;
}

function makeAlwaysChipIcon(prefab: string, glyph: string, color: string): HTMLElement {
  return makeBadgeIcon(prefab, glyph, color);
}

function buildLayerDom(lv: LayerViewState, model: LayerModel): void {
  groupRefs.clear();
  itemRefs.clear();
  dom.alwaysList.replaceChildren();
  dom.layerGroups.replaceChildren();

  for (const it of model.always) {
    const chip = h('div', { class: 'always-chip', title: `${it.name}（${it.prefab}） · 常显 · ${it.count} 处`, 'aria-label': `${it.name}，常显，${it.count} 处` });
    chip.append(
      makeAlwaysChipIcon(it.prefab, it.glyph, it.color),
      h('span', { class: 'always-chip__name', text: it.name }),
      icon('lock', 'icon always-chip__lock'),
      h('span', { class: 'always-chip__count', text: `×${it.count}` }),
    );
    dom.alwaysList.append(chip);
  }
  if (model.always.length === 0) {
    dom.alwaysList.append(h('p', { class: 'always-chips__empty', text: '本图幅未登记常显标记。' }));
  }
  dom.alwaysCountLabel.textContent = String(model.always.length);
  dom.groupsCountLabel.textContent = `${model.groups.length} 组 · ${model.totalItems} 类`;

  model.groups.forEach((g, gi) => {
    const filterables = g.items.filter((it) => !it.always);
    const hasNoFilter = filterables.length === 0;
    const collapsed = lv.collapsed.has(g.key);
    const bodyId = `layer-group-body-${gi}`;

    const groupInput = h('input', {
      class: 'check__input',
      type: 'checkbox',
      'aria-label': hasNoFilter ? `「${g.name}」全部常显，不可隐藏` : `切换分组「${g.name}」的全部条目`,
    });
    groupInput.dataset.groupCheck = g.key;
    groupInput.checked = true;
    if (hasNoFilter) groupInput.disabled = true;
    groupInput.addEventListener('change', () => { onGroupToggle(g.key, groupInput.checked); });

    const check = h('label', { class: 'check', title: hasNoFilter ? '全部常显，不可隐藏' : `全选 / 取消「${g.name}」全部条目` },
      groupInput,
      h('span', { class: 'check__box', 'aria-hidden': 'true' }, icon('check')),
    );

    const lead = g.items.find((it) => !it.always) ?? g.items[0];
    const swatch = lead
      ? makeBadgeIcon(lead.prefab, lead.glyph, lead.color, 'layer-group__swatch')
      : h('span', { class: 'layer-group__swatch', style: `background:${g.color}`, 'aria-hidden': 'true' });
    const metaText = hasNoFilter ? `${g.items.length} 类 · ${g.pointCount} 处 · 全部常显` : `${g.items.length} 类 · ${g.pointCount} 处`;
    const toggle = h('button', {
      class: 'layer-group__toggle',
      type: 'button',
      'aria-expanded': String(!collapsed),
      'aria-controls': bodyId,
      title: collapsed ? `展开「${g.name}」` : `收起「${g.name}」`,
    },
      swatch,
      h('span', { class: 'layer-group__name', text: g.name }),
      h('span', { class: 'layer-group__meta', text: metaText }),
      icon('chevron', 'icon layer-group__chev'),
    );
    toggle.addEventListener('click', () => { toggleGroup(g.key); });

    const itemsEl = h('div', { class: 'layer-items' });
    for (const it of g.items) {
      const cell = h('label', {
        class: `layer-item${it.always ? ' layer-item--always' : ''}${it.count === 0 ? ' is-zero' : ''}`,
        title: `${it.name}（${it.prefab}） · ${it.groupName} · ${it.always ? '常显，不可隐藏' : '可筛选'} · ${it.count} 处`,
      });
      const input = h('input', {
        class: 'check__input',
        type: 'checkbox',
        'aria-label': it.always ? `${it.name}，常显，不可隐藏，${it.count} 处` : `${it.name}，${it.groupName}，${it.count} 处`,
      });
      input.dataset.prefab = it.prefab;
      input.checked = it.always || lv.enabled.has(it.prefab);
      if (it.always) input.disabled = true;
      input.addEventListener('change', () => { onItemToggle(it.prefab, input.checked); });
      const parts: HTMLElement[] = [
        h('span', { class: 'check' }, input, h('span', { class: 'check__box', 'aria-hidden': 'true' }, icon('check'))),
        makeBadgeIcon(it.prefab, it.glyph, it.color, 'layer-item__icon'),
        h('span', { class: 'layer-item__name', text: it.name }),
      ];
      if (it.always) parts.push(h('span', { class: 'layer-item__badge' }, icon('lock'), h('span', { text: '常显' })));
      parts.push(h('span', { class: 'layer-item__count', text: `×${it.count}` }));
      cell.append(...parts);
      itemsEl.append(cell);
      itemRefs.set(it.prefab, { input, cell, item: it });
    }

    const body = h('div', { class: 'layer-group__body', id: bodyId }, itemsEl);
    body.hidden = collapsed;
    const root = h('section', { class: `layer-group${collapsed ? ' is-collapsed' : ''}`, 'data-group': g.key },
      h('div', { class: 'layer-group__head' }, check, toggle),
      body,
    );
    dom.layerGroups.append(root);
    groupRefs.set(g.key, { root, input: groupInput, toggle, body });
  });

  lv.groupsBuilt = true;
}

function buildLayerOutputs(lv: LayerViewState): void {
  const model = lv.model;
  if (!model) return;
  for (const [prefab, ref] of itemRefs) {
    const it = ref.item;
    const on = it.always || lv.enabled.has(prefab);
    if (ref.input.checked !== on) ref.input.checked = on;
    ref.cell.classList.toggle('is-off', !on);
  }
  for (const g of model.groups) {
    const ref = groupRefs.get(g.key);
    if (!ref) continue;
    const filterables = g.items.filter((it) => !it.always);
    if (filterables.length === 0) {
      ref.input.checked = true;
      ref.input.indeterminate = false;
      ref.input.disabled = true;
      continue;
    }
    const onCount = filterables.filter((it) => lv.enabled.has(it.prefab)).length;
    ref.input.disabled = false;
    ref.input.checked = onCount === filterables.length;
    ref.input.indeterminate = onCount > 0 && onCount < filterables.length;
    const allOn = onCount === filterables.length;
    const noneOn = onCount === 0;
    ref.root.classList.toggle('is-partial', !allOn && !noneOn);
  }
}

function refreshFilterUi(lv: LayerViewState): void {
  const model = lv.model;
  if (!model) return;
  buildLayerOutputs(lv);
  let nonAlwaysTotal = 0;
  let nonAlwaysOn = 0;
  for (const g of model.groups) {
    for (const it of g.items) {
      if (it.always) continue;
      nonAlwaysTotal += 1;
      if (lv.enabled.has(it.prefab)) nonAlwaysOn += 1;
    }
  }
  const shown = countVisible(lv);
  const total = model.totalPoints;
  dom.layerShown.textContent = String(shown);
  dom.layerTotal.textContent = String(total);
  dom.layerTypes.textContent = nonAlwaysTotal === 0 ? '全部为常显标记' : `已启用 ${nonAlwaysOn} / ${nonAlwaysTotal} 个可切换类 · 常显 ${model.always.length} 项`;
  const pct = total > 0 ? Math.round((shown / total) * 100) : 0;
  dom.layerProgressBar.style.width = `${pct}%`;
  dom.layerProgress.setAttribute('aria-valuenow', String(pct));
  dom.layerProgress.setAttribute('aria-valuetext', `${shown} / ${total} 处实体`);
}

function toggleGroup(key: string): void {
  const lv = layerView;
  if (!lv || lv.status !== 'ready') return;
  if (lv.collapsed.has(key)) lv.collapsed.delete(key);
  else lv.collapsed.add(key);
  const ref = groupRefs.get(key);
  if (ref) {
    const collapsed = lv.collapsed.has(key);
    ref.body.hidden = collapsed;
    ref.root.classList.toggle('is-collapsed', collapsed);
    ref.toggle.setAttribute('aria-expanded', String(!collapsed));
    ref.toggle.title = collapsed ? `展开「${key}」` : `收起「${key}」`;
  }
  const group = lv.model?.groups.find((g) => g.key === key);
  if (group) {
    // 更新 toggle 的 title 文本（在 build 时 title 是通用的，这里再同步一次即可）
    ref?.toggle.setAttribute('aria-label', `${lv.collapsed.has(key) ? '展开' : '收起'}分组 ${group.name}`);
  }
}

function onGroupToggle(key: string, checked: boolean): void {
  const lv = layerView;
  const model = lv?.model;
  if (!lv || !model) return;
  const group = model.groups.find((g) => g.key === key);
  if (!group) return;
  for (const it of group.items) {
    if (it.always) continue;
    if (checked) lv.enabled.add(it.prefab);
    else lv.enabled.delete(it.prefab);
  }
  refreshFilterUi(lv);
  syncOverlays();
}

function onItemToggle(prefab: string, checked: boolean): void {
  const lv = layerView;
  if (!lv || !lv.model) return;
  const ref = itemRefs.get(prefab);
  if (!ref || ref.item.always) return;
  if (checked) lv.enabled.add(prefab);
  else lv.enabled.delete(prefab);
  refreshFilterUi(lv);
  syncOverlays();
}

function selectAllLayers(): void {
  const lv = layerView;
  if (!lv || !lv.model) return;
  for (const g of lv.model.groups) for (const it of g.items) if (!it.always) lv.enabled.add(it.prefab);
  refreshFilterUi(lv);
  syncOverlays();
}
function selectNoLayers(): void {
  const lv = layerView;
  if (!lv || !lv.model) return;
  lv.enabled.clear();
  refreshFilterUi(lv);
  syncOverlays();
}
function selectAlwaysOnly(): void {
  const lv = layerView;
  if (!lv || !lv.model) return;
  lv.enabled.clear();
  for (const g of lv.model.groups) {
    if (g.items.some((it) => !it.always)) lv.collapsed.add(g.key);
  }
  // 保持 DOM 折叠状态同步
  for (const [key, ref] of groupRefs) {
    const collapsed = lv.collapsed.has(key);
    ref.body.hidden = collapsed;
    ref.root.classList.toggle('is-collapsed', collapsed);
    ref.toggle.setAttribute('aria-expanded', String(!collapsed));
    ref.toggle.title = collapsed ? `展开「${key}」` : `收起「${key}」`;
    ref.toggle.setAttribute('aria-label', `${collapsed ? '展开' : '收起'}分组 ${key}`);
  }
  refreshFilterUi(lv);
  syncOverlays();
}

function loadLayer(mapId: number): Promise<void> {
  const lv = ensureLayerView(mapId);
  if (lv.status === 'ready' && lv.model) {
    if (current && current.map.id === mapId && current.mode === 'clean') {
      renderLayerPanel(false);
      if (currentImageKind === 'clean') syncOverlays();
    }
    return Promise.resolve();
  }
  const token = ++lv.token;
  lv.status = 'loading';
  lv.error = '';
  if (current && current.map.id === mapId && current.mode === 'clean') renderLayerPanel(false);

  const run = async (): Promise<void> => {
    try {
      const raw = await apiLayer(mapId);
      if (lv.token !== token) return;
      const model = normalizeLayer(raw);
      lv.model = model;
      lv.status = 'ready';
      lv.error = '';
      updateModeUi();
      // 实机重点图不再提供整张烘焙标注图；直接访问 #map=4 时自动回到净图 + 重点叠加层。
      if (model.focus && current && current.map.id === mapId && current.mode === 'annotated') {
        const cleanHash = `#map=${mapId}&mode=clean`;
        if (location.hash !== cleanHash) location.hash = cleanHash;
        return;
      }
      const nonAlways = new Set<string>();
      for (const g of model.groups) for (const it of g.items) if (!it.always) nonAlways.add(it.prefab);
      if (!lv.initialized) {
        lv.enabled = new Set(nonAlways);
        lv.initialized = true;
        // 默认收起分组：侧栏先给出「颜色 + 名称 + 数量」的图例，点开再看具体 prefab。
        lv.collapsed = new Set(model.groups.map((g) => g.key));
      } else {
        const next = new Set<string>();
        for (const p of nonAlways) if (lv.enabled.has(p)) next.add(p);
        lv.enabled = next;
      }
      if (current && current.map.id === mapId) {
        if (current.mode === 'clean') {
          renderLayerPanel(true);
          if (currentImageKind === 'clean') syncOverlays();
        }
      }
    } catch (error) {
      if (lv.token !== token) return;
      lv.status = 'error';
      lv.error = errMsg(error);
      if (current && current.map.id === mapId && current.mode === 'clean') renderLayerPanel(false);
    }
  };

  const promise = run();
  layerFetch = { mapId, promise };
  void promise.finally(() => {
    if (layerFetch && layerFetch.promise === promise) layerFetch = null;
  });
  return promise;
}

/* ────────────────────────────── 12. 概览与标题区 ───────────────────────── */

function isBossTarget(t: TargetPoint): boolean {
  return t.kind === 'boss' || t.group === '世界 BOSS';
}

function renderOverview(map: MapRecord): void {
  const cv = current;
  const geo = cv?.geo ?? buildGeo(map);
  const md: MapMetadata = isRecord(map.metadata) ? map.metadata : {};
  const stats: WorldStats = isRecord(md.stats) ? md.stats : {};

  dom.ovTerrain.textContent = geo.tileW > 0 && geo.tileH > 0 ? `${fmtNum(geo.tileW)} × ${fmtNum(geo.tileH)}` : '—';
  dom.ovImage.textContent = geo.imageWidth > 0 && geo.imageHeight > 0 ? `${fmtNum(geo.imageWidth)} × ${fmtNum(geo.imageHeight)}` : '—';
  dom.ovScale.textContent = geo.pxPerTile > 0 ? fmtNum(geo.pxPerTile) : '—';
  dom.ovExtent.textContent = geo.halfW > 0 || geo.halfH > 0 ? `±${fmtNum(geo.halfW)} / ±${fmtNum(geo.halfH)}` : '—';
  dom.ovExtent.parentElement?.setAttribute('title', `世界范围：X ±${fmtNum(geo.halfW)} · Z ±${fmtNum(geo.halfH)}（世界单位）`);
  dom.ovScaleNote.textContent = `1 格 = ${fmtNum(geo.tileSize)} 世界单位 · 坐标缩放 ${fmtNum(geo.scale)} px / 单位 · 原点位于图幅左下角`;

  const entityCount = num(md.entity_count ?? stats.entity_count ?? map.entity_count, NaN);
  const bossCount = num(map.boss_count ?? md.boss_count ?? stats.boss_count, NaN);
  const portalCount = num(map.initial_portal ?? md.initial_portal ?? stats.initial_portal, NaN);
  const alwaysCount = num(map.always_count ?? md.always_count ?? stats.always_count, NaN);
  dom.ovEntities.textContent = Number.isFinite(entityCount) ? String(entityCount) : '—';
  dom.ovBoss.textContent = Number.isFinite(bossCount) ? String(bossCount) : '—';
  dom.ovPortal.textContent = Number.isFinite(portalCount) ? String(portalCount) : '—';
  dom.ovAlways.textContent = Number.isFinite(alwaysCount) ? String(alwaysCount) : '—';

  // 分组图例
  dom.ovGroups.replaceChildren();
  let groupCounts: GroupCount[] = Array.isArray(stats.groups) ? stats.groups : [];
  if (groupCounts.length === 0 && layerView && layerView.mapId === map.id && layerView.model) {
    groupCounts = layerView.model.groups.map((g) => ({ key: g.key, name: g.name, color: g.color, item_count: g.items.length, entity_count: g.pointCount }));
  }
  if (groupCounts.length === 0) {
    dom.ovGroups.append(h('li', { class: 'legend-row' }, h('span', { class: 'legend-row__name', text: '暂无分组信息' })));
  } else {
    for (const g of groupCounts) {
      const key = str(g.key) || str(g.name);
      const color = safeColor(g.color, GROUP_FALLBACK_COLORS[key] ?? '#d8a548');
      const itemCount = num(g.item_count, 0);
      const entCount = num(g.entity_count, 0);
      dom.ovGroups.append(h('li', { class: 'legend-row' },
        h('span', { class: 'legend-row__swatch', style: `background:${color}`, 'aria-hidden': 'true' }),
        h('span', { class: 'legend-row__name', text: str(g.name) || key }),
        h('span', { class: 'legend-row__meta' }, h('b', { text: String(itemCount) }), ' 类 · ', h('b', { text: String(entCount) }), ' 处'),
      ));
    }
  }

  // 常显 / BOSS 目标
  const targets: TargetPoint[] = Array.isArray(md.targets) ? md.targets.filter((t): t is TargetPoint => isRecord(t)) : [];
  const alwaysChips: Array<{ prefab: string; name: string; color: string; glyph: string; px: number; py: number; count: number }> = [];
  const alwaysMap = new Map<string, { prefab: string; name: string; color: string; glyph: string; px: number; py: number; count: number }>();
  for (const t of targets) {
    if (isBossTarget(t)) continue;
    const px = num(t.px, NaN);
    const py = num(t.py, NaN);
    if (!Number.isFinite(px) || !Number.isFinite(py)) continue;
    const prefab = str(t.prefab) || str(t.name) || 'marker';
    const existing = alwaysMap.get(prefab);
    if (existing) existing.count += 1;
    else {
      const entry = { prefab, name: str(t.name) || prefab, color: safeColor(t.color, '#d8a548'), glyph: Array.from(str(t.name) || prefab)[0] ?? '·', px, py, count: 1 };
      alwaysMap.set(prefab, entry);
      alwaysChips.push(entry);
    }
  }
  if (alwaysChips.length === 0 && layerView && layerView.mapId === map.id && layerView.model) {
    for (const it of layerView.model.always) {
      const pt = it.points[0];
      if (!pt) continue;
      alwaysChips.push({ prefab: it.prefab, name: it.name, color: it.color, glyph: it.glyph, px: pt[0], py: pt[1], count: it.count });
    }
  }
  dom.ovAlwaysList.replaceChildren();
  if (alwaysChips.length === 0) {
    dom.ovAlwaysList.append(h('p', { class: 'always-chips__empty', text: '本图幅未记录固定标记。' }));
  } else {
    for (const chip of alwaysChips) {
      const btn = h('button', { class: 'always-chip', type: 'button', title: `定位到 ${chip.name} · 像素 X ${fmtCoord(chip.px)}，Y ${fmtCoord(chip.py)}`, 'aria-label': `定位到常显标记 ${chip.name}` });
      btn.append(
        makeAlwaysChipIcon(chip.prefab, chip.glyph, chip.color),
        h('span', { class: 'always-chip__name', text: chip.name }),
        icon('lock', 'icon always-chip__lock'),
        h('span', { class: 'always-chip__count', text: `×${chip.count}` }),
      );
      btn.addEventListener('click', () => { flyToPixel(chip.px, chip.py); });
      dom.ovAlwaysList.append(btn);
    }
  }

  const bosses = targets.filter(isBossTarget).filter((t) => Number.isFinite(num(t.px, NaN)) && Number.isFinite(num(t.py, NaN)));
  dom.ovTargets.replaceChildren();
  dom.ovTargetsEmpty.hidden = bosses.length > 0;
  for (const t of bosses) {
    const px = num(t.px, 0);
    const py = num(t.py, 0);
    const name = str(t.name) || str(t.prefab) || '未命名目标';
    const color = safeColor(t.color, '#dc6b5d');
    const world = pixelToWorld(px, py, geo);
    const row = h('button', {
      class: 'target-row',
      type: 'button',
      title: `定位到 ${name} · 像素 X ${fmtCoord(px)}，Y ${fmtCoord(py)} · 世界 X ${fmtWorld(world.x)}，Z ${fmtWorld(world.z)}`,
      'aria-label': `定位到 ${name}`,
    },
      h('span', { class: 'target-row__dot', style: `background:${color}`, 'aria-hidden': 'true' }),
      h('span', { class: 'target-row__name', text: name }),
      h('span', { class: 'target-row__coord', text: `X ${fmtCoord(px)} · Y ${fmtCoord(py)}` }),
      h('span', { class: 'target-row__locate', 'aria-hidden': 'true' }, icon('locate')),
    );
    row.addEventListener('click', () => { flyToPixel(px, py); });
    dom.ovTargets.append(row);
  }
}

function flyToPixel(px: number, py: number): void {
  const cv = current;
  const viewer = osd;
  if (!cv || !viewer || viewer.world.getItemCount() === 0) return;
  if (!Number.isFinite(px) || !Number.isFinite(py)) return;
  try {
    const item = viewer.world.getItemAt(0);
    if (!item) return;
    const target = item.imageToViewportCoordinates(px, py);
    const vp = viewer.viewport;
    const home = vp.getHomeZoom() || 0.5;
    const max = vp.getMaxZoom();
    const zoom = Math.min(max, Math.max(vp.getZoom(), home * 2.35));
    // 不用 refPoint 缩放：先清空 zoomPoint，再让缩放与平移各自弹簧到目标，最终视野正对目标像素。
    vp.zoomTo(zoom, null, false);
    vp.panTo(new (getLib().Point)(target.x, target.y), false);
    window.setTimeout(() => { try { vp.applyConstraints(); } catch { /* ignore */ } }, 1050);
  } catch { /* ignore */ }
}

function renderHero(map: MapRecord): void {
  const kind = kindOf(map);
  dom.heroKindEn.textContent = KIND_EN[kind];
  dom.mapTitle.textContent = map.name;
  dom.mapTitle.title = map.name;

  const room = str(map.room_id);
  const captured = str(map.captured_at ?? map.metadata?.captured_at ?? map.created_at);
  const updated = str(map.updated_at);
  const chips: HTMLElement[] = [
    h('span', { class: 'map-meta__kind' },
      h('i', { class: `kind-dot kind-dot--${kind}`, 'aria-hidden': 'true' }),
      h('span', { text: kindFull(map) }),
    ),
  ];
  if (captured) chips.push(h('span', { class: 'map-meta__item', text: `快照 ${fmtDate(captured)}` }));
  dom.mapMeta.replaceChildren(...chips);
  dom.mapMeta.title = [
    room ? `房间号 ${room}` : '',
    captured ? `快照 ${fmtDate(captured)}` : '',
    updated ? `最近编修 ${fmtDate(updated)}` : '',
  ].filter(Boolean).join(' · ');

  // 下载链接（全尺寸 PNG，服务端 Content-Disposition 命名）
  dom.dlAnnotated.href = `/api/maps/${map.id}/image?kind=annotated&download=1`;
  dom.dlClean.href = `/api/maps/${map.id}/image?kind=clean&download=1`;
  dom.dlAnnotated.title = `下载全尺寸烘焙标注图（PNG，${fmtNum(geoOf(map).imageWidth)} × ${fmtNum(geoOf(map).imageHeight)} px）`;
  dom.dlClean.title = `下载全尺寸净地形图（PNG，${fmtNum(geoOf(map).imageWidth)} × ${fmtNum(geoOf(map).imageHeight)} px）`;

  dom.crumbKind.textContent = kindFull(map);
  dom.crumbCurrent.textContent = `第 ${pad2(map.id)} 号图幅`;
  dom.editionNo.textContent = `NO. ${String(map.id).padStart(3, '0')}`;
  document.title = `${map.name} · 第 ${pad2(map.id)} 号图幅 — 饥困荒野地图查询`;
}

function geoOf(map: MapRecord): Geo {
  return current && current.map.id === map.id ? current.geo : buildGeo(map);
}

function updateModeUi(): void {
  const mode: Mode = current?.mode ?? activeMode;
  const focusMode = isFocusModeActive();
  const cave = current?.map.theme === 'cave';
  dom.modeTabs.forEach((tab) => {
    const active = tab.dataset.mode === mode;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
  });
  const clean = mode === 'clean' || focusMode;
  if (dom.modeTabsWrap) dom.modeTabsWrap.hidden = focusMode;
  dom.dlAnnotated.hidden = focusMode;
  dom.paneOverview.hidden = clean;
  dom.paneLayers.hidden = !clean;
  const focusTitle = focusPaneTitle();
  dom.paneLayersTitle.textContent = focusMode ? focusTitle : '图层';
  const toggleLabel = focusMode
    ? cave
      ? focusTitle === '地下重点'
        ? '显示或隐藏地下重点'
        : '显示或隐藏地下地图'
      : '显示或隐藏地上重点'
    : clean
      ? '显示或隐藏图例与图层'
      : '显示或隐藏图幅概览';
  dom.inspectorToggle.title = toggleLabel;
  dom.inspectorToggle.setAttribute('aria-label', toggleLabel);
  dom.plateLabel.textContent = clean ? '净图 · 实时实体图层' : '烘焙标注图';
  dom.dlLayerLabel.textContent = '实体图层';
  syncCreatureButton();
  if (current) {
    dom.scaleNote.textContent = `1 格 = ${fmtNum(current.geo.tileSize)} 单位 · ${fmtNum(current.geo.pxPerTile)} px / 格 · 比例 ${fmtNum(current.geo.scale)} px / 单位`;
    dom.plateNo.textContent = `PLATE ${pad2(current.map.id)}`;
  }
  updateCardHrefs();
}

function isFocusModeActive(): boolean {
  return (
    !!current &&
    (current.map.overlay === 'overworld-focus' ||
      (!!layerView && layerView.mapId === current.map.id && !!layerView.model?.focus))
  );
}

/* ────────────────────────────── 13. 图幅打开与路由处理 ─────────────────── */

function ensureMetadataPlaceholder(map: MapRecord): MapMetadata {
  if (isRecord(map.metadata)) return map.metadata;
  map.metadata = {};
  return map.metadata;
}

async function fetchMapDetail(id: number): Promise<MapRecord> {
  const raw = await apiMapDetail(id);
  let record: Record<string, unknown> | null = null;
  if (isRecord(raw) && isRecord(raw.map)) record = raw.map;
  else if (isRecord(raw)) record = raw;
  if (!record) throw new ApiError('图幅详情响应格式异常。', 0);
  const map = coerceMapRecord(record, id);
  const md = ensureMetadataPlaceholder(map);
  const needsMeta = !Object.keys(md).length;
  if (needsMeta) {
    try { map.metadata = await apiMetadata(map.id); } catch { map.metadata = md; }
  }
  return map;
}

async function openMapView(id: number, mode: Mode, route: ParsedRoute, seq: number): Promise<void> {
  let map: MapRecord;
  try {
    map = await fetchMapDetail(id);
  } catch (error) {
    if (seq !== routeSeq) return;
    if (error instanceof ApiError && error.status === 404) {
      if (route.type === 'room') showInvalidRoom(route.raw, mode);
      else showInvalidMap(String(id), mode);
      return;
    }
    showRouteError(error, route);
    return;
  }
  if (seq !== routeSeq) return;

  dom.app.classList.remove('no-map');
  closeLibraryDrawer({ restoreFocus: false });
  const mapId = Number(map.id);
  if (!Number.isFinite(mapId)) { showInvalidMap(String(id), mode); return; }
  map.id = mapId;
  // 地上重点图没有烘焙标注图：直接访问 #map=4 时回到净图 + 重点叠加层。
  if (map.overlay === 'overworld-focus' && mode === 'annotated') {
    const cleanHash = `#map=${mapId}&mode=clean`;
    if (location.hash !== cleanHash) {
      location.hash = cleanHash;
      return;
    }
    mode = 'clean';
  }

  const sameMap = current !== null && current.map.id === mapId;
  const preserveView = sameMap && !!current && current.mode !== mode && currentImageKind !== null;
  const cameFromState = !dom.stateView.hidden;
  if (layerView && layerView.mapId !== mapId) {
    layerView = null;
    layerFetch = null;
    groupRefs.clear();
    itemRefs.clear();
  }

  current = { map, mode, geo: buildGeo(map), retryNonce: 0 };
  activeMapId = mapId;
  activeMode = mode;
  activeRoute = route;
  dom.stateView.hidden = true;
  dom.view.hidden = false;

  renderHero(map);
  updateModeUi();
  renderOverview(map);
  updateActiveCard();
  updateCardHrefs();
  if (cameFromState && window.matchMedia('(max-width: 840px)').matches) {
    window.scrollTo({ top: 0, behavior: 'auto' });
  }

  if (mode === 'clean') {
    const lv = ensureLayerView(mapId);
    if (lv.status === 'ready') renderLayerPanel(false);
    else {
      renderLayerPanel(false);
      void loadLayer(mapId);
    }
  }
  window.requestAnimationFrame(() => { window.dispatchEvent(new Event('resize')); });

  await loadStage(preserveView);
  if (seq !== routeSeq) return;
  if (pendingMobileScroll) {
    pendingMobileScroll = false;
    if (window.matchMedia('(max-width: 840px)').matches) {
      dom.stageCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }
}

async function handleRoute(opts: { force?: boolean } = {}): Promise<void> {
  const hash = location.hash;
  if (!opts.force && lastHandledHash === hash) return;
  lastHandledHash = hash;
  const parsed = parseHash();
  const seq = ++routeSeq;

  if (parsed.type === 'none') {
    if (allMaps.length === 0) { showEmptyState(); return; }
    const latest = allMaps[0];
    if (!latest) { showEmptyState(); return; }
    const newHash = `#map=${latest.id}`;
    try { history.replaceState(null, '', newHash); } catch { location.hash = newHash; }
    lastHandledHash = newHash;
    const route: ParsedRoute = { type: 'map', raw: String(latest.id), id: latest.id, mode: 'annotated' };
    if (current && current.map.id === latest.id && current.mode === 'annotated' && currentImageKind !== null && !opts.force) {
      activeRoute = route;
      activeMode = 'annotated';
      activeMapId = latest.id;
      updateCardHrefs();
      updateActiveCard();
      return;
    }
    await openMapView(latest.id, 'annotated', route, seq);
    return;
  }

  if (parsed.type === 'map') {
    if (parsed.id === null) { showInvalidMap(parsed.raw, parsed.mode); return; }
    await openMapView(parsed.id, parsed.mode, parsed, seq);
    return;
  }

  // 房间号解析：优先本地已载入的最新馆藏（allMaps 已按更新时间倒序）
  if (!parsed.raw) { showInvalidRoom('', parsed.mode); return; }
  const local = allMaps.find((m) => String(m.room_id) === parsed.raw);
  if (local) {
    await openMapView(Number(local.id), parsed.mode, parsed, seq);
    return;
  }
  enterState('loading', loadingSpec(`正在核对房间 ${truncate(parsed.raw, 22)}…`, 'RESOLVING ROOM', '正在馆藏中检索与该房间号匹配的最新图幅。', '房间检索', `房间 ${truncate(parsed.raw, 18)}`, `检索房间 ${parsed.raw} — 饥困荒野地图查询`, parsed.mode));
  try {
    const data = await fetchJson<{ items?: unknown; maps?: unknown }>(`/api/maps?room_id=${encodeURIComponent(parsed.raw)}&limit=1`);
    if (seq !== routeSeq) return;
    const items = Array.isArray(data.items) ? data.items : Array.isArray(data.maps) ? data.maps : [];
    const hit = normalizeSummary(items[0]);
    if (!hit) { showInvalidRoom(parsed.raw, parsed.mode); return; }
    await openMapView(hit.id, parsed.mode, parsed, seq);
  } catch (error) {
    if (seq !== routeSeq) return;
    showRouteError(error, parsed);
  }
}

/* ────────────────────────────── 14. 图库刷新与启动 ─────────────────────── */

async function refreshLibrary(opts: { silent?: boolean } = {}): Promise<boolean> {
  try {
    const [listResult, metaResult] = await Promise.allSettled([apiListMaps(), apiMeta()]);
    if (listResult.status === 'rejected') throw listResult.reason;
    const data = listResult.value;
    const rawItems = Array.isArray(data.items) ? data.items : Array.isArray(data.maps) ? data.maps : null;
    if (!rawItems) throw new ApiError('地图库响应格式异常：缺少 items 列表。', 0);
    const items: MapSummary[] = [];
    for (const raw of rawItems) {
      const normalized = normalizeSummary(raw);
      if (normalized) items.push(normalized);
    }
    items.sort((a, b) => {
      const diff = timeValue(b.updated_at) - timeValue(a.updated_at);
      return diff !== 0 ? diff : b.id - a.id;
    });
    allMaps = items;
    meta = metaResult.status === 'fulfilled' && isRecord(metaResult.value) ? metaResult.value : null;
    libraryStatus = 'ready';
    libraryError = '';
    renderLibrary();
    renderStats();
    return true;
  } catch (error) {
    libraryError = errMsg(error);
    if (allMaps.length === 0) {
      libraryStatus = 'error';
      renderLibrary();
      renderStats();
    } else if (!opts.silent) {
      renderLibrary();
    }
    return false;
  }
}

async function retryBoot(): Promise<void> {
  if (booting) return;
  booting = true;
  try {
    libraryStatus = 'loading';
    libraryError = '';
    renderLibrary();
    renderStats();
    enterState('loading', loadingSpec('正在重新连接图志…', 'RECONNECTING', ''));
    const ok = await refreshLibrary({ silent: true });
    if (!ok) { showBootError(); return; }
    lastHandledHash = null;
    await handleRoute({ force: true });
  } finally {
    booting = false;
  }
}

async function init(): Promise<void> {
  bindEvents();
  setInspectorOpen(window.matchMedia('(min-width: 1080px)').matches);
  syncSearchChrome();
  libraryStatus = 'loading';
  renderLibrary();
  renderStats();
  enterState('loading', loadingSpec('正在翻阅图志…', 'OPENING THE ARCHIVE', ''));
  const ok = await refreshLibrary({ silent: true });
  if (!ok) { showBootError(); return; }
  await handleRoute({ force: true });
  void resumeLiveCapture();
}

/* ────────────────────────────── 15. 刷新 / 导入 / 删除 / 下载 ───────────── */

async function onRefreshClick(): Promise<void> {
  if (dom.refreshBtn.classList.contains('is-spinning')) return;
  const keepDrawerOpen = libraryOpen;
  dom.refreshBtn.classList.add('is-spinning');
  dom.refreshBtn.disabled = true;
  try {
    const ok = await refreshLibrary({ silent: true });
    if (!ok) {
      showToast({ type: 'error', title: '地图库刷新失败', message: libraryError || '请确认图志服务可用后重试。' });
      if (!current && allMaps.length === 0) { libraryStatus = 'error'; showBootError(); }
      return;
    }
    if (allMaps.length === 0) {
      layerView = null;
      layerFetch = null;
      lastHandledHash = null;
      try { history.replaceState(null, '', location.pathname + location.search); } catch { /* ignore */ }
      lastHandledHash = location.hash;
      if (location.hash) showEmptyState();
      else showEmptyState();
    showToast({ type: 'info', title: '图幅库为空', message: '当前没有可查看的图幅，可导入新的世界快照。' });
      return;
    }
    layerView = null;
    layerFetch = null;
    groupRefs.clear();
    itemRefs.clear();
    lastHandledHash = null;
    await handleRoute({ force: true });
    if (keepDrawerOpen && !libraryOpen) openLibraryDrawer({ restoreFocus: false });
    showToast({ type: 'success', title: '图幅库已刷新', message: `共 ${allMaps.length} 幅图 · 当前图幅已重新读取` });
  } finally {
    dom.refreshBtn.classList.remove('is-spinning');
    dom.refreshBtn.disabled = false;
  }
}

function clearImportAlert(): void {
  dom.importAlert.hidden = true;
  dom.importAlert.replaceChildren();
}

function showImportError(message: string, details: string[]): void {
  dom.importAlert.replaceChildren();
  const closeBtn = h('button', { class: 'import-alert__close', type: 'button', title: '关闭错误提示', 'aria-label': '关闭导入错误提示' }, icon('close'));
  closeBtn.addEventListener('click', clearImportAlert);
  const head = h('div', { class: 'import-alert__head' }, h('strong', { class: 'import-alert__title', text: '导入失败' }), closeBtn);
  dom.importAlert.append(head, h('p', { class: 'import-alert__msg', text: message }));
  if (details.length > 0) {
    const list = h('ul', { class: 'import-alert__details' });
    for (const detail of details.slice(0, 8)) list.append(h('li', { text: detail }));
    dom.importAlert.append(list);
    if (details.length > 8) dom.importAlert.append(h('p', { class: 'import-alert__more', text: `另有 ${details.length - 8} 项校验问题未列出。` }));
  }
  dom.importAlert.hidden = false;
  try { dom.importAlert.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch { /* ignore */ }
}

function setImporting(busy: boolean, filename = ''): void {
  importing = busy;
  dom.importBtn.disabled = busy || liveCapturing;
  dom.liveBtn.disabled = busy || liveCapturing;
  dom.importBtn.classList.toggle('is-busy', busy);
  dom.importBtn.setAttribute('aria-busy', String(busy));
  dom.importBtnLabel.textContent = busy ? '正在渲染图幅…' : '导入快照';
  dom.importBtnSub.textContent = busy ? (filename ? `正在处理 ${truncate(filename, 24)}` : '正在生成地图') : '选择 JSON 文件';
  dom.fileInput.disabled = busy || liveCapturing;
}

async function importFile(file: File): Promise<void> {
  if (importing || liveCapturing) return;
  clearImportAlert();
  if (file.size === 0) {
    showImportError('文件内容为空', ['请选择由采集器或转换脚本导出的 world_bundle.json。']);
    showToast({ type: 'error', title: '导入未完成', message: '文件内容为空。' });
    return;
  }
  if (file.size > MAX_IMPORT_BYTES) {
    showImportError('文件超过 32 MB 限制', [`当前文件大小 ${fmtBytes(file.size)}，请确认选择了正确的世界快照。`]);
    showToast({ type: 'error', title: '导入未完成', message: `文件超过 32 MB 限制（当前 ${fmtBytes(file.size)}）。` });
    return;
  }
  setImporting(true, file.name);
  const loadingToast = showToast({ type: 'loading', title: '正在解析并渲染世界快照', message: `${truncate(file.name, 34)} · ${fmtBytes(file.size)} · 渲染大图可能需要片刻`, duration: 0 });
  try {
    let text: string;
    try { text = await file.text(); } catch { throw new ApiError('无法读取该文件，请确认文件未被其他程序占用。', 0); }
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch (error) { throw new ApiError('文件不是有效的 JSON', 0, [`解析失败：${error instanceof Error ? error.message : '格式错误'}`]); }
    if (!isRecord(parsed)) throw new ApiError('文件内容不是世界数据对象', 0, ['世界快照应为 jh-world-v1 格式的 JSON 对象，而不是数组或标量。']);
    let result: Record<string, unknown>;
    try {
      result = await apiImport(text);
    } catch (error) {
      throw error;
    }
    const rawMap = isRecord(result.map) ? result.map : null;
    const newId = num(rawMap?.id, NaN);
    if (!rawMap || !Number.isFinite(newId)) {
      throw new ApiError('导入响应缺少图幅编号', 0, ['服务返回成功，但未包含 map.id；请刷新地图库查看新图幅。']);
    }
    const newMap = coerceMapRecord(rawMap, newId);
    const updated = result.updated === true;
    loadingToast.update({
      type: 'success',
      title: updated ? '既有图幅已更新' : '世界快照已收录',
      message: `${newMap.name || '新图幅'} · 第 ${pad2(newMap.id)} 号图幅 · 渲染完成`,
      duration: 4200,
    });

    // 清空检索与筛选，保证新卡片可见；作废该图幅此前缓存的图层数据（重新导入/更新可能改变实体）
    query = '';
    kindFilter = 'all';
    dom.searchInput.value = '';
    syncSearchChrome();
    layerView = null;
    layerFetch = null;
    groupRefs.clear();
    itemRefs.clear();
    await refreshLibrary({ silent: true });
    if (!allMaps.some((m) => m.id === newMap.id)) {
      // 列表刷新偶发失败时，至少把刚导入的图幅乐观地补进图库，保证导航可用。
      allMaps = [newMap, ...allMaps.filter((m) => m.id !== newMap.id)].sort((a, b) => {
        const diff = timeValue(b.updated_at) - timeValue(a.updated_at);
        return diff !== 0 ? diff : b.id - a.id;
      });
      libraryStatus = 'ready';
      renderLibrary();
      renderStats();
    }

    closeLibraryDrawer({ restoreFocus: false });
    const newHash = `#map=${newMap.id}&mode=clean`;
    lastHandledHash = null;
    if (location.hash === newHash) {
      await handleRoute({ force: true });
    } else {
      location.hash = newHash;
    }

    const entityCount = num(result.map && isRecord(result.map) ? result.map.entity_count : newMap.entity_count, NaN);
    const bossCount = num(result.boss_count, num(newMap.boss_count, NaN));
    const portalCount = num(result.initial_portal, num(newMap.initial_portal, NaN));
    const imageW = num(result.width, num(newMap.width, NaN));
    const imageH = num(result.height, num(newMap.height, NaN));
    const parts: string[] = [];
    if (Number.isFinite(imageW) && Number.isFinite(imageH)) parts.push(`${fmtNum(imageW)} × ${fmtNum(imageH)} px`);
    if (Number.isFinite(entityCount)) parts.push(`实体 ${fmtNum(entityCount)}`);
    if (Number.isFinite(bossCount)) parts.push(`BOSS ${fmtNum(bossCount)}`);
    if (Number.isFinite(portalCount)) parts.push(`初始传送门 ${fmtNum(portalCount)}`);
    showToast({ type: 'success', title: updated ? '图幅已重新渲染' : '图幅已编入图志', message: parts.join(' · ') || '已切换至动态图层，可逐项筛选实体。' });
    announce(`导入成功，已打开第 ${newMap.id} 号图幅动态图层。`);
    setImporting(false);
    dom.fileInput.value = '';
  } catch (error) {
    loadingToast.dismiss();
    const message = errMsg(error);
    const details = error instanceof ApiError ? error.details : [];
    showImportError(message, details);
    showToast({ type: 'error', title: '导入未完成', message: message + (details.length > 0 ? `（另有 ${details.length} 项校验说明，详见图幅库提示）` : '') });
    announce(`导入失败：${message}`);
    setImporting(false);
    dom.fileInput.value = '';
  }
}

/* ────────────────────────── 实机一键查询（当前地图） ───────────────────── */

function normalizeLiveJob(raw: unknown): LiveCaptureJob {
  const rec = isRecord(raw) ? raw : {};
  const statusRaw = str(rec.status);
  const status: LiveCaptureJob['status'] = statusRaw === 'succeeded' || statusRaw === 'failed' ? statusRaw : 'running';
  const errRec = isRecord(rec.error) ? rec.error : null;
  const mapIdRaw = num(rec.map_id, NaN);
  return {
    id: str(rec.job_id) || str(rec.id),
    status,
    stage: str(rec.stage) || (status === 'succeeded' ? 'done' : status === 'failed' ? 'error' : 'starting'),
    message: str(rec.message),
    percent: clamp(Math.round(num(rec.percent, 0)), 0, 100),
    map_id: Number.isFinite(mapIdRaw) ? mapIdRaw : null,
    result: isRecord(rec.result) ? rec.result : null,
      error: errRec
        ? {
            message: str(errRec.message) || '实机查询失败。',
            details: normalizeDetails(errRec.details),
            ...(str(errRec.code) ? { code: str(errRec.code) } : {}),
            ...(Array.isArray(errRec.hint) ? { hint: normalizeDetails(errRec.hint) } : {}),
          }
        : null,
  };
}

const LIVE_STAGE_FALLBACK: Record<string, string> = {
  starting: '正在启动实机查询…',
  checking: '正在检查模拟器与游戏进程…',
  maps: '正在读取游戏内存布局…',
  dump: '正在只读导出游戏内存…',
  pull: '正在传回内存快照…',
  scan: '正在扫描实时世界数据…',
  assemble: '正在整理真实世界图幅…',
  import: '正在生成地图并写入图志…',
  done: '已完成',
  error: '采集未完成',
};

function clearLiveAlert(): void {
  dom.liveAlert.hidden = true;
  dom.liveAlert.replaceChildren();
}

async function copyPlainText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fall through */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch { return false; }
}

function showLiveError(message: string, details: string[], hints: string[] = [], code = ''): void {
  dom.liveAlert.replaceChildren();
  const closeBtn = h('button', { class: 'import-alert__close', type: 'button', title: '关闭错误提示', 'aria-label': '关闭错误提示' }, icon('close'));
  closeBtn.addEventListener('click', clearLiveAlert);
  dom.liveAlert.append(
    h('div', { class: 'import-alert__head' },
      h('strong', { class: 'import-alert__title', text: '查询未完成' }),
      code ? h('span', { class: 'import-alert__code', text: code }) : null,
      closeBtn,
    ),
    h('p', { class: 'import-alert__msg', text: message }),
  );
  if (details.length > 0) {
    const list = h('ul', { class: 'import-alert__details' });
    for (const detail of details.slice(0, 6)) list.append(h('li', { text: detail }));
    dom.liveAlert.append(list);
  }
  if (hints.length > 0) {
    const hintBox = h('div', { class: 'import-alert__guide' },
      h('strong', { class: 'import-alert__guide-title', text: '接下来可以这样处理' }),
      h('ol', { class: 'import-alert__hints' }),
    );
    const list = hintBox.querySelector('ol');
    for (const hint of hints.slice(0, 5)) list?.append(h('li', { text: hint }));
    dom.liveAlert.append(hintBox);
  }
  const connBtn = h('button', { class: 'btn btn--soft import-alert__action', type: 'button' }, icon('info'), h('span', { text: '连接设置与体检' }));
  connBtn.addEventListener('click', () => { void openConnectionDialog(); });
  const copyBtn = h('button', { class: 'btn btn--soft import-alert__action', type: 'button' }, icon('braces'), h('span', { text: '复制诊断信息' }));
  copyBtn.addEventListener('click', () => {
    const lines = [
      '饥困荒野地图查询 · 诊断信息',
      `时间: ${new Date().toISOString()}`,
      `错误: ${code || 'UNKNOWN'} · ${message}`,
      ...details.map((d) => `详情: ${d}`),
      ...hints.map((d) => `建议: ${d}`),
      `当前地图: ${current?.map.id ?? '-'} ${current?.map.name ?? ''}`,
      `页面: ${location.href}`,
    ];
    void copyPlainText(lines.join('\n')).then((ok) => {
      showToast({ type: ok ? 'success' : 'error', title: ok ? '诊断信息已复制' : '复制失败', message: ok ? '可以直接粘贴反馈给开发者。' : '请手动选择错误提示中的文字复制。' });
    });
  });
  dom.liveAlert.append(h('div', { class: 'import-alert__actions' }, connBtn, copyBtn));
  dom.liveAlert.hidden = false;
  try { dom.liveAlert.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch { /* ignore */ }
}

function setLiveUi(busy: boolean, sub = ''): void {
  liveCapturing = busy;
  dom.liveBtn.disabled = busy;
  dom.liveBtn.classList.toggle('is-busy', busy);
  dom.liveBtn.setAttribute('aria-busy', String(busy));
  dom.liveBtnLabel.textContent = busy ? '正在读取当前世界…' : '查询当前地图';
  dom.liveBtnSub.textContent = busy ? (sub || '连接模拟器 · 请稍候') : '连接模拟器 · 读取当前世界';
  dom.importBtn.disabled = busy || importing;
  dom.fileInput.disabled = busy || importing;
}

function applyLiveProgress(job: LiveCaptureJob): void {
  const message = job.message || LIVE_STAGE_FALLBACK[job.stage] || '正在读取当前世界…';
  setLiveUi(true, message);
  if (liveLoadingToast) {
    liveLoadingToast.update({
      type: 'loading',
      title: liveCachedPreview ? '正在后台刷新当前地图' : '正在查询当前地图',
      message: job.percent > 0 ? `${liveCachedPreview ? '已先显示上次结果 · ' : ''}${message}（${job.percent}%）` : message,
      duration: 0,
    });
  }
}

function failLiveCapture(error: unknown, hints: string[] = [], errorCode = ''): void {
  const wasCachedPreview = liveCachedPreview;
  liveCachedPreview = false;
  livePollToken += 1;
  liveJobId = null;
  setLiveUi(false);
  liveLoadingToast?.dismiss();
  liveLoadingToast = null;
  try { sessionStorage.removeItem('jh-live-job'); } catch { /* ignore */ }
  const message = errMsg(error);
  const details = error instanceof ApiError ? error.details : [];
  const code = errorCode || (error instanceof ApiError ? error.code : '');
  showLiveError(message, details, hints, code);
  showToast({
    type: 'error',
    title: wasCachedPreview ? '刷新未完成 · 仍显示上次结果' : '实机查询未完成',
    message: message + (details.length > 0 ? `（另有 ${details.length} 条说明，详见按钮下方提示）` : ''),
  });
  announce(`实机查询失败：${message}`);
}

async function completeLiveCapture(job: LiveCaptureJob): Promise<void> {
  const wasCachedPreview = liveCachedPreview;
  liveCachedPreview = false;
  liveCapturing = false;
  livePollToken += 1;
  liveJobId = null;
  setLiveUi(false);
  clearLiveAlert();
  try { sessionStorage.removeItem('jh-live-job'); } catch { /* ignore */ }

  const result: Record<string, unknown> = job.result ?? {};
  const mapIdRaw = job.map_id ?? num(result.map_id, NaN);
  const mapId = Number.isFinite(mapIdRaw) ? mapIdRaw : NaN;
  if (Number.isFinite(mapId)) {
    try { sessionStorage.setItem('jh-live-map', String(mapId)); } catch { /* ignore */ }
  }
  const updated = result.updated === true;

  // 当前世界已更新：清空检索/分组筛选与旧图层缓存，保证新数据立即可见。
  query = '';
  kindFilter = 'all';
  dom.searchInput.value = '';
  syncSearchChrome();
  layerView = null;
  layerFetch = null;
  groupRefs.clear();
  itemRefs.clear();
  await refreshLibrary({ silent: true });

  const parts: string[] = [];
  const focusRaw = isRecord(result.focus) ? result.focus : null;
  const focusCategories = focusRaw && Array.isArray(focusRaw.categories) ? focusRaw.categories.filter(isRecord) : null;
  if (focusCategories && focusCategories.length > 0) {
    // 地上重点图：完成提示直接报重点数量，而不是旧的“展示 N 个实体/类”。
    for (const category of focusCategories) {
      const label = str(category.label);
      const unit = str(category.unit) || '处';
      const count = num(category.count, 0);
      if (label) parts.push(`${label} ${fmtNum(count)}${unit}`);
    }
  } else {
    const width = num(result.width, NaN);
    const height = num(result.height, NaN);
    if (Number.isFinite(width) && Number.isFinite(height)) parts.push(`${fmtNum(width)} × ${fmtNum(height)} px`);
    const rawEntities = num(result.raw_entity_count, NaN);
    const rawPrefabs = num(result.raw_prefab_count, NaN);
    if (Number.isFinite(rawEntities)) parts.push(`原始 ${fmtNum(rawEntities)} 实体${Number.isFinite(rawPrefabs) ? ` / ${fmtNum(rawPrefabs)} 类` : ''}`);
    const shownEntities = num(result.selected_entity_count, NaN);
    const shownPrefabs = num(result.selected_prefab_count, NaN);
    if (Number.isFinite(shownEntities)) parts.push(`展示 ${fmtNum(shownEntities)} 个${Number.isFinite(shownPrefabs) ? ` / ${fmtNum(shownPrefabs)} 类` : ''}`);
    const bosses = num(result.boss_count, NaN);
    if (Number.isFinite(bosses)) parts.push(`BOSS ${fmtNum(bosses)}`);
  }
  const durationMs = num(result.duration_ms, NaN);
  if (Number.isFinite(durationMs)) parts.push(`用时 ${Math.max(1, Math.round(durationMs / 1000))} 秒`);
  // 2026-12-22：热地址按维度分别命中时，一次查询会同时刷新地表 #4 与地下 #5。
  // 当前自动打开的仍是 primary 图幅，但把“还刷新了哪张”写进摘要，避免误以为只更新了眼前这张。
  const updatedMaps = Array.isArray(result.updated_maps) ? result.updated_maps.filter(isRecord) : [];
  if (updatedMaps.length > 1) {
    const others = updatedMaps.filter((item) => num(item.map_id, NaN) !== mapId);
    if (others.length > 0) {
      const labels = others.map((item) => {
        const otherId = num(item.map_id, NaN);
        const dimLabel = item.underground === true ? '地下' : '地表';
        return Number.isFinite(otherId) ? `${dimLabel}图幅 #${fmtNum(otherId)}` : `${dimLabel}图幅`;
      });
      parts.push(`同时刷新${labels.join('、')}`);
    }
  }
  const summary = parts.join(' · ') || '当前世界已写入图志。';
  const focusMode = !!focusCategories && focusCategories.length > 0;
  const focusLabel = result.underground === true ? '地下重点' : '地上重点';
  const title = focusMode
    ? wasCachedPreview
      ? `${focusLabel}已刷新`
      : updated
        ? `${focusLabel}已更新`
        : `${focusLabel}已收录`
    : updated
      ? '当前地图已更新'
      : '当前地图已收录';

  if (liveLoadingToast) {
    liveLoadingToast.update({ type: 'success', title, message: summary, duration: 5600 });
    liveLoadingToast = null;
  } else {
    showToast({ type: 'success', title, message: summary });
  }

  if (Number.isFinite(mapId)) {
    closeLibraryDrawer({ restoreFocus: false });
    const newHash = `#map=${mapId}&mode=clean`;
    lastHandledHash = null;
    if (location.hash === newHash) await handleRoute({ force: true });
    else location.hash = newHash;
    announce(
      focusMode
        ? `当前地图已更新，已打开第 ${mapId} 号图幅${focusLabel}：${parts.filter((part) => !part.startsWith('用时')).join('，')}。`
        : `当前地图已更新，已打开第 ${mapId} 号图幅动态图层。`,
    );
  } else {
    announce('当前地图已更新。');
  }
}

async function pollLiveJob(initial: LiveCaptureJob, token: number): Promise<void> {
  let job = initial;
  let failures = 0;
  while (liveCapturing && token === livePollToken && liveJobId === job.id) {
    applyLiveProgress(job);
    if (job.status === 'succeeded') {
      await completeLiveCapture(job);
      return;
    }
    if (job.status === 'failed') {
    failLiveCapture(
      new ApiError(job.error?.message || job.message || '实机查询失败。', 0, job.error?.details ?? [], job.error?.code ?? ''),
      job.error?.hint ?? [],
      job.error?.code ?? '',
    );
      return;
    }
    // 热区快刷新通常 2–3 秒完成；轮询间隔压到 300ms，让新数据更早出现在页面上。
    await new Promise<void>((resolve) => window.setTimeout(resolve, 300));
    if (!liveCapturing || token !== livePollToken || liveJobId !== job.id) return;
    try {
      const payload = await apiLiveJob(job.id);
      job = normalizeLiveJob(payload.job);
      failures = 0;
    } catch (error) {
      failures += 1;
      if (failures >= 3 || (error instanceof ApiError && (error.status === 404 || error.status === 400))) {
        failLiveCapture(error);
        return;
      }
      await new Promise<void>((resolve) => window.setTimeout(resolve, 1000));
    }
  }
}

async function startLiveCapture(): Promise<void> {
  if (liveCapturing || importing) return;
  clearLiveAlert();
  // 查询目标跟随当前图幅：正在看地下图 → 地下图 #5；正在看地表图 → 地表图 #4。
  const target: 'surface' | 'underground' = current?.map.theme === 'cave' ? 'underground' : 'surface';
  // 缓存秒开：优先当前正在看的实机图（地表/地下各自独立），其次上一次查询过的实机图。
  const currentLive =
    current && current.map.overlay === 'overworld-focus' ? allMaps.find((map) => map.id === current?.map.id) : undefined;
  let lastLiveMapId = 0;
  try { lastLiveMapId = Number(sessionStorage.getItem('jh-live-map') || '0'); } catch { /* ignore */ }
  const cachedLive =
    currentLive ?? allMaps.find((map) => map.id === lastLiveMapId) ?? allMaps.find((map) => map.overlay === 'overworld-focus');
  liveCachedPreview = false;
  if (cachedLive) {
    liveCachedPreview = true;
    const cachedHash = `#map=${cachedLive.id}&mode=clean`;
    const alreadyShowing = !!current && current.map.id === cachedLive.id && current.mode === 'clean';
    if (!alreadyShowing && location.hash !== cachedHash) {
      lastHandledHash = null;
      location.hash = cachedHash;
    }
  }
  livePollToken += 1;
  const token = livePollToken;
  liveJobId = null;
  try { sessionStorage.removeItem('jh-live-job'); } catch { /* ignore */ }
  setLiveUi(true, '正在启动实机查询…');
  liveLoadingToast?.dismiss();
  liveLoadingToast = showToast({
    type: 'loading',
    title: liveCachedPreview ? '正在后台刷新当前地图' : '正在查询当前地图',
    message: liveCachedPreview ? '已先显示上次结果 · 连接模拟器，读取当前正在游玩的沙盒世界…' : '连接模拟器，读取当前正在游玩的沙盒世界…',
    duration: 0,
  });
  let job: LiveCaptureJob;
  try {
    const payload = await apiStartLiveCapture(target);
    job = normalizeLiveJob(payload.job);
    if (!job.id) throw new ApiError('服务返回的采集任务缺少编号。', 0);
  } catch (error) {
    failLiveCapture(error);
    return;
  }
  if (token !== livePollToken) return;
  liveJobId = job.id;
  try { sessionStorage.setItem('jh-live-job', job.id); } catch { /* ignore */ }
  await pollLiveJob(job, token);
}

async function resumeLiveCapture(): Promise<void> {
  let saved: string | null = null;
  try { saved = sessionStorage.getItem('jh-live-job'); } catch { /* ignore */ }
  if (!saved || liveCapturing || importing) return;
  try {
    const payload = await apiLiveJob(saved);
    const job = normalizeLiveJob(payload.job);
    if (job.status !== 'running') {
      try { sessionStorage.removeItem('jh-live-job'); } catch { /* ignore */ }
      return;
    }
    if (liveCapturing || importing) return;
    livePollToken += 1;
    liveJobId = job.id;
    liveLoadingToast = showToast({
      type: 'loading',
      title: '正在查询当前地图',
      message: job.message || '继续读取当前世界…',
      duration: 0,
    });
    await pollLiveJob(job, livePollToken);
  } catch {
    try { sessionStorage.removeItem('jh-live-job'); } catch { /* ignore */ }
  }
}

function setDeleteBusy(busy: boolean): void {
  deleting = busy;
  dom.deleteConfirm.disabled = busy;
  dom.deleteCancel.disabled = busy;
  dom.deleteConfirm.classList.toggle('is-busy', busy);
  dom.deleteConfirmLabel.textContent = busy ? '正在移除…' : '确认移除';
}

function openDeleteDialog(): void {
  if (!current || deleting) return;
  const map = current.map;
  dom.deleteName.textContent = map.name || '未命名图幅';
  dom.deleteRoom.textContent = str(map.room_id) || '—';
  dom.deleteError.hidden = true;
  dom.deleteError.textContent = '';
  setDeleteBusy(false);
  if (typeof dom.deleteDialog.showModal === 'function') {
    dom.deleteDialog.showModal();
    window.setTimeout(() => { dom.deleteCancel.focus(); }, 30);
  } else if (window.confirm(`确认移除图幅「${map.name}」？此操作不可恢复。`)) {
    void confirmDelete();
  }
}

async function confirmDelete(): Promise<void> {
  if (!current || deleting) return;
  const map = current.map;
  const mapId = map.id;
  const prevList = allMaps.slice();
  const prevIdx = prevList.findIndex((m) => m.id === mapId);
  const modeAtDelete: Mode = activeMode;
  setDeleteBusy(true);
  dom.deleteError.hidden = true;
  dom.deleteError.textContent = '';
  try {
    await apiDelete(mapId);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      // 已被移除：视作成功并刷新
    } else {
      setDeleteBusy(false);
      const message = errMsg(error);
      dom.deleteError.textContent = message;
      dom.deleteError.hidden = false;
      showToast({ type: 'error', title: '删除失败', message });
      return;
    }
  }
  try { dom.deleteDialog.close(); } catch { /* ignore */ }
  setDeleteBusy(false);
  showToast({ type: 'success', title: '图幅已移除', message: `「${map.name}」及其渲染图档已从图志中移除。` });

  // 本地先移除，避免刷新失败时仍指向已删图幅
  allMaps = allMaps.filter((m) => m.id !== mapId);
  layerView = null;
  layerFetch = null;
  groupRefs.clear();
  itemRefs.clear();
  const ok = await refreshLibrary({ silent: true });
  if (!ok) {
    if (allMaps.length === 0) libraryStatus = 'ready';
    renderLibrary();
    renderStats();
  }

  // 选下一张：优先原列表的下一幅，其次上一幅，最后最新馆藏
  let next: MapSummary | null = null;
  if (prevIdx >= 0) {
    const after = prevList.slice(prevIdx + 1).map((m) => m.id);
    next = allMaps.find((m) => after.includes(m.id)) ?? null;
    if (!next) {
      const before = prevList.slice(0, prevIdx).map((m) => m.id).reverse();
      next = allMaps.find((m) => before.includes(m.id)) ?? null;
    }
  }
  if (!next) next = allMaps[0] ?? null;

  lastHandledHash = null;
  if (next) {
    const newHash = `#map=${next.id}${modeAtDelete === 'clean' ? '&mode=clean' : ''}`;
    try { history.replaceState(null, '', newHash); } catch { location.hash = newHash; }
    lastHandledHash = newHash;
  } else {
    try { history.replaceState(null, '', location.pathname + location.search); } catch { /* ignore */ }
    lastHandledHash = location.hash;
  }
  await handleRoute({ force: true });
  if (next) announce(`已移除图幅，现显示 ${next.name}。`);
}

async function downloadLayer(): Promise<void> {
  const cv = current;
  if (!cv || dlBusy) return;
  const map = cv.map;
  dlBusy = true;
  dom.dlLayer.classList.add('is-busy');
  dom.dlLayer.disabled = true;
  dom.dlLayerLabel.textContent = '正在整理…';
  try {
    let payload: unknown = null;
    if (layerView && layerView.mapId === map.id && layerView.model) payload = layerView.model.raw;
    if (!payload) payload = await apiLayer(map.id);
    const text = JSON.stringify(payload, null, 2);
    const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const rawRoom = str(map.room_id) || String(map.id);
    const safeRoom = rawRoom.replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '') || String(map.id);
    const filename = `entity-layer-${safeRoom}.json`;
    const a = h('a', { href: url, download: filename, rel: 'noopener', style: 'display:none' });
    document.body.append(a);
    a.click();
    a.remove();
    window.setTimeout(() => { URL.revokeObjectURL(url); }, 5000);
    showToast({ type: 'success', title: '图层数据已导出', message: `${filename} · ${fmtBytes(blob.size)}` });
  } catch (error) {
    showToast({ type: 'error', title: '图层数据导出失败', message: errMsg(error) });
  } finally {
    dlBusy = false;
    dom.dlLayer.classList.remove('is-busy');
    dom.dlLayer.disabled = false;
    dom.dlLayerLabel.textContent = '图层 JSON';
  }
}

/* ────────────────────────────── 16. Toast 通知 ─────────────────────────── */

function showToast(options: ToastOptions): ToastHandle {
  const initialType = options.type ?? 'info';
  let currentDuration = options.duration ?? (initialType === 'error' ? 7000 : initialType === 'loading' ? 0 : 4200);
  const iconWrap = h('span', { class: 'toast__icon', 'aria-hidden': 'true' });
  const titleEl = h('p', { class: 'toast__title' });
  const msgEl = h('p', { class: 'toast__msg' });
  const body = h('div', { class: 'toast__body' }, titleEl, msgEl);
  const closeBtn = h('button', { class: 'toast__close', type: 'button', title: '关闭通知', 'aria-label': '关闭通知' }, icon('close'));
  const el = h('div', { class: `toast toast--${initialType}`, role: initialType === 'error' ? 'alert' : 'status' }, iconWrap, body, closeBtn);

  const fillIcon = (type: ToastOptions['type']): void => {
    if (type === 'loading') iconWrap.replaceChildren(h('span', { class: 'toast__spinner' }));
    else iconWrap.replaceChildren(icon(type === 'success' ? 'check' : type === 'error' ? 'warn' : 'info'));
  };
  fillIcon(initialType);

  let dismissed = false;
  let timer = 0;
  const arm = (ms: number): void => {
    window.clearTimeout(timer);
    if (ms > 0) timer = window.setTimeout(dismiss, ms);
  };
  const dismiss = (): void => {
    if (dismissed) return;
    dismissed = true;
    window.clearTimeout(timer);
    el.classList.remove('is-in');
    el.classList.add('is-out');
    window.setTimeout(() => { el.remove(); }, 260);
  };

  while (dom.toasts.children.length >= 4) {
    const first = dom.toasts.firstElementChild;
    if (first) first.remove(); else break;
  }
  dom.toasts.append(el);
  window.requestAnimationFrame(() => { el.classList.add('is-in'); });
  arm(currentDuration);

  const update = (next: Partial<ToastOptions>): void => {
    if (dismissed) return;
    const wasIn = el.classList.contains('is-in');
    if (next.type) {
      el.className = `toast toast--${next.type}${wasIn ? ' is-in' : ''}`;
      el.setAttribute('role', next.type === 'error' ? 'alert' : 'status');
      fillIcon(next.type);
    }
    if (next.title !== undefined) titleEl.textContent = next.title;
    if (next.message !== undefined) {
      msgEl.textContent = next.message;
      msgEl.hidden = next.message === '';
    }
    if (next.duration !== undefined) {
      currentDuration = next.duration;
      if (next.duration > 0) arm(next.duration);
      else window.clearTimeout(timer);
    }
  };

  titleEl.textContent = options.title;
  msgEl.textContent = options.message ?? '';
  msgEl.hidden = !options.message;
  closeBtn.addEventListener('click', dismiss);
  el.addEventListener('mouseenter', () => { window.clearTimeout(timer); });
  el.addEventListener('mouseleave', () => {
    if (!dismissed && currentDuration > 0) arm(Math.min(currentDuration, 2400));
  });
  return { el, update, dismiss };
}

/* ────────────────────────────── 17. 事件绑定 ───────────────────────────── */

function setInspectorOpen(open: boolean): void {
  inspectorOpen = open;
  dom.app.classList.toggle('inspector-open', open);
  dom.app.classList.toggle('inspector-closed', !open);
  dom.inspectorToggle.setAttribute('aria-expanded', String(open));
  dom.inspectorToggle.setAttribute('aria-pressed', String(open));
  dom.inspectorToggle.classList.toggle('is-active', open);
  dom.inspector.setAttribute('aria-hidden', String(!open));
  dom.inspector.toggleAttribute('inert', !open);
  if (open && window.matchMedia('(max-width: 1080px)').matches) {
    closeLibraryDrawer({ restoreFocus: false });
    dom.inspectorClose.focus({ preventScroll: true });
  }
  window.requestAnimationFrame(() => {
    window.dispatchEvent(new Event('resize'));
    scheduleViewportSync();
    window.setTimeout(scheduleViewportSync, 240);
  });
}

function setLibraryOpen(open: boolean, options: { focusSearch?: boolean; restoreFocus?: boolean } = {}): void {
  if (open === libraryOpen) {
    if (open && options.focusSearch) {
      dom.searchInput.focus();
      dom.searchInput.select();
    }
    return;
  }
  libraryOpen = open;
  dom.app.classList.toggle('library-open', open);
  dom.library.toggleAttribute('inert', !open);
  dom.library.setAttribute('aria-hidden', String(!open));
  dom.libraryBackdrop.hidden = !open;
  dom.mapSwitcher.setAttribute('aria-expanded', String(open));
  document.body.classList.toggle('drawer-open', open);
  if (open) {
    dom.exportMenu.open = false;
    if (window.matchMedia('(max-width: 1080px)').matches) setInspectorOpen(false);
    const previous = document.activeElement;
    lastFocusBeforeLibrary = previous instanceof HTMLElement && previous !== document.body ? previous : dom.mapSwitcher;
    // 等 inert 移除与抽屉进入可见状态后再聚焦，兼容不同浏览器对 focus 时机的处理。
    const focusTarget = options.focusSearch ? dom.searchInput : dom.libraryClose;
    const applyFocus = (): void => {
      if (!libraryOpen) return;
      const active = document.activeElement;
      if (active instanceof HTMLElement && active !== focusTarget && dom.library.contains(active)) return;
      focusTarget.focus({ preventScroll: true });
      if (options.focusSearch) dom.searchInput.select();
    };
    applyFocus();
    window.requestAnimationFrame(applyFocus);
    window.setTimeout(applyFocus, 80);
    // 抽屉的 visibility 过渡约 340ms；若前几次聚焦时仍在过渡中，等它完成后再补一次。
    window.setTimeout(applyFocus, 380);
  } else {
    if (options.restoreFocus !== false) {
      const target =
        lastFocusBeforeLibrary && lastFocusBeforeLibrary !== document.body && document.contains(lastFocusBeforeLibrary)
          ? lastFocusBeforeLibrary
          : dom.mapSwitcher;
      target.focus({ preventScroll: true });
    }
    lastFocusBeforeLibrary = null;
  }
}

function openLibraryDrawer(options: { focusSearch?: boolean; restoreFocus?: boolean } = {}): void {
  setLibraryOpen(true, options);
}

function closeLibraryDrawer(options: { restoreFocus?: boolean } = {}): void {
  if (!libraryOpen) return;
  setLibraryOpen(false, options);
}

/* ── 连接设置与体检（P0） ─────────────────────────────────────────────── */
let connBusy = false;

function setConnBusy(busy: boolean): void {
  connBusy = busy;
  dom.connDetect.disabled = busy;
  dom.connCheck.disabled = busy;
  dom.connSave.disabled = busy;
  dom.connCheckLabel.textContent = busy ? '正在检测…' : '检测连接';
  dom.connCheck.classList.toggle('is-busy', busy);
}

function renderConnResult(result: Record<string, unknown>, options: { auto?: boolean } = {}): void {
  const ok = result.ok === true;
  const config = isRecord(result.config) ? result.config : {};
  const adbPath = str(config.adbPath);
  const adbDevice = str(config.adbDevice);
  if (options.auto || adbPath) dom.connAdb.value = adbPath || dom.connAdb.value;
  if (options.auto || adbDevice) dom.connDevice.value = adbDevice || dom.connDevice.value;
  dom.connHint.textContent = config.autoDetected === true ? '已自动发现模拟器 ADB；确认后保存即可。' : '';
  const steps = Array.isArray(result.steps) ? result.steps.filter(isRecord) : [];
  dom.connSteps.replaceChildren();
  for (const step of steps) {
    const status = str(step.status) || 'warn';
    const item = h('li', { class: `conn-step is-${status}` },
      h('span', { class: 'conn-step__badge', 'aria-hidden': 'true', text: status === 'ok' ? '✓' : status === 'fail' ? '!' : '…' }),
      h('div', { class: 'conn-step__copy' },
        h('div', { class: 'conn-step__head' }, h('strong', { text: str(step.label) || str(step.id) }), h('span', { class: 'conn-step__detail', text: str(step.detail) })),
        str(step.hint) ? h('p', { class: 'conn-step__hint', text: str(step.hint) }) : null,
      ),
    );
    dom.connSteps.append(item);
  }
  dom.connSummary.hidden = false;
  dom.connSummary.classList.toggle('is-ok', ok);
  dom.connSummary.classList.toggle('is-fail', !ok);
  dom.connSummary.textContent = ok
    ? '连接正常：可以关闭本窗口，回到地图点「查询当前地图」。'
    : '还有未通过的检查项：按下方提示处理后，再点「检测连接」。';
}

async function runConnCheck(options: { auto?: boolean } = {}): Promise<void> {
  if (connBusy) return;
  setConnBusy(true);
  dom.connSummary.hidden = false;
  dom.connSummary.classList.remove('is-ok', 'is-fail');
  dom.connSummary.textContent = '正在只读检测模拟器、游戏进程与 ROOT…';
  try {
    const result = options.auto
      ? await apiLivePreflight()
      : await apiLivePreflight({ adbPath: dom.connAdb.value.trim(), device: dom.connDevice.value.trim() });
    renderConnResult(result, { auto: options.auto });
  } catch (error) {
    dom.connSteps.replaceChildren();
    dom.connSummary.hidden = false;
    dom.connSummary.classList.remove('is-ok');
    dom.connSummary.classList.add('is-fail');
    dom.connSummary.textContent = `检测失败：${errMsg(error)}`;
  } finally {
    setConnBusy(false);
  }
}

async function openConnectionDialog(): Promise<void> {
  if (dom.connectionDialog.open) return;
  dom.connSummary.hidden = true;
  dom.connSteps.replaceChildren();
  dom.connHint.textContent = '';
  try {
    const settings = await apiLiveSettings();
    const cfg = isRecord(settings.config) ? settings.config : {};
    dom.connAdb.value = str(cfg.adbPath);
    dom.connDevice.value = str(cfg.adbDevice) || 'emulator-5554';
  } catch { /* keep current values */ }
  if (typeof dom.connectionDialog.showModal === 'function') {
    dom.connectionDialog.showModal();
    window.setTimeout(() => { dom.connCheck.focus(); }, 30);
  }
  void runConnCheck({ auto: false });
}

async function saveConnectionSettings(): Promise<void> {
  if (connBusy) return;
  const adbPath = dom.connAdb.value.trim();
  const adbDevice = dom.connDevice.value.trim();
  if (!adbPath || !adbDevice) {
    showToast({ type: 'error', title: '请填写完整', message: 'ADB 路径和设备名都不能为空。' });
    return;
  }
  setConnBusy(true);
  try {
    await apiSaveLiveSettings(adbPath, adbDevice);
    showToast({ type: 'success', title: '连接设置已保存', message: '之后的「查询当前地图」会使用这套 ADB / 设备配置。' });
    setConnBusy(false);
    await runConnCheck({ auto: false });
  } catch (error) {
    setConnBusy(false);
    showToast({ type: 'error', title: '保存失败', message: errMsg(error) });
  }
}

/* ── 全部生物查询 / 筛选（2026-12-22） ─────────────────────────────── */
function creatureIndexNow(): CreatureIndexN | null {
  const lv = layerView;
  const cv = current;
  if (!lv || !cv || lv.mapId !== cv.map.id || lv.status !== 'ready' || !lv.model) return null;
  return lv.model.creatures;
}

function syncCreatureButton(): void {
  const idx = creatureIndexNow();
  const show = !!current && current.mode === 'clean' && !!idx && idx.creatures.length > 0;
  dom.creatureBtn.hidden = !show;
  if (show && idx) dom.creatureBtn.title = `查询当前地图上的所有生物（${idx.totalTypes} 类 / ${idx.totalPoints} 只）`;
}

const CREATURE_GROUP_LABEL: Record<'boss' | 'elite' | 'normal', string> = {
  boss: '首领',
  elite: '精英·变异',
  normal: '普通生物',
};

function renderCreatureFilters(idx: CreatureIndexN): void {
  const counts = { all: idx.creatures.length, boss: 0, elite: 0, normal: 0 };
  for (const c of idx.creatures) counts[c.group] += 1;
  const defs: Array<{ key: typeof creatureGroupFilter; label: string; n: number }> = [
    { key: 'all', label: '全部', n: counts.all },
    { key: 'boss', label: '首领', n: counts.boss },
    { key: 'elite', label: '精英·变异', n: counts.elite },
    { key: 'normal', label: '普通生物', n: counts.normal },
  ];
  dom.creatureFilters.replaceChildren(
    ...defs.map((def) =>
      h('button', {
        class: `creature-chip${creatureGroupFilter === def.key ? ' is-active' : ''}`,
        type: 'button',
        role: 'tab',
        'aria-selected': String(creatureGroupFilter === def.key),
        'data-group': def.key,
      }, `${def.label}`, h('small', { text: String(def.n) })),
    ),
  );
  dom.creatureFilters.querySelectorAll<HTMLButtonElement>('.creature-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const g = btn.dataset.group as typeof creatureGroupFilter;
      if (g !== 'all' && g !== 'boss' && g !== 'elite' && g !== 'normal') return;
      creatureGroupFilter = g;
      renderCreatureFilters(idx);
      renderCreatureList();
    });
  });
}

function renderCreatureList(): void {
  const idx = creatureIndexNow();
  if (!idx) return;
  const q = dom.creatureSearch.value.trim().toLowerCase();
  const matched = idx.creatures
    .map((c, index) => ({ c, index }))
    .filter(({ c }) => {
      if (creatureGroupFilter !== 'all' && c.group !== creatureGroupFilter) return false;
      if (!q) return true;
      return [c.name, c.prefab, c.note ?? '', CREATURE_GROUP_LABEL[c.group]].join(' ').toLowerCase().includes(q);
    });
  dom.creatureEmpty.hidden = matched.length > 0;
  dom.creatureList.replaceChildren(
    ...matched.map(({ c, index }) => {
      const active = selectedCreatureIndex === index && queryCreature?.prefab === c.prefab && queryCreature?.name === c.name;
      const badge = h('span', { class: 'creature-row__badge', 'aria-hidden': 'true', text: c.glyph });
      badge.style.setProperty('--fc', c.color);
      const row = h('button', {
        class: `creature-row${active ? ' is-active' : ''}`,
        type: 'button',
        'data-creature-index': String(index),
        title: `在地图上定位「${c.name}」（${CREATURE_GROUP_LABEL[c.group]} · ${c.count} 只）`,
      },
        badge,
        h('span', { class: 'creature-row__copy' },
          h('span', { class: 'creature-row__name' }, h('span', { text: c.name }), h('small', { text: c.prefab }), h('small', { text: `· ${CREATURE_GROUP_LABEL[c.group]}` })),
          c.note ? h('span', { class: 'creature-row__note', text: c.note, title: c.note }) : null,
        ),
        h('span', { class: 'creature-row__count', text: `×${c.count}` }),
        h('span', { class: 'creature-row__locate', 'aria-hidden': 'true' }, icon('locate')),
      );
      row.addEventListener('click', () => { selectCreature(index); });
      return row;
    }),
  );
  dom.creatureClear.hidden = !queryCreature;
}

function openCreatureDialog(): void {
  const idx = creatureIndexNow();
  if (!idx || dom.creatureDialog.open) return;
  const counts = { boss: 0, elite: 0, normal: 0 };
  for (const c of idx.creatures) counts[c.group] += 1;
  dom.creatureSummary.textContent = `当前地图共识别 ${idx.totalTypes} 类生物 / ${idx.totalPoints} 个点位（首领 ${counts.boss} 类、精英·变异 ${counts.elite} 类、普通生物 ${counts.normal} 类）；普通形态也在列表里，点任意一行即可定位。`;
  dom.creatureSearch.value = '';
  dom.creatureSearchClear.hidden = true;
  creatureGroupFilter = 'all';
  renderCreatureFilters(idx);
  renderCreatureList();
  if (typeof dom.creatureDialog.showModal === 'function') {
    dom.creatureDialog.showModal();
    window.setTimeout(() => { dom.creatureSearch.focus({ preventScroll: true }); }, 40);
  }
}

function selectCreature(index: number): void {
  const idx = creatureIndexNow();
  if (!idx) return;
  const type = idx.creatures[index];
  if (!type || type.points.length === 0) return;
  const cursorKey = `${index}:${type.prefab}:${type.name}`;
  const same = selectedCreatureIndex === index && queryCreature?.prefab === type.prefab && queryCreature?.name === type.name;
  const cursor = same ? ((creatureCursor.get(cursorKey) ?? 0) + 1) % type.points.length : 0;
  creatureCursor.set(cursorKey, cursor);
  selectedCreatureIndex = index;
  queryCreature = {
    prefab: type.prefab,
    name: type.name,
    color: type.color,
    glyph: type.glyph,
    points: type.points.map((p) => ({ px: p.px, py: p.py })),
  };
  try { dom.creatureDialog.close(); } catch { /* ignore */ }
  syncOverlays();
  const target = type.points[cursor]!;
  flyToPixel(target.px, target.py);
  const markerKey = `生物查询:${type.prefab}#${cursor}`;
  window.setTimeout(() => {
    if (!queryCreature || queryCreature.prefab !== type.prefab || queryCreature.name !== type.name) return;
    const entry = markerByKey.get(markerKey);
    if (!entry) return;
    if (pinnedKey === markerKey) showTooltipFor(entry, true);
    else {
      if (pinnedKey) clearPinnedAndHover();
      entry.btn.click();
    }
  }, 780);
}

function clearCreatureQuery(): void {
  if (!queryCreature) return;
  queryCreature = null;
  selectedCreatureIndex = null;
  creatureCursor.clear();
  syncOverlays();
  renderCreatureList();
}

function bindEvents(): void {
  /* 顶栏 / 抽屉 / 侧栏 / 导出菜单 */
  const narrowLayout = window.matchMedia('(max-width: 1080px)');
  narrowLayout.addEventListener('change', (event) => {
    if (!current) return;
    setInspectorOpen(!event.matches);
  });
  dom.mapSwitcher.addEventListener('click', () => {
    if (libraryOpen) closeLibraryDrawer({ restoreFocus: true });
    else openLibraryDrawer();
  });
  dom.libraryClose.addEventListener('click', () => { closeLibraryDrawer({ restoreFocus: true }); });
  dom.libraryBackdrop.addEventListener('click', () => { closeLibraryDrawer({ restoreFocus: true }); });
  dom.inspectorToggle.addEventListener('click', () => { setInspectorOpen(!inspectorOpen); });
  dom.inspectorClose.addEventListener('click', () => {
    setInspectorOpen(false);
    dom.inspectorToggle.focus({ preventScroll: true });
  });
  dom.exportMenu.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target.closest('.export__item') : null;
    if (target) dom.exportMenu.open = false;
  });
  /* 连接设置与体检 */
  dom.connectionBtn.addEventListener('click', () => { void openConnectionDialog(); });
  dom.connDetect.addEventListener('click', () => { void runConnCheck({ auto: true }); });
  dom.connCheck.addEventListener('click', () => { void runConnCheck({ auto: false }); });
  dom.connSave.addEventListener('click', () => { void saveConnectionSettings(); });
  dom.connClose.addEventListener('click', () => { dom.connectionDialog.close(); });
  dom.connectionDialog.addEventListener('click', (event) => {
    if (event.target === dom.connectionDialog) dom.connectionDialog.close();
  });
  /* 全部生物查询 */
  dom.creatureBtn.addEventListener('click', () => { openCreatureDialog(); });
  dom.creatureClose.addEventListener('click', () => { dom.creatureDialog.close(); });
  dom.creatureClose2.addEventListener('click', () => { dom.creatureDialog.close(); });
  dom.creatureDialog.addEventListener('click', (event) => {
    if (event.target === dom.creatureDialog) dom.creatureDialog.close();
  });
  dom.creatureSearch.addEventListener('input', () => {
    dom.creatureSearchClear.hidden = !dom.creatureSearch.value;
    renderCreatureList();
  });
  dom.creatureSearchClear.addEventListener('click', () => {
    dom.creatureSearch.value = '';
    dom.creatureSearchClear.hidden = true;
    renderCreatureList();
    dom.creatureSearch.focus({ preventScroll: true });
  });
  dom.creatureClear.addEventListener('click', () => { clearCreatureQuery(); });
  document.addEventListener('click', (event) => {
    if (dom.exportMenu.open && event.target instanceof Node && !dom.exportMenu.contains(event.target)) {
      dom.exportMenu.open = false;
    }
  });

  /* 导入 */
  dom.liveBtn.addEventListener('click', () => {
    if (liveCapturing || importing) return;
    void startLiveCapture();
  });
  dom.importBtn.addEventListener('click', () => {
    if (importing) return;
    dom.fileInput.value = '';
    dom.fileInput.click();
  });
  dom.fileInput.addEventListener('change', () => {
    const file = dom.fileInput.files?.[0] ?? null;
    if (file) void importFile(file);
  });

  /* 搜索与筛选 */
  dom.searchInput.addEventListener('input', onSearchInput);
  dom.searchInput.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && dom.searchInput.value) {
      event.preventDefault();
      event.stopPropagation();
      dom.searchInput.value = '';
      query = '';
      syncSearchChrome();
      renderLibrary();
    }
  });
  dom.searchClear.addEventListener('click', () => {
    dom.searchInput.value = '';
    query = '';
    syncSearchChrome();
    renderLibrary();
    dom.searchInput.focus();
  });
  dom.typePills.forEach((pill) => {
    pill.addEventListener('click', () => {
      const k = (pill.dataset.kind ?? 'all') as KindFilter;
      if (k !== 'all' && k !== 'sandbox' && k !== 'home' && k !== 'cave') return;
      kindFilter = k;
      renderLibrary();
    });
  });
  dom.mapList.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('.map-card[data-map-id]') : null;
    if (!target) return;
    closeLibraryDrawer({ restoreFocus: false });
    if (window.matchMedia('(max-width: 840px)').matches) {
      pendingMobileScroll = true;
      if (target.getAttribute('href') === location.hash) {
        pendingMobileScroll = false;
        dom.stageCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }
  });

  /* 刷新 */
  dom.refreshBtn.addEventListener('click', () => { void onRefreshClick(); });

  /* 模式切换 */
  dom.modeTabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      const modeCandidate = tab.dataset.mode === 'clean' ? 'clean' : 'annotated';
      setMode(modeCandidate);
    });
    tab.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const idx = dom.modeTabs.indexOf(tab);
      const len = dom.modeTabs.length;
      let nextIdx = idx;
      if (event.key === 'ArrowRight') nextIdx = (idx + 1) % len;
      else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + len) % len;
      else if (event.key === 'Home') nextIdx = 0;
      else if (event.key === 'End') nextIdx = len - 1;
      const nextTab = dom.modeTabs[nextIdx];
      if (!nextTab) return;
      nextTab.focus();
      setMode(nextTab.dataset.mode === 'clean' ? 'clean' : 'annotated');
    });
  });

  /* 下载 / 删除 */
  dom.dlLayer.addEventListener('click', () => { void downloadLayer(); });
  dom.deleteBtn.addEventListener('click', openDeleteDialog);
  dom.deleteCancel.addEventListener('click', () => { if (!deleting) dom.deleteDialog.close(); });
  dom.deleteConfirm.addEventListener('click', () => { void confirmDelete(); });
  dom.deleteDialog.addEventListener('click', (event) => {
    if (event.target === dom.deleteDialog && !deleting) dom.deleteDialog.close();
  });
  dom.deleteDialog.addEventListener('cancel', (event) => {
    if (deleting) event.preventDefault();
  });
  dom.deleteDialog.addEventListener('close', () => {
    setDeleteBusy(false);
    dom.deleteError.hidden = true;
    dom.deleteError.textContent = '';
  });

  /* 舞台控件 */
  dom.zoomIn.addEventListener('click', () => { zoomBy(1.35); });
  dom.zoomOut.addEventListener('click', () => { zoomBy(1 / 1.35); });
  dom.zoomReset.addEventListener('click', () => { resetZoom(); });
  dom.fullscreenBtn.addEventListener('click', toggleFullscreen);
  dom.stageErrorRetry.addEventListener('click', () => { retryStage(); });
  dom.stageErrorBack.addEventListener('click', () => {
    openLibraryDrawer();
  });

  /* 舞台键盘：+ / - / 0 */
  dom.stageCard.addEventListener('keydown', (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target && target.closest('input, textarea, select, dialog, [contenteditable="true"]')) return;
    if (event.key === '+' || event.key === '=') { event.preventDefault(); zoomBy(1.35); }
    else if (event.key === '-' || event.key === '_') { event.preventDefault(); zoomBy(1 / 1.35); }
    else if (event.key === '0') { event.preventDefault(); resetZoom(); }
  });

  /* 取消固定 */
  let downPos: { x: number; y: number } | null = null;
  dom.viewerWrap.addEventListener('pointerdown', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (target && target.closest('.entity-marker, .viewer-tools, .map-tooltip, button, a')) { downPos = null; return; }
    downPos = { x: event.clientX, y: event.clientY };
  }, true);
  dom.viewerWrap.addEventListener('pointerup', (event) => {
    if (!downPos) return;
    const moved = Math.hypot(event.clientX - downPos.x, event.clientY - downPos.y);
    downPos = null;
    // 鼠标轻点或触屏轻触地图空白处均取消固定；拖拽 / 双指缩放（位移 > 6px）不触发。
    if (moved < 6) unpinFromBackground();
  });
  dom.viewerWrap.addEventListener('pointercancel', () => { downPos = null; });

  /* 概览 → 动态图层 */
  dom.ovToLayers.addEventListener('click', () => { setMode('clean'); });

  /* 动态图层快捷筛选 */
  dom.btnSelectAll.addEventListener('click', selectAllLayers);
  dom.btnSelectNone.addEventListener('click', selectNoLayers);
  dom.btnSelectAlways.addEventListener('click', selectAlwaysOnly);
  dom.layerErrorRetry.addEventListener('click', () => {
    if (!current) return;
    void loadLayer(current.map.id);
  });

  /* 全屏 */
  if (!fullscreenBound) {
    fullscreenBound = true;
    document.addEventListener('fullscreenchange', syncFullscreenUi);
  }

  /* 拖放导入 */
  let dragDepth = 0;
  const hasFiles = (event: DragEvent): boolean => {
    const types = event.dataTransfer?.types;
    if (!types) return false;
    return Array.from(types).includes('Files');
  };
  const showVeil = (show: boolean): void => {
    dom.dropVeil.classList.toggle('is-active', show);
    dom.dropVeil.setAttribute('aria-hidden', String(!show));
  };
  window.addEventListener('dragenter', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth += 1;
    showVeil(true);
  });
  window.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    showVeil(true);
  });
  window.addEventListener('dragleave', (event) => {
    if (!hasFiles(event)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) showVeil(false);
  });
  window.addEventListener('drop', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth = 0;
    showVeil(false);
    if (importing) {
      showToast({ type: 'info', title: '正在导入中', message: '请等待当前世界快照渲染完成后再拖入新的文件。' });
      return;
    }
    const files = event.dataTransfer?.files;
    if (!files || files.length === 0) return;
    if (files.length > 1) {
      showToast({ type: 'error', title: '一次只能导入一份快照', message: '请只拖入一个 world_bundle.json 文件。' });
      return;
    }
    const file = files[0];
    if (file) void importFile(file);
  });

  /* 全局键盘 */
  window.addEventListener('keydown', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const editable = !!target && (target.closest('input, textarea, select, [contenteditable="true"]') !== null);
    if (event.key === 'Escape') {
      if (dom.deleteDialog.open) return;
      if (dom.exportMenu.open) { dom.exportMenu.open = false; return; }
      if (libraryOpen) { event.preventDefault(); closeLibraryDrawer({ restoreFocus: true }); return; }
      if (inspectorOpen && window.matchMedia('(max-width: 1080px)').matches) {
        event.preventDefault();
        setInspectorOpen(false);
        dom.inspectorToggle.focus({ preventScroll: true });
        return;
      }
      if (pinnedKey) { event.preventDefault(); unpinFromBackground(); }
      return;
    }
    if ((event.key === '/' || (event.key.toLowerCase() === 'k' && (event.ctrlKey || event.metaKey))) && !editable && !dom.deleteDialog.open) {
      event.preventDefault();
      openLibraryDrawer({ focusSearch: true });
    }
  });

  /* hash 路由 */
  window.addEventListener('hashchange', () => { void handleRoute(); });
  window.addEventListener('popstate', () => { void handleRoute(); });
}

/* ────────────────────────────── 18. 启动与调试挂点 ────────────────────── */

// 只读调试句柄，便于自动化验收（不参与任何业务逻辑，也不暴露额外数据）。
(window as unknown as Record<string, unknown>).__JH_ATLAS__ = {
  version: '1.0',
  getViewer: () => osd,
  getCurrent: () => current,
  getLayer: () => layerView,
  getMaps: () => allMaps.slice(),
  getState: () => ({
    hash: location.hash,
    mode: activeMode,
    activeMapId,
    route: activeRoute,
    libraryStatus,
    query,
    kindFilter,
    pinnedKey,
    hoveredKey,
    markerCount: markers.length,
    tooltipOpen: !dom.tooltip.hidden,
    layerStatus: layerView?.status ?? null,
    layerShown: layerView && layerView.model ? countVisible(layerView) : null,
    liveCapturing,
    liveJobId,
  }),
};

void init();
