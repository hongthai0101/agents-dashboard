import { describe, expect, it } from 'vitest';
import { foldDone } from '../../shared/fold';
import type { Graph, GraphNode } from '../../shared/types';
import { DONE_LINE, TOWER_FRAME, layout, perspectives } from './layout';

const dist = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

describe('perspectives', () => {
  it('offers every dimension except milestones', () => {
    const dims = [{ id: 'status', from: 'status' }, { id: 'release', from: 'milestone' }, { id: 'assignee', from: 'assignee' }];
    const g = { config: { dimensions: dims }, groups: dims.map((d) => ({ id: d.id })) } as unknown as Graph;
    expect(perspectives(g).map((x) => x.id)).toEqual(['status', 'assignee']);
  });
});

describe('module view skyline', () => {
  const statuses = [{ id: 'todo', stage: 'backlog' }, { id: 'doing', stage: 'progress' }, { id: 'done', stage: 'merged' }];
  const make = (sizes: Record<string, number>, milestone: (i: number) => string | null = () => null) => {
    const nodes = Object.entries(sizes).flatMap(([m, n]) => Array.from({ length: n }, (_, i) => {
      const s = statuses[i % 3];
      return { id: `${m}-${i}`, status: s.id, stage: s.stage, loc: 0, milestone: s.id === 'done' ? milestone(i) : null, dim: { module: m } };
    })) as unknown as GraphNode[];
    return { nodes, links: [], config: { statuses, dimensions: [{ id: 'module', from: 'label:module' }] } } as unknown as Graph;
  };
  const group = (sizes: Record<string, number>) => ({ id: 'module', label: 'Module', order: Object.keys(sizes), names: {} });
  const sizes = { payments: 40, offers: 12, funnels: 25, risk: 1 };
  const g = make(sizes), lay = layout(g, group(sizes));
  const ys = (m: string, l = lay) => g.nodes.filter((n) => n.dim.module === m).map((n) => ({ n, y: l.targets.get(n.id)![1] }));

  it('gives every issue its own place, well apart, even with 1,200 issues', () => {
    const big = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`m${i}`, 40 + i * 11]));
    for (const [graph, l] of [[g, lay], [make(big), layout(make(big), group(big))]] as const) {
      const pts = [...l.targets.values()];
      expect(pts).toHaveLength(graph.nodes.length);
      let closest = Infinity;
      for (let i = 0; i < pts.length; i++) for (let j = i + 1; j < pts.length; j++) closest = Math.min(closest, dist(pts[i], pts[j]));
      expect(closest).toBeGreaterThan(20);
      expect(Math.max(...pts.flatMap((p) => [Math.abs(p[0]), Math.abs(p[1])]))).toBeLessThanOrEqual(l.extent); // the camera fits all of it
    }
  });

  it('fills each tower from the ground up, most finished first', () => {
    for (const m of ['payments', 'offers', 'funnels']) {
      const at = (st: string) => ys(m).filter((x) => x.n.status === st).map((x) => x.y);
      expect(Math.max(...at('done'))).toBeLessThanOrEqual(Math.min(...at('doing')));
      expect(Math.max(...at('doing'))).toBeLessThanOrEqual(Math.min(...at('todo')));
    }
  });

  it('makes the bigger module the taller tower', () => {
    const tall = (m: string) => { const y = ys(m).map((x) => x.y); return Math.max(...y) - Math.min(...y); };
    expect(tall('payments')).toBeGreaterThan(tall('funnels'));
    expect(tall('funnels')).toBeGreaterThan(tall('offers'));
  });

  it('labels each module with its issue and done counts, and marks progress with one done line', () => {
    expect(lay.clusters.map((c) => [c.key, c.count, c.done])).toEqual([['payments', 40, 13], ['offers', 12, 4], ['funnels', 25, 8], ['risk', 1, 0]]);
    expect(lay.outlineColors!.filter((c) => c === DONE_LINE)).toHaveLength(3); // risk has nothing done
    expect(new Set(lay.outlineColors)).toEqual(new Set([TOWER_FRAME, DONE_LINE])); // no per-module colours
  });

  it('puts folded milestones on the roof and still counts their issues', () => {
    const full = make(sizes, () => 'M1'), folded = foldDone(full, { showDone: false });
    const l = layout(folded, group(sizes), full);
    const roof = l.targets.get('done:M1')!, home = folded.nodes.find((n) => n.members)!.dim.module;
    for (const n of folded.nodes) if (!n.members && n.dim.module === home) expect(roof[1]).toBeGreaterThan(l.targets.get(n.id)![1]);
    expect(l.clusters.map((c) => c.count)).toEqual([40, 12, 25, 1]);
  });

  it('hides no issue behind another: towers are one issue deep', () => {
    const seen = [...lay.targets.values()].map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`);
    expect(new Set(seen).size).toBe(seen.length);
  });

  it('lays out one module, or issues with only folded milestones, without breaking', () => {
    const one = layout(make({ solo: 1 }), group({ solo: 1 }));
    expect([...one.targets.values()].flat().every(Number.isFinite)).toBe(true);
    const full = make({ solo: 9 }, () => 'M1');
    const done = { ...full, nodes: full.nodes.filter((n) => n.stage === 'merged') } as Graph;
    const l = layout(foldDone(done, { showDone: false }), group({ solo: 9 }), done);
    expect([...l.targets.values(), ...l.clusters.map((c) => c.center)].flat().every(Number.isFinite)).toBe(true);
    expect(l.clusters[0]).toMatchObject({ count: 3, done: 3 });
  });
});
