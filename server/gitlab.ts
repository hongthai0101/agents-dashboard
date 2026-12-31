/**
 * GitLab for the Mission Control server: the same reads and writes as github.ts, over GitLab's REST API v4.
 * With GITLAB_TOKEN set (a personal or project access token with the api scope) it calls GITLAB_URL
 * (default https://gitlab.com) directly; without one it uses the `glab` CLI you are signed in with, which suits a
 * server on your own machine. Issues and merge requests are read by their project-scoped number (iid).
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { glCanWrite } from '../shared/forge';
import type { RawIssue } from '../shared/types';
import { GitHubError } from './github';
import type { IssueSource } from './issueSync';

const run$ = promisify(execFile);

export class GitLabError extends GitHubError {}

const BASE = () => (process.env.GITLAB_URL?.trim() || 'https://gitlab.com').replace(/\/+$/, '');
const token = () => process.env.GITLAB_TOKEN?.trim() || '';
let cli: Promise<boolean> | null = null;
/** Whether the server can reach GitLab: a token, or a signed-in glab. */
export async function gitlabReady(): Promise<boolean> {
  if (token()) return true;
  // A failed check (not signed in yet) is tried again next time; only success is kept.
  cli ??= run$('glab', ['auth', 'status', '--hostname', new URL(BASE()).host]).then(() => true, () => { cli = null; return false; });
  return cli;
}

async function call<T>(method: string, path: string, body?: unknown, raw = false): Promise<T> {
  let status = 200; let text = '';
  if (token()) {
    const res = await fetch(`${BASE()}/api/v4/${path}`, {
      method, redirect: 'error', headers: { 'PRIVATE-TOKEN': token(), 'User-Agent': 'mission-control', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    status = res.status; text = await res.text();
  } else {
    const child = run$('glab', ['api', '--hostname', new URL(BASE()).host, '-X', method, path, ...(body ? ['--input', '-'] : [])], { maxBuffer: 32 * 1024 * 1024 });
    if (body) child.child.stdin?.end(JSON.stringify(body));
    try { text = (await child).stdout; } catch (e) {
      const err = e as { stderr?: string; message: string };
      const why = (err.stderr || err.message).trim();
      status = Number(/\b([45]\d\d)\b/.exec(why)?.[1] ?? 502);
      text = why;
    }
  }
  if (status === 401) throw new GitLabError('GitLab rejected the credentials (401). Check GITLAB_TOKEN, or run `glab auth login`.', 401);
  if (status === 403 || status === 404) {
    throw new GitLabError(method === 'GET' ? `GitLab returned ${status} for ${path.split('?')[0]}: the project is missing or these credentials can't see it.`
      : `GitLab refused the change (${status}). The token needs the api scope and at least the Reporter role.`, status);
  }
  if (status >= 400) throw new GitLabError(`GitLab API returned ${status} for ${path.split('?')[0]}`, status);
  return (raw ? text : text ? JSON.parse(text) : null) as T;
}
const proj = (repo: string) => `projects/${encodeURIComponent(repo)}`;
interface GlIssue {
  iid: number; title: string; description: string | null; state: 'opened' | 'closed'; labels: string[]; milestone: { title: string } | null;
  assignees: { username: string }[]; user_notes_count: number; web_url: string; created_at: string; closed_at: string | null; updated_at: string;
}
interface GlMr { iid: number; project_id?: number; updated_at?: string; state: 'opened' | 'closed' | 'merged' | 'locked'; draft?: boolean; description: string | null; source_branch: string; web_url: string; created_at: string; merged_at: string | null }

/** Issues a merge request closes: GitLab's default closing pattern in its description, or a branch named after the issue. */
export function closedIssues(mr: { description: string | null; source_branch: string }): number[] {
  const out = new Set<number>();
  for (const m of (mr.description ?? '').matchAll(/\b(?:clos(?:e[sd]?|ing)|fix(?:e[sd]|ing)?|resolv(?:e[sd]?|ing)|implement(?:s|ed|ing)?):? +(?:issues? +)?#(\d+)/gi)) out.add(Number(m[1]));
  const b = /^(?:agent\/)?(\d+)-/.exec(mr.source_branch);
  if (b) out.add(Number(b[1]));
  return [...out];
}

export function mapIssue(i: GlIssue, mrs: GlMr[]): RawIssue {
  const mine = mrs.filter((m) => closedIssues(m).includes(i.iid));
  const pr = mine.find((m) => m.state === 'merged') ?? mine.find((m) => m.state === 'opened') ?? mine[0];
  const since = pr?.merged_at ?? pr?.created_at ?? i.closed_at ?? i.created_at;
  return {
    number: i.iid, title: i.title, body: i.description ?? '', url: i.web_url,
    state: i.state === 'opened' ? 'open' : 'closed', stateReason: i.state === 'closed' ? 'completed' : null,
    labels: i.labels.map((name) => ({ name })), milestone: i.milestone ? { title: i.milestone.title } : null,
    assignees: i.assignees.map((a) => ({ login: a.username })), comments: i.user_notes_count,
    // GitLab's list API has no line counts, so the size metric stays 0 for merge requests.
    pull_request: pr ? { number: pr.iid, state: pr.state === 'opened' ? 'open' : 'closed', merged: pr.state === 'merged', draft: !!pr.draft, additions: 0, deletions: 0, url: pr.web_url, mergedAt: pr.merged_at } : null,
    metrics: { loc: 0, tests: 0, failing: 0 },
    days_in_status: 0, status_since: since, project_status: null, parent: null,
  };
}

/** The merge requests known per project, newest first, so a page of issues can be matched to theirs. */
const known = new Map<string, Promise<Map<number, GlMr>>>();
/** Pages of 100 merge requests read the first time, newest first. */
const MR_PAGES = 10;
function knownMrs(repo: string): Promise<Map<number, GlMr>> {
  let k = known.get(repo);
  if (!k) {
    k = (async () => {
      const mrs: GlMr[] = [];
      for (let page = 1; page <= MR_PAGES; page += 5) {
        const some = await Promise.all([0, 1, 2, 3, 4].map((i) => call<GlMr[]>('GET', `${proj(repo)}/merge_requests?state=all&order_by=created_at&sort=desc&per_page=100&page=${page + i}`)));
        mrs.push(...some.flat());
        if (some[4].length < 100) break;
      }
      return new Map(mrs.map((m) => [m.iid, m]));
    })();
    k.catch(() => known.delete(repo)); // read them again next time
    known.set(repo, k);
  }
  return k;
}
const newestFirst = (mrs: Map<number, GlMr>) => [...mrs.values()].sort((a, b) => b.iid - a.iid);

/** Reads a project's issues page by page, each with the merge request that closes it (server/issueSync.ts decides what to read). */
export function issueSource(repo: string): IssueSource {
  const list = async (query: string, cursor: string | null) => {
    const page = Number(cursor ?? 1);
    const [issues, mrs] = await Promise.all([call<GlIssue[]>('GET', `${proj(repo)}/issues?${query}&per_page=100&page=${page}`), knownMrs(repo).then(newestFirst)]);
    return { issues: issues.map((i) => mapIssue(i, mrs)), next: issues.length < 100 ? null : String(page + 1) };
  };
  return {
    page: (state, cursor) => list(`state=${state === 'open' ? 'opened' : 'closed'}&order_by=created_at&sort=asc`, cursor),
    changed: (since, cursor) => list(`state=all&updated_after=${encodeURIComponent(since)}&order_by=updated_at&sort=asc`, cursor),
    async linked(since) {
      const k = await knownMrs(repo), out = new Set<number>();
      for (let page = 1; page <= 5; page++) {
        const mrs = await call<GlMr[]>('GET', `${proj(repo)}/merge_requests?state=all&updated_after=${encodeURIComponent(since)}&per_page=100&page=${page}`);
        for (const m of mrs) { k.set(m.iid, m); for (const n of closedIssues(m)) out.add(n); }
        if (mrs.length < 100) break;
      }
      return [...out];
    },
    async byNumber(numbers) {
      const out: RawIssue[] = [];
      for (let i = 0; i < numbers.length; i += 50) {
        const some = numbers.slice(i, i + 50);
        out.push(...(await list(`state=all&${some.map((n) => `iids[]=${n}`).join('&')}`, null)).issues);
      }
      return out;
    },
    alwaysLinked: true,
  };
}

/** The project's web address and default branch. */
export async function fetchProject(repo: string): Promise<{ webUrl: string; defaultBranch: string }> {
  const p = await call<{ web_url: string; default_branch?: string }>('GET', proj(repo));
  return { webUrl: p.web_url, defaultBranch: p.default_branch || 'main' };
}

/** .gitlab/control-center.json (or .github/control-center.json) on the default branch, if there is one. */
export async function fetchRepoConfig(repo: string): Promise<unknown | null> {
  const { defaultBranch } = await fetchProject(repo);
  for (const f of ['.gitlab/control-center.json', '.github/control-center.json']) {
    const text = await call<string>('GET', `${proj(repo)}/repository/files/${encodeURIComponent(f)}/raw?ref=${encodeURIComponent(defaultBranch)}`, undefined, true)
      .catch((e) => { if (e instanceof GitLabError && e.status === 404) return null; throw e; });
    if (!text) continue;
    try { return JSON.parse(text); } catch { throw new GitLabError(`${f} is not valid JSON.`, 422); }
  }
  return null;
}

/** An issue plus its open "blocked by" issues (linked issues; GitLab Premium), straight from GitLab. */
export async function fetchReadiness(repo: string, n: number) {
  const [i, links] = await Promise.all([
    call<GlIssue & { project_id: number; author?: { username: string } }>('GET', `${proj(repo)}/issues/${n}`),
    call<(GlIssue & { link_type?: string; project_id?: number })[]>('GET', `${proj(repo)}/issues/${n}/links`).catch(() => []),
  ]);
  return {
    number: i.iid, title: i.title, state: (i.state === 'opened' ? 'open' : 'closed') as 'open' | 'closed',
    labels: i.labels.map((name) => ({ name })), assignees: i.assignees.map((a) => ({ login: a.username })), user: i.author ? { login: i.author.username } : null,
    openBlockers: links.filter((l) => l.link_type === 'is_blocked_by' && l.state === 'opened' && (l.project_id === undefined || l.project_id === i.project_id)).map((l) => ({ number: l.iid, title: l.title })),
    openSubIssues: 0,
  };
}

export async function addLabels(repo: string, n: number, labels: string[]) {
  await call('PUT', `${proj(repo)}/issues/${n}`, { add_labels: labels.join(',') });
}
const writers = new Map<string, { at: number; ok: Promise<boolean | null> }>();
/** Whether this login may write to the project, kept for ten minutes; null when these credentials can't read the member list. */
function canWrite(repo: string, login: string): Promise<boolean | null> {
  const key = `${repo} ${login}`, hit = writers.get(key);
  if (hit && Date.now() - hit.at < 600_000) return hit.ok;
  const ok = call<{ username: string; access_level: number }[]>('GET', `${proj(repo)}/members/all?query=${encodeURIComponent(login)}&per_page=100`).then((m) => glCanWrite(m, login), () => null);
  if (writers.size > 1_000) writers.clear();
  writers.set(key, { at: Date.now(), ok });
  void ok.then((v) => { if (v === null) writers.delete(key); });
  return ok;
}
/**
 * An issue's comments (the latest 100), oldest first, without GitLab's own activity notes. GitLab doesn't say how a commenter
 * relates to the project, so that is read from its members, and given in GitHub's words for insiderComments().
 */
export async function fetchComments(repo: string, n: number): Promise<{ body: string; created_at: string; html_url: string; user?: { type?: string; login?: string }; author_association?: string }[]> {
  const [i, all] = await Promise.all([
    call<GlIssue>('GET', `${proj(repo)}/issues/${n}`),
    call<{ id: number; body: string; created_at: string; system: boolean; author?: { username: string } }[]>('GET', `${proj(repo)}/issues/${n}/notes?sort=desc&order_by=created_at&per_page=100`),
  ]);
  const notes = all.filter((x) => !x.system).reverse();
  const may = new Map(await Promise.all([...new Set(notes.map((x) => x.author?.username ?? ''))].map(async (l) => [l, l ? await canWrite(repo, l) : false] as const)));
  return notes.map((x) => {
    const ok = may.get(x.author?.username ?? '');
    return { body: x.body, created_at: x.created_at, html_url: `${i.web_url}#note_${x.id}`, user: { type: 'User', login: x.author?.username }, ...(ok === null ? {} : { author_association: ok ? 'MEMBER' : 'NONE' }) };
  });
}
export async function addComment(repo: string, n: number, body: string) {
  await call('POST', `${proj(repo)}/issues/${n}/notes`, { body });
}
/** Descriptions of the open issues labelled mc:orchestrator: one per orchestrator host. */
export async function fetchStatusBodies(repo: string, label: string): Promise<string[]> {
  const list = await call<GlIssue[]>('GET', `${proj(repo)}/issues?state=opened&labels=${encodeURIComponent(label)}&per_page=20`);
  return list.map((i) => i.description ?? '');
}
