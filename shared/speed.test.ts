import { describe, expect, it } from 'vitest';
import { jobRecs, mainWorkflow, summarizeSpeed, type JobRec, type RunRec } from './speed';

const NOW = Date.parse('2026-12-21T18:00:00Z');
let id = 0;
const run = (day: string, over: Partial<RunRec> = {}): RunRec => ({ id: ++id, attempt: 1, day, on: 'pr', workflow: 'ci', conclusion: 'success', minutes: 10, jobs: [['web', 1, 8, 0]], ...over });
const at = (m: number) => new Date(NOW + m * 60_000).toISOString();

describe('jobRecs', () => {
  it('keeps finished jobs, once each, and marks one that waited for all the others', () => {
    const web = { name: 'web', conclusion: 'success', started_at: at(0), completed_at: at(12) };
    expect(jobRecs([web, web, { name: 'api', conclusion: 'failure', started_at: at(1), completed_at: at(4) },
      { name: 'docs', conclusion: 'skipped', started_at: at(0), completed_at: at(0) }, { name: 'e2e', conclusion: 'cancelled', started_at: at(0), completed_at: at(2) },
      { name: 'ok', conclusion: 'success', started_at: at(12), completed_at: at(12.1) }])).toEqual([['web', 1, 12, 0], ['api', 0, 3, 0], ['ok', 1, 0.1, 1]]);
  });
});

describe('summarizeSpeed', () => {
  it('compares this week with the week before', () => {
    const s = summarizeSpeed('o/r', [run('2026-12-21', { minutes: 12 }), run('2026-12-20', { conclusion: 'failure' }), run('2026-12-10'), run('2026-12-21', { on: 'queue', conclusion: 'cancelled' }), run('2026-11-01', { conclusion: 'failure' })],
      [{ number: 1, closed: '2026-12-21', merged: true }, { number: 2, closed: '2026-12-15', merged: false }, { number: 3, closed: '2026-12-14', merged: true }], NOW);
    expect(s).toMatchObject({ merged: [1, 1], mergedPerHour: [0.01, 0.01], ciPass: [50, 100], queuePass: [null, null], read: 4, total: 4 });
    expect(s.days).toHaveLength(14);
    expect(s.mergedPerDay.map((d) => d.merged).join(' ')).toBe('0 0 0 0 0 0 1 0 0 0 0 0 0 1');
    expect(s.checks[0]).toMatchObject({ name: 'Whole run on PRs', whole: 'pr', median: [12, 10] });
    expect(s.checks[0].failed[12]).toBe(1);
    expect(s.checks[0].perDay[12]).toBeNull();
  });
  it('counts merges per hour, and only the hours so far today', () => {
    const prs = (day: string, n: number, merged = true) => Array.from({ length: n }, () => ({ number: ++id, closed: day, merged }));
    const all = [...prs('2026-12-21', 36), ...prs('2026-12-20', 36), ...prs('2026-12-20', 5, false), ...prs('2026-12-10', 84)];
    const s = summarizeSpeed('o/r', [], all, NOW); // 18:00 UTC
    expect(s.mergedPerDay.slice(-2)).toEqual([{ merged: 36, perHour: 1.5 }, { merged: 36, perHour: 2 }]);
    expect(s.mergedPerHour).toEqual([0.44, 0.5]);
    expect(summarizeSpeed('o/r', [], prs('2026-12-21', 1), Date.parse('2026-12-21T00:05:00Z')).mergedPerDay[13].perHour).toBe(1);
  });
  it('leaves out jobs that only collect results, and tells apart same-named jobs of two workflows', () => {
    const jobs: JobRec[] = [['changes', 1, 1, 0], ['web', 1, 9, 0], ['ci-ok', 1, 0.1, 1]];
    const s = summarizeSpeed('o/r', [run('2026-12-21', { jobs }), run('2026-12-21', { workflow: 'security', minutes: 1, jobs: [['changes', 1, 0.5, 0]] })], [], NOW);
    expect(s.workflow).toBe('ci');
    expect(s.checks.map((c) => c.name)).toEqual(['Whole run on PRs', 'web', 'ci / changes', 'security / changes']);
  });
  it('has nothing to show for a repository without CI', () => {
    expect(summarizeSpeed('o/r', [], [], NOW)).toMatchObject({ checks: [], workflow: null, ciPass: [null, null], merged: [0, 0], mergedPerHour: [0, 0] });
  });
});

describe('mainWorkflow', () => {
  it('picks the slowest workflow among those that run on most PRs', () => {
    const many = (workflow: string, n: number, minutes: number) => Array.from({ length: n }, () => run('2026-12-21', { workflow, minutes }));
    expect(mainWorkflow([...many('security', 10, 1), ...many('ci', 10, 12), ...many('nightly', 1, 90)])).toBe('ci');
  });
});
