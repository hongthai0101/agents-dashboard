/**
 * Claude token use and cost of the orchestrator's runs. Each host reads its runs' logs (orchestrator/usage.ts), sums them per day and per issue key, and puts
 * the summary in its heartbeat; Mission Control merges the hosts and shows it.
 */

/** Tokens of one run or a sum of runs. Cost is Claude Code's own estimate (`total_cost_usd`), in US dollars. */
export interface Tokens { runs: number; input: number; output: number; cacheRead: number; cacheWrite: number; costUsd: number }
export const zeroTokens = (): Tokens => ({ runs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 });
/** Every token the model processed: fresh input, cache reads and writes, and output. */
export const totalTokens = (t: Tokens) => t.input + t.output + t.cacheRead + t.cacheWrite;

export function addTokens(a: Tokens, b: Tokens): Tokens {
  return { runs: a.runs + b.runs, input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite, costUsd: Math.round((a.costUsd + b.costUsd) * 10_000) / 10_000 };
}

/**
 * One finished run, as a host records it. `key` is the issue key (ENG-12) or the run's tag when it has none.
 * `graphCalls` counts the agent's code-graph lookups (scripts/agent/graph.sh) and `graphOff` marks a run the
 * graph trial ran without the graph; runs recorded before graph tracking have neither.
 */
export interface RunUsage extends Tokens { key: string; kind: string; at: string; graphCalls?: number; graphOff?: boolean }

/** One arm of the graph trial: its runs' tokens, the lookups they made and how many runs made any. */
export interface GraphArm extends Tokens { calls: number; usedRuns: number }
/** The graph trial: runs with the graph against runs without, per kind of run. */
export interface GraphTrial { since: string; on: Record<string, GraphArm>; off: Record<string, GraphArm> }

/** What a heartbeat carries: one row per UTC day, and one per issue key (most recently used first). */
export interface UsageSummary {
  days: (Tokens & { date: string })[];
  keys: (Tokens & { key: string; last: string; byKind: Record<string, number> })[];
  /** Only once runs with graph tracking exist. */
  graph?: GraphTrial;
}

const zeroArm = (): GraphArm => ({ ...zeroTokens(), calls: 0, usedRuns: 0 });
const addArm = (a: GraphArm, b: GraphArm): GraphArm => ({ ...addTokens(a, b), calls: a.calls + b.calls, usedRuns: a.usedRuns + b.usedRuns });

/** The tracked runs (those with `graphCalls`) split into the trial's two arms, per kind of run. */
export function graphTrial(runs: RunUsage[]): GraphTrial | undefined {
  const tracked = runs.filter((r) => r.graphCalls !== undefined);
  if (!tracked.length) return undefined;
  const t: GraphTrial = { since: tracked.reduce((m, r) => (r.at < m ? r.at : m), tracked[0].at), on: {}, off: {} };
  for (const r of tracked) {
    const arm = r.graphOff ? t.off : t.on;
    const calls = r.graphCalls ?? 0;
    const { runs: n, input, output, cacheRead, cacheWrite, costUsd } = r;
    arm[r.kind] = addArm(arm[r.kind] ?? zeroArm(), { runs: n, input, output, cacheRead, cacheWrite, costUsd, calls, usedRuns: calls > 0 ? 1 : 0 });
  }
  return t;
}

function mergeGraph(list: (GraphTrial | undefined)[]): GraphTrial | undefined {
  const have = list.filter((g): g is GraphTrial => !!g);
  if (have.length <= 1) return have[0];
  const out: GraphTrial = { since: have.reduce((m, g) => (g.since < m ? g.since : m), have[0].since), on: {}, off: {} };
  for (const g of have) for (const side of ['on', 'off'] as const) for (const [kind, a] of Object.entries(g[side])) out[side][kind] = addArm(out[side][kind] ?? zeroArm(), a);
  return out;
}

export const USAGE_DAYS = 45;
export const USAGE_KEYS = 80;

export function summarize(runs: RunUsage[], now = Date.now()): UsageSummary {
  const from = new Date(now - (USAGE_DAYS - 1) * 86_400_000).toISOString().slice(0, 10);
  const days = new Map<string, Tokens>();
  const keys = new Map<string, Tokens & { last: string; byKind: Record<string, number> }>();
  for (const r of runs) {
    const date = r.at.slice(0, 10);
    if (date >= from) days.set(date, addTokens(days.get(date) ?? zeroTokens(), r));
    const k = keys.get(r.key) ?? { ...zeroTokens(), last: r.at, byKind: {} };
    const sum = addTokens(k, r);
    keys.set(r.key, { ...sum, last: r.at > k.last ? r.at : k.last, byKind: { ...k.byKind, [r.kind]: round(k.byKind[r.kind] ?? 0, r.costUsd) } });
  }
  return {
    days: [...days].map(([date, t]) => ({ date, ...t })).sort((a, b) => a.date.localeCompare(b.date)),
    keys: [...keys].map(([key, t]) => ({ key, ...t })).sort((a, b) => b.last.localeCompare(a.last)).slice(0, USAGE_KEYS),
    ...withGraph(graphTrial(runs)),
  };
}
const withGraph = (g: GraphTrial | undefined) => (g ? { graph: g } : {});
const round = (a: number, b: number) => Math.round((a + b) * 10_000) / 10_000;

/** Several hosts' summaries as one: days and keys added up. */
export function mergeUsage(list: (UsageSummary | undefined)[]): UsageSummary | undefined {
  const have = list.filter((u): u is UsageSummary => !!u);
  if (have.length <= 1) return have[0];
  const days = new Map<string, Tokens>();
  const keys = new Map<string, Tokens & { last: string; byKind: Record<string, number> }>();
  for (const u of have) {
    for (const d of u.days) days.set(d.date, addTokens(days.get(d.date) ?? zeroTokens(), d));
    for (const k of u.keys) {
      const was = keys.get(k.key);
      if (!was) { keys.set(k.key, { ...k }); continue; }
      const byKind = { ...was.byKind };
      for (const [kind, c] of Object.entries(k.byKind)) byKind[kind] = round(byKind[kind] ?? 0, c);
      keys.set(k.key, { ...addTokens(was, k), last: k.last > was.last ? k.last : was.last, byKind });
    }
  }
  return {
    days: [...days].map(([date, t]) => ({ date, ...t })).sort((a, b) => a.date.localeCompare(b.date)),
    keys: [...keys].map(([key, t]) => ({ key, ...t })).sort((a, b) => b.last.localeCompare(a.last)).slice(0, USAGE_KEYS),
    ...withGraph(mergeGraph(have.map((u) => u.graph))),
  };
}

/** The days in [from, to) added up, for "last 7 days" against "the 7 days before". */
export function between(u: UsageSummary, from: string, to: string): Tokens {
  return u.days.filter((d) => d.date >= from && d.date < to).reduce<Tokens>((a, d) => addTokens(a, d), zeroTokens());
}
