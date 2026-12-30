import { prioRank } from '../../shared/adapter';
import type { Graph, GraphNode, Group } from '../../shared/types';

export type V3 = [number, number, number];
export interface Cluster { key: string; name: string; center: V3; radius: number; count: number; labelBelow?: boolean; color?: string;
  /** Module view: how many of the issues are merged, shown in the label. */
  done?: number }

/** How many issues a node stands for: a folded milestone (shared/fold.ts) counts all of them. */
const weight = (list: GraphNode[]) => list.reduce((s, n) => s + (n.members?.length ?? 1), 0);

export function fib(i: number, n: number): V3 {
  const y = 1 - ((i + 0.5) / n) * 2, r = Math.sqrt(1 - y * y), th = i * 2.39996;
  return [Math.cos(th) * r, y, Math.sin(th) * r];
}

export interface Layout { targets: Map<string, V3>; clusters: Cluster[]; extent: number;
  /** A camera angle that shows this layout best (default: one of VIEWS). */
  view?: [number, number];
  /** Faint guide lines, in world space. */
  outlines?: V3[][];
  /** Optional colour per outline ('' = the default link blue), e.g. a tower's done line in the module view. */
  outlineColors?: string[];
  /** How bright links are when nothing is selected or hovered (1 = normal). */
  linkGlow?: number }
/**
 * The Group-by perspectives of a repo: every dimension except milestones, which stay a filter, a stats section and an
 * order for recommendations but have no 3D view of their own.
 */
export const perspectives = (g: Graph): Group[] =>
  g.groups.filter((x) => g.config.dimensions.find((d) => d.id === x.id)?.from !== 'milestone');

/** Issue keys in natural order (A-2 before A-10). A shared collator is many times faster than localeCompare with options. */
const byKey = new Intl.Collator(undefined, { numeric: true }).compare;

/** Each group-by value becomes a cluster; clusters sit on a ring (few) or a sphere (many). */
export function layout(g: Graph, group: Group, full: Graph = g): Layout {
  if (isModuleDim(g, group.id)) return moduleLayout(g, group, full);
  const key = (n: GraphNode) => n.dim[group.id];
  const extra = [...new Set(g.nodes.map(key))].filter((v) => !group.order.includes(v));
  const keys = [...group.order, ...extra].filter((k) => g.nodes.some((n) => key(n) === k));
  const G = keys.length;
  const R = G <= 5 ? 150 + G * 28 : 300;
  const statusIdx = new Map(g.config.statuses.map((s, i) => [s.id, i]));
  const targets = new Map<string, V3>();
  let extent = 0;
  const clusters = keys.map((k, i) => {
    let c: V3;
    if (G === 1) c = [0, 0, 0];
    else if (G <= 5) { const a = (i / G) * Math.PI * 2 - Math.PI / 2; c = [Math.cos(a) * R, (i % 2 ? 1 : -1) * 26, Math.sin(a) * R]; }
    else { const f = fib(i, G); c = [f[0] * R, f[1] * R * 0.8, f[2] * R]; }
    const members = g.nodes.filter((n) => key(n) === k)
      .sort((a, b) => (statusIdx.get(a.status)! - statusIdx.get(b.status)!) || byKey(a.id, b.id));
    const rc = 16 + Math.cbrt(members.length) * 20;
    members.forEach((n, j) => {
      const d = fib(j, members.length), rr = rc * Math.cbrt((j + 0.6) / members.length);
      targets.set(n.id, [c[0] + d[0] * rr, c[1] + d[1] * rr, c[2] + d[2] * rr]);
    });
    extent = Math.max(extent, Math.hypot(...c) + rc);
    return { key: k, name: group.names[k] ?? k, center: c, radius: rc, count: weight(members) };
  });
  return { targets, clusters, extent };
}
/** A node's drawn radius. Asked for every node every frame, so it is worked out once per node (nodes are rebuilt when data changes). */
const radii = new WeakMap<GraphNode, number>();
export function nodeRadius(g: Graph, n: GraphNode): number {
  let r = radii.get(n);
  if (r === undefined) {
    // A folded milestone (shared/fold.ts) grows with how many issues it stands for, but gently.
    r = n.members ? 7 + Math.cbrt(n.members.length) * 3
      : n.stage === 'backlog' ? ([8, 7, 6][prioRank(g.config, n)] ?? 6.4) : 4.5 + Math.sqrt(n.loc) / 11;
    radii.set(n, r);
  }
  return r;
}

export const VIEWS: [number, number][] = [[0.35, 0.32], [1.58, 0.55], [2.81, -0.38], [4.04, 0.75], [5.27, 0.12], [6.5, -0.2], [7.73, 0.45], [8.96, -0.3]];
export const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

/* ---------- module view: a skyline, one tower per module ---------- */

export const isModuleDim = (g: Graph, id: string) => { const d = g.config.dimensions.find((x) => x.id === id); return !!d && (d.from === 'label:module' || d.id === 'module'); };

/** A tower's frame: the same cool link blue as every other view (status colours stay on the nodes). */
export const TOWER_FRAME = '#33445F';
/** The line round a tower where finished work ends, in the colour of merged work. */
export const DONE_LINE = '#47E0A0';
const CELL = 27;         // distance between neighbouring issues, along a floor and between floors
const TROPHY_CELL = 56;  // room for one folded milestone on the roof, before its label
const TOWER_GAP = 34;
const LABEL_W = 0.25, LABEL_H = 0.15; // room a module's label needs, as a share of the layout's extent (labels have a fixed size on screen)

/**
 * Each module is a tower one issue deep, so every issue faces the camera and none hides another. It fills from the
 * ground up: merged, then in review, in progress, and backlog on top. All towers are equally wide, so height
 * compares how many issues modules hold, and the green line shows how far each has got. Folded milestones
 * (shared/fold.ts) stand on the roof. Tower width and the number of rows are picked to draw issues as large as fits.
 * Everything is static lines and targets, so it costs nothing extra per frame.
 */
function moduleLayout(g: Graph, group: Group, full: Graph): Layout {
  const key = (n: GraphNode) => n.dim[group.id];
  const by = new Map<string, GraphNode[]>();
  for (const n of g.nodes) { const l = by.get(key(n)); if (l) l.push(n); else by.set(key(n), [n]); }
  const keys = [...group.order.filter((k) => by.has(k)), ...[...by.keys()].filter((k) => !group.order.includes(k))];
  // Label numbers come from the unfolded graph: a folded milestone can hold issues of several modules.
  const totals = new Map<string, { all: number; done: number }>();
  for (const n of full.nodes) { const t = totals.get(key(n)) ?? { all: 0, done: 0 }; t.all++; if (n.stage === 'merged') t.done++; totals.set(key(n), t); }
  const statusIdx = new Map(g.config.statuses.map((s, i) => [s.id, i]));
  const towers = keys.map((k) => {
    const list = by.get(k)!;
    const issues = list.filter((n) => !n.members)
      .sort((a, b) => (statusIdx.get(b.status)! - statusIdx.get(a.status)!) || a.id.localeCompare(b.id, undefined, { numeric: true }));
    return { k, issues, trophies: list.filter((n) => n.members) };
  });
  type Tower = (typeof towers)[number];

  /** The skyline with towers `w` issues wide and `cols` towers per row. */
  const plan = (w: number, cols: number) => {
    const width = w * CELL, roofCols = Math.max(1, Math.floor(width / TROPHY_CELL));
    const wall = (t: Tower) => Math.ceil(t.issues.length / w) * CELL;
    const height = (t: Tower, trophyH: number) => Math.max(CELL, wall(t) + Math.ceil(t.trophies.length / roofCols) * trophyH);
    const rows = Array.from({ length: Math.ceil(towers.length / cols) }, (_, r) => towers.slice(r * cols, (r + 1) * cols));
    // Labels keep their size on screen, so the room they need grows with the extent, which grows with that room.
    let extent = 100, pitch = 0, gap = 0, trophyH = 0, sum = 0, heights: number[] = [];
    for (let i = 0; i < 12; i++) {
      pitch = Math.max(width + TOWER_GAP, extent * LABEL_W); gap = extent * LABEL_H; trophyH = TROPHY_CELL * 0.6 + gap * 0.6;
      heights = rows.map((row) => Math.max(...row.map((t) => height(t, trophyH)))); sum = heights.reduce((a, b) => a + b, 0);
      extent = Math.max(100, (cols * pitch) / 2, (sum + rows.length * gap) / 2);
    }
    return { w, width, roofCols, wall, rows, heights, sum, pitch, gap, trophyH, extent };
  };
  const biggest = Math.max(1, ...towers.map((t) => t.issues.length));
  let best = plan(2, 1);
  for (let w = 2; w <= Math.max(2, Math.ceil(Math.sqrt(biggest))); w++) for (let cols = 1; cols <= Math.min(7, towers.length); cols++) {
    const p = plan(w, cols);
    if (p.extent < best.extent - 0.01) best = p;
  }
  const { w, width, roofCols, wall, rows, heights, sum, pitch, gap, trophyH, extent } = best;

  const targets = new Map<string, V3>();
  const clusters: Cluster[] = [], outlines: V3[][] = [], outlineColors: string[] = [];
  const line = (pts: V3[], color: string) => { outlines.push(pts); outlineColors.push(color); };
  let top = (sum + rows.length * gap) / 2; // rows are stacked from the top of the stage down
  rows.forEach((row, r) => {
    const y = top - heights[r]; top = y - gap;
    row.forEach((t, c) => {
      const x = (c - (row.length - 1) / 2) * pitch, z = -40 * (x / extent) ** 2, h = width / 2, d = CELL / 2; // the row bows gently
      t.issues.forEach((n, j) => targets.set(n.id, [x + ((j % w) - (w - 1) / 2) * CELL, y + (Math.floor(j / w) + 0.5) * CELL, z]));
      const roof = wall(t);
      t.trophies.forEach((n, j) => {
        const level = Math.floor(j / roofCols), inRow = Math.min(roofCols, t.trophies.length - level * roofCols);
        targets.set(n.id, [x + ((j % roofCols) - (inRow - 1) / 2) * TROPHY_CELL, y + roof + (level + 1) * trophyH - TROPHY_CELL * 0.3, z]);
      });
      const square = (at: number): V3[] => [[x - h, at, z + d], [x + h, at, z + d], [x + h, at, z - d], [x - h, at, z - d], [x - h, at, z + d]];
      line(square(y), TOWER_FRAME);
      if (roof) {
        line(square(y + roof), TOWER_FRAME);
        for (const [px, , pz] of square(y).slice(0, 4)) line([[px, y, pz], [px, y + roof, pz]], TOWER_FRAME);
        const done = t.issues.filter((n) => n.stage === 'merged').length;
        // The line steps up between the last finished issue and the next one, so nothing finished sits above it.
        const up = Math.floor(done / w) * CELL, part = done % w, sx = x - h + part * CELL;
        if (done) line(part ? [[x - h, y + up + CELL, z + d], [sx, y + up + CELL, z + d], [sx, y + up, z + d], [x + h, y + up, z + d]]
          : [[x - h, y + up, z + d], [x + h, y + up, z + d]], DONE_LINE);
      }
      const n = totals.get(t.k) ?? { all: weight(by.get(t.k)!), done: 0 };
      // Labels are drawn 22 below their centre (Scene's Labels): aim for the middle of the gap under the tower.
      clusters.push({ key: t.k, name: group.names[t.k] ?? t.k, center: [x, y + 22 - gap * 0.45, z], radius: 0, count: n.all, done: n.done, labelBelow: true });
    });
  });
  return { targets, clusters, extent, outlines, outlineColors, view: [0.2, 0.1], linkGlow: Math.min(0.3, 25 / Math.max(1, g.links.length)) };
}
