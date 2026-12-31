/**
 * Release speed: how long each CI check takes, how often it fails, and how many PRs merge, over the last 14 UTC days.
 * The server keeps a compact record per CI run and per closed PR (server/speedSync.ts); this turns them into the
 * small payload the Release speed tab draws. Pure, so it is easy to test.
 */

export const SPEED_DAYS = 14;
const DAY = 86_400_000;

/** One finished job: its name, whether it passed, its minutes, and 1 when it only started after every other job ended. */
export type JobRec = [name: string, ok: 0 | 1, minutes: number, last: 0 | 1];
/** One finished CI run on a pull request or in the merge queue. `jobs` is missing until they have been read. */
export interface RunRec { id: number; attempt: number; day: string; on: 'pr' | 'queue'; workflow: string; conclusion: string; minutes: number; jobs?: JobRec[] }
export interface PrRec { number: number; closed: string; merged: boolean }

/** This week's number and the week before's; null with nothing to measure. */
export type Pair = [now: number | null, before: number | null];
export interface CheckSpeed {
  name: string;
  /** Set on the two rows for a whole CI run. */
  whole?: 'pr' | 'queue';
  /** Median minutes when it passes. */
  median: Pair;
  /** Median minutes, failed jobs and finished jobs for each day. */
  perDay: (number | null)[]; failed: number[]; finished: number[];
}
export interface SpeedPayload {
  repo: string; fetchedAt: string; days: string[];
  /** The workflow the pass rates and whole-run times are about. */
  workflow: string | null;
  merged: Pair; mergedPerHour: Pair; ciPass: Pair; queuePass: Pair;
  /** Merged PRs on each day, and how many that is per hour (today: per hour so far). */
  mergedPerDay: { merged: number; perHour: number }[];
  checks: CheckSpeed[];
  /** Runs whose jobs have been read, out of all runs: below the total while history is still loading. */
  read: number; total: number;
  /** There is more to read: ask again. */
  more: boolean;
  /** True while the server holds back so GitHub's hourly request limit isn't used up. */
  paused?: boolean;
  /** What could not be read (for example, a token without access to Actions). */
  errors: string[];
}

export const dayOf = (t: number | string) => new Date(t).toISOString().slice(0, 10);
export const speedDays = (now: number) => Array.from({ length: SPEED_DAYS }, (_, i) => dayOf(now - (SPEED_DAYS - 1 - i) * DAY));

export function median(a: number[]): number | null {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  return round(s[Math.floor(s.length / 2)]);
}
const round = (n: number) => Math.round(n * 10) / 10;
const percent = (n: number, of: number) => (of ? round((n / of) * 100) : null);

export interface RawJob { name: string; conclusion: string | null; started_at: string | null; completed_at: string | null }

/** Finished jobs in compact form. Skipped and cancelled ones say nothing about speed, and a re-run lists jobs it kept twice. */
export function jobRecs(jobs: RawJob[]): JobRec[] {
  const seen = new Set<string>();
  const ran = jobs.filter((j) => j.conclusion !== 'skipped' && j.started_at && j.completed_at).filter((j) => {
    const k = `${j.name}|${j.started_at}|${j.conclusion}`;
    return seen.has(k) ? false : !!seen.add(k);
  });
  return ran.filter((j) => j.conclusion === 'success' || j.conclusion === 'failure' || j.conclusion === 'timed_out').map((j) => {
    const start = Date.parse(j.started_at!), others = ran.filter((o) => o.name !== j.name);
    const last = others.length > 0 && others.every((o) => Date.parse(o.completed_at!) <= start);
    return [j.name, j.conclusion === 'success' ? 1 : 0, round(Math.max(0, Date.parse(j.completed_at!) - start) / 60_000), last ? 1 : 0];
  });
}

/** The workflow that sets the pace: the slowest one among those that run on most PRs. */
export function mainWorkflow(runs: RunRec[]): string | null {
  const by = new Map<string, RunRec[]>();
  for (const r of runs) if (r.on === 'pr') by.set(r.workflow, [...(by.get(r.workflow) ?? []), r]);
  const most = Math.max(0, ...[...by.values()].map((v) => v.length));
  const time = (v: RunRec[]) => median(v.filter((r) => r.conclusion === 'success').map((r) => r.minutes)) ?? 0;
  return [...by].filter(([, v]) => v.length >= most / 2).sort((a, b) => time(b[1]) - time(a[1]))[0]?.[0] ?? null;
}

export function summarizeSpeed(repo: string, runs: RunRec[], prs: PrRec[], now: number): Omit<SpeedPayload, 'errors' | 'paused' | 'more'> {
  const days = speedDays(now), index = new Map(days.map((d, i) => [d, i]));
  const week = (d: string) => (index.get(d)! >= SPEED_DAYS - 7 ? 0 : 1);
  const pair = (f: (w: 0 | 1) => number | null): Pair => [f(0), f(1)];
  const inRange = runs.filter((r) => index.has(r.day));
  const merged = prs.filter((p) => p.merged && index.has(p.closed));
  // Today counts only the hours so far, and at least one, so a merge just after midnight isn't a spike.
  const hours = (d: string) => Math.min(24, Math.max(1, (now - Date.parse(d)) / 3_600_000));
  const perHour = (n: number, h: number) => Math.round((n / h) * 100) / 100;
  const workflow = mainWorkflow(inRange);
  const main = inRange.filter((r) => r.workflow === workflow);
  const pass = (on: RunRec['on']) => pair((w) => {
    const done = main.filter((r) => r.on === on && week(r.day) === w && (r.conclusion === 'success' || r.conclusion === 'failure'));
    return percent(done.filter((r) => r.conclusion === 'success').length, done.length);
  });

  interface Sample { day: string; ok: boolean; minutes: number }
  const row = (name: string, a: Sample[], whole?: CheckSpeed['whole']): CheckSpeed => {
    const good = a.filter((x) => x.ok);
    const daily = days.map(() => ({ ok: [] as number[], failed: 0 }));
    for (const x of a) { const d = daily[index.get(x.day)!]; if (x.ok) d.ok.push(x.minutes); else d.failed++; }
    return {
      name, ...(whole ? { whole } : {}), median: pair((w) => median(good.filter((x) => week(x.day) === w).map((x) => x.minutes))),
      perDay: daily.map((d) => median(d.ok)), failed: daily.map((d) => d.failed), finished: daily.map((d) => d.ok.length + d.failed),
    };
  };
  const whole = (on: RunRec['on'], name: string) => {
    const a = main.filter((r) => r.on === on && (r.conclusion === 'success' || r.conclusion === 'failure'));
    return a.length ? [row(name, a.map((r) => ({ day: r.day, ok: r.conclusion === 'success', minutes: r.minutes })), on)] : [];
  };

  const jobs = new Map<string, { workflow: string; name: string; a: Sample[]; last: number }>();
  for (const r of inRange) for (const [name, ok, minutes, last] of r.jobs ?? []) {
    const k = `${r.workflow}\n${name}`;
    const e = jobs.get(k) ?? { workflow: r.workflow, name, a: [], last: 0 };
    e.a.push({ day: r.day, ok: ok === 1, minutes }); e.last += last; jobs.set(k, e);
  }
  // A job that nearly always waits for all the others and then takes seconds only collects their results: not a check of its own.
  const gate = (e: { a: Sample[]; last: number }) => e.last >= e.a.length * 0.8 && (median(e.a.map((x) => x.minutes)) ?? 0) <= 0.3;
  const recent = (e: { a: Sample[] }) => e.a.filter((x) => week(x.day) === 0).length;
  const real = [...jobs.values()].filter((e) => !gate(e));
  // Leave out checks that hardly ran this week: their medians say little. A small repository gets a lower bar.
  const least = Math.max(1, Math.min(20, Math.max(0, ...real.map(recent)) * 0.05));
  const names = new Map<string, number>();
  for (const e of real) names.set(e.name, (names.get(e.name) ?? 0) + 1);
  const checks = real.filter((e) => recent(e) >= least).map((e) => row(names.get(e.name)! > 1 ? `${e.workflow} / ${e.name}` : e.name, e.a))
    .sort((a, b) => (b.median[0] ?? 0) - (a.median[0] ?? 0));

  return {
    repo, fetchedAt: new Date(now).toISOString(), days, workflow,
    merged: pair((w) => merged.filter((p) => week(p.closed) === w).length),
    mergedPerHour: pair((w) => perHour(merged.filter((p) => week(p.closed) === w).length, days.filter((d) => week(d) === w).reduce((h, d) => h + hours(d), 0))),
    mergedPerDay: days.map((d) => { const n = merged.filter((p) => p.closed === d).length; return { merged: n, perHour: perHour(n, hours(d)) }; }),
    ciPass: pass('pr'), queuePass: pass('queue'),
    checks: [...whole('pr', 'Whole run on PRs'), ...whole('queue', 'Whole run in merge queue'), ...checks],
    read: inRange.filter((r) => r.jobs).length, total: inRange.length,
  };
}
