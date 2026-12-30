import { describe, expect, it } from 'vitest';
import type { RawJob } from '../shared/speed';
import { SpeedSync, type RawRun, type SpeedSource } from './speedSync';

const NOW = Date.parse('2026-12-21T18:00:00Z'), DAY = 86_400_000;
const iso = (t: number) => new Date(t).toISOString();
const run = (id: number, at: number, over: Partial<RawRun> = {}): RawRun => ({ id, name: 'ci', status: 'completed', conclusion: 'success', run_attempt: 1, created_at: iso(at), run_started_at: iso(at), updated_at: iso(at + 600_000), ...over });
const job = (at: number): RawJob => ({ name: 'web', conclusion: 'success', started_at: iso(at), completed_at: iso(at + 300_000) });

function fake(runs: RawRun[], over: Partial<SpeedSource> = {}) {
  const calls = { days: [] as string[], jobs: [] as number[], since: [] as string[] };
  const src: SpeedSource = {
    async runs(event, day) { calls.days.push(`${event} ${day}`); return event === 'pull_request' ? runs.filter((r) => r.created_at.startsWith(day)) : []; },
    async jobs(id) { calls.jobs.push(id); return [job(Date.parse(runs.find((r) => r.id === id)!.run_started_at))]; },
    async prs(since) { calls.since.push(since); return [{ number: 1, mergedAt: iso(NOW), closedAt: iso(NOW) }]; },
    left: () => 5000, ...over,
  };
  return { src, calls };
}

describe('SpeedSync', () => {
  it('reads each finished run once, and later lists only the days that can still change', async () => {
    const clock = { t: NOW };
    const sync = new SpeedSync(() => clock.t);
    const { src, calls } = fake([run(1, NOW - 5 * DAY), run(2, NOW - 3600_000), run(3, NOW - 60_000, { status: 'in_progress', conclusion: null })]);
    const a = await sync.load('o/r', src);
    expect(a.payload).toMatchObject({ read: 2, total: 2, merged: [1, 0], errors: [] });
    expect(calls.jobs.sort()).toEqual([1, 2]);
    expect(calls.days).toHaveLength(28);

    calls.days.length = 0; calls.jobs.length = 0;
    expect((await sync.load('o/r', src)).changed).toBe(false);
    expect(calls).toMatchObject({ days: [], jobs: [] });

    clock.t += 6 * 60_000;
    await sync.load('o/r', src);
    expect([...new Set(calls.days.map((d) => d.split(' ')[1]))]).toEqual(['2026-12-21', '2026-12-20']);
    expect(calls.jobs).toEqual([]);
    expect(Date.parse(calls.since[1])).toBeGreaterThan(NOW - DAY);
  });

  it('reads a run again after a re-run', async () => {
    const clock = { t: NOW };
    const sync = new SpeedSync(() => clock.t);
    const runs = [run(1, NOW - 3600_000, { conclusion: 'failure' })];
    const { src, calls } = fake(runs);
    await sync.load('o/r', src);
    runs[0] = { ...runs[0], run_attempt: 2, conclusion: 'success' };
    clock.t += 6 * 60_000;
    expect((await sync.load('o/r', src)).payload.ciPass[0]).toBe(100);
    expect(calls.jobs).toEqual([1, 1]);
  });

  it('stops when its time is up and carries on in the next load, newest runs first', async () => {
    const clock = { t: NOW };
    const sync = new SpeedSync(() => clock.t, 1000);
    const runs = Array.from({ length: 40 }, (_, i) => run(i + 1, NOW - 3600_000));
    const { src, calls } = fake(runs);
    const jobs = src.jobs;
    src.jobs = async (id) => { clock.t += 100; return jobs(id); };
    const a = await sync.load('o/r', src);
    expect(a.payload.read).toBeLessThan(40);
    expect(calls.jobs[0]).toBe(40);
    let p = a.payload;
    for (let i = 0; i < 10 && p.read < p.total; i++) p = (await sync.load('o/r', src)).payload;
    expect(p.read).toBe(40);
    expect(new Set(calls.jobs).size).toBe(calls.jobs.length);
  });

  it('lists the remaining days in the next load when listing takes too long', async () => {
    const clock = { t: NOW };
    const sync = new SpeedSync(() => clock.t, 1000);
    const { src } = fake([run(1, NOW - 12 * DAY), run(2, NOW)]);
    const list = src.runs;
    src.runs = async (event, day) => { clock.t += 100; return list(event, day); };
    let p = (await sync.load('o/r', src)).payload;
    expect(p).toMatchObject({ more: true, total: 1 });
    for (let i = 0; i < 10 && p.more; i++) p = (await sync.load('o/r', src)).payload;
    expect(p).toMatchObject({ more: false, read: 2, total: 2 });
  });

  it('leaves requests for the rest of the app', async () => {
    const { src, calls } = fake([run(1, NOW)], { left: () => 100 });
    expect((await new SpeedSync(() => NOW).load('o/r', src)).payload).toMatchObject({ paused: true, read: 0, total: 1 });
    expect(calls.jobs).toEqual([]);
  });

  it('still shows PR numbers when the token cannot read Actions, and says what to change', async () => {
    const { src } = fake([], { runs: async () => { throw new Error('GitHub returned 403 for /repos/o/r/actions/runs. Resource not accessible by personal access token'); } });
    const { payload } = await new SpeedSync(() => NOW).load('o/r', src);
    expect(payload.merged[0]).toBe(1);
    expect(payload.ciPass[0]).toBeNull();
    expect(payload.errors[0]).toContain('Actions: Read-only');
  });

  it('shows PR numbers as unknown, not zero, when PRs cannot be read', async () => {
    const { src } = fake([run(1, NOW)], { prs: async () => { throw new Error('down'); } });
    expect((await new SpeedSync(() => NOW).load('o/r', src)).payload).toMatchObject({ merged: [null, null], total: 1, errors: ['down'] });
  });

  it('carries on from a saved snapshot without reading runs again', async () => {
    const { src, calls } = fake([run(1, NOW - 5 * DAY)]);
    const a = new SpeedSync(() => NOW);
    await a.load('o/r', src);
    const saved = JSON.parse(JSON.stringify(a.snapshot('o/r')));
    calls.jobs.length = 0;
    const b = new SpeedSync(() => NOW);
    expect(b.restore('o/r', saved)).toBe(true);
    expect((await b.load('o/r', src)).payload.read).toBe(1);
    expect(calls.jobs).toEqual([]);
    expect(new SpeedSync(() => NOW).restore('o/r', { v: 2 })).toBe(false);
  });
});
