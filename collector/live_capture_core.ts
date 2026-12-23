/**
 * 实机内存提取的纯函数部分（可单元测试，不接触 ADB / 游戏进程）。
 *
 * 2026-12-20 在一次真实沙盒世界里验证过的离线路径：
 *   /proc/<pid>/maps 选择匿名可写内存 → root 只读导出 → 搜索 zlib 流 / 原始 JSON
 *   → 解出 dWorlddata JSON 与 VRSN tiles → 按世界已有目录组装 jh-world-v1。
 *
 * 真实的 dWorlddata 是 { prefab: 实体[] } 的 JSON；tiles 是 zlib 压缩的
 * "VRSN" + uint16LE width + uint16LE height + 每格 2 字节（低字节为地块 ID）。
 */
import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import { isKnownTile, isWaterTile } from "../src/tiles.ts";

export interface MemoryRegion {
  start: number;
  end: number;
  size: number;
  perms: string;
  path: string;
}

/** 上一次采集记录的内存定位信息（capture.json 的 origins.*）。 */
export interface LiveOriginHint {
  regionStart: number;
  regionName: string;
  /** 相对区域起点的字节偏移。 */
  offset: number;
  encoding: "zlib" | "raw";
}

/**
 * 解析形如 `r_760d48c03000.bin@0x3e1b020 zlib` 的 origin 字符串。
 * 区域起点可从 `r_<hex>.bin` 还原；偏移与编码来自同一次全量扫描的候选结果。
 */
export function parseLiveOrigin(origin: string): LiveOriginHint | null {
  const match = /^r_([0-9a-f]+)\.bin@0x([0-9a-f]+)(?: (zlib|raw))?$/i.exec(origin.trim());
  if (!match) return null;
  const regionStart = Number.parseInt(match[1]!, 16);
  const offset = Number.parseInt(match[2]!, 16);
  if (!Number.isSafeInteger(regionStart) || !Number.isSafeInteger(offset) || regionStart < 0 || offset < 0) return null;
  return {
    regionStart,
    regionName: `r_${match[1]!.toLowerCase()}.bin`,
    offset,
    encoding: match[3]?.toLowerCase() === "zlib" ? "zlib" : "raw",
  };
}

export interface HintWindow {
  /** 按页对齐后的读取起点（绝对虚拟地址）。 */
  pageStart: number;
  /** dd 读取的 4 KiB 页数。 */
  pageCount: number;
  /** 命中点在读回窗口内的字节偏移。 */
  localOffset: number;
  /** 读回的原始字节数。 */
  readBytes: number;
}

/**
 * 热地址小窗口读取计划：从命中点所在页开始，至多覆盖命中点之后的 maxStreamBytes 字节
 * （zlib 流 / 原始 JSON 都在该范围内），并夹在所在内存区域的边界内。
 */
export function planHintWindow(
  regionStart: number,
  regionEnd: number,
  offset: number,
  maxStreamBytes = 4 * 1024 * 1024,
): HintWindow | null {
  if (![regionStart, regionEnd, offset].every(Number.isSafeInteger)) return null;
  if (regionStart < 0 || regionEnd <= regionStart || offset < 0) return null;
  const absolute = regionStart + offset;
  if (!Number.isSafeInteger(absolute) || absolute < regionStart || absolute >= regionEnd) return null;
  const pageStart = Math.floor(absolute / 4096) * 4096;
  const wantedEnd = Math.min(regionEnd, absolute + Math.max(1, maxStreamBytes));
  const rawEnd = Math.min(regionEnd, Math.ceil(wantedEnd / 4096) * 4096);
  const pageCount = Math.ceil((rawEnd - pageStart) / 4096);
  if (pageCount <= 0 || pageCount > 1025) return null; // 4 MiB 上限（另加页内偏移）
  return {
    pageStart,
    pageCount,
    localOffset: absolute - pageStart,
    readBytes: Math.min(regionEnd, pageStart + pageCount * 4096) - pageStart,
  };
}

const MAP_LINE =
  /^([0-9a-f]+)-([0-9a-f]+)\s+(\S+)\s+\S+\s+\S+\s+\S+\s*(.*)$/;

/** 解析 Linux /proc/<pid>/maps 的文本。 */
export function parseProcMaps(text: string): MemoryRegion[] {
  const regions: MemoryRegion[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = MAP_LINE.exec(line.trim());
    if (!match) continue;
    const start = Number.parseInt(match[1]!, 16);
    const end = Number.parseInt(match[2]!, 16);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    regions.push({
      start,
      end,
      size: end - start,
      perms: match[3]!,
      path: (match[4] ?? "").trim(),
    });
  }
  return regions;
}

const GUEST_MIN = 0x400000000000;
const GUEST_MAX = 0x500000000000;

function isAnonymousMapping(region: MemoryRegion): boolean {
  return region.path === "" || region.path.startsWith("[anon:") || region.path === "[heap]";
}

/**
 * 选择需要导出的匿名可写区域。真实世界数据位于较大的匿名堆区：
 * host 区域 ≥ 4 MB、访客（Houdini）区域 ≥ 1 MB；文件映射、代码段与设备缓冲
 * 不导出（不读取、不触碰）。实测一个正在游玩的实例约 56 个区域 / 2.0 GB。
 */
export function selectDumpRegions(regions: MemoryRegion[]): MemoryRegion[] {
  const seen = new Set<number>();
  const selected: MemoryRegion[] = [];
  for (const region of regions) {
    if (region.perms.length < 3) continue;
    if (region.perms[0] !== "r" || region.perms[1] !== "w") continue;
    if (region.perms[2] === "x") continue;
    if (!isAnonymousMapping(region)) continue;
    const guest = region.start >= GUEST_MIN && region.start < GUEST_MAX;
    const minSize = guest ? 1024 * 1024 : 4 * 1024 * 1024;
    if (region.size < minSize) continue;
    if (seen.has(region.start)) continue;
    seen.add(region.start);
    selected.push(region);
  }
  return selected.sort((a, b) => a.start - b.start);
}

export interface ParsedWorldData {
  /** 顶层 prefab → 实体数组（保留原始对象引用，不修改）。 */
  prefabs: Record<string, unknown[]>;
  prefabCount: number;
  entityCount: number;
  width: number | null;
  height: number | null;
  season: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 校验一份解码后的 dWorlddata 是否像「prefab → 实体数组」的世界快照。 */
export function summarizeWorldData(value: unknown): ParsedWorldData | null {
  if (!isRecord(value)) return null;
  const prefabs: Record<string, unknown[]> = {};
  let prefabCount = 0;
  let entityCount = 0;
  for (const [prefab, list] of Object.entries(value)) {
    if (!Array.isArray(list)) continue;
    prefabs[prefab] = list;
    prefabCount += 1;
    entityCount += list.length;
  }
  if (prefabCount < 3 || entityCount < 3) return null;
  // 至少抽查几个实体具有坐标，排除恰好形状相似的无关 JSON。
  let withCoords = 0;
  for (const list of Object.values(prefabs)) {
    for (const entity of list.slice(0, 10)) {
      if (isRecord(entity) && typeof entity.x === "number" && typeof entity.z === "number") withCoords += 1;
    }
    if (withCoords >= 3) break;
  }
  if (withCoords < 3) return null;

  let width: number | null = null;
  let height: number | null = null;
  let season: string | null = null;
  const world = prefabs.world?.[0];
  if (isRecord(world) && isRecord(world.data)) {
    const data = world.data;
    const map = isRecord(data.map) ? data.map : null;
    const creep = isRecord(data.groundcreep) ? data.groundcreep : null;
    const w = map?.m_width ?? creep?.m_width;
    const h = map?.m_height ?? creep?.m_height;
    if (typeof w === "number" && typeof h === "number" && w > 0 && h > 0) {
      width = w;
      height = h;
    }
    const worldstate = isRecord(data.worldstate) ? data.worldstate : null;
    if (typeof worldstate?.season === "string") season = worldstate.season;
  }
  return { prefabs, prefabCount, entityCount, width, height, season };
}

export interface WorldCandidate {
  data: ParsedWorldData;
  origin: string;
  hash: string;
}

export interface TileCandidate {
  width: number;
  height: number;
  raw: Buffer;
  origin: string;
  trailingBytes: number;
  hash: string;
}

/**
 * 地形网格合理性检查：真实地块是少量 tile id 的重复组合（实测整张图约 700–1100 种取值），
 * 而内存里偶尔会出现“恰好以 VRSN + width + height 开头”的假缓冲区（实测 308×308 那张有
 * 10,946 种取值，渲染成彩色噪点）。不加判断地采用会覆盖掉正确图幅，因此先过滤：
 * 格子完整、宽高合理、不同 16 位取值数量不能离谱地多。
 */
export function isPlausibleTileGrid(candidate: Pick<TileCandidate, "width" | "height" | "raw">): boolean {
  const { width, height, raw } = candidate;
  if (!Number.isInteger(width) || !Number.isInteger(height)) return false;
  if (width < 16 || height < 16 || width > 2048 || height > 2048) return false;
  const cells = width * height;
  if (raw.length < 8 + cells * 2) return false;
  const distinct = new Set<number>();
  for (let i = 0; i < cells; i += 1) {
    distinct.add(raw.readUInt16LE(8 + i * 2));
    if (distinct.size > 4096) return false;
  }
  return distinct.size >= 2;
}

/** 必然位于陆地的锚点 prefab（出生门/猪王/洞穴入口/BOSS 刷新点等）。 */
const LAND_ANCHOR_PREFABS = new Set([
  "initial_portal", "multiplayer_portal", "pigking", "moonbase", "moon_altar_rock_idol",
  "cave_entrance", "wormhole", "resurrectionstone", "dragonfly_spawner", "antlion_spawner",
  "beequeenhive_sandbox", "walrus_lord", "giantflower_sandbox", "frogprince_statue",
  "tentacle_sp_sandbox", "marbletree", "livingtree",
]);
/** 必然位于水域的锚点 prefab（盐矿、水中木、猫尾草、海带等）。 */
const WATER_ANCHOR_PREFABS = new Set([
  "saltstack", "watertree_root", "watertree_pillar", "cattail_plant", "bullkelp_plant",
  "waterplant", "waterplant_spawner_rough",
]);

export interface TileWorldAlignment {
  /** 锚点落在正确地形（陆地锚点在陆地、水域锚点在水域）的比例，0–1。 */
  score: number;
  anchorsOk: number;
  anchorsTotal: number;
  outOfBounds: number;
  totalEntities: number;
  /** 世界实体坐标的最大绝对值，用于判断地形宽度是否至少容纳得下。 */
  maxAbsCoord: number;
}

/**
 * 判断一份世界实体 JSON 与一张地形图是否来自同一张地图：
 * 把必定在陆地的地标/刷新点、必定在水域的海上资源按该地形的 4 单位/格 网格取样，
 * 对齐正确的配对实测可到 ~99.8%，来自旧地图/错误时刻的地形会显著更低。
 * 世界元数据缺 m_width/m_height 的新地图（困难地表）就靠这个验证配对。
 */
export function tileWorldAlignment(
  world: ParsedWorldData,
  tile: Pick<TileCandidate, "width" | "height" | "raw">,
): TileWorldAlignment {
  const width = tile.width;
  const height = tile.height;
  const halfW = width * 2;
  const halfH = height * 2;
  let anchorsOk = 0;
  let anchorsTotal = 0;
  let outOfBounds = 0;
  let totalEntities = 0;
  let maxAbsCoord = 0;
  for (const [prefab, list] of Object.entries(world.prefabs)) {
    if (!Array.isArray(list)) continue;
    const anchorKind = LAND_ANCHOR_PREFABS.has(prefab) ? "land" : WATER_ANCHOR_PREFABS.has(prefab) ? "water" : null;
    for (const entity of list) {
      if (typeof entity !== "object" || entity === null) continue;
      const record = entity as Record<string, unknown>;
      if (record.exist === false) continue;
      const x = record.x;
      const z = record.z;
      if (typeof x !== "number" || typeof z !== "number" || !Number.isFinite(x) || !Number.isFinite(z)) continue;
      totalEntities += 1;
      const ax = Math.abs(x);
      const az = Math.abs(z);
      if (ax > maxAbsCoord) maxAbsCoord = ax;
      if (az > maxAbsCoord) maxAbsCoord = az;
      const outside = ax > halfW + 1e-6 || az > halfH + 1e-6;
      if (outside) outOfBounds += 1;
      if (!anchorKind) continue;
      anchorsTotal += 1;
      if (outside) continue;
      const col = Math.min(width - 1, Math.max(0, Math.floor((x + halfW) / 4)));
      const row = Math.min(height - 1, Math.max(0, Math.floor((z + halfH) / 4)));
      const id = tile.raw[8 + (row * width + col) * 2]!;
      if (!isKnownTile(id)) continue;
      const water = isWaterTile(id);
      if ((anchorKind === "water") === water) anchorsOk += 1;
    }
  }
  return {
    score: anchorsTotal > 0 ? anchorsOk / anchorsTotal : 0,
    anchorsOk,
    anchorsTotal,
    outOfBounds,
    totalEntities,
    maxAbsCoord,
  };
}

function hashBuffer(buffer: Buffer): string {
  return createHash("sha1").update(buffer).digest("hex").slice(0, 16);
}

/**
 * 括号配对截取从 start 开始的 JSON 对象。按字节扫描，UTF-8 中的中文/转义
 * 不会干扰引号状态；遇到损坏或不平衡内容返回 null。
 */
export function extractBalancedJson(
  buffer: Buffer,
  start: number,
  maxBytes = 32 * 1024 * 1024,
): { text: string; end: number } | null {
  if (buffer[start] !== 0x7b) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  const limit = Math.min(buffer.length, start + maxBytes);
  for (let i = start; i < limit; i += 1) {
    const c = buffer[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (c === 0x5c) escaped = true;
      else if (c === 0x22) inString = false;
      continue;
    }
    if (c === 0x22) {
      inString = true;
    } else if (c === 0x7b || c === 0x5b) {
      depth += 1;
    } else if (c === 0x7d || c === 0x5d) {
      depth -= 1;
      if (depth === 0) return { text: buffer.subarray(start, i + 1).toString("utf8"), end: i + 1 };
      if (depth < 0) return null;
    }
  }
  return null;
}

function parseJsonAsWorld(text: string): ParsedWorldData | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  return summarizeWorldData(parsed);
}

const WORLD_PREFIXES = ['{"":[{"type":"', '{"":[{"'];

/** 在未压缩缓冲里查找 dWorlddata JSON。 */
export function findRawWorldCandidates(buffer: Buffer, origin: string, limit = 12): WorldCandidate[] {
  const found: WorldCandidate[] = [];
  const seen = new Set<number>();
  const tryAt = (pos: number): void => {
    if (seen.has(pos) || found.length >= limit) return;
    seen.add(pos);
    const extracted = extractBalancedJson(buffer, pos);
    if (!extracted) return;
    const data = parseJsonAsWorld(extracted.text);
    if (data) found.push({ data, origin: `${origin}@0x${pos.toString(16)}`, hash: hashBuffer(Buffer.from(extracted.text)) });
  };
  for (const prefixText of WORLD_PREFIXES) {
    const prefix = Buffer.from(prefixText, "latin1");
    let pos = 0;
    while (found.length < limit && (pos = buffer.indexOf(prefix, pos)) !== -1) {
      tryAt(pos);
      pos += prefix.length;
    }
    if (found.length > 0) break;
  }
  // 当前洞穴/地表的世界 JSON 可能是未压缩的 prefab→实体数组，且首个 prefab 不一定是
  // 旧前缀里的 ""。按「顶层对象首键的数组直接以 [{" 开头」回退定位，不依赖具体 prefab 名。
  // 注意：实体对象的字段顺序不稳定（2026-12-22 困难地图首个实体是 {"id":106,"x":...,
  // 也有 {"z":61.6,"x":... 开头），不能只匹配 [{"x":；这里接受常见的实体首字段。
  // extractBalancedJson + summarizeWorldData 兜底，嵌套/无关 JSON 会被校验拒绝。
  if (found.length === 0) {
    const marker = Buffer.from('":[{"', "latin1");
    const entityStartFields = new Set(["x", "z", "id", "type", "data", "build", "exist", "prefab"]);
    let pos = 0;
    while (found.length < limit && (pos = buffer.indexOf(marker, pos)) !== -1) {
      const fieldStart = pos + marker.length;
      let fieldEnd = fieldStart;
      while (fieldEnd < buffer.length && fieldEnd - fieldStart <= 32 && buffer[fieldEnd] !== 0x22) fieldEnd += 1;
      const firstField = buffer.subarray(fieldStart, fieldEnd).toString("latin1");
      if (!entityStartFields.has(firstField)) { pos += marker.length; continue; }
      // marker 的 ':' 前是 key 的结束引号；key 前必须是顶层对象的 '{'，排除嵌套数组/中间 prefab。
      let k = pos - 1;
      while (k >= 0 && pos - k <= 64) {
        const c = buffer[k]!;
        const isKeyChar = (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x5f;
        if (!isKeyChar) break;
        k -= 1;
      }
      if (k >= 1 && buffer[k] === 0x22 && buffer[k - 1] === 0x7b) tryAt(k - 1);
      pos += marker.length;
    }
  }
  return found;
}

function makeTileCandidate(buffer: Buffer, origin: string): TileCandidate | null {
  if (buffer.length < 8 || buffer.subarray(0, 4).toString("latin1") !== "VRSN") return null;
  const width = buffer.readUInt16LE(4);
  const height = buffer.readUInt16LE(6);
  if (width < 16 || height < 16 || width > 2048 || height > 2048) return null;
  const gridBytes = width * height * 2;
  const needed = 8 + gridBytes;
  if (buffer.length < needed) return null;
  const trailing = buffer.length - needed;
  // 原始内存里的 VRSN 通常紧跟着别的数据（很大 trailing）；只截取 VRSN 头 + 网格本身。
  // 旧的 zlib 独立流 trailing 很小，保留原有行为（hash 覆盖整个 buffer）。
  const raw = trailing > 2 * 1024 * 1024 ? Buffer.from(buffer.subarray(0, needed)) : Buffer.from(buffer);
  return { width, height, raw, origin, trailingBytes: raw.length - needed, hash: hashBuffer(raw) };
}

const ZLIB_HEADERS = [Buffer.from([0x78, 0x01]), Buffer.from([0x78, 0x5e]), Buffer.from([0x78, 0x9c]), Buffer.from([0x78, 0xda])];
const MAX_INFLATE_INPUT = 4 * 1024 * 1024;
const MAX_INFLATE_OUTPUT = 24 * 1024 * 1024;

/**
 * 扫描一份内存缓冲：同时识别未压缩数据、zlib 压缩的 dWorlddata 与 VRSN tiles。
 * 这是 2026-12-20 实机提取路径的脱机核心，不依赖游戏版本中的固定地址。
 */
export function scanMemoryBuffer(buffer: Buffer, origin: string): { worlds: WorldCandidate[]; tiles: TileCandidate[] } {
  const worlds: WorldCandidate[] = [];
  const tiles: TileCandidate[] = [];
  const seenWorld = new Set<string>();
  const seenTile = new Set<string>();
  const addWorld = (candidate: WorldCandidate): void => {
    if (seenWorld.has(candidate.hash)) return;
    seenWorld.add(candidate.hash);
    worlds.push(candidate);
  };
  const addTile = (candidate: TileCandidate | null): void => {
    if (!candidate || seenTile.has(candidate.hash)) return;
    seenTile.add(candidate.hash);
    tiles.push(candidate);
  };

  for (const candidate of findRawWorldCandidates(buffer, origin)) addWorld(candidate);

  // 未压缩的 VRSN 在旧版本/其他内存布局中可能直接存在，顺手支持。
  if (buffer.length >= 8) {
    const magic = Buffer.from("VRSN", "latin1");
    let pos = 0;
    while ((pos = buffer.indexOf(magic, pos)) !== -1) {
      addTile(makeTileCandidate(buffer.subarray(pos), `${origin}@0x${pos.toString(16)} raw`));
      pos += 4;
    }
  }

  // 枚举 zlib 流并解压；随机字节大多数会立即失败，真实数据流会解出 VRSN 或世界 JSON。
  for (const header of ZLIB_HEADERS) {
    let pos = 0;
    while ((pos = buffer.indexOf(header, pos)) !== -1) {
      const inputEnd = Math.min(buffer.length, pos + MAX_INFLATE_INPUT);
      if (inputEnd - pos >= 8) {
        let inflated: Buffer | null = null;
        try {
          inflated = inflateSync(buffer.subarray(pos, inputEnd), { maxOutputLength: MAX_INFLATE_OUTPUT });
        } catch {
          inflated = null;
        }
        if (inflated && inflated.length >= 8) {
          if (inflated[0] === 0x7b) {
            const text = extractBalancedJson(inflated, 0)?.text;
            const candidate = text ? parseJsonAsWorld(text) : null;
            if (candidate && text) {
              const at = `${origin}@0x${pos.toString(16)} zlib`;
              addWorld({ data: candidate, origin: at, hash: hashBuffer(Buffer.from(text)) });
            }
          }
          if (inflated.subarray(0, 4).toString("latin1") === "VRSN") {
            addTile(makeTileCandidate(inflated, `${origin}@0x${pos.toString(16)} zlib`));
          }
        }
      }
      pos += 1;
    }
  }
  return { worlds, tiles };
}

/** 取实体数最多的世界 JSON（完整快照优先；同分取 prefab 更多者）。 */
export function chooseBestWorld(candidates: WorldCandidate[]): WorldCandidate | null {
  let best: WorldCandidate | null = null;
  for (const candidate of candidates) {
    if (
      !best ||
      candidate.data.entityCount > best.data.entityCount ||
      (candidate.data.entityCount === best.data.entityCount && candidate.data.prefabCount > best.data.prefabCount)
    ) {
      best = candidate;
    }
  }
  return best;
}

/** tiles 的宽高应与世界元数据 m_width/m_height 一致；优先匹配，其次最大面积。 */
export function chooseBestTiles(tiles: TileCandidate[], world: ParsedWorldData | null): TileCandidate | null {
  if (tiles.length === 0) return null;
  const matching =
    world && world.width && world.height
      ? tiles.filter((tile) => tile.width === world.width && tile.height === world.height)
      : [];
  const pool = matching.length > 0 ? matching : tiles;
  return pool.slice().sort((a, b) => b.width * b.height - a.width * a.height || b.raw.length - a.raw.length)[0] ?? null;
}

const GROUP_NAMES = ["资源点", "生物/怪物", "大理石线索", "世界 BOSS", "固定标记", "其他"] as const;
type LiveGroup = (typeof GROUP_NAMES)[number];
export type LiveCatalogTuple = [string, string, string];

/** 与 2026-12-20 实机导入一致的默认别名：真实出生门 prefab → 网站的 initial_portal。 */
export const DEFAULT_PREFAB_ALIASES: Record<string, string> = {
  multiplayer_portal: "initial_portal",
};

/**
 * 额外真实世界 BOSS 的自动补充规则（基础目录里没有时）。
 * 只匹配明确的 BOSS 实体名；不把 moose_nesting_ground、*_spawner 等巢/刷新点误判成 BOSS。
 * 当前 2026-12-20 世界的 BOSS 已在基础目录中，因此不会触发额外添加。
 */
const AUTO_RULES: Array<{ test: RegExp; group: LiveGroup; color: string; names?: Record<string, string> }> = [
  {
    test: /^(deerclops|bearger|klaus|toadstool|malbatross|moose|moosegoose|beequeen|dragonfly|lordfruitfly|crabking|walrus_lord|fruitdragon|antlion|mutated[a-z0-9_]*)$/i,
    group: "世界 BOSS",
    color: "#c65f46",
    names: {
      deerclops: "独眼巨鹿",
      bearger: "熊獾",
      klaus: "克劳斯",
      toadstool: "毒菌蟾蜍",
      malbatross: "邪天翁",
      moose: "麋鹿鹅",
      moosegoose: "麋鹿鹅",
      beequeen: "蜂后",
      dragonfly: "龙蝇",
      lordfruitfly: "果蝇王",
      crabking: "帝王蟹",
      walrus_lord: "霸主达格达",
      fruitdragon: "沙拉蝾螈",
      antlion: "蚁狮",
    },
  },
];

function prettifyPrefab(prefab: string): string {
  return prefab
    .split(/[_-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ")
    .slice(0, 24) || prefab;
}

/** 统计每个（经别名映射后的）prefab 的可展示实体数。 */
export function countWorldEntities(
  world: ParsedWorldData,
  aliases: Record<string, string> = DEFAULT_PREFAB_ALIASES,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const [prefab, list] of Object.entries(world.prefabs)) {
    const target = aliases[prefab] ?? prefab;
    for (const entity of list) {
      if (!isRecord(entity)) continue;
      if (entity.exist === false || entity.exist === 0) continue;
      if (typeof entity.x !== "number" || typeof entity.z !== "number") continue;
      if (!Number.isFinite(entity.x) || !Number.isFinite(entity.z)) continue;
      counts.set(target, (counts.get(target) ?? 0) + 1);
    }
  }
  return counts;
}

export interface LiveCatalogResult {
  catalog: Record<string, LiveCatalogTuple>;
  presentBasePrefabs: string[];
  autoAddedPrefabs: string[];
  selectedPrefabCount: number;
  selectedEntityCount: number;
}

/**
 * 以静态「实机基础目录」为底，按当前世界实际存在的 prefab 剪枝，再自动补充
 * 基础目录未覆盖的常见 BOSS / 固定地标 / 大理石 prefab。环境装饰不自动加入。
 */
export function buildLiveCatalog(
  baseCatalog: Record<string, LiveCatalogTuple>,
  world: ParsedWorldData,
  aliases: Record<string, string> = DEFAULT_PREFAB_ALIASES,
  options: { autoExtras?: boolean; maxAutoExtras?: number } = {},
): LiveCatalogResult {
  const counts = countWorldEntities(world, aliases);
  const catalog: Record<string, LiveCatalogTuple> = {};
  const presentBase: string[] = [];
  for (const [prefab, tuple] of Object.entries(baseCatalog)) {
    if ((counts.get(prefab) ?? 0) <= 0) continue;
    catalog[prefab] = [tuple[0], tuple[1], tuple[2].toLowerCase()];
    presentBase.push(prefab);
  }
  const autoAdded: string[] = [];
  const maxExtras = options.maxAutoExtras ?? 24;
  if (options.autoExtras !== false) {
    const missing = [...counts.entries()]
      .filter(([prefab, count]) => count > 0 && !(prefab in catalog))
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    for (const [prefab] of missing) {
      if (autoAdded.length >= maxExtras) break;
      const rule = AUTO_RULES.find((item) => item.test.test(prefab));
      if (!rule) continue;
      const name = (rule.names?.[prefab.toLowerCase()] ?? prettifyPrefab(prefab)).slice(0, 24);
      catalog[prefab] = [name, rule.group, rule.color];
      autoAdded.push(prefab);
    }
  }
  let selectedEntityCount = 0;
  for (const prefab of Object.keys(catalog)) selectedEntityCount += counts.get(prefab) ?? 0;
  return {
    catalog,
    presentBasePrefabs: presentBase,
    autoAddedPrefabs: autoAdded,
    selectedPrefabCount: Object.keys(catalog).length,
    selectedEntityCount,
  };
}

/** 根据 world.data.worldstate.season 生成稳定的网页世界名。 */
export function deriveLiveWorldName(world: ParsedWorldData | null): { worldName: string; season: string | null } {
  const season = world?.season ?? null;
  const word: Record<string, string> = { winter: "冬日", spring: "春日", summer: "夏日", autumn: "秋日" };
  return { worldName: `${word[season ?? ""] ?? "实机"}沙盒 · 实机采集`, season };
}
