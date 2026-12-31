import { describe, expect, it } from 'vitest';
import { dispatchCandidates, ejectedFromQueue, failedQueueJobs, queueRuns, givesUpLock, fastLane, failingChecks, holdExpired, rankRepairs, repairTurn, repairTurns, step, type Observation, type Run } from './plan';

const lim = { maxFixRounds: 2, stallMinutes: 30 };
const pr = { number: 90, state: 'open' as const, headSha: 'abc1234def' };
const passed = Object.fromEntries(['spec', 'ui', 'code'].map((k) => [k, { pid: null, log: '', verdict: 'pass' as const, findings: [] }]));
const run = (o: Partial<Run> = {}): Run => ({
  issue: 7, key: 'PAY-3', title: 'PAY-3: Retry', name: 'a-1', branch: 'b', dir: '/w', state: 'ready', round: 2, since: '', sessionId: 's',
  log: '', pid: null, pr: 90, reviewedSha: pr.headSha, reviews: passed, ...o,
});
const obs = (o: Partial<Observation> = {}): Observation => ({
  authorAlive: false, authorResult: null, quietMinutes: 0, issueClosed: false, pr, ci: { ok: true, failing: [] }, reviewers: {}, ...o,
});

describe('step: merge conflicts', () => {
  it('sends a ready PR that now conflicts straight back to its agent, outside the repair queue and using no fix round', () => {
    const [a] = step(run(), obs({ conflict: true }), lim);
    expect(a).toMatchObject({ do: 'resume', repair: false, nextRound: false });
    expect((a as { prompt: string }).prompt).toContain('Merge conflict with the base branch');
    expect((a as { prompt: string }).prompt).toContain('never rebase or force-push');
  });
  it('marks review and CI fix rounds as repairs too', () => {
    const [a] = step(run({ round: 0, state: 'reviewing' }), obs({ ci: { ok: false, failing: ['web'] } }), lim);
    expect(a).toMatchObject({ do: 'resume', repair: true, nextRound: true });
  });
  it('still hands a PR to the maintainer after its last fix round, naming the conflict', () => {
    expect(step(run(), obs({ conflict: true, ci: { ok: false, failing: ['web'] } }), lim))
      .toEqual([{ do: 'state', state: 'needs-you', note: 'Still failing after 2 fix rounds: CI, merge conflict.' }]);
  });
});

describe('rankRepairs: which failing PR to fix first', () => {
  it('puts an issue labelled next:N ahead of everything else', () => {
    expect(rankRepairs([{ issue: 13, pr: 3, files: ['c.ts'], blocks: 2 }, { issue: 139, pr: 9, files: ['c.ts'], blocks: 0, rank: 1 }], [])).toEqual([139, 13]);
  });
  const open = [{ number: 1, files: ['a.ts', 'b.ts'] }, { number: 2, files: ['b.ts'] }, { number: 3, files: ['c.ts'] }, { number: 4, files: ['z.ts'] }];
  it('fixes first what other issues are blocked by', () => {
    expect(rankRepairs([{ issue: 11, pr: 1, files: ['a.ts'], blocks: 0 }, { issue: 13, pr: 3, files: ['c.ts'], blocks: 2 }], open)).toEqual([13, 11]);
  });
  it('then the PR whose files overlap least with the other open PRs', () => {
    expect(rankRepairs([{ issue: 11, pr: 1, files: ['a.ts', 'b.ts'], blocks: 0 }, { issue: 13, pr: 3, files: ['c.ts'], blocks: 0 }], open)).toEqual([13, 11]);
  });
  it('then the oldest PR', () => {
    expect(rankRepairs([{ issue: 14, pr: 4, files: ['z.ts'], blocks: 0 }, { issue: 13, pr: 3, files: ['c.ts'], blocks: 0 }], open)).toEqual([13, 14]);
  });
});

describe('repairTurn: one agent at a time, across hosts', () => {
  it('holds everything while the base branch is red', () => {
    const t = repairTurn({ holders: [], mine: [7], ranked: [7], mainFailing: ['web'] });
    expect(t).toMatchObject({ allow: null, take: null });
    expect(t.why).toContain('web');
  });
  it('lets only the PR holding the lock be fixed until it is merged', () => {
    expect(repairTurn({ holders: [7], mine: [7, 8], ranked: [8], mainFailing: [] })).toMatchObject({ allow: 7, take: null });
    expect(repairTurn({ holders: [5], mine: [7, 8], ranked: [7, 8], mainFailing: [] })).toMatchObject({ allow: null, take: null });
  });
  it('settles a race between hosts on the lowest issue number', () => {
    expect(repairTurn({ holders: [9, 5], mine: [9], ranked: [9], mainFailing: [] })).toMatchObject({ allow: null });
    expect(repairTurn({ holders: [9, 5], mine: [5], ranked: [], mainFailing: [] })).toMatchObject({ allow: 5 });
  });
  it('takes the lock for its best-ranked repair when no one holds it', () => {
    expect(repairTurn({ holders: [], mine: [7, 8], ranked: [8, 7], mainFailing: [] })).toMatchObject({ allow: 8, take: 8 });
    expect(repairTurn({ holders: [], mine: [7], ranked: [], mainFailing: [] })).toMatchObject({ allow: null, take: null });
  });
});

describe('repairTurns: several lanes, never two fixes on the same files', () => {
  const files = { 5: ['a.ts'], 7: ['b.ts'], 8: ['a.ts', 'c.ts'], 9: ['d.ts'] };
  it('with one lane behaves like repairTurn', () => {
    expect(repairTurns({ holders: [7], mine: [7, 8], ranked: [8], mainFailing: [], lanes: 1, files })).toMatchObject({ allow: [7], take: [] });
    expect(repairTurns({ holders: [], mine: [7, 8], ranked: [8, 7], mainFailing: [], lanes: 1, files })).toMatchObject({ allow: [8], take: [8] });
  });
  it('holds everything while the base branch is red', () => {
    expect(repairTurns({ holders: [], mine: [7], ranked: [7], mainFailing: ['web'], lanes: 3, files })).toMatchObject({ allow: [], take: [] });
  });
  it('fills free lanes with repairs whose files touch no other fix', () => {
    // #5 (a.ts) holds a lane on another host; #8 also touches a.ts so it waits; #7 and #9 can go.
    const t = repairTurns({ holders: [5], mine: [7, 8, 9], ranked: [8, 7, 9], mainFailing: [], lanes: 3, files });
    expect(t.take).toEqual([7, 9]);
    expect(t.allow).toEqual([7, 9]);
  });
  it('keeps the lanes it holds and takes no more than the free ones', () => {
    expect(repairTurns({ holders: [7, 9], mine: [7, 9, 8], ranked: [8], mainFailing: [], lanes: 2, files })).toMatchObject({ allow: [7, 9], take: [] });
  });
  it('settles a race beyond the lane count on the lowest issue numbers', () => {
    expect(repairTurns({ holders: [9, 7, 5], mine: [9], ranked: [], mainFailing: [], lanes: 2, files })).toMatchObject({ allow: [] });
    expect(repairTurns({ holders: [9, 7, 5], mine: [7], ranked: [], mainFailing: [], lanes: 2, files })).toMatchObject({ allow: [7] });
  });
});

describe('holdExpired: a lane is given back when it has been held too long without a fix running', () => {
  const now = Date.parse('2026-11-30T23:00:00Z');
  it('gives it back after the limit while its PR is only being reviewed or waits', () => {
    expect(holdExpired({ since: now - 46 * 60_000, state: 'reviewing', maxMinutes: 45, others: 2, now })).toBe(true);
  });
  it('keeps it while the agent is fixing, inside the limit, with nobody waiting, or with no limit set', () => {
    expect(holdExpired({ since: now - 90 * 60_000, state: 'fixing', maxMinutes: 45, others: 2, now })).toBe(false);
    expect(holdExpired({ since: now - 10 * 60_000, state: 'reviewing', maxMinutes: 45, others: 2, now })).toBe(false);
    expect(holdExpired({ since: now - 90 * 60_000, state: 'reviewing', maxMinutes: 45, others: 0, now })).toBe(false);
    expect(holdExpired({ since: now - 90 * 60_000, state: 'reviewing', maxMinutes: undefined, others: 2, now })).toBe(false);
  });
});

describe('failingChecks', () => {
  it('lists the failed and timed-out checks of a commit, once each', () => {
    expect(failingChecks([
      { name: 'web', status: 'completed', conclusion: 'failure' }, { name: 'web', status: 'completed', conclusion: 'failure' },
      { name: 'api', status: 'completed', conclusion: 'success' }, { name: 'e2e', status: 'in_progress', conclusion: null },
      { name: 'contract', status: 'completed', conclusion: 'timed_out' }, { name: 'codeql', status: 'completed', conclusion: 'skipped' },
    ])).toEqual(['web', 'contract']);
  });
});

describe('fastLane: a next:N issue does not wait for the repair lock', () => {
  it('lets a priority PR be fixed at once, unless the base branch is red', () => {
    expect(fastLane(['module:auth', 'next:2'], [])).toBe(true);
    expect(fastLane(['module:auth'], [])).toBe(false);
    expect(fastLane(['next:2'], ['main: ci-ok'])).toBe(false);
  });
});

describe('givesUpLock: a lock holder nobody is fixing', () => {
  it('releases the repair lock when its agent stalls or it needs the maintainer, and keeps it while fixing or in review', () => {
    expect(givesUpLock('stalled')).toBe(true);
    expect(givesUpLock('needs-you')).toBe(true);
    expect(givesUpLock('fixing')).toBe(false);
    expect(givesUpLock('reviewing')).toBe(false);
    expect(givesUpLock('ready')).toBe(false);
  });
});

describe('step: the merge queue took a ready PR out', () => {
  const ejected = { checks: ['migrations', 'api', 'ci-ok'], detail: 'ERROR [alembic.util.messaging] Multiple head revisions are present' };
  it('sends it straight to its agent with the failed queue run, outside the repair queue and using no fix round', () => {
    const [a] = step(run(), obs({ ejected }), lim);
    expect(a).toMatchObject({ do: 'resume', eject: pr.headSha, nextRound: false });
    expect((a as { repair?: boolean }).repair).toBeFalsy();
    expect((a as { prompt: string }).prompt).toContain('migrations, api, ci-ok');
    expect((a as { prompt: string }).prompt).toContain('Multiple head revisions');
    expect((a as { prompt: string }).prompt).toContain('merge it into your branch');
  });
  it('stops for the maintainer when the queue takes the same head out a second time', () => {
    expect(step(run({ ejectedSha: pr.headSha }), obs({ ejected }), lim)[0]).toMatchObject({ do: 'state', state: 'needs-you' });
  });
  it('goes to the agent again for a new head', () => {
    expect(step(run({ ejectedSha: 'older' }), obs({ ejected }), lim)[0]).toMatchObject({ do: 'resume', eject: pr.headSha });
  });
});

describe('ejectedFromQueue', () => {
  const t = (m: number) => new Date(Date.UTC(2026, 11, 2, 1, m)).toISOString();
  const since = Date.parse(t(30));
  it('is true when the last queue event is a removal after the PR was queued', () => {
    expect(ejectedFromQueue([{ event: 'added_to_merge_queue', created_at: t(31) }, { event: 'commented', created_at: t(35) }, { event: 'removed_from_merge_queue', created_at: t(43) }], since)).toBe(true);
  });
  it('is false while the PR is in the queue, and for a removal before it was queued again', () => {
    expect(ejectedFromQueue([{ event: 'removed_from_merge_queue', created_at: t(10) }, { event: 'added_to_merge_queue', created_at: t(31) }], since)).toBe(false);
    expect(ejectedFromQueue([{ event: 'added_to_merge_queue', created_at: t(1) }, { event: 'removed_from_merge_queue', created_at: t(10) }], since)).toBe(false);
    expect(ejectedFromQueue([], since)).toBe(false);
  });
});

describe('dispatchCandidates: what auto-dispatch may queue', () => {
  const i = (number: number, labels: string[], o: Partial<Parameters<typeof dispatchCandidates>[0][number]> = {}) => ({ number, labels, assignees: 0, openSubIssues: 0, milestone: 2, milestoneTitle: 'M1 · MVP', ...o });
  it('leaves out claimed, assigned, queued, paused, parent, design, agent-state and excluded issues', () => {
    expect(dispatchCandidates([
      i(1, ['status:in-progress']), i(2, [], { assignees: 1 }), i(3, ['mc:queued']), i(4, ['mc:paused']), i(5, [], { openSubIssues: 2 }),
      i(6, ['type:design']), i(7, ['agent-state:needs-you']), i(8, ['module:payments']), i(9, [], { isPr: true }), i(10, ['module:funnels']),
    ], { exclude: ['module:payments'] })).toEqual([10]);
  });
  it("leaves out issues in one host's own queue", () => {
    expect(dispatchCandidates([i(1, ['mc:queued:dana']), i(2, [])], {})).toEqual([2]);
  });
  it('ranks next:N first, then the milestone, then priority, then the oldest', () => {
    expect(dispatchCandidates([
      i(20, ['priority:P1']), i(21, ['priority:P0']), i(22, ['priority:P0'], { milestone: 5 }), i(23, ['priority:P2', 'next:1']), i(19, ['priority:P1']),
    ], {})).toEqual([23, 21, 19, 20, 22]);
  });
  it('can be limited to milestones by title prefix', () => {
    expect(dispatchCandidates([i(1, [], { milestoneTitle: 'M2 · P1' }), i(2, []), i(3, [], { milestoneTitle: null })], { milestones: ['M1'] })).toEqual([2]);
  });
});

describe('the queue run a PR failed in', () => {
  const run = (id: number, pr: number, conclusion: string | null, minute: number) => ({ id, head_branch: `gh-readonly-queue/main/pr-${pr}-abc`, conclusion, created_at: `2026-12-21T10:${minute}:00Z` });
  const job = (id: number, name: string, conclusion: string, ...steps: string[]) => ({ id, name, conclusion, steps: steps.map((s) => ({ conclusion: s })) });

  it('reads failed and cancelled runs of that PR, newest first', () => {
    const runs = [run(1, 12, 'failure', 10), run(2, 12, 'cancelled', 30), run(3, 12, 'success', 40), run(4, 123, 'failure', 50), run(5, 12, null, 55)];
    expect(queueRuns(runs, 12).map((r) => r.id)).toEqual([2, 1]);
  });

  it('names the job that failed, not the jobs it stopped', () => {
    const jobs = [job(1, 'api (3)', 'cancelled', 'success', 'failure', 'success'), job(2, 'e2e (1)', 'cancelled', 'cancelled'), job(3, 'ci-ok', 'failure', 'failure')];
    expect(failedQueueJobs(jobs).map((j) => j.name)).toEqual(['api (3)', 'ci-ok']);
  });

  it('finds no failure in a group GitHub cancelled to rebuild it', () => {
    expect(failedQueueJobs([job(1, 'api (1)', 'cancelled', 'cancelled'), job(2, 'ci-ok', 'failure', 'failure')])).toEqual([]);
  });
});
