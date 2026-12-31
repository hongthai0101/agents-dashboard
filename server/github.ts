import type { RawJob } from '../shared/speed';
import type { RawIssue } from '../shared/types';
import { RateLimits, type Api } from './githubLimit';
import type { IssuePage, IssueSource } from './issueSync';
import type { RawRun, SpeedSource } from './speedSync';

const API = 'https://api.github.com/graphql';

export class GitHubError extends Error {
  constructor(message: string, readonly status = 502) { super(message); }
}

const limits = new RateLimits();
/** How long one request may take. GitHub itself gives up on a query after 10 seconds. */
const TIMEOUT_MS = 12_000;
/** Below this many GraphQL points left in the hour, work that can wait does. */
const KEEP_POINTS = 1_000;

/** Don't ask GitHub while it is limiting us. */
function checkHeld(api: Api) {
  const held = limits.held(api);
  if (held) throw new GitHubError(held, 429);
}

async function ask(url: string, init: RequestInit): Promise<Response> {
  try { return await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) }); } catch (e) {
    if ((e as Error).name === 'TimeoutError') throw new GitHubError('GitHub did not answer in time.', 504);
    throw new GitHubError(`Could not reach GitHub: ${(e as Error).message}`, 502);
  }
}

/** Why GitHub refused, in its own words. Logged, because the status alone doesn't tell a rate limit from a missing permission or an organisation rule. */
async function refusal(api: Api, what: string, res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  let msg = '';
  try { msg = (JSON.parse(text) as { message?: string }).message ?? ''; } catch { /* an HTML error page */ }
  if (res.headers.get('x-github-sso')?.startsWith('required')) msg = `${msg} The token must be authorised for the organisation's single sign-on.`.trim();
  // A 404 is an ordinary answer (no such issue, or a feature that is off).
  if (res.status !== 404) logRefusal(what, res, msg || text.slice(0, 200));
  if (limits.refused(api, res.status, res.headers, msg)) checkHeld(api);
  return msg;
}
function logRefusal(what: string, res: Response, msg: string) {
  const h = ['x-github-request-id', 'retry-after', 'x-ratelimit-resource', 'x-ratelimit-remaining', 'x-ratelimit-reset', 'x-github-sso']
    .flatMap((k) => (res.headers.has(k) ? [`${k}=${res.headers.get(k)!.split(';')[0]}`] : []));
  console.error(`GitHub refused ${what}: ${res.status} ${msg} (${h.join(', ')})`);
}

/** `partial`: an item that doesn't exist is null in the answer instead of an error. */
async function gql<T>(token: string, query: string, variables: Record<string, unknown>, partial = false): Promise<T> {
  checkHeld('graphql');
  const res = await ask(API, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'mission-control' },
    body: JSON.stringify({ query, variables }),
  });
  limits.seen('graphql', res.headers);
  if (res.status === 401) throw new GitHubError('GitHub rejected the token (401). Check GITHUB_TOKEN.', 401);
  if (!res.ok) throw new GitHubError(`GitHub API returned ${res.status}. ${await refusal('graphql', 'a GraphQL query', res)}`.trim(), res.status);
  const json = (await res.json()) as { data?: T; errors?: { message: string; type?: string }[] };
  const errors = (json.errors ?? []).filter((e) => !(partial && json.data && e.type === 'NOT_FOUND'));
  if (errors.length) {
    const nf = errors.find((e) => e.type === 'NOT_FOUND');
    const msg = errors.map((e) => e.message).join('; ');
    // GraphQL can report a rate limit with status 200.
    if (!nf && limits.refused('graphql', res.status, res.headers, msg, errors.some((e) => e.type === 'RATE_LIMITED'))) {
      logRefusal('a GraphQL query', res, msg);
      checkHeld('graphql');
    }
    throw new GitHubError(nf ? 'Repository not found, or the token cannot see it.' : msg, nf ? 404 : 502);
  }
  limits.ok('graphql');
  return json.data as T;
}

const ISSUE_FIELDS = /* GraphQL */ `
fragment IssueFields on Issue {
  number title body url state stateReason createdAt closedAt updatedAt
  comments { totalCount }
  labels(first: 20) { nodes { name } }
  milestone { title }
  assignees(first: 5) { nodes { login } }
  parent { number }
  closedByPullRequestsReferences(first: 5, includeClosedPrs: true) {
    nodes { number state merged isDraft additions deletions url createdAt mergedAt mergeQueueEntry { position } }
  }
  projectItems(first: 5) {
    nodes { fieldValueByName(name: $statusField) { ... on ProjectV2ItemFieldSingleSelectValue { name updatedAt } } }
  }
}`;
const ISSUES = /* GraphQL */ `
query Issues($owner: String!, $name: String!, $cursor: String, $size: Int!, $statusField: String!, $states: [IssueState!], $since: DateTime, $order: IssueOrderField!) {
  repository(owner: $owner, name: $name) {
    issues(first: $size, after: $cursor, orderBy: {field: $order, direction: ASC}, filterBy: {states: $states, since: $since}) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes { ...IssueFields }
    }
  }
}${ISSUE_FIELDS}`;
/** The pull requests that changed last, with the issues they close. */
const CHANGED_PRS = /* GraphQL */ `
query ChangedPrs($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: 50, after: $cursor, orderBy: {field: UPDATED_AT, direction: DESC}) {
      pageInfo { hasNextPage endCursor }
      nodes { updatedAt closingIssuesReferences(first: 10) { nodes { number repository { nameWithOwner } } } }
    }
  }
}`;
interface IssueNode {
  number: number; title: string; body: string; url: string; state: 'OPEN' | 'CLOSED';
  stateReason: 'COMPLETED' | 'NOT_PLANNED' | 'REOPENED' | null; createdAt: string; closedAt: string | null; updatedAt: string;
  comments: { totalCount: number }; labels: { nodes: { name: string }[] }; milestone: { title: string } | null;
  assignees: { nodes: { login: string }[] }; parent: { number: number } | null;
  closedByPullRequestsReferences: { nodes: { number: number; state: 'OPEN' | 'CLOSED' | 'MERGED'; merged: boolean; isDraft: boolean; additions: number; deletions: number; url: string; createdAt: string; mergedAt: string | null; mergeQueueEntry: { position: number } | null }[] };
  projectItems: { nodes: { fieldValueByName: { name: string; updatedAt: string } | null }[] };
}

const PAGE = 50, SMALLEST_PAGE = 10;
/** The page size that last worked for a repository: GitHub times out (502, 504) on a page of very long issues. */
const pageSize = new Map<string, number>();
interface ChangedPrs { repository: { pullRequests: { pageInfo: { hasNextPage: boolean; endCursor: string }; nodes: { updatedAt: string; closingIssuesReferences: { nodes: { number: number; repository: { nameWithOwner: string } }[] } }[] } } | null }
const NOT_FOUND = () => new GitHubError('Repository not found, or the token cannot see it.', 404);

/** Reads a repository's issues page by page, mapped to the adapter's RawIssue shape (server/issueSync.ts decides what to read). */
export function issueSource(token: string, repo: string, statusField = 'Status'): IssueSource {
  const [owner, name] = repo.split('/');
  async function read(vars: { states: string[] | null; since: string | null; order: 'CREATED_AT' | 'UPDATED_AT'; cursor: string | null }): Promise<IssuePage> {
    const started = Date.now();
    for (;;) {
      const size = pageSize.get(repo) ?? PAGE;
      try {
        const data = await gql<{ repository: { issues: { totalCount: number; pageInfo: { hasNextPage: boolean; endCursor: string }; nodes: IssueNode[] } } | null }>(token, ISSUES, { owner, name, statusField, size, ...vars });
        if (!data.repository) throw NOT_FOUND();
        const { nodes, pageInfo, totalCount } = data.repository.issues;
        if (!pageInfo.hasNextPage) pageSize.delete(repo); // the next read may not have the long issues
        return { issues: nodes.map(mapIssue), next: pageInfo.hasNextPage ? pageInfo.endCursor : null, total: totalCount };
      } catch (e) {
        // Too much for one query: ask for less at a time, from the same place.
        if (!(e instanceof GitHubError && [502, 504].includes(e.status)) || size <= SMALLEST_PAGE) throw e;
        pageSize.set(repo, Math.max(SMALLEST_PAGE, Math.floor(size / 2)));
        // Two timeouts in one request would keep the browser waiting too long: the next request goes on from here.
        if (Date.now() - started > 5_000) return { issues: [], next: vars.cursor, again: true };
      }
    }
  }
  return {
    page: (state, cursor) => read({ states: [state === 'open' ? 'OPEN' : 'CLOSED'], since: null, order: 'CREATED_AT', cursor }),
    changed: (since, cursor) => read({ states: null, since, order: 'UPDATED_AT', cursor }),
    async linked(since) {
      const out = new Set<number>();
      let cursor: string | null = null;
      for (let page = 0; page < 3; page++) {
        const data: ChangedPrs = await gql(token, CHANGED_PRS, { owner, name, cursor });
        if (!data.repository) throw NOT_FOUND();
        const { nodes, pageInfo } = data.repository.pullRequests;
        const recent = nodes.filter((n) => Date.parse(n.updatedAt) >= Date.parse(since));
        for (const i of recent.flatMap((n) => n.closingIssuesReferences.nodes)) if (i.repository.nameWithOwner.toLowerCase() === repo.toLowerCase()) out.add(i.number);
        if (recent.length < nodes.length || !pageInfo.hasNextPage) break;
        cursor = pageInfo.endCursor;
      }
      return [...out];
    },
    async byNumber(numbers) {
      const out: RawIssue[] = [];
      for (let i = 0; i < numbers.length; i += 25) {
        const some = numbers.slice(i, i + 25);
        const data = await gql<{ repository: Record<string, IssueNode | null> | null }>(token,
          `query ByNumber($owner: String!, $name: String!, $statusField: String!) { repository(owner: $owner, name: $name) { ${some.map((n) => `i${n}: issue(number: ${n}) { ...IssueFields }`).join(' ')} } }${ISSUE_FIELDS}`,
          { owner, name, statusField }, true);
        if (!data.repository) throw NOT_FOUND();
        out.push(...Object.values(data.repository).filter((n): n is IssueNode => !!n).map(mapIssue));
      }
      return out;
    },
    roomy: () => limits.left('graphql') > KEEP_POINTS,
  };
}

function mapIssue(n: IssueNode): RawIssue {
  const prs = n.closedByPullRequestsReferences.nodes;
  const pr = prs.find((p) => p.merged) ?? prs.find((p) => p.state === 'OPEN') ?? prs[0];
  const proj = n.projectItems.nodes.map((x) => x.fieldValueByName).find(Boolean) ?? null;
  // "days in status": from the board's last change when known, else from the most recent lifecycle event we can see.
  const since = proj?.updatedAt ?? pr?.mergedAt ?? pr?.createdAt ?? n.closedAt ?? n.createdAt;
  return {
    number: n.number, title: n.title, body: n.body ?? '', url: n.url,
    state: n.state === 'OPEN' ? 'open' : 'closed',
    stateReason: n.stateReason ? (n.stateReason.toLowerCase() as RawIssue['stateReason']) : null,
    labels: n.labels.nodes, milestone: n.milestone, assignees: n.assignees.nodes, comments: n.comments.totalCount,
    pull_request: pr ? { number: pr.number, state: pr.state === 'OPEN' ? 'open' : 'closed', merged: pr.merged, draft: pr.isDraft, additions: pr.additions, deletions: pr.deletions, url: pr.url, mergedAt: pr.mergedAt, queuePosition: pr.mergeQueueEntry ? pr.mergeQueueEntry.position : null } : null,
    // Test counts come from CI artifacts (junit.xml); additions are a reasonable proxy for size until those are wired up.
    metrics: { loc: pr ? pr.additions : 0, tests: 0, failing: 0 },
    days_in_status: 0, status_since: since, project_status: proj?.name ?? null, parent: n.parent?.number ?? null,
  };
}

/** Read an optional .github/control-center.json from the repository's default branch. */
export async function fetchRepoConfig(token: string, repo: string): Promise<unknown | null> {
  const [owner, name] = repo.split('/');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data: any = await gql(token, `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){object(expression:"HEAD:.github/control-center.json"){... on Blob{text}}}}`, { owner, name });
  const text = data.repository?.object?.text;
  if (!text) return null;
  try { return JSON.parse(text); } catch { throw new GitHubError('.github/control-center.json is not valid JSON.', 422); }
}

/* ---------- REST (Send to Claude and the orchestrator status) ---------- */

async function rest<T>(token: string, method: string, path: string, body?: unknown): Promise<T> {
  checkHeld('rest');
  const res = await ask(`https://api.github.com${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'mission-control', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  limits.seen('rest', res.headers);
  if (res.status === 401) throw new GitHubError('GitHub rejected the token (401). Check GITHUB_TOKEN.', 401);
  if (!res.ok) {
    const msg = await refusal('rest', `${method} ${path}`, res);
    if (res.status !== 403 && res.status !== 404) throw new GitHubError(`GitHub API returned ${res.status} for ${path}. ${msg}`.trim(), res.status);
    throw new GitHubError(method === 'GET' ? `GitHub returned ${res.status} for ${path}. ${msg}`.trim()
      : `GitHub refused to change the issue (${res.status}). The server token needs Issues: read and write. ${msg}`.trim(), res.status);
  }
  limits.ok('rest');
  return (res.status === 204 ? null : await res.json()) as T;
}

export interface IssueReadiness {
  number: number; title: string; state: 'open' | 'closed';
  labels: { name: string }[]; assignees: { login: string }[]; user: { login: string } | null;
  openBlockers: { number: number; title: string }[]; openSubIssues: number;
}

/** An issue plus its open "blocked by" issues and open sub-issues, straight from GitHub (not cached). */
export async function fetchReadiness(token: string, repo: string, n: number): Promise<IssueReadiness> {
  type I = { number: number; title: string; state: 'open' | 'closed'; labels: { name: string }[]; assignees: { login: string }[]; user?: { login: string } | null; sub_issues_summary?: { total: number; completed: number } };
  const [issue, blockers] = await Promise.all([
    rest<I>(token, 'GET', `/repos/${repo}/issues/${n}`),
    rest<I[]>(token, 'GET', `/repos/${repo}/issues/${n}/dependencies/blocked_by?per_page=100`).catch((e) => {
      if (e instanceof GitHubError && e.status === 404) return [] as I[]; // dependencies not enabled for this repo
      throw e;
    }),
  ]);
  const sub = issue.sub_issues_summary;
  return {
    number: issue.number, title: issue.title, state: issue.state,
    labels: issue.labels.map((l) => ({ name: typeof l === 'string' ? l : l.name })), assignees: issue.assignees ?? [], user: issue.user ? { login: issue.user.login } : null,
    openBlockers: blockers.filter((b) => b.state === 'open').map((b) => ({ number: b.number, title: b.title })),
    openSubIssues: sub ? sub.total - sub.completed : 0,
  };
}

export async function addLabels(token: string, repo: string, n: number, labels: string[]) {
  await rest(token, 'POST', `/repos/${repo}/issues/${n}/labels`, { labels });
}
/** An issue's comments, oldest first (the latest 100). */
export async function fetchComments(token: string, repo: string, n: number): Promise<{ body: string; created_at: string; html_url: string; user?: { type?: string; login?: string }; author_association?: string }[]> {
  const head = await rest<{ comments: number }>(token, 'GET', `/repos/${repo}/issues/${n}`);
  const page = Math.max(1, Math.ceil(head.comments / 100));
  return rest(token, 'GET', `/repos/${repo}/issues/${n}/comments?per_page=100&page=${page}`);
}
export async function addComment(token: string, repo: string, n: number, body: string) {
  await rest(token, 'POST', `/repos/${repo}/issues/${n}/comments`, { body });
}

/** Bodies of the open issues labelled mc:orchestrator: one per orchestrator host. */
export async function fetchStatusBodies(token: string, repo: string, label: string): Promise<string[]> {
  const list = await rest<{ body: string | null; pull_request?: unknown }[]>(token, 'GET', `/repos/${repo}/issues?state=open&labels=${encodeURIComponent(label)}&per_page=20`);
  return list.filter((i) => !i.pull_request).map((i) => i.body ?? '');
}

/* ---------- Release speed ---------- */

const CLOSED_PRS = /* GraphQL */ `
query ClosedPrs($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: 100, after: $cursor, states: [CLOSED, MERGED], orderBy: {field: UPDATED_AT, direction: DESC}) {
      pageInfo { hasNextPage endCursor }
      nodes { number mergedAt closedAt updatedAt }
    }
  }
}`;
interface ClosedPr { number: number; mergedAt: string | null; closedAt: string; updatedAt: string }
interface ClosedPrs { repository: { pullRequests: { pageInfo: { hasNextPage: boolean; endCursor: string }; nodes: ClosedPr[] } } | null }

/** What the Release speed tab reads from GitHub. Runs and jobs need the token's Actions: read permission. */
export function speedSource(token: string, repo: string): SpeedSource {
  const [owner, name] = repo.split('/');
  return {
    async runs(event, day) {
      const out: RawRun[] = [];
      // GitHub returns at most 1,000 runs for a search, which is why this asks per day.
      for (let page = 1; page <= 10; page++) {
        const r = await rest<{ workflow_runs: RawRun[] }>(token, 'GET', `/repos/${repo}/actions/runs?event=${event}&created=${day}&per_page=100&page=${page}`);
        out.push(...r.workflow_runs);
        if (r.workflow_runs.length < 100) break;
      }
      return out;
    },
    async jobs(run) {
      const out: RawJob[] = [];
      // filter=all includes earlier attempts, so a failure that passed on a re-run still counts as a failure.
      for (let page = 1; page <= 10; page++) {
        const r = await rest<{ jobs: RawJob[] }>(token, 'GET', `/repos/${repo}/actions/runs/${run}/jobs?filter=all&per_page=100&page=${page}`);
        out.push(...r.jobs);
        if (r.jobs.length < 100) break;
      }
      return out;
    },
    async prs(since) {
      const out: ClosedPr[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 20; page++) {
        const data: ClosedPrs = await gql(token, CLOSED_PRS, { owner, name, cursor });
        if (!data.repository) throw new GitHubError('Repository not found, or the token cannot see it.', 404);
        const { nodes, pageInfo } = data.repository.pullRequests;
        const recent = nodes.filter((n) => Date.parse(n.updatedAt) >= Date.parse(since));
        out.push(...recent);
        if (recent.length < nodes.length || !pageInfo.hasNextPage) break;
        cursor = pageInfo.endCursor;
      }
      return out;
    },
    left: () => limits.left('rest'),
  };
}
