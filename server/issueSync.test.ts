import { describe, expect, it } from 'vitest';
import type { RawIssue } from '../shared/types';
import { IssueSync, type IssueSource, type IssueState } from './issueSync';

const raw = (number: number, state: IssueState, title = 'x'): RawIssue => ({
  number, title, body: '', state, labels: [], milestone: null, assignees: [], comments: 0, pull_request: null,
  metrics: { loc: 0, tests: 0, failing: 0 }, days_in_status: 1, project_status: null,
});
const PAGE = 50, MIN = 60_000;

/** A fake code host: holds issues with an updated time, 50 to a page. Each request takes `ms`. */
function fakeHost(clock: { t: number }, ms = 0) {
  const db = new Map<number, { i: RawIssue; at: number }>();
  const calls: string[] = [];
  const host = { linkedNow: [] as number[], fail: null as Error | null, roomy: true };
  const step = (what: string) => { calls.push(what); clock.t += ms; if (host.fail) throw host.fail; };
  const pages = (list: RawIssue[], cursor: string | null) => {
    const from = Number(cursor ?? 0);
    return { issues: list.slice(from, from + PAGE), next: from + PAGE < list.length ? String(from + PAGE) : null, total: list.length };
  };
  const src: IssueSource = {
    page: async (state, cursor) => { step(state); return pages([...db.values()].filter(({ i }) => i.state === state).map(({ i }) => i).sort((a, b) => a.number - b.number), cursor); },
    changed: async (since, cursor) => { step('changed'); return pages([...db.values()].filter(({ at }) => at >= Date.parse(since)).sort((a, b) => a.at - b.at).map(({ i }) => i), cursor); },
    linked: async () => { step('linked'); return host.linkedNow; },
    byNumber: async (ns) => { step('byNumber'); return ns.flatMap((n) => (db.has(n) ? [db.get(n)!.i] : [])); },
    roomy: () => host.roomy,
  };
  return { put: (i: RawIssue) => { db.set(i.number, { i, at: clock.t }); }, quiet: (i: RawIssue) => { db.set(i.number, { i, at: db.get(i.number)!.at }); }, drop: (n: number) => { db.delete(n); }, src, calls, host };
}

function setup(closed = 400, open = 50, ms = 0) {
  const clock = { t: Date.parse('2026-12-01T00:00:00Z') };
  const gh = fakeHost(clock, ms);
  for (let n = 1; n <= closed; n++) gh.put(raw(n, 'closed'));
  for (let n = closed + 1; n <= closed + open; n++) gh.put(raw(n, 'open'));
  clock.t += 86_400_000; // the app starts a day after these issues last changed
  return { clock, gh, sync: new IssueSync(30 * MIN, () => clock.t) };
}

describe('IssueSync', () => {
  it('reads everything on the first load', async () => {
    const { gh, sync } = setup();
    const r = await sync.load('o/r', gh.src);
    expect(r).toMatchObject({ complete: true, total: 450, calls: 9 });
    expect(r.issues).toHaveLength(450);
  });

  it('on refresh reads the few open issues and only what changed', async () => {
    const { clock, gh, sync } = setup();
    await sync.load('o/r', gh.src);
    clock.t += MIN;
    const r = await sync.load('o/r', gh.src);
    expect(r.issues).toHaveLength(450);
    expect(r.calls).toBe(2);
  });

  it('picks up an issue that was closed, edited, reopened or added since the last sync', async () => {
    const { clock, gh, sync } = setup();
    await sync.load('o/r', gh.src);
    clock.t += MIN;
    gh.put(raw(401, 'closed')); gh.put(raw(7, 'closed', 'renamed')); gh.put(raw(8, 'open')); gh.put(raw(451, 'open'));
    clock.t += MIN;
    const r = await sync.load('o/r', gh.src);
    const by = new Map(r.issues.map((i) => [i.number, i]));
    expect(r.issues).toHaveLength(451);
    expect(by.get(401)!.state).toBe('closed');
    expect(by.get(7)!.title).toBe('renamed');
    expect(by.get(8)!.state).toBe('open');
    expect(r.issues.map((i) => i.number)).toEqual([...by.keys()].sort((a, b) => a - b));
  });

  it('forgets a deleted issue at the next sweep, but not one that arrived while sweeping', async () => {
    const { clock, gh, sync } = setup();
    await sync.load('o/r', gh.src);
    gh.drop(402); gh.drop(5);
    clock.t += MIN;
    const soon = await sync.load('o/r', gh.src);
    expect(soon.issues.some((i) => i.number === 402)).toBe(false); // open issues are swept on every load here
    expect(soon.issues.some((i) => i.number === 5)).toBe(true);
    clock.t += 31 * MIN;
    expect((await sync.load('o/r', gh.src)).issues.some((i) => i.number === 5)).toBe(false);
  });

  describe('with thousands of issues', () => {
    // 6,000 issues are 120 pages; at half a second each, one request for them all would take a minute.
    const big = () => setup(4_000, 2_000, 500);

    it('reads them over several short loads, open ones and closed ones side by side, each issue once', async () => {
      const { clock, gh, sync } = big();
      let loads = 0, r;
      do {
        const t = clock.t;
        r = await sync.load('o/r', gh.src);
        expect(clock.t - t).toBeLessThanOrEqual(10_000);
        expect(r.total).toBe(6_000);
        if (!loads) expect(new Set(r.issues.map((i) => i.state))).toEqual(new Set(['open', 'closed']));
        loads++;
      } while (!r.complete && loads < 50);
      expect(r.complete).toBe(true);
      expect(r.issues).toHaveLength(6_000);
      expect(gh.calls.filter((c) => c === 'open' || c === 'closed')).toHaveLength(120);
    });

    it('a poll then costs a couple of requests, and a day of polling stays far below the hourly allowance', async () => {
      const { clock, gh, sync } = big();
      while (!(await sync.load('o/r', gh.src)).complete);
      clock.t += MIN;
      const r = await sync.load('o/r', gh.src);
      expect(r.calls).toBeLessThanOrEqual(3);
      const before = gh.calls.length;
      for (let m = 0; m < 24 * 60; m++) { clock.t += MIN; await sync.load('o/r', gh.src); }
      expect((gh.calls.length - before) / 24).toBeLessThan(700); // GitHub allows 5,000 points an hour
    });

    it('carries on in a new process from the saved part of a first read', async () => {
      const { clock, gh, sync } = big();
      await sync.load('o/r', gh.src);
      const used = gh.calls.length;
      const saved = JSON.parse(JSON.stringify(sync.snapshot('o/r')));
      const next = new IssueSync(30 * MIN, () => clock.t);
      expect(next.restore('o/r', saved)).toBe(true);
      while (!(await next.load('o/r', gh.src)).complete);
      expect(gh.calls.filter((c) => c === 'open' || c === 'closed')).toHaveLength(120);
      expect(used).toBeGreaterThan(0);
      expect(next.known('o/r')!.issues).toHaveLength(6_000);
    });

    it('reads an issue again when only its pull request changed', async () => {
      const { clock, gh, sync } = big();
      while (!(await sync.load('o/r', gh.src)).complete);
      clock.t += 10 * MIN;
      gh.quiet({ ...raw(4_100, 'open'), pull_request: { number: 9, state: 'open', merged: false, draft: false } as RawIssue['pull_request'] });
      gh.host.linkedNow = [4_100];
      await sync.load('o/r', gh.src);
      expect(sync.issue('o/r', 4_100)!.pull_request?.number).toBe(9);
    });

    it('leaves sweeps for later when little of the allowance is left', async () => {
      const { clock, gh, sync } = big();
      while (!(await sync.load('o/r', gh.src)).complete);
      clock.t += 24 * 60 * MIN;
      gh.host.roomy = false;
      expect((await sync.load('o/r', gh.src)).calls).toBeLessThanOrEqual(3);
    });
  });

  it('a failed page keeps what was read, and the next load carries on', async () => {
    const { gh, sync } = setup(4_000, 2_000, 500);
    await sync.load('o/r', gh.src);
    const had = sync.known('o/r')!.issues.length;
    gh.host.fail = new Error('504');
    await expect(sync.load('o/r', gh.src)).rejects.toThrow('504');
    expect(sync.known('o/r')!.issues).toHaveLength(had);
    gh.host.fail = null;
    while (!(await sync.load('o/r', gh.src)).complete);
    expect(sync.known('o/r')!.issues).toHaveLength(6_000);
  });

  it('a page that has to be asked again is not taken for the end of the list', async () => {
    const { gh, sync } = setup();
    let first = true;
    const src: IssueSource = { ...gh.src, page: (s, c) => (first ? (first = false, Promise.resolve({ issues: [], next: c, again: true })) : gh.src.page(s, c)) };
    expect((await sync.load('o/r', src)).complete).toBe(false);
    const r = await sync.load('o/r', src);
    expect(r).toMatchObject({ complete: true, total: 450 });
  });

  it('loads at the same time share one read', async () => {
    const { gh, sync } = setup();
    const [a, b] = await Promise.all([sync.load('o/r', gh.src), sync.load('o/r', gh.src)]);
    expect(a).toBe(b);
    expect(gh.calls).toHaveLength(9);
  });

  it('a repository without issues is complete', async () => {
    const { gh, sync } = setup(0, 0);
    expect(await sync.load('o/r', gh.src)).toMatchObject({ issues: [], complete: true, total: 0 });
  });

  it('a restarted process restored from a snapshot reads only what changed, and sees changes made meanwhile', async () => {
    const { clock, gh, sync } = setup();
    await sync.load('o/r', gh.src);
    const saved = JSON.parse(JSON.stringify(sync.snapshot('o/r')));
    clock.t += 5 * MIN;
    gh.put(raw(3, 'closed', 'edited while the app slept'));
    const next = new IssueSync(30 * MIN, () => clock.t);
    expect(next.restore('o/r', saved)).toBe(true);
    const r = await next.load('o/r', gh.src);
    expect(r).toMatchObject({ complete: true, calls: 2 });
    expect(r.issues.find((i) => i.number === 3)!.title).toBe('edited while the app slept');
  });

  it('ignores a malformed snapshot, one from an older version, or one for a repository already in memory', async () => {
    const { gh, sync } = setup();
    expect(sync.restore('o/r', { v: 2 })).toBe(false);
    expect(sync.restore('o/r', null)).toBe(false);
    expect(sync.restore('o/r', { v: 1, closed: [], syncedAt: 0, fullAt: 0 })).toBe(false);
    expect(sync.has('o/r')).toBe(false);
    await sync.load('o/r', gh.src);
    expect(sync.restore('o/r', sync.snapshot('o/r'))).toBe(false);
  });
});
