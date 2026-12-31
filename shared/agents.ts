/**
 * The agent protocol shared by Mission Control, its server and the orchestrator on the laptop.
 * Everything travels through GitHub issue labels and comments, so Mission Control (on AWS) and the
 * orchestrator (on an agent host) never need to reach each other directly.
 *
 *   mc:queued                       the maintainer asked for this issue to be worked on (Send to Claude)
 *   mc:queued:<name>                the same, but only for the host started with --queue <name>
 *   mc:host:<name or tag>           only that host, or hosts with that tag, may start it (hosts.ts)
 *   agent:<name>                    an agent has claimed it (written by the repo's own start script)
 *   agent-state:<state>             what that agent is doing now (AgentState)
 *   review:<kind>:<verdict>         the latest verdict of each fresh reviewer (spec, ui, code)
 *   mc:orchestrator                 one open issue per orchestrator host, whose body holds its heartbeat
 *   mc:repairing                    the one failing PR (all hosts) whose agent may fix it now
 *   next:<n>                        the backlog groomer's pick for what to start next (1 = first)
 *   mc:model:<id>                   this issue's agents use that Claude model instead of the repo's "model"
 *   mc:effort:<level>               this issue's agents use that effort level instead of the repo's "effort"
 */
import type { RawIssue } from './types';
import { mergeUsage, type UsageSummary } from './usage';
import { parseQuestion, type QuestionKind } from './question';

/** How agents and comments refer to the person who owns the backlog when no ownerName is configured. */
export const DEFAULT_OWNER_NAME = 'the maintainer';
let ownerName = DEFAULT_OWNER_NAME;
/** Set the owner's name from the repo config's agents.ownerName (blank or missing: "the maintainer"). */
export function setOwnerName(name?: string | null): void { ownerName = name?.trim() || DEFAULT_OWNER_NAME; }
/** The owner's name for text that reaches agents, GitHub or the UI, mid-sentence ("ask the maintainer"). */
export const owner = (): string => ownerName;
/** The owner's name at the start of a sentence ("The maintainer asked …"). */
export const Owner = (): string => ownerName.charAt(0).toUpperCase() + ownerName.slice(1);
/** Possessive form: "the maintainer's", "Sam's", "James'". */
export const owners = (): string => (/s$/i.test(ownerName) ? `${ownerName}'` : `${ownerName}'s`);
/** Possessive form at the start of a sentence. */
export const Owners = (): string => { const o = owners(); return o.charAt(0).toUpperCase() + o.slice(1); };

export const QUEUED_LABEL = 'mc:queued';
/** The label a host reads its issues from: the shared queue, or with --queue <name> a queue of its own that no other host reads. */
export const queueLabel = (name?: string) => name ? `${QUEUED_LABEL}:${name}` : QUEUED_LABEL;
/** Whether a label queues an issue, in the shared queue or in a host's own. */
export const isQueueLabel = (label: string) => label === QUEUED_LABEL || label.startsWith(QUEUED_LABEL + ':');
/** A queue name that fits in a label (GitHub allows 50 characters). */
export const isQueueName = (name: string | undefined) => !!name && /^[a-z0-9][a-z0-9-]{0,29}$/.test(name);

/** Per-issue overrides of the repo's agents.model and agents.effort, as issue labels. */
export const MODEL_LABEL = 'mc:model:';
export const EFFORT_LABEL = 'mc:effort:';
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
/** Models offered in Send to Claude; a label can name any other model id too. */
export const MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'] as const;
const MODEL_RE = /^[a-z0-9][a-z0-9.\-]{0,62}(\[1m\])?$/i;
export const isEffort = (e: unknown): e is string => typeof e === 'string' && (EFFORTS as readonly string[]).includes(e);
export const isModelId = (m: unknown): m is string => typeof m === 'string' && MODEL_RE.test(m);

/** The model and effort an issue's labels ask for (mc:model:<id>, mc:effort:<level>); unknown values are ignored. */
export function issueRunSettings(labels: string[]): { model?: string; effort?: string } {
  const out: { model?: string; effort?: string } = {};
  for (const l of labels) {
    if (l.startsWith(MODEL_LABEL) && isModelId(l.slice(MODEL_LABEL.length))) out.model = l.slice(MODEL_LABEL.length);
    else if (l.startsWith(EFFORT_LABEL) && isEffort(l.slice(EFFORT_LABEL.length))) out.effort = l.slice(EFFORT_LABEL.length);
  }
  return out;
}

/** Labels that ask for a model and effort on one issue (nothing for "repo default"). */
export function runSettingLabels(o: { model?: unknown; effort?: unknown }): string[] {
  return [...(isModelId(o.model) ? [MODEL_LABEL + o.model] : []), ...(isEffort(o.effort) ? [EFFORT_LABEL + o.effort] : [])];
}
export const STATUS_LABEL = 'mc:orchestrator';
/** The one PR, across all hosts, whose agent may fix it now (the repair queue's lock). */
export const REPAIR_LABEL = 'mc:repairing';
/** On an issue: the maintainer paused it. A run on it ends when its agent stops, freeing its slot; its branch and PR stay. */
export const PAUSED_LABEL = 'mc:paused';
/** The backlog groomer's next-to-start picks: `next:1` … `next:5`. */
export const NEXT_LABEL_PREFIX = 'next:';

/** The groomer's rank for an issue (1 = start first), or Infinity when it carries no valid `next:<n>` label. */
export function groomedRank(labels: string[]): number {
  for (const l of labels) {
    const m = /^next:([1-9]\d*)$/.exec(l);
    if (m) return Number(m[1]);
  }
  return Infinity;
}

export const REVIEW_KINDS = ['spec', 'ui', 'code'] as const;
export type ReviewKind = (typeof REVIEW_KINDS)[number];
export type Verdict = 'running' | 'pass' | 'fail';

export const AGENT_STATES = {
  blocked: { label: 'Waiting on dependencies', attention: false },
  starting: { label: 'Starting', attention: false },
  working: { label: 'Working', attention: false },
  reviewing: { label: 'In adversarial review', attention: false },
  fixing: { label: 'Fixing review findings', attention: false },
  'repair-queued': { label: 'Waiting its turn to be fixed', attention: false },
  ready: { label: 'Reviews passed, ready to merge', attention: true },
  stalled: { label: 'Stalled', attention: true },
  'needs-you': { label: 'Needs you', attention: true },
} as const;
export type AgentState = keyof typeof AGENT_STATES;
export const isAgentState = (s: string): s is AgentState => s in AGENT_STATES;

/** Settings in the repo config's "agents" block. */
export interface AgentsConfig {
  /** How agents and comments refer to the person who owns the backlog; default 'the maintainer'. */
  ownerName?: string;
  /** Logins whose comments count although they can't write to the repository (a product manager with read access, say). */
  trustedCommenters?: string[];
  /** Tell issue owners in Slack what waits for them, and take their answers there (docs/SLACK.md). Off when unset. */
  slack?: SlackConfig;
  /** Show Send to Claude in Mission Control. */
  dispatch: boolean;
  /** Agents each orchestrator host runs at once (a host can override it with --max-parallel). */
  maxParallel?: number;
  /**
   * Whose issues each host works on (orchestrator/scope.ts): "all" (default), "mine" (issues the host's gh account
   * opened, or that carry its mc:owner:<login> label) or a comma list of GitHub logins. A host's --issues flag wins.
   */
  issueScope?: string;
  /** Agent slots per host name (as in its heartbeat), overriding maxParallel and the host's --max-parallel; 0 starts nothing there. Read every check, so no restart is needed. */
  hostMaxParallel?: Record<string, number>;
  /** What each host is, by the name in its heartbeat: tags for assigning issues (mc:host:<tag>), and its agent slots (wins over hostMaxParallel). */
  hosts?: Record<string, { tags?: string[]; maxParallel?: number }>;
  /** Issues with this label start only on that host, or on hosts with that tag, unless the issue has its own mc:host: label (hosts.ts). */
  assign?: { label: string; host: string }[];
  /** Minutes an issue waits for its machine while that is offline, before any host may take it. Default: it waits. */
  assignFallbackMinutes?: number;
  /** Most runs at once on one host, waiting ones included: each keeps a worktree, and the start command has a limit (a typical start script allows 9). */
  maxWorktrees?: number;
  /** Failing PRs fixed at once across all hosts (the repair queue's lanes). Never two on the same files. Default 1. */
  repairLanes?: number;
  /** Minutes a PR may hold a repair lane while its agent isn't fixing (in review, waiting) before it gives the lane back. Default: no limit. */
  repairMaxMinutes?: number;
  /** Claude Code effort for every author, reviewer and scribe run: low, medium, high, xhigh or max. Default high. */
  effort?: string;
  /** Claude model for every author, reviewer and scribe run, such as claude-opus-5-5. Default: Claude Code's own default. */
  model?: string;
  /** Shell command, run in the main checkout, that claims issue {n} and prints its worktree. */
  start?: string;
  /** Extra arguments for every `claude` run (permission mode, allowed tools, model). */
  claudeArgs?: string[];
  /** Review and CI-fix rounds before the issue is handed to the maintainer. */
  maxFixRounds?: number;
  /** Minutes without agent output before an agent counts as stalled. */
  stallMinutes?: number;
  /** Minutes without agent output before its session is stopped as hung, so its PR moves on (default 60, 0 = never). */
  hungMinutes?: number;
  reviewers?: Partial<Record<ReviewKind, ReviewerConfig>>;
  /** false: all three reviewers run on every new commit again. Default: only the reviewers a commit needs (reviewsToRun). */
  fewerReviews?: boolean;
  /** false: review only the PRs this orchestrator's own agents opened. Default: every open PR gets the three reviewers and the `mission-control/reviews` status. */
  reviewEveryPr?: boolean;
  /** PRs from elsewhere that one host reviews at once (default 2, at most 4). */
  reviewParallel?: number;
  /** Loop railguards: Claude runs per issue before it stops for the maintainer (default 30), review rounds per head commit (2), runs per host per hour (60). */
  budget?: { maxRunsPerIssue?: number; maxReviewsPerCommit?: number; maxRunsPerHour?: number };
  /** Where the maintainer's decisions are recorded; the orchestrator gives it to every agent and appends new ones by PR. */
  decisionsFile?: string;
  /** Record the maintainer's comments as new rows in `decisionsFile` through a "Record decisions" PR (default true). When false, agents still read the comments and the file, but nothing is appended. */
  recordDecisions?: boolean;
  /**
   * When the maintainer hasn't answered an agent-question after `minutes`, the agent goes ahead with its own recommendation
   *. Never for a question or issue that matches `protect` (case-insensitive words or phrases) or carries a
   * label in `protectLabels`: those still wait. Off when unset.
   */
  autoProceed?: { minutes: number; protect?: string[]; /** Added to the list (`protect` replaces it). */ protectAlso?: string[]; protectLabels?: string[] };
  /**
   * The code-graph trial: when true, every other issue's runs go without the code graph
   * (`graphTrialEnv`=off, by default MC_CODE_GRAPH=off), so Mission Control can compare tokens with and without it. Off by default.
   */
  graphTrial?: boolean;
  graphTrialEnv?: string;
  /** More globs whose files are screens, for the UI reviewer (built in: UI file types and folders such as web/ and ui/). */
  uiPaths?: string[];
  /** Port variables written to `.worktree.env` for reviews of PRs no agent here wrote: name → base port (the slot adds 100 each). */
  reviewPorts?: Record<string, number>;
  /**
   * The orchestrator fixes on its own: a red default branch (a fixer agent opens a PR), and checks that fail on a PR
   * but pass on the default branch (one re-run, then an issue to stabilize a check that keeps flaking). Both default on.
   */
  autopilot?: { mainFix?: boolean; flaky?: boolean; mainGraceMinutes?: number; /** Re-run a red default branch's failed required jobs once before it counts as red (default on). */ mainRerun?: boolean };
  /**
   * When a host has idle agent slots and nothing ready in its queue, queue the best ready issues on its own (the same
   * ones the repo's next.sh offers: unclaimed, unassigned, no open blockers or sub-issues). `excludeLabels` keeps issues
   * out (for example a paused module); `milestones` limits it to milestones whose title starts with one of these. Off by default.
   */
  autoDispatch?: { enabled?: boolean; excludeLabels?: string[]; milestones?: string[] };
  /** Merge PRs that meet every safeguard without the maintainer, except those touching protected paths. Off by default. */
  autoMerge?: { enabled?: boolean; protect?: string[]; allow?: string[]; /** Add ready PRs to GitHub's merge queue instead of merging them. */ queue?: boolean };
}
/** agents.slack: who gets a direct message, and when. The tokens are in each host's environment, never here. */
export interface SlackConfig {
  /** Login on the code host → Slack member ID. */
  users: Record<string, string>;
  /** Login → logins who are told too and may answer for them. */
  deputies?: Record<string, string[]>;
  /** The login that hears about issues whose owner has no entry in `users`. Default: nobody. */
  fallback?: string;
  /** Minutes a routine question leaves the Cockpit before it goes to Slack (default 15). */
  routineAfterMinutes?: number;
  /** Hours until the first reminder, and between later ones (default [4, 24]; 0 turns one off). */
  remindHours?: number[];
  /** "off": don't tell the owner what the Cockpit or an agent settled for them. Default "message". */
  settled?: 'message' | 'off';
  /** "link": send only the issue's title and link, never the question. Default "full". */
  detail?: 'full' | 'link';
}
export interface ReviewerConfig {
  /** Files the reviewer reads as the source of truth (globs allowed). */
  sources: string[];
  /** Skills this reviewer must run, such as security-review. Its pass counts only when its log shows each one ran (orchestrator/skills.ts). */
  skills?: string[];
  /** Extra instructions, such as how to start the app for screenshots. */
  instructions?: string;
  claudeArgs?: string[];
}

export interface AgentInfo {
  name: string | null;
  queued: boolean;
  state: AgentState | null;
  reviews: Partial<Record<ReviewKind, Verdict>>;
}

/** Read an issue's agent labels. */
export function agentInfo(labels: string[]): AgentInfo {
  const info: AgentInfo = { name: null, queued: labels.some(isQueueLabel), state: null, reviews: {} };
  for (const l of labels) {
    if (l.startsWith('agent:')) info.name = l.slice(6);
    else if (l.startsWith('agent-state:')) { const s = l.slice(12); if (isAgentState(s)) info.state = s; }
    else if (l.startsWith('review:')) {
      const [, kind, verdict] = l.split(':');
      if ((REVIEW_KINDS as readonly string[]).includes(kind) && ['running', 'pass', 'fail'].includes(verdict)) info.reviews[kind as ReviewKind] = verdict as Verdict;
    }
  }
  return info;
}

/** Why an issue can or can't be sent to an agent, given its open blockers (from the dependencies API). */
export function dispatchCheck(issue: Pick<RawIssue, 'state' | 'labels' | 'assignees'> & { openBlockers?: number[]; openSubIssues?: number },
  stage: string): { ok: boolean; reason: string } {
  const a = agentInfo(issue.labels.map((l) => l.name));
  if (issue.state !== 'open') return { ok: false, reason: 'Issue is closed.' };
  if (a.queued) return { ok: false, reason: 'Already queued for an agent.' };
  if (a.name) return { ok: false, reason: `Agent ${a.name} already has it.` };
  if (stage !== 'backlog' || issue.assignees.length) return { ok: false, reason: 'Someone is already working on it.' };
  if (issue.openSubIssues) return { ok: false, reason: `Has ${issue.openSubIssues} open sub-issues: send those instead.` };
  if (issue.openBlockers?.length) return { ok: true, reason: `Queued until ${issue.openBlockers.map((n) => '#' + n).join(', ')} ${issue.openBlockers.length > 1 ? 'are' : 'is'} done.` };
  return { ok: true, reason: 'Ready to start.' };
}

/** The orchestrator's heartbeat, stored as JSON in a comment inside the status issue's body. */
export interface OrchestratorStatus {
  host: string;
  at: string;
  intervalSeconds: number;
  maxParallel: number;
  agents: { issue: number; key: string; name: string; state: AgentState; round: number; pr: number | null; since: string; note?: string; host?: string }[];
  queue: { issue: number; key: string; waitingOn: number[] }[];
  log: { at: string; issue: number | null; msg: string; host?: string }[];
  /** This host's heartbeat issue, and whether it restarts itself when asked there (a supervisor starts it again). */
  issue?: number;
  restartable?: boolean;
  /** The maintainer put this host's starts on hold: queued issues wait. */
  startsOnHold?: boolean;
  /** Whose issues this host works on, when not every issue (agents.issueScope or --issues), e.g. "issues of alice". */
  scope?: string;
  /** The logins behind `scope`, this host's tags, its own queue (--queue), and that it reads mc:host: labels (hosts.ts). */
  scopeLogins?: string[];
  tags?: string[];
  ownQueue?: string;
  assigns?: boolean;
  /** Tokens and cost of this host's (or, merged, every host's) finished Claude runs, per day and per issue key. */
  usage?: UsageSummary;
  /** Set by mergeStatuses when several hosts share the pool (a laptop and a cloud VM, say). */
  hosts?: { host: string; at: string; online: boolean; agents: number; maxParallel: number; issue?: number; restartable?: boolean; scope?: string; scopeLogins?: string[]; tags?: string[]; ownQueue?: string; assigns?: boolean }[];
}
const MARK = 'mc-status';
export function encodeStatus(s: OrchestratorStatus, human: string): string {
  return `${human}\n\n<!-- ${MARK} ${JSON.stringify(s).replace(/--/g, '-\\u002d')} -->\n`;
}
export function decodeStatus(body: string | null | undefined): OrchestratorStatus | null {
  const m = body?.match(new RegExp(`<!-- ${MARK} (\\{[\\s\\S]*\\}) -->`));
  if (!m) return null;
  try { return JSON.parse(m[1]) as OrchestratorStatus; } catch { return null; }
}
/** How long a heartbeat counts as online: three of the check intervals it was published with, at least 3 minutes. */
export const onlineWindowMs = (intervalSeconds: number) => Math.max(3 * intervalSeconds, 180) * 1000;
/** Online when the last heartbeat is no older than three check intervals. */
export function isOnline(s: OrchestratorStatus | null, now = Date.now()): boolean {
  return !!s && now - Date.parse(s.at) < onlineWindowMs(s.intervalSeconds);
}

/**
 * Several orchestrator hosts (each with its own heartbeat issue) as one pool: agents from every host, capacity
 * from the hosts that are online, the queue minus anything a host has started, and one activity log.
 */
export function mergeStatuses(list: OrchestratorStatus[], now = Date.now()): OrchestratorStatus | null {
  if (!list.length) return null;
  if (list.length === 1) return list[0];
  const sorted = [...list].sort((a, b) => b.at.localeCompare(a.at));
  const hosts = sorted.map((s) => ({ host: s.host, at: s.at, online: isOnline(s, now), agents: s.agents.length, maxParallel: s.maxParallel, issue: s.issue, restartable: s.restartable, ...(s.scope ? { scope: s.scope } : {}),
    ...(s.scopeLogins ? { scopeLogins: s.scopeLogins } : {}), ...(s.tags ? { tags: s.tags } : {}), ...(s.ownQueue ? { ownQueue: s.ownQueue } : {}), ...(s.assigns ? { assigns: true } : {}) }));
  const live = sorted.filter((s) => isOnline(s, now));
  const agents = sorted.flatMap((s) => s.agents.map((a) => ({ ...a, host: s.host })));
  const running = new Set(agents.map((a) => a.issue));
  const queue = [...new Map(sorted.flatMap((s) => s.queue).filter((q) => !running.has(q.issue)).map((q) => [q.issue, q])).values()];
  const usage = mergeUsage(sorted.map((s) => s.usage));
  const log = sorted.flatMap((s) => s.log.map((l) => ({ ...l, host: s.host }))).sort((a, b) => b.at.localeCompare(a.at)).slice(0, 25);
  return {
    host: (live.length ? live : sorted).map((s) => s.host).join(' + '), at: sorted[0].at,
    intervalSeconds: Math.max(...(live.length ? live : sorted).map((s) => s.intervalSeconds)),
    maxParallel: live.reduce((n, s) => n + s.maxParallel, 0), agents, queue, log, hosts,
    ...(usage ? { usage } : {}),
  };
}

/* ---------- the agent's side of the issue conversation ---------- */

export interface ThreadComment { id?: number; body: string; created_at: string; html_url?: string; user?: { type?: string } }
export interface ThreadEntry {
  kind: 'log' | 'question' | 'reply' | 'orchestrator' | 'owner'; body: string; at: string; url?: string;
  /** The comment's id. */
  id?: number;
  /** For a question: what kind it is (question.ts). */
  question?: { kind: QuestionKind | null; options: string[]; recommended: number | null };
}
const MC = '<!-- mc -->';
const OTHER_AGENT = /^agent-(claim|release|request):/;

/**
 * For the dashboard: leave out GitHub comments by people who don't belong to the repository, which the orchestrator ignores
 * too (orchestrator/trust.ts, which asks for the exact permission). A comment without an association (GitLab) is kept.
 */
export function insiderComments<T extends { user?: { type?: string; login?: string }; author_association?: string }>(cs: T[], extra: string[] = []): T[] {
  const also = extra.map((x) => x.trim().replace(/^@/, '').toLowerCase());
  return cs.filter((c) => !c.author_association || c.user?.type === 'Bot' || ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(c.author_association)
    || also.includes(c.user?.login?.toLowerCase() ?? ''));
}

/** Sort an issue's comments into the agent's worklog, its questions, the maintainer's replies and orchestrator notes. */
export function agentThread(cs: ThreadComment[]): { question: ThreadEntry | null; entries: ThreadEntry[] } {
  const entries: ThreadEntry[] = [];
  let question: ThreadEntry | null = null;
  for (const c of [...cs].sort((a, b) => a.created_at.localeCompare(b.created_at))) {
    const marked = c.body.includes(MC);
    const body = c.body.replace(MC, '').trim();
    const e = (kind: ThreadEntry['kind'], text: string): ThreadEntry => ({ kind, body: text.trim().slice(0, 4_000), at: c.created_at, url: c.html_url, ...(c.id !== undefined ? { id: c.id } : {}) });
    if (body.startsWith('agent-question:')) {
      const { text, ...q } = parseQuestion(body.slice(15));
      question = { ...e('question', text), question: q };
      entries.push(question);
    }
    else if (body.startsWith('agent-log:')) entries.push(e('log', body.slice(10)));
    else if (body.startsWith('agent-reply:')) entries.push(e('reply', body.slice(12)));
    else if (body.startsWith('agent-proceed:')) { entries.push(e('orchestrator', body.slice(14))); question = null; } // the standing rule answered it
    else if (marked) entries.push(e('orchestrator', body));
    else if (OTHER_AGENT.test(body) || c.user?.type === 'Bot') continue;
    else { entries.push(e('owner', body)); question = null; } // the maintainer's own comment answers the open question
  }
  return { question, entries };
}
