/**
 * Reviews on every pull request, however it was made.
 *
 * The orchestrator's own runs always had three independent reviewers. PRs opened from anywhere else (a project
 * thread, someone's own Claude session, Dependabot, by hand) had none. This file decides which of those PRs a host
 * reviews, and what the `mission-control/reviews` commit status says, which the merge queue can require.
 *
 * The status is on the commit, so a push needs a new one: an old pass can never cover new code. It is also the lock
 * between hosts: a pending status names the host that is on it, and the first one wins.
 */
import { REVIEW_KINDS, type ReviewKind, type Verdict } from '../shared/agents';
import type { Finding } from './plan';

export const REVIEWS_CONTEXT = 'mission-control/reviews';
/** Add it to a PR to have the same commit reviewed again (after an answer to a finding, without a new commit). */
export const REREVIEW_LABEL = 'mc:review';
/** A pending status this old no longer holds a commit: its host is off, or its run ended. The host refreshes it sooner. */
export const CLAIM_MS = 2 * 3_600_000;
export const CLAIM_REFRESH_MS = 45 * 60_000;
/** A PR's head must stand still this long before it is reviewed, so a series of pushes costs one review. */
export const SETTLE_MS = 10 * 60_000;
/** Worktree slots for these reviews: above the 14 the start script hands to agents, so they never take an agent's ports. */
export const REVIEW_SLOTS = [15, 16, 17, 18];

export type ReviewState = 'pending' | 'success' | 'failure';
export interface CommitStatus { id: number; context: string; state: string; description: string | null; created_at: string }
type Reviews = Partial<Record<ReviewKind, { pid: number | null; log: string; verdict: Verdict; findings?: Finding[]; sha?: string; kept?: string }>>;

/** One PR this host reviews without having written it. Kept until the PR closes, so later rounds know the earlier ones. */
export interface OutsideReview {
  pr: number;
  /** The issue the PR names, or the PR itself when it names none. */
  issue: number;
  title: string;
  key: string;
  /** The commit under review, or last reviewed. */
  sha: string;
  /** Its worktree while reviewers run. */
  dir: string | null;
  reviews: Reviews;
  round: number;
  history: { round: number; kind: ReviewKind; verdict: Verdict; findings: Finding[] }[];
  /** Reviewers started again on this commit after one ended without a verdict (once each). */
  retried?: ReviewKind[];
  /** When this host last wrote the pending status (ms). */
  claimedAt?: number;
}

/** What the reviews of a commit add up to. Reviews of another commit say nothing about this one. */
export function reviewState(reviews: Reviews, reviewedSha: string | null, head: string): ReviewState {
  if (reviewedSha !== head) return 'pending';
  const v = REVIEW_KINDS.map((k) => reviews[k]?.verdict);
  if (v.some((x) => x !== 'pass' && x !== 'fail')) return 'pending';
  return v.includes('fail') ? 'failure' : 'success';
}

export function statusText(state: ReviewState, host: string, reviews: Reviews): string {
  if (state === 'pending') return `Reviews on ${host}`;
  if (state === 'success') return 'Product spec, design and code reviews passed';
  return `Failed: ${REVIEW_KINDS.filter((k) => reviews[k]?.verdict === 'fail').join(', ')} review`;
}
/** The pending status that gives a commit back, so another host can take it at once. */
export const RELEASED = 'Waiting for a reviewer';
/** How long a host whose Claude sign-in failed takes no PRs from elsewhere. */
export const SIGNED_OUT_MS = 3_600_000;
/**
 * A reviewer that could not sign in to Claude. That says nothing about the PR, so it is never a failed review. Only a
 * short final message counts, so a review that discusses sign-in errors is not mistaken for one.
 */
export function signedOut(text: string | null | undefined): boolean {
  const t = (text ?? '').trim();
  return t.length > 0 && t.length < 300 && /failed to authenticate|oauth (session|token).{0,20}expired|invalid api key|please run \/login|authentication_error/i.test(t);
}
const hostOf = (s: CommitStatus) => s.description?.match(/^Reviews on (.+)$/)?.[1] ?? '';

/**
 * A commit's review result, or the host that holds it. Statuses are read oldest first: the first pending one holds
 * the commit, another host's later one is ignored, and a result ends the hold.
 */
export function readStatuses(statuses: CommitStatus[], now: number): { result: 'success' | 'failure' | null; heldBy: string | null } {
  let result: 'success' | 'failure' | null = null;
  let hold: { host: string; at: number } | null = null;
  for (const s of statuses.filter((x) => x.context === REVIEWS_CONTEXT).sort((a, b) => a.id - b.id)) {
    const at = Date.parse(s.created_at);
    if (s.state !== 'pending') { result = s.state === 'success' ? 'success' : 'failure'; hold = null; continue; }
    const host = hostOf(s);
    if (!host) { hold = null; continue; } // given back (RELEASED)
    if (!hold || hold.host === host || at - hold.at > CLAIM_MS) { hold = { host, at }; result = null; }
  }
  if (hold && now - hold.at > CLAIM_MS) hold = null;
  return { result, heldBy: hold?.host ?? null };
}

/** Each open PR's head, when this host first saw it, and whether its reviews have a result. */
export type Heads = Record<number, { sha: string; at: number; done?: boolean }>;

export interface OutsidePr { number: number; draft: boolean; branch: string; sha: string; labels: string[]; /** The branch is in this repository, not a fork. */ sameRepo: boolean }

/**
 * The PRs worth a look on this check, best first: those already asked to merge, then the oldest. Left out: drafts
 * (the merge queue's own test PRs are drafts), PRs of this host's runs, held PRs, forks (the UI reviewer runs the
 * PR's code on this host), and heads that changed within the last ten minutes.
 */
export function outsideCandidates(o: { prs: OutsidePr[]; owned: number[]; ownedBranches: string[]; seen: Heads; now: number; hold: string; queue: string }): OutsidePr[] {
  return o.prs
    .filter((p) => !p.draft && p.sameRepo && !p.labels.includes(o.hold) && !o.owned.includes(p.number) && !o.ownedBranches.includes(p.branch))
    .filter((p) => o.seen[p.number]?.sha === p.sha && o.now - o.seen[p.number].at >= SETTLE_MS)
    .sort((a, b) => Number(b.labels.includes(o.queue)) - Number(a.labels.includes(o.queue)) || a.number - b.number);
}

/** When each open PR's head was first seen by this host; closed PRs drop out. */
export function headsSeen(before: Heads, prs: { number: number; sha: string }[], now: number): Heads {
  return Object.fromEntries(prs.map((p) => [p.number, before[p.number]?.sha === p.sha ? before[p.number] : { sha: p.sha, at: now }]));
}

/** The issue a PR closes or is part of. */
export function namedIssue(body: string | null | undefined): number | null {
  const m = (body ?? '').match(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|part of)\s+#(\d+)\b/i);
  return m ? Number(m[1]) : null;
}

/**
 * Room for these reviews in the host's hourly budget. They may use three quarters of it: at the full limit the whole
 * host pauses, and its own agents would stop for PRs it didn't write.
 */
export const outsideRoom = (launchesThisHour: number, cost: number, maxPerHour: number) => launchesThisHour + cost <= Math.floor(maxPerHour * 0.75);

/**
 * `.worktree.env` for a review worktree, in the format the repo's start script writes: ports are base + slot * 100, and
 * its own docker compose project, which goes away with the worktree.
 */
export const DEFAULT_REVIEW_PORTS: Record<string, number> = { POSTGRES_PORT: 5432, REDIS_PORT: 6379, API_PORT: 8000, WEB_PORT: 5173 };
export function reviewEnv(slot: number, pr: number, ports: Record<string, number> = DEFAULT_REVIEW_PORTS): string {
  const off = slot * 100;
  return ['# Written by the Mission Control orchestrator for the reviewers of PR #' + pr + '.', `WORKTREE_SLOT=${slot}`, `PORT_OFFSET=${off}`, `COMPOSE_PROJECT_NAME=mc-review-${pr}`,
    ...Object.entries(ports).map(([k, v]) => `${k}=${v + off}`), ''].join('\n');
}
