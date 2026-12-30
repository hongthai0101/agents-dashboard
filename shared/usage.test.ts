import { describe, expect, it } from 'vitest';
import { between, mergeUsage, summarize, totalTokens, type RunUsage } from './usage';

const run = (key: string, at: string, costUsd: number, kind = 'author'): RunUsage =>
  ({ key, kind, at, runs: 1, input: 1, output: 2, cacheRead: 30, cacheWrite: 4, costUsd });
const NOW = Date.parse('2026-12-09T12:00:00Z');

describe('usage summary', () => {
  it('adds runs up per day and per issue key, newest key first, with cost per kind of run', () => {
    const u = summarize([run('ENG-1', '2026-12-08T10:00:00Z', 1.5), run('ENG-1', '2026-12-09T09:00:00Z', 0.5, 'review'), run('ENG-2', '2026-12-08T11:00:00Z', 2)], NOW);
    expect(u.days.map((d) => [d.date, d.runs, d.costUsd])).toEqual([['2026-12-08', 2, 3.5], ['2026-12-09', 1, 0.5]]);
    expect(u.keys.map((k) => [k.key, k.runs, k.costUsd, k.last])).toEqual([['ENG-1', 2, 2, '2026-12-09T09:00:00Z'], ['ENG-2', 1, 2, '2026-12-08T11:00:00Z']]);
    expect(u.keys[0].byKind).toEqual({ author: 1.5, review: 0.5 });
    expect(totalTokens(u.days[0])).toBe(74);
  });
  it('keeps only recent days but every key', () => {
    const u = summarize([run('ENG-1', '2026-09-01T10:00:00Z', 1)], NOW);
    expect(u.days).toEqual([]);
    expect(u.keys).toHaveLength(1);
  });
  it('merges hosts by day and key, and sums a date range', () => {
    const a = summarize([run('ENG-1', '2026-12-08T10:00:00Z', 1)], NOW);
    const b = summarize([run('ENG-1', '2026-12-08T12:00:00Z', 2, 'review'), run('ENG-3', '2026-12-02T12:00:00Z', 4)], NOW);
    const m = mergeUsage([a, undefined, b])!;
    expect(m.days.map((d) => [d.date, d.costUsd])).toEqual([['2026-12-02', 4], ['2026-12-08', 3]]);
    expect(m.keys.find((k) => k.key === 'ENG-1')).toMatchObject({ runs: 2, costUsd: 3, byKind: { author: 1, review: 2 } });
    expect(between(m, '2026-12-01', '2026-12-08').costUsd).toBe(4);
    expect(mergeUsage([undefined, a])).toBe(a);
  });
});

describe('graph trial summary', () => {
  const tracked = (key: string, kind: string, calls: number, off: boolean, cost: number): RunUsage =>
    ({ ...run(key, '2026-12-09T10:00:00Z', cost, kind), graphCalls: calls, graphOff: off });

  it('splits tracked runs into with and without the graph, per kind, and leaves untracked runs out', () => {
    const u = summarize([run('ENG-1', '2026-12-08T10:00:00Z', 9), tracked('ENG-2', 'author', 3, false, 2), tracked('ENG-3', 'author', 0, false, 1), tracked('ENG-4', 'author', 0, true, 5)], NOW);
    expect(u.graph?.since).toBe('2026-12-09T10:00:00Z');
    expect(u.graph?.on.author).toMatchObject({ runs: 2, calls: 3, usedRuns: 1, costUsd: 3 });
    expect(u.graph?.off.author).toMatchObject({ runs: 1, calls: 0, usedRuns: 0, costUsd: 5 });
  });

  it('has no trial before any run is tracked, and merges hosts', () => {
    expect(summarize([run('ENG-1', '2026-12-08T10:00:00Z', 1)], NOW).graph).toBeUndefined();
    const a = summarize([tracked('ENG-2', 'review', 1, false, 1)], NOW);
    const b = summarize([tracked('ENG-5', 'review', 2, false, 2), tracked('ENG-6', 'review', 0, true, 4)], NOW);
    expect(mergeUsage([a, b])?.graph?.on.review).toMatchObject({ runs: 2, calls: 3, usedRuns: 2, costUsd: 3 });
    expect(mergeUsage([a, b])?.graph?.off.review).toMatchObject({ runs: 1, costUsd: 4 });
  });
});
