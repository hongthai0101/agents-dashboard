import { describe, expect, it } from 'vitest';
import { step, type Observation, type Run } from './plan';

const lim = { maxFixRounds: 2, stallMinutes: 30 };
const pr = { number: 90, state: 'open' as const, headSha: 'abc1234def' };
const run = (o: Partial<Run> = {}): Run => ({
  issue: 7, key: 'PAY-3', title: 'PAY-3: Retry', name: 'a-1', branch: 'b', dir: '/w', state: 'repair-queued', round: 1, since: '', sessionId: 's',
  log: '', pid: null, pr: 90, reviewedSha: pr.headSha, reviews: {}, ...o,
});
const obs = (o: Partial<Observation> = {}): Observation => ({
  authorAlive: false, authorResult: null, quietMinutes: 0, issueClosed: false, pr, ci: { ok: false, failing: ['web'] }, reviewers: {}, ...o,
});

describe('step: a paused issue (mc:paused)', () => {
  it('ends the run and frees its slot once the agent has stopped, keeping its PR', () => {
    const [a] = step(run(), obs({ paused: true }), lim);
    expect(a).toMatchObject({ do: 'finish', log: 'paused' });
    expect((a as { note: string }).note).toContain('PR #90 stays open');
  });
  it('waits for a running agent to stop first', () => {
    expect(step(run({ state: 'working', pr: null }), obs({ paused: true, authorAlive: true, pr: null }), lim)).toEqual([]);
  });
  it('ends a run that has no PR yet too', () => {
    expect(step(run({ state: 'working', pr: null }), obs({ paused: true, pr: null }), lim)[0]).toMatchObject({ do: 'finish', log: 'paused' });
  });
  it('ends a needs-you run whose PR was closed, so it stops holding a slot', () => {
    const closed = { ...pr, state: 'closed' as const };
    const [a] = step(run({ state: 'needs-you' }), obs({ paused: true, pr: closed }), lim);
    expect(a).toMatchObject({ do: 'finish', log: 'paused' });
    expect((a as { note: string }).note).not.toContain('stays open');
  });
  it('still leaves an unpaused needs-you run with a closed PR for the maintainer', () => {
    expect(step(run({ state: 'needs-you' }), obs({ pr: { ...pr, state: 'closed' as const } }), lim)).toEqual([]);
  });
  it('leaves a run that is not paused alone', () => {
    expect(step(run(), obs(), lim)[0]).not.toMatchObject({ do: 'finish' });
  });
});
