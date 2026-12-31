/**
 * Folding finished milestones. A milestone whose issues are all done (merged or closed as completed) adds nothing
 * to the live picture but costs the most to draw, so the 3D graph shows it as one node standing for all its
 * issues. The stats panels keep reading the full graph; only the scene gets the folded one.
 */
import { agentInfo } from './agents';
import type { Graph, GraphLink, GraphNode } from './types';

export const FOLD_PREFIX = 'done:';
export const isFolded = (n: Pick<GraphNode, 'members'>) => !!n.members;
export const foldId = (milestone: string) => FOLD_PREFIX + milestone;

/** Milestones whose issues are all done (at least two issues), with their issues. */
export function doneMilestones(g: Graph): Map<string, GraphNode[]> {
  const by = new Map<string, GraphNode[]>();
  for (const n of g.nodes) if (n.milestone) { const l = by.get(n.milestone); if (l) l.push(n); else by.set(n.milestone, [n]); }
  for (const [k, l] of by) if (l.length < 2 || l.some((n) => n.stage !== 'merged')) by.delete(k);
  return by;
}

export interface FoldOptions {
  /** Show every finished milestone's issues (fold nothing). */
  showDone: boolean;
  /** Finished milestones unfolded one by one (clicked). */
  open?: Iterable<string>;
  /** Issue ids that must stay visible (e.g. one celebrating right now): their milestone stays unfolded. */
  keep?: Iterable<string>;
}

export function foldDone(g: Graph, opts: FoldOptions): Graph {
  if (opts.showDone) return g;
  const open = new Set(opts.open ?? []), keep = new Set(opts.keep ?? []);
  const done = [...doneMilestones(g)].filter(([k, l]) => !open.has(k) && !l.some((n) => keep.has(n.id)));
  if (!done.length) return g;
  const doneStatus = g.config.statuses.find((s) => s.stage === 'merged')?.id ?? done[0][1][0].status;
  const into = new Map<string, string>();
  const folds: GraphNode[] = done.map(([ms, list]) => {
    const id = foldId(ms);
    for (const n of list) into.set(n.id, id);
    return {
      id, issue: 0, title: `${ms}: ${list.length} issues done`, text: '', refs: [], status: doneStatus, stage: 'merged', open: false,
      dim: majorityDims(list), labels: [], milestone: ms, who: null, comments: 0, pr: null, prDraft: false, prMerged: true,
      prMergedAt: null, prQueue: null, loc: list.reduce((s, n) => s + n.loc, 0), tests: 0, fail: 0, age: 0,
      agent: agentInfo([]), members: list.map((n) => n.id),
    };
  });
  // Links into a folded milestone now end at its node; links inside it disappear; duplicates merge.
  const seen = new Set<string>(), links: GraphLink[] = [];
  for (const l of g.links) {
    const source = into.get(l.source) ?? l.source, target = into.get(l.target) ?? l.target;
    if (source === target) continue;
    const k = source < target ? `${source}|${target}` : `${target}|${source}`;
    if (seen.has(k)) continue;
    seen.add(k); links.push(source === l.source && target === l.target ? l : { ...l, source, target });
  }
  return { ...g, nodes: [...g.nodes.filter((n) => !into.has(n.id)), ...folds], links };
}

/** For each grouping, the value most of the folded issues share, so the folded node sits where they mostly were. */
function majorityDims(list: GraphNode[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of Object.keys(list[0].dim)) {
    const count = new Map<string, number>();
    for (const n of list) count.set(n.dim[k], (count.get(n.dim[k]) ?? 0) + 1);
    out[k] = [...count].sort((a, b) => b[1] - a[1])[0][0];
  }
  return out;
}
