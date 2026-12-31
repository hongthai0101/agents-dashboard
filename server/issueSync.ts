/**
 * Keeps a repository's issues between requests and asks the code host only for what can have changed, a little at a time.
 *
 * Reading every issue in one request fails on a large backlog: thousands of issues are a hundred or more pages, which
 * takes longer than a gateway waits (504), and doing it for every poll uses up the token's hourly allowance. So:
 *   - a load works for a few seconds (`budgetMs`) and returns what is known so far; the next load carries on where it
 *     stopped. `complete` is false until every issue has been read once. Open issues and closed ones are read side by
 *     side, so the live part of the board is there first;
 *   - after that a load reads only the issues updated since the last one, and those whose pull request changed;
 *   - a sweep re-reads every issue now and then, for what an update time doesn't show: a deleted or transferred issue,
 *     or a change that only touched the project board. The larger the repository, the further apart: a sweep never costs
 *     more than one page per PAGE_EVERY_MS on average. A handful of open issues is therefore still re-read on every load.
 *   - with little of the hourly allowance left, sweeps wait and only changes are read.
 */
import type { RawIssue } from '../shared/types';

export type IssueState = 'open' | 'closed';
export interface IssuePage { issues: RawIssue[]; /** Where the next page starts; null at the end. */ next: string | null; /** All issues in this state, when the host says. */ total?: number; /** Nothing was read, but asking again from the same place may work: the host timed out and will be asked for less. */ again?: boolean }

/** What the sync reads from a code host. */
export interface IssueSource {
  /** Issues in one state, oldest first. */
  page(state: IssueState, cursor: string | null): Promise<IssuePage>;
  /** Issues in any state updated at or after a time, the longest unchanged first. */
  changed(since: string, cursor: string | null): Promise<IssuePage>;
  /** Numbers of the issues whose pull request changed at or after a time. */
  linked(since: string): Promise<number[]>;
  /** These issues, as they are now; one that no longer exists is left out. */
  byNumber(numbers: number[]): Promise<RawIssue[]>;
  /** Issues are read without their pull requests, so linked() must be asked on every load. */
  alwaysLinked?: boolean;
  /** Whether there is allowance left for work that can wait. */
  roomy?(): boolean;
}

export const FULL_SYNC_MS = 30 * 60_000;
export const BUDGET_MS = 8_000;
/** How far back a sync looks past the last one, for clock skew and the host's own indexing delay. */
const OVERLAP_MS = 5 * 60_000;
/** A sweep is due again after this long for each page it took. */
const PAGE_EVERY_MS = 15_000;
/** Issues read again because their pull request changed, at most per load. */
const MAX_LINKED = 100;

interface Sweep { running: boolean; cursor: string | null; seen: number[]; pages: number; startedAt: number; /** When a sweep last finished; 0 when none has. */ doneAt: number; lastPages: number; total: number }
interface Entry {
  issues: Map<number, RawIssue>;
  /** When each issue was last read, to tell a deleted issue from one that arrived during a sweep. */
  readAt: Map<number, number>;
  /** Every change up to here has been read. */
  syncedAt: number;
  /** A read of changes that ran out of time. */
  changes: { since: string; cursor: string | null; startedAt: number } | null;
  sweeps: Record<IssueState, Sweep>;
}
export interface SyncResult {
  issues: RawIssue[];
  /** Every issue has been read at least once. */
  complete: boolean;
  /** How many there are in all, as far as is known. */
  total: number;
  /** Requests this load made. */
  calls: number;
}

/** A repository's sync state as plain JSON, so it can outlive the process (see server/snapshot.ts). */
export interface SyncSnapshot { v: 2; issues: RawIssue[]; syncedAt: number; changes: Entry['changes']; sweeps: Entry['sweeps'] }

const newSweep = (): Sweep => ({ running: false, cursor: null, seen: [], pages: 0, startedAt: 0, doneAt: 0, lastPages: 0, total: 0 });

export class IssueSync {
  private repos = new Map<string, Entry>();
  private busy = new Map<string, Promise<SyncResult>>();
  constructor(private fullSyncMs = FULL_SYNC_MS, private now = () => Date.now(), private budgetMs = BUDGET_MS) {}

  /** The repository's issues, oldest first. Loads of one repository at the same time share one answer. */
  load(repo: string, src: IssueSource): Promise<SyncResult> {
    const running = this.busy.get(repo);
    if (running) return running;
    const p = this.work(repo, src).finally(() => this.busy.delete(repo));
    this.busy.set(repo, p);
    return p;
  }

  private async work(repo: string, src: IssueSource): Promise<SyncResult> {
    const started = this.now(), until = started + this.budgetMs;
    const had = this.repos.get(repo);
    const e: Entry = had ?? { issues: new Map(), readAt: new Map(), syncedAt: started, changes: null, sweeps: { open: newSweep(), closed: newSweep() } };
    let calls = 0;
    const counted: IssueSource = {
      alwaysLinked: src.alwaysLinked,
      page: (...a) => { calls++; return src.page(...a); }, changed: (...a) => { calls++; return src.changed(...a); },
      linked: (...a) => { calls++; return src.linked(...a); }, byNumber: (...a) => { calls++; return src.byNumber(...a); },
    };
    const roomy = src.roomy?.() ?? true;
    // Changes first: they are what people are looking at.
    if (had) await this.readChanges(e, counted, started, until);
    const jobs = (['open', 'closed'] as const).filter((s) => this.due(e.sweeps[s], s, started, roomy)).map((s) => this.sweep(e, s, counted, started, until));
    const done = await Promise.allSettled(jobs);
    // Kept even when a page failed, so the next load carries on from the pages that were read.
    if (e.issues.size || done.every((d) => d.status === 'fulfilled')) this.repos.set(repo, e);
    const failed = done.find((d) => d.status === 'rejected');
    if (failed) throw failed.reason;
    return { ...this.result(e), calls };
  }

  private due(s: Sweep, state: IssueState, now: number, roomy: boolean): boolean {
    if (!s.doneAt) return true;
    if (!roomy) return false;
    return s.running || now - s.doneAt >= Math.max(state === 'closed' ? this.fullSyncMs : 0, s.lastPages * PAGE_EVERY_MS);
  }

  private keep(e: Entry, issues: RawIssue[]) {
    const at = this.now();
    for (const i of issues) { e.issues.set(i.number, i); e.readAt.set(i.number, at); }
  }

  private async readChanges(e: Entry, src: IssueSource, started: number, until: number) {
    const from = new Date(e.syncedAt - OVERLAP_MS).toISOString();
    const c = (e.changes ??= { since: from, cursor: null, startedAt: started });
    // A pull request that changed (a review, the merge queue) doesn't touch its issue. A few open issues are swept on
    // every load anyway, which covers it. Asked first: a host with `alwaysLinked` matches the pages below with the answer.
    const linked = src.alwaysLinked || e.sweeps.open.running || e.sweeps.open.lastPages * PAGE_EVERY_MS > 60_000 ? await src.linked(c.since) : null;
    for (;;) {
      const p = await src.changed(c.since, c.cursor);
      if (p.again) return;
      this.keep(e, p.issues);
      c.cursor = p.next;
      if (!p.next) break;
      if (this.now() >= until) return; // the next load carries on from this page
    }
    if (linked) {
      const queued = [...e.issues.values()].filter((i) => i.pull_request?.queuePosition != null).map((i) => i.number);
      const ns = [...new Set([...queued, ...linked])].filter((n) => (e.readAt.get(n) ?? 0) < started).slice(0, MAX_LINKED);
      if (ns.length) this.keep(e, await src.byNumber(ns));
    }
    e.syncedAt = c.startedAt;
    e.changes = null;
  }

  private async sweep(e: Entry, state: IssueState, src: IssueSource, started: number, until: number) {
    const s = e.sweeps[state];
    if (!s.running) Object.assign(s, { running: true, cursor: null, seen: [], pages: 0, startedAt: started });
    do {
      const p = await src.page(state, s.cursor);
      if (p.again) return;
      this.keep(e, p.issues);
      for (const i of p.issues) s.seen.push(i.number);
      s.pages++; s.cursor = p.next; s.total = p.total ?? Math.max(s.total, s.seen.length);
      if (p.next) continue;
      // Deleted or transferred: not in the sweep, and not read by anything else since it began.
      const seen = new Set(s.seen);
      for (const [n, i] of e.issues) if (i.state === state && !seen.has(n) && (e.readAt.get(n) ?? 0) < s.startedAt) { e.issues.delete(n); e.readAt.delete(n); }
      Object.assign(s, { running: false, cursor: null, seen: [], doneAt: this.now(), lastPages: s.pages });
      return;
    } while (this.now() < until);
  }

  private result(e: Entry): Omit<SyncResult, 'calls'> {
    const complete = !!(e.sweeps.open.doneAt && e.sweeps.closed.doneAt);
    return { issues: [...e.issues.values()].sort((a, b) => a.number - b.number), complete, total: complete ? e.issues.size : Math.max(e.issues.size, e.sweeps.open.total + e.sweeps.closed.total) };
  }

  /** What is known without asking anyone; null before the first load. */
  known(repo: string): Omit<SyncResult, 'calls'> | null {
    const e = this.repos.get(repo);
    return e ? this.result(e) : null;
  }

  issue(repo: string, n: number): RawIssue | undefined { return this.repos.get(repo)?.issues.get(n); }

  /** Whether this repository has sync state in memory. */
  has(repo: string): boolean { return this.repos.has(repo); }

  /** The repository's sync state, for saving; null before its first load. */
  snapshot(repo: string): SyncSnapshot | null {
    const e = this.repos.get(repo);
    return e ? { v: 2, issues: [...e.issues.values()], syncedAt: e.syncedAt, changes: e.changes, sweeps: e.sweeps } : null;
  }

  /**
   * Starts from a saved state, so the next load reads only what changed since, or carries on with an unfinished first
   * read. Ignored when state is already in memory, or the snapshot is malformed or from another version.
   */
  restore(repo: string, s: unknown): boolean {
    if (this.repos.has(repo) || !isSnapshot(s)) return false;
    this.repos.set(repo, { issues: new Map(s.issues.map((i) => [i.number, i])), readAt: new Map(s.issues.map((i) => [i.number, s.syncedAt])), syncedAt: s.syncedAt, changes: s.changes, sweeps: s.sweeps });
    return true;
  }
}

function isSnapshot(s: unknown): s is SyncSnapshot {
  const o = s as Partial<SyncSnapshot> | null;
  const sweep = (x: Sweep | undefined) => !!x && Array.isArray(x.seen) && Number.isFinite(x.doneAt) && Number.isFinite(x.startedAt);
  return !!o && o.v === 2 && Array.isArray(o.issues) && Number.isFinite(o.syncedAt) && sweep(o.sweeps?.open) && sweep(o.sweeps?.closed);
}
