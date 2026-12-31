import { describe, expect, it } from 'vitest';
import { CLAIM_MS, REVIEWS_CONTEXT, RELEASED, REVIEW_SLOTS, SETTLE_MS, headsSeen, namedIssue, outsideCandidates, outsideRoom, readStatuses, reviewEnv, reviewState, signedOut, statusText, type CommitStatus, type OutsidePr } from './outside';
import { reviewerPrompt } from './reviewers';

const S1 = 'a'.repeat(40), S2 = 'b'.repeat(40);
const T0 = Date.parse('2026-12-29T04:00:00Z');
const rv = (verdict: 'pass' | 'fail' | 'running') => ({ pid: null, log: '', verdict });

describe('reviewState', () => {
  const pass = { spec: rv('pass'), ui: rv('pass'), code: rv('pass') };
  it('passes only when all three passed on this very head', () => {
    expect(reviewState(pass, S1, S1)).toBe('success');
    expect(reviewState(pass, S1, S2)).toBe('pending'); // a push after the reviews
    expect(reviewState(pass, null, S1)).toBe('pending');
  });
  it('waits for all three, then fails on one', () => {
    expect(reviewState({ spec: rv('pass'), code: rv('pass') }, S1, S1)).toBe('pending');
    expect(reviewState({ ...pass, spec: rv('fail'), ui: rv('running') }, S1, S1)).toBe('pending');
    const failed = { ...pass, code: rv('fail') };
    expect(reviewState(failed, S1, S1)).toBe('failure');
    expect(statusText('failure', 'mac', failed)).toBe('Failed: code review');
  });
});

describe('readStatuses', () => {
  let id = 0;
  const st = (state: string, host: string | null, min: number, context = REVIEWS_CONTEXT): CommitStatus => ({ id: ++id, context, state, description: host ? statusText('pending', host, {}) : 'x', created_at: new Date(T0 + min * 60_000).toISOString() });
  const at = (min: number) => T0 + min * 60_000;
  it('knows nothing about a commit without the status', () => {
    expect(readStatuses([], T0)).toEqual({ result: null, heldBy: null });
    expect(readStatuses([st('success', null, 0, 'ci-ok')], T0)).toEqual({ result: null, heldBy: null });
  });
  it('gives the commit to the first of two hosts, in any list order', () => {
    const a = st('pending', 'mac', 0), b = st('pending', 'cloud-1', 0);
    expect(readStatuses([b, a], at(1)).heldBy).toBe('mac');
  });
  it('frees a commit whose host went quiet, and lets the next host hold it', () => {
    const a = st('pending', 'mac', 0), late = CLAIM_MS / 60_000 + 1;
    expect(readStatuses([a], at(late)).heldBy).toBe(null);
    expect(readStatuses([a, st('pending', 'cloud-1', late)], at(late + 1)).heldBy).toBe('cloud-1');
  });
  it('gives a commit back at once when its host could not sign in to Claude', () => {
    const p = st('pending', 'mac', 0), back = { ...st('pending', null, 1), description: RELEASED };
    expect(readStatuses([back, p], at(2))).toEqual({ result: null, heldBy: null });
    expect(readStatuses([st('pending', 'cloud-1', 3), back, p], at(4)).heldBy).toBe('cloud-1');
  });
  it('keeps the hold of a host that refreshes it', () => {
    expect(readStatuses([st('pending', 'mac', 0), st('pending', 'mac', 100)], at(180)).heldBy).toBe('mac');
  });
  it('reads the latest result, and drops it when a new review starts', () => {
    const p = st('pending', 'mac', 0), f = st('failure', null, 5);
    expect(readStatuses([f, p], at(6))).toEqual({ result: 'failure', heldBy: null });
    expect(readStatuses([st('pending', 'mac', 7), f, p], at(8))).toEqual({ result: null, heldBy: 'mac' });
  });
});

describe('outsideCandidates', () => {
  const pr = (number: number, o: Partial<OutsidePr> = {}): OutsidePr => ({ number, draft: false, branch: `b${number}`, sha: S1, labels: [], sameRepo: true, ...o });
  const pick = (prs: OutsidePr[], o: { owned?: number[]; ownedBranches?: string[]; age?: number } = {}) => outsideCandidates({
    prs, owned: o.owned ?? [], ownedBranches: o.ownedBranches ?? [], now: T0, hold: 'mc:hold', queue: 'mc:merge',
    seen: Object.fromEntries(prs.map((p) => [p.number, { sha: S1, at: T0 - (o.age ?? SETTLE_MS) }])),
  }).map((p) => p.number);
  it('takes PRs waiting to merge first, then the oldest', () => {
    expect(pick([pr(9), pr(5), pr(7, { labels: ['mc:merge'] })])).toEqual([7, 5, 9]);
  });
  it('leaves out drafts, held PRs, forks and PRs of its own agents', () => {
    expect(pick([pr(1, { draft: true }), pr(2, { labels: ['mc:hold'] }), pr(3, { sameRepo: false }), pr(4), pr(5)], { owned: [4], ownedBranches: ['b5'] })).toEqual([]);
  });
  it('waits until the head stands still', () => {
    expect(pick([pr(1)], { age: SETTLE_MS - 1 })).toEqual([]);
    expect(pick([pr(1, { sha: S2 })])).toEqual([]);
  });
  it('starts the wait again on a push and forgets closed PRs', () => {
    const before = { 1: { sha: S1, at: 5 }, 2: { sha: S1, at: 5 }, 3: { sha: S1, at: 5 } };
    expect(headsSeen(before, [{ number: 1, sha: S1 }, { number: 2, sha: S2 }], 9)).toEqual({ 1: { sha: S1, at: 5 }, 2: { sha: S2, at: 9 } });
  });
});

describe('the rest', () => {
  it('knows a sign-in failure from a review that mentions one', () => {
    expect(signedOut('Failed to authenticate: OAuth session expired and could not be refreshed')).toBe(true);
    expect(signedOut('The login page shows "invalid api key" when … ' + 'x'.repeat(300))).toBe(false);
    expect(signedOut(null)).toBe(false);
  });
  it('finds the issue a PR names', () => {
    expect(namedIssue('Part of #12\n\ntext')).toBe(12);
    expect(namedIssue('Closes #7, see #9')).toBe(7);
    expect(namedIssue('see #9')).toBe(null);
    expect(namedIssue(null)).toBe(null);
  });
  it('leaves a quarter of the hourly budget to the host\'s own agents', () => {
    expect(outsideRoom(42, 3, 60)).toBe(true);
    expect(outsideRoom(43, 3, 60)).toBe(false);
  });
  it('gives each review slot its own ports, apart from the 14 agent slots', () => {
    const ports = (n: number) => [...new Set([...reviewEnv(n, 1).matchAll(/_PORT=(\d+)/g)].map((m) => m[1]))];
    const all = [...Array.from({ length: 14 }, (_, i) => i + 1), ...REVIEW_SLOTS].flatMap(ports);
    expect(new Set(all).size).toBe(all.length);
  });
  it('tells a reviewer when a PR names no issue', () => {
    const o = { repo: 'a/b', title: 'T', pr: 5, sha: S1, base: 'origin/main', sources: ['x.md'], scratch: '/tmp/x' };
    expect(reviewerPrompt('spec', { ...o, issue: 5, outside: true })).toContain('names no issue');
    expect(reviewerPrompt('spec', { ...o, issue: 4, outside: true })).toContain('issue #4');
    expect(reviewerPrompt('spec', { ...o, issue: 4 })).toContain('meant to resolve issue #4');
  });
});
