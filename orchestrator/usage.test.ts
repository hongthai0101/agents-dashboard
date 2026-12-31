import { describe, expect, it } from 'vitest';
import { GRAPH_OFF_LINE, KEEP_MS, QUIET_MS, collect, graphTrialOff, graphUse, logInfo, prune, runTokens } from './usage';

const T = Date.parse('2026-12-09T12:00:00Z');
const result = (cost: number, input = 10, output = 20, read = 300, write = 40) =>
  JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 's', total_cost_usd: cost,
    usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: write } });
const assistant = (id: string, output: number) =>
  JSON.stringify({ type: 'assistant', message: { id, usage: { input_tokens: 5, output_tokens: output, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 } } });
const file = (name: string, text: string, ageMs = 0) => ({ name, mtimeMs: T - ageMs, tail: () => text.slice(-200), read: () => text });

describe('logInfo', () => {
  it('reads the issue key, the kind of run and its start from a log name', () => {
    expect(logInfo(`ENG-12-author-${T}.log`)).toEqual({ key: 'ENG-12', kind: 'author', at: '2026-12-09T12:00:00.000Z' });
    expect(logInfo(`PAY-3-review-code-acct2-${T}.log`)).toMatchObject({ key: 'PAY-3', kind: 'review' });
    expect(logInfo(`ENG-12-fix3-${T}.log`)).toMatchObject({ key: 'ENG-12', kind: 'fix' });
    expect(logInfo(`issue-77-resume-${T}.log`)).toMatchObject({ key: 'issue-77', kind: 'resume' });
    expect(logInfo(`decision-scribe-${T}.log`)).toMatchObject({ key: 'decision-scribe', kind: 'decision-scribe' });
    expect(logInfo('orchestrator.log')).toBeNull();
  });
});

describe('runTokens', () => {
  it('takes the totals and cost from the result line', () => {
    expect(runTokens(['{"type":"system"}', assistant('m1', 7), result(1.25)].join('\n'), false))
      .toEqual({ runs: 1, input: 10, output: 20, cacheRead: 300, cacheWrite: 40, costUsd: 1.25 });
  });
  it('waits for a run that is still going', () => {
    expect(runTokens(assistant('m1', 7), false)).toBeNull();
  });
  it('adds up a stopped run from its messages, each message once, with no cost', () => {
    const log = [assistant('m1', 7), assistant('m1', 7), assistant('m2', 3), 'not json'].join('\n');
    expect(runTokens(log, true)).toEqual({ runs: 1, input: 10, output: 10, cacheRead: 200, cacheWrite: 0, costUsd: 0 });
  });
});

describe('collect', () => {
  it('records finished runs once, leaves running ones for later and skips non-run logs', () => {
    const seen = new Set<string>();
    const files = [
      file(`ENG-1-author-${T - 1000}.log`, result(2)),
      file(`ENG-2-author-${T - 1000}.log`, assistant('m1', 7)),
      file(`ENG-3-author-${T - QUIET_MS - 5000}.log`, assistant('m1', 7), QUIET_MS + 1000),
      file('orchestrator.log', 'hello'),
    ];
    const first = collect(files, seen, T);
    expect(first.map((r) => [r.key, r.costUsd])).toEqual([['ENG-1', 2], ['ENG-3', 0]]);
    expect(collect(files, seen, T)).toEqual([]);
    expect(seen.has(`ENG-2-author-${T - 1000}.log`)).toBe(false);
  });
  it('ignores logs past the retention, and prune drops old runs and names', () => {
    const old = `ENG-9-author-${T - KEEP_MS - 86_400_000}.log`;
    const seen = new Set([old, `ENG-1-author-${T}.log`]);
    expect(collect([file(old, result(1), KEEP_MS)], new Set(), T)).toEqual([]);
    const kept = prune([{ key: 'ENG-9', kind: 'author', at: new Date(T - KEEP_MS - 1).toISOString(), runs: 1, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 1 }], seen, T);
    expect(kept).toEqual([]);
    expect([...seen]).toEqual([`ENG-1-author-${T}.log`]);
  });
});

describe('collect catches up a little at a time', () => {
  it('reads at most `max` unseen logs per call', () => {
    const seen = new Set<string>();
    const files = Array.from({ length: 5 }, (_, i) => file(`ENG-${i}-author-${T - 1000}.log`, result(1)));
    expect(collect(files, seen, T, 2)).toHaveLength(2);
    expect(collect(files, seen, T, 2)).toHaveLength(2);
    expect(collect(files, seen, T, 2)).toHaveLength(1);
  });
});

describe('graph trial', () => {
  const bash = (id: string, command: string) =>
    JSON.stringify({ type: 'assistant', message: { id: `m-${id}`, content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });

  it('counts graph lookups once each, but not hooks, refreshes or other commands', () => {
    const log = [
      bash('t1', 'scripts/agent/graph.sh callers create_app'),
      bash('t1', 'scripts/agent/graph.sh callers create_app'),
      bash('t2', 'bash "$CLAUDE_PROJECT_DIR/scripts/agent/graph.sh" hook post-edit'),
      bash('t3', 'scripts/agent/graph.sh refresh'),
      bash('t4', 'cd apps/api && ../../scripts/agent/graph.sh query "where are refunds" --budget 1500'),
      bash('t5', 'rg graph.sh docs'),
      result(1),
    ].join('\n');
    expect(graphUse(log)).toEqual({ graphCalls: 2, graphOff: false });
  });

  it('reads the trial marker on the first line', () => {
    expect(graphUse([GRAPH_OFF_LINE, result(1)].join('\n'))).toEqual({ graphCalls: 0, graphOff: true });
  });

  it('puts every run of one issue on the same side, and roughly half the issues off', () => {
    expect(graphTrialOff('ENG-12-author')).toBe(graphTrialOff('ENG-12-review-code'));
    expect(graphTrialOff('ENG-12-fix2')).toBe(graphTrialOff('ENG-12-resume'));
    expect(graphTrialOff('decision-scribe')).toBe(false);
    const off = Array.from({ length: 200 }, (_, i) => graphTrialOff(`ENG-${i + 1}-author`)).filter(Boolean).length;
    expect(off).toBeGreaterThan(70);
    expect(off).toBeLessThan(130);
  });

  it('records graph use with each finished run', () => {
    const seen = new Set<string>();
    const log = [GRAPH_OFF_LINE, bash('t1', 'scripts/agent/graph.sh def main'), result(2)].join('\n');
    expect(collect([file(`ENG-9-author-${T - 1000}.log`, log)], seen, T)).toEqual([
      expect.objectContaining({ key: 'ENG-9', kind: 'author', costUsd: 2, graphCalls: 1, graphOff: true }),
    ]);
  });
});
