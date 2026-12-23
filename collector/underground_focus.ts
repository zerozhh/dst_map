/**
 * collector/underground_focus.ts — 地下洞穴「地下重点」初版提取。
 *
 * 当前标六类（均为点位，不画区域椭圆）：
 *   1. 蟾蜍：3 个蟾蜍菇 toadstool_cap 点中只有 1 个是真的 BOSS 点（data.state=2 GROWING，已长出可砍的
 *      紫色大蘑菇）；另外 2 个是空点（state 0/缺省 EMPTY）。真点用「蟾蜍」大徽标，空点用灰色「空」徽标。
 *   2. 档案馆：远古档案馆入口 archive_portal（整个 archive_* 群系是一个大聚落）
 *   3. 华丽基座：档案馆开关 archive_switch 的 3 个相邻基座合并为一个地点（其下 archive_switch_base）
 *   3b. BOSS：拉莫克斯 lamassu_spawner、远古犀牛 minotaur_spawner（都在右下迷宫遗迹区）
 *   3c. 去拉莫克斯的虫洞：wormhole 成对（teleporter.target）；取“跳进去会从拉莫克斯旁的虫洞出来”的入口端。
 *   4. 蓝/绿/红蘑菇林：每种颜色按 70 世界单位聚类后，**只取最大的一片**（用户确认每张地下图每种颜色
 *      有且仅有一片蘑菇林，其余小簇/散生不算）；右侧混生林里蓝/绿同时出现，标签分左右。
 *
 * 坐标与 live_focus 一致：最终图像像素坐标（tile_size=4, pixel_per_tile=5 → ×1.25）。
 */
import type { FocusCategory, FocusOverlay, FocusPoint } from "../src/types.ts";

interface RawEntity {
  x: number;
  z: number;
  /** toadstool_cap.data.state：0/缺省 = EMPTY 空点，1 = INGROUND，2 = GROWING（当前长出可砍的菇）。 */
  state?: number;
  id?: number;
  /** wormhole.data.teleporter.target = 另一端实体的 id。 */
  target?: number;
}

export interface UndergroundFocusInput {
  rawWorld: Record<string, unknown>;
  tileWidth: number;
  tileHeight: number;
  tileSize?: number;
  pixelPerTile?: number;
}

const TOADSTOOL_COLOR = "#b07bc9";
const TOADSTOOL_EMPTY_COLOR = "#8a8498";
const LAMASSU_COLOR = "#c25a7a";
const MINOTAUR_COLOR = "#b08a5a";
const WORMHOLE_COLOR = "#9b7fd4";
const ARCHIVE_COLOR = "#7f9fc9";
const PEDESTAL_COLOR = "#c9a15b";
const PEDESTAL_CLUSTER_DISTANCE = 30;
const MUSHROOM_CLUSTER_DISTANCE = 70;
const MUSHROOM_FOREST_MIN = 20;
const MUSHROOM_FORESTS: Array<{ key: "blue-mushroom" | "green-mushroom" | "red-mushroom"; prefab: string; label: string; color: string }> = [
  { key: "blue-mushroom", prefab: "blue_mushroom", label: "蓝蘑菇林", color: "#4f93d9" },
  { key: "green-mushroom", prefab: "green_mushroom", label: "绿蘑菇林", color: "#62b96f" },
  { key: "red-mushroom", prefab: "red_mushroom", label: "红蘑菇林", color: "#d86a72" },
];

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function collect(rawWorld: Record<string, unknown>, prefab: string): RawEntity[] {
  const list = rawWorld[prefab];
  if (!Array.isArray(list)) return [];
  const out: RawEntity[] = [];
  for (const raw of list) {
    if (typeof raw !== "object" || raw === null) continue;
    const item = raw as Record<string, unknown>;
    if (item.exist === false || item.exist === 0) continue;
    if (typeof item.x !== "number" || typeof item.z !== "number") continue;
    if (!Number.isFinite(item.x) || !Number.isFinite(item.z)) continue;
    let state: number | undefined;
    let target: number | undefined;
    if (typeof item.data === "object" && item.data !== null) {
      const data = item.data as Record<string, unknown>;
      const rawState = data.state;
      if (typeof rawState === "number" && Number.isFinite(rawState)) state = rawState;
      if (typeof data.teleporter === "object" && data.teleporter !== null) {
        const rawTarget = (data.teleporter as Record<string, unknown>).target;
        if (typeof rawTarget === "number" && Number.isFinite(rawTarget)) target = rawTarget;
      }
    }
    const id = typeof item.id === "number" && Number.isFinite(item.id) ? item.id : undefined;
    out.push({
      x: item.x,
      z: item.z,
      ...(state !== undefined ? { state } : {}),
      ...(id !== undefined ? { id } : {}),
      ...(target !== undefined ? { target } : {}),
    });
  }
  return out;
}

function clusterOf(points: RawEntity[], distance: number): RawEntity[][] {
  const n = points.length;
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
  for (let i = 0; i < n; i += 1) {
    for (let j = i + 1; j < n; j += 1) {
      if (Math.hypot(points[i]!.x - points[j]!.x, points[i]!.z - points[j]!.z) <= distance) {
        const a = find(i);
        const b = find(j);
        if (a !== b) parent[b] = a;
      }
    }
  }
  const groups = new Map<number, RawEntity[]>();
  for (let i = 0; i < n; i += 1) {
    const root = find(i);
    const group = groups.get(root);
    if (group) group.push(points[i]!);
    else groups.set(root, [points[i]!]);
  }
  return [...groups.values()];
}

/** Build the underground focus overlay (toadstool caps, archive entrance, ornate pedestals). */
export function buildUndergroundFocus(input: UndergroundFocusInput): FocusOverlay {
  const tileSize = input.tileSize ?? 4;
  const pixelPerTile = input.pixelPerTile ?? 5;
  const scale = pixelPerTile / tileSize;
  const halfW = (input.tileWidth * tileSize) / 2;
  const halfH = (input.tileHeight * tileSize) / 2;
  const toPx = (x: number, z: number): [number, number] => [
    round2((x + halfW) * scale),
    round2((halfH - z) * scale),
  ];
  const points: FocusPoint[] = [];

  // 1) 蟾蜍：3 个蟾蜍菇刷新点里只有 1 个是真的 BOSS 点（data.state=2 GROWING，当前长着可砍的紫色大蘑菇）；
  //    其余是空点（state 0/缺省 EMPTY）。分别用「蟾蜍」BOSS 徽标与灰色「空」徽标展示。
  const toadstools = collect(input.rawWorld, "toadstool_cap");
  const growingToadstools = toadstools.filter((entity) => entity.state === 2);
  const activeToadstools = growingToadstools.length > 0 ? growingToadstools : toadstools.filter((entity) => entity.state === 1);
  const emptyToadstools = toadstools.filter((entity) => !activeToadstools.includes(entity));
  activeToadstools.forEach((entity, idx) => {
    const [px, py] = toPx(entity.x, entity.z);
    points.push({
      key: `toadstool:${idx}`,
      category: "toadstool",
      prefab: "toadstool_cap",
      name: "蟾蜍",
      color: TOADSTOOL_COLOR,
      px,
      py,
      wx: round2(entity.x),
      wz: round2(entity.z),
      show_label: true,
      glyph: "蟾",
    });
  });
  // 空点里最左侧那个标签朝左，避免盖住右上方相邻的另一个空点。
  const leftmostEmpty = emptyToadstools.reduce<RawEntity | null>(
    (best, item) => (best === null || item.x < best.x ? item : best),
    null,
  );
  emptyToadstools.forEach((entity, idx) => {
    const [px, py] = toPx(entity.x, entity.z);
    points.push({
      key: `toadstool-empty:${idx}`,
      category: "toadstool-empty",
      prefab: "toadstool_cap",
      name: "蟾蜍（空）",
      color: TOADSTOOL_EMPTY_COLOR,
      px,
      py,
      wx: round2(entity.x),
      wz: round2(entity.z),
      show_label: true,
      glyph: "空",
      ...(entity === leftmostEmpty ? { label_side: "left" as const } : {}),
    });
  });

  // 1b) 地下 BOSS：拉莫克斯（lamassu_spawner）与远古犀牛/远古守护者（minotaur_spawner）。
  const lamassus = collect(input.rawWorld, "lamassu_spawner");
  lamassus.forEach((entity, idx) => {
    const [px, py] = toPx(entity.x, entity.z);
    points.push({
      key: `lamassu:${idx}`,
      category: "lamassu",
      prefab: "lamassu_spawner",
      name: "拉莫克斯",
      color: LAMASSU_COLOR,
      px,
      py,
      wx: round2(entity.x),
      wz: round2(entity.z),
      show_label: true,
      glyph: "拉",
    });
  });
  collect(input.rawWorld, "minotaur_spawner").forEach((entity, idx) => {
    const [px, py] = toPx(entity.x, entity.z);
    points.push({
      key: `minotaur:${idx}`,
      category: "minotaur",
      prefab: "minotaur_spawner",
      name: "远古犀牛",
      color: MINOTAUR_COLOR,
      px,
      py,
      wx: round2(entity.x),
      wz: round2(entity.z),
      show_label: true,
      glyph: "犀",
    });
  });

  // 1c) 去拉莫克斯的虫洞：wormhole 两两成对；选“另一端离拉莫克斯最近”的那个作为入口。
  //     当前世界：入口 (246.5, 249) 在鼹鼠商业区/小偷旁 → 出口 (542.5, -502.5) 紧邻拉莫克斯。
  const lamassu = lamassus[0];
  const wormholes = collect(input.rawWorld, "wormhole");
  if (lamassu && wormholes.length > 0) {
    const ranked = wormholes
      .map((wormhole) => {
        const partner = wormhole.target !== undefined ? wormholes.find((other) => other.id === wormhole.target) : undefined;
        return {
          wormhole,
          distance: partner ? Math.hypot(partner.x - lamassu.x, partner.z - lamassu.z) : Number.POSITIVE_INFINITY,
        };
      })
      .sort((a, b) => a.distance - b.distance);
    const entry =
      (ranked[0] && Number.isFinite(ranked[0].distance) ? ranked[0].wormhole : undefined) ??
      // 数据缺少 teleporter 时退回“离拉莫克斯更远的一端”（入口），避免把出口当入口。
      [...wormholes].sort(
        (a, b) => Math.hypot(b.x - lamassu.x, b.z - lamassu.z) - Math.hypot(a.x - lamassu.x, a.z - lamassu.z),
      )[0];
    if (entry) {
      const [px, py] = toPx(entry.x, entry.z);
      points.push({
        key: "lamassu-wormhole:0",
        category: "lamassu-wormhole",
        prefab: "wormhole",
        name: "拉莫克斯虫洞",
        color: WORMHOLE_COLOR,
        px,
        py,
        wx: round2(entry.x),
        wz: round2(entry.z),
        show_label: true,
        glyph: "虫",
      });
    }
  }

  // 2) 档案馆：以入口传送门 archive_portal 为点位；没有传送门时退回全部 archive_* 的质心。
  const portals = collect(input.rawWorld, "archive_portal");
  if (portals.length > 0) {
    portals.forEach((entity, idx) => {
      const [px, py] = toPx(entity.x, entity.z);
      points.push({
        key: `archive:${idx}`,
        category: "archive",
        prefab: "archive_portal",
        name: "档案馆",
        color: ARCHIVE_COLOR,
        px,
        py,
        wx: round2(entity.x),
        wz: round2(entity.z),
        show_label: true,
        label_side: "left",
      });
    });
  } else {
    const all: RawEntity[] = [];
    for (const prefab of Object.keys(input.rawWorld)) {
      if (prefab.startsWith("archive_")) all.push(...collect(input.rawWorld, prefab));
    }
    if (all.length > 0) {
      const cx = all.reduce((sum, item) => sum + item.x, 0) / all.length;
      const cz = all.reduce((sum, item) => sum + item.z, 0) / all.length;
      const [px, py] = toPx(cx, cz);
      points.push({
        key: "archive:centroid",
        category: "archive",
        prefab: "archive_portal",
        name: "档案馆",
        color: ARCHIVE_COLOR,
        px,
        py,
        wx: round2(cx),
        wz: round2(cz),
        show_label: true,
        label_side: "left",
      });
    }
  }

  // 3) 华丽基座：3 个相邻 archive_switch 合并识别为一个地点（质心）。
  const switches = collect(input.rawWorld, "archive_switch");
  clusterOf(switches, PEDESTAL_CLUSTER_DISTANCE).forEach((group, idx) => {
    const cx = group.reduce((sum, item) => sum + item.x, 0) / group.length;
    const cz = group.reduce((sum, item) => sum + item.z, 0) / group.length;
    const [px, py] = toPx(cx, cz);
    points.push({
      key: `ornate-pedestal:${idx}`,
      category: "ornate-pedestal",
      prefab: "archive_switch",
      name: "华丽基座",
      color: PEDESTAL_COLOR,
      px,
      py,
      wx: round2(cx),
      wz: round2(cz),
      show_label: true,
    });
  });

  // 4) 蘑菇林：各颜色按 70 世界单位聚类后只取最大的一片；其余小簇和散生蘑菇不标。
  const mushroomCounts: Record<string, number> = {};
  const mushroomDetails: Record<string, string> = {};
  for (const forest of MUSHROOM_FORESTS) {
    const groups = clusterOf(collect(input.rawWorld, forest.prefab), MUSHROOM_CLUSTER_DISTANCE).sort(
      (a, b) => b.length - a.length,
    );
    const largest = groups[0];
    if (!largest || largest.length < MUSHROOM_FOREST_MIN) {
      mushroomCounts[forest.key] = 0;
      mushroomDetails[forest.key] = "未找到";
      continue;
    }
    mushroomCounts[forest.key] = 1;
    mushroomDetails[forest.key] = `最大主林（${largest.length} 株）`;
    const cx = largest.reduce((sum, item) => sum + item.x, 0) / largest.length;
    const cz = largest.reduce((sum, item) => sum + item.z, 0) / largest.length;
    const [px, py] = toPx(cx, cz);
    // 右侧混生林（绿林最大片在右侧）标签朝左，避免贴右边缘被裁。
    const labelSide: "left" | undefined = forest.key === "green-mushroom" && cx > 400 && cz < 200 ? "left" : undefined;
    points.push({
      key: `mushroom:${forest.key}:0`,
      category: forest.key,
      prefab: forest.prefab,
      name: forest.label,
      color: forest.color,
      px,
      py,
      wx: round2(cx),
      wz: round2(cz),
      show_label: true,
      ...(labelSide ? { label_side: labelSide } : {}),
    });
  }

  const count = (category: FocusPoint["category"]): number => points.filter((p) => p.category === category).length;
  const categories: FocusCategory[] = [
    {
      key: "toadstool",
      label: "蟾蜍（真）",
      count: count("toadstool"),
      unit: "处",
      color: TOADSTOOL_COLOR,
      detail: "真正的 BOSS 点（蟾蜍菇已长出，state=2）",
    },
    {
      key: "toadstool-empty",
      label: "蟾蜍（空）",
      count: count("toadstool-empty"),
      unit: "处",
      color: TOADSTOOL_EMPTY_COLOR,
      detail: "空的蟾蜍菇洞（当前无 BOSS）",
    },
    {
      key: "lamassu",
      label: "拉莫克斯",
      count: count("lamassu"),
      unit: "处",
      color: LAMASSU_COLOR,
      detail: "地下深层 BOSS（lamassu_spawner）",
    },
    {
      key: "minotaur",
      label: "远古犀牛",
      count: count("minotaur"),
      unit: "处",
      color: MINOTAUR_COLOR,
      detail: "迷宫尽头 BOSS（minotaur_spawner）",
    },
    {
      key: "archive",
      label: "档案馆",
      count: count("archive"),
      unit: "处",
      color: ARCHIVE_COLOR,
      detail: "远古档案馆（入口传送门 archive_portal）",
    },
    {
      key: "ornate-pedestal",
      label: "华丽基座",
      count: count("ornate-pedestal"),
      unit: "处",
      color: PEDESTAL_COLOR,
      detail: "档案馆开关的 3 个相邻基座（archive_switch）",
    },
    {
      key: "lamassu-wormhole",
      label: "拉莫克斯虫洞",
      count: count("lamassu-wormhole"),
      unit: "处",
      color: WORMHOLE_COLOR,
      detail: "商业区/鼹鼠村旁；跳入直达拉莫克斯",
    },
    ...MUSHROOM_FORESTS.map((forest) => ({
      key: forest.key,
      label: forest.label,
      count: mushroomCounts[forest.key] ?? 0,
      unit: "处" as const,
      color: forest.color,
      detail: mushroomDetails[forest.key] ?? "未找到",
    })),
  ];
  // 隐藏当前世界为空的行，保持面板干净。
  const visibleCategories = categories.filter((category) => category.count > 0);

  return {
    version: 1,
    kind: "overworld-focus",
    categories: visibleCategories,
    points,
    areas: [],
    total_points: points.length,
    total_areas: 0,
    mutant_detection: {
      rule: "地下重点（初版）：蟾蜍菇 / 档案馆入口 / 华丽基座",
      prefabs: [],
      excluded_prefabs: [],
    },
  };
}
