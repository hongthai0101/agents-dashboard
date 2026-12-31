/**
 * Reads a repository's CI runs, their jobs and its closed PRs for the Release speed tab, asking GitHub only for what is new.
 *
 * GitHub has no endpoint for "how long did each check take": the jobs of every run must be read one run at a time, which
 * is thousands of requests for a busy repository. A finished run never changes unless it is re-run, so each one is read
 * once and kept (in memory, and in S3 with MC_CACHE_BUCKET). A load works for a few seconds, newest runs first, and
 * reports how much is left; the tab asks again until everything is read.
 */
import { SPEED_DAYS, dayOf, jobRecs, speedDays, summarizeSpeed, type Pair, type PrRec, type RawJob, type RunRec, type SpeedPayload } from '../shared/speed';

const DAY = 86_400_000;
export const SPEED_FRESH_MS = 5 * 60_000;
/** How long one load may spend reading jobs, and how many requests run at once. */
const WORK_MS = 8_000, PARALLEL = 8;
/** Stop reading history below this many requests left in GitHub's hour: issues and agents need them more. */
const KEEP_REQUESTS = 1_500;
const PR_OVERLAP_MS = 5 * 60_000;

export interface RawRun { id: number; name: string | null; status: string; conclusion: string | null; run_attempt: number; created_at: string; run_started_at: string; updated_at: string }
export interface SpeedSource {
  /** Every run of one event created on a UTC day. */
  runs(event: 'pull_request' | 'merge_group', day: string): Promise<RawRun[]>;
  jobs(run: number): Promise<RawJob[]>;
  /** Closed PRs updated at or after a time. */
  prs(since: string): Promise<{ number: number; mergedAt: string | null; closedAt: string }[]>;
  /** Requests left in the current hour, as GitHub last reported. */
  left(): number;
}

interface Entry { runs: Map<number, RunRec>; prs: Map<number, PrRec>; settled: Set<string>; prsAt: number; listedAt: number; errors: string[] }
export interface SpeedSnapshot { v: 1; runs: RunRec[]; prs: PrRec[]; settled: string[]; prsAt: number }

export class SpeedSync {
  private repos = new Map<string, Entry>();
  private busy = new Map<string, Promise<{ payload: SpeedPayload; changed: boolean }>>();
  constructor(private now = () => Date.now(), private workMs = WORK_MS) {}

  /** Two tabs asking at once share one load. */
  load(repo: string, src: SpeedSource): Promise<{ payload: SpeedPayload; changed: boolean }> {
    const running = this.busy.get(repo);
    if (running) return running;
    const p = this.work(repo, src).finally(() => this.busy.delete(repo));
    this.busy.set(repo, p);
    return p;
  }

  private async work(repo: string, src: SpeedSource) {
    const start = this.now(), days = speedDays(start);
    const e: Entry = this.repos.get(repo) ?? { runs: new Map(), prs: new Map(), settled: new Set(), prsAt: 0, listedAt: 0, errors: [] };
    this.repos.set(repo, e);
    let changed = false;
    if (start - e.listedAt >= SPEED_FRESH_MS) {
      const [ci, pr] = await Promise.allSettled([this.list(e, days, src, start + this.workMs), this.readPrs(e, days, src)]);
      e.errors = [ci, pr].flatMap((r) => (r.status === 'rejected' ? [message(r.reason)] : []));
      // Not every day fitted in the time: the next load lists the rest (settled days are not listed again).
      if (ci.status === 'rejected' || ci.value) e.listedAt = start;
      changed = true;
      this.prune(e, days);
    }
    // Newest first, so this week is complete before the week before.
    const todo = [...e.runs.values()].filter((r) => !r.jobs).sort((a, b) => b.id - a.id);
    let paused = false, failed = '';
    const worker = async () => {
      while (todo.length && !failed && this.now() - start < this.workMs) {
        if (src.left() < KEEP_REQUESTS) { paused = true; return; }
        const r = todo.shift()!;
        // On a failure this load stops; the next one tries again.
        try { r.jobs = jobRecs(await src.jobs(r.id)); changed = true; } catch (err) { failed = message(err); }
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, worker));
    const sum = summarizeSpeed(repo, [...e.runs.values()], [...e.prs.values()], this.now());
    // PRs that were never read are unknown, not zero.
    const noPrs = e.prsAt ? {} : { merged: [null, null] as Pair, mergedPerHour: [null, null] as Pair };
    return { payload: { ...sum, ...noPrs, errors: [...new Set([...e.errors, ...(failed ? [failed] : [])])], more: !paused && (todo.length > 0 || !e.listedAt), ...(paused ? { paused } : {}) }, changed };
  }

  /** List the runs of each day that can still change, newest first; false when time ran out. A day is settled once it was listed a full day after it ended. */
  private async list(e: Entry, days: string[], src: SpeedSource, until: number): Promise<boolean> {
    const at = this.now();
    const asks = [...days].reverse().filter((d) => !e.settled.has(d)).flatMap((day) => (['pull_request', 'merge_group'] as const).map((event) => ({ day, event })));
    const ok = new Map<string, number>();
    const next = async (): Promise<void> => {
      while (asks.length && this.now() < until) {
        const { day, event } = asks.shift()!;
        for (const r of await src.runs(event, day)) {
          if (r.status !== 'completed') continue;
          const had = e.runs.get(r.id);
          if (had && had.attempt === r.run_attempt) continue;
          e.runs.set(r.id, {
            id: r.id, attempt: r.run_attempt, day, on: event === 'merge_group' ? 'queue' : 'pr', workflow: r.name ?? 'CI', conclusion: r.conclusion ?? '',
            minutes: Math.round(Math.max(0, Date.parse(r.updated_at) - Date.parse(r.run_started_at)) / 6_000) / 10,
          });
        }
        ok.set(day, (ok.get(day) ?? 0) + 1);
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, next));
    for (const [day, n] of ok) if (n === 2 && at >= Date.parse(day) + 2 * DAY) e.settled.add(day);
    return !asks.length;
  }

  private async readPrs(e: Entry, days: string[], src: SpeedSource) {
    const at = this.now();
    const since = new Date(e.prsAt ? e.prsAt - PR_OVERLAP_MS : Date.parse(days[0])).toISOString();
    for (const p of await src.prs(since)) e.prs.set(p.number, { number: p.number, closed: dayOf(p.closedAt), merged: !!p.mergedAt });
    e.prsAt = at;
  }

  private prune(e: Entry, days: string[]) {
    for (const [id, r] of e.runs) if (r.day < days[0]) e.runs.delete(id);
    for (const [n, p] of e.prs) if (p.closed < days[0]) e.prs.delete(n);
    for (const d of e.settled) if (d < days[0]) e.settled.delete(d);
  }

  has(repo: string) { return this.repos.has(repo); }

  snapshot(repo: string): SpeedSnapshot | null {
    const e = this.repos.get(repo);
    return e ? { v: 1, runs: [...e.runs.values()], prs: [...e.prs.values()], settled: [...e.settled], prsAt: e.prsAt } : null;
  }

  /** Starts from a saved state; the next load lists the recent days again. A state older than the window is no use. */
  restore(repo: string, s: unknown): boolean {
    const o = s as Partial<SpeedSnapshot> | null;
    if (this.repos.has(repo) || !o || o.v !== 1 || !Array.isArray(o.runs) || !Array.isArray(o.prs) || !Array.isArray(o.settled) || !Number.isFinite(o.prsAt)) return false;
    if (o.prsAt && this.now() - o.prsAt > SPEED_DAYS * DAY) return false;
    this.repos.set(repo, { runs: new Map(o.runs.map((r) => [r.id, r])), prs: new Map(o.prs.map((p) => [p.number, p])), settled: new Set(o.settled), prsAt: o.prsAt!, listedAt: 0, errors: [] });
    return true;
  }
}

function message(e: unknown) {
  const m = e instanceof Error ? e.message : String(e);
  return /\/actions\//.test(m) && /not accessible/i.test(m)
    ? "The server's GitHub token can't read CI runs. Give it the repository permission Actions: Read-only, then reload." : m;
}
