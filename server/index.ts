import { Hono, type Context } from 'hono';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { basicAuth } from 'hono/basic-auth';
import { compress } from 'hono/compress';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildGraph, detectConfig, issueText, validateConfig } from '../shared/adapter';
import { QUEUED_LABEL, STATUS_LABEL, agentThread, insiderComments, runSettingLabels, decodeStatus, dispatchCheck, isOnline, mergeStatuses, type OrchestratorStatus } from '../shared/agents';
import { HOST_LABEL, assignProblem, isHostTarget, issueOwners, poolHosts } from '../shared/hosts';
import type { RepoPayload, RepoSummary } from '../shared/types';
import { registerDemo } from './demo';
import { parseConfigs, privateConfig, readTemplate } from './configs';
import { GitHubError, addComment, addLabels, fetchComments, fetchReadiness, fetchRepoConfig, fetchStatusBodies, issueSource, speedSource } from './github';
import * as gitlab from './gitlab';
import { BUDGET_MS, FULL_SYNC_MS, IssueSync, type IssueSource, type SyncResult } from './issueSync';
import { matches, payloadTag, searchTexts, slim } from './payload';
import { s3Store, snapshotKey, speedKey, type SnapshotStore } from './snapshot';
import { SpeedSync } from './speedSync';
import { inheritConfig, type PartialConfig } from '../shared/config';
import { parseRepoRef, type ForgeKind } from '../shared/forge';

const ROOT = resolve(import.meta.dirname, '..');
loadDotEnv();

const TEMPLATE = readTemplate(ROOT);
/** Private configs given as text (MC_CONFIGS), for a deployment without files of its own. */
let CONFIGS = parseConfigs(process.env.MC_CONFIGS);

let TOKEN = process.env.GITHUB_TOKEN?.trim() || '';
let PASSWORD = process.env.MC_PASSWORD?.trim() || '';
/** In AWS the token and site password come from one Secrets Manager secret, read once on first request. */
const SECRET_ID = process.env.MC_SECRET_ID?.trim() || '';
let secrets: Promise<void> | null = null;
const loadSecrets = () => (secrets ??= readSecret().catch((e) => { secrets = null; throw e; }));
/** Repositories offered in the picker: owner/name on GitHub, gitlab:group/project on GitLab. */
const CONFIGURED = (process.env.MC_REPOS ?? '').split(',').map((s) => parseRepoRef(s)).filter((r): r is { kind: ForgeKind; repo: string } => !!r);
const KINDS = new Map(CONFIGURED.map((r) => [r.repo, r.kind]));
const CACHE_MS = Number(process.env.MC_CACHE_SECONDS ?? 60) * 1000;
/** `fresh=1` skips the cache, but every open browser polls with it: they share an answer this recent. */
const FRESH_MS = Math.min(CACHE_MS, 10_000);
interface Loaded { at: number; payload: RepoPayload; tag: string }
const cache = new Map<string, Loaded>();
const loading = new Map<string, Promise<Loaded>>();
/** A repository's own config file changes rarely: read it every few minutes, not on every poll. */
const CONFIG_MS = 3 * 60_000;
const repoConfigs = new Map<string, { at: number; config: PartialConfig | null }>();
/** Small answers many browsers ask for at once (heartbeats, worklogs). */
const SHORT_MS = 10_000;
const short = new Map<string, { at: number; value: Promise<unknown> }>();
/** Issues kept between refreshes, so a refresh asks only for what changed, and a first read takes several short requests. */
const issueSync = new IssueSync(Number(process.env.MC_FULL_SYNC_MINUTES ?? 0) * 60_000 || FULL_SYNC_MS, undefined, Number(process.env.MC_SYNC_SECONDS ?? 0) * 1000 || BUDGET_MS);
const speedSync = new SpeedSync();
/** Saves that sync state to S3 (MC_CACHE_BUCKET), so a cold start doesn't read every issue again. */
const CACHE_BUCKET = process.env.MC_CACHE_BUCKET?.trim() || '';
const snapshots: SnapshotStore | null = CACHE_BUCKET ? s3Store(CACHE_BUCKET) : null;
const SNAPSHOT_EVERY_MS = 5 * 60_000;
const savedAt = new Map<string, number>();

const app = new Hono();

/** The code host a repository lives on, behind one set of calls (github.ts or gitlab.ts). */
interface Host {
  kind: ForgeKind;
  ready(): Promise<boolean>;
  /** What to set when ready() is false. */
  missing: string;
  configFile: string;
  webUrl(repo: string): Promise<string | null>;
  issues(repo: string, statusField: string): IssueSource;
  fetchRepoConfig(repo: string): Promise<unknown | null>;
  fetchReadiness(repo: string, n: number): ReturnType<typeof fetchReadiness>;
  addLabels(repo: string, n: number, labels: string[]): Promise<void>;
  fetchComments(repo: string, n: number): ReturnType<typeof fetchComments>;
  addComment(repo: string, n: number, body: string): Promise<void>;
  fetchStatusBodies(repo: string, label: string): Promise<string[]>;
}
const HOSTS: Record<ForgeKind, Host> = {
  github: {
    kind: 'github', ready: async () => !!TOKEN, missing: 'Set GITHUB_TOKEN on the server to read this repository.', configFile: '.github/control-center.json',
    webUrl: async (repo) => `https://github.com/${repo}`,
    issues: (repo, field) => issueSource(TOKEN, repo, field), fetchRepoConfig: (repo) => fetchRepoConfig(TOKEN, repo),
    fetchReadiness: (repo, n) => fetchReadiness(TOKEN, repo, n), addLabels: (repo, n, l) => addLabels(TOKEN, repo, n, l),
    fetchComments: (repo, n) => fetchComments(TOKEN, repo, n), addComment: (repo, n, b) => addComment(TOKEN, repo, n, b),
    fetchStatusBodies: (repo, label) => fetchStatusBodies(TOKEN, repo, label),
  },
  gitlab: {
    kind: 'gitlab', ready: gitlab.gitlabReady, missing: 'Set GITLAB_TOKEN on the server, or sign in on this machine with `glab auth login`.', configFile: '.gitlab/control-center.json',
    webUrl: async (repo) => (await gitlab.fetchProject(repo)).webUrl,
    issues: (repo) => gitlab.issueSource(repo), fetchRepoConfig: gitlab.fetchRepoConfig, fetchReadiness: gitlab.fetchReadiness,
    addLabels: gitlab.addLabels, fetchComments: gitlab.fetchComments, addComment: gitlab.addComment, fetchStatusBodies: gitlab.fetchStatusBodies,
  },
};
/**
 * The repository a request names, or null. A GitLab subgroup's slashes travel as `~` (src/api.ts), which no project path
 * contains and no proxy rewrites. `gitlab:` in front names a project that isn't in MC_REPOS, for Detect.
 */
function repoOf(c: Context): { kind: ForgeKind; repo: string } | null {
  const ref = `${c.req.param('owner')}/${(c.req.param('name') ?? '').replaceAll('~', '/')}`;
  return parseRepoRef(KINDS.get(ref) === 'gitlab' ? `gitlab:${ref}` : ref);
}
const host = (repo: string): Host => HOSTS[KINDS.get(repo) ?? 'github'];
/** Whether any configured repository can be read (a GitHub token, or GitLab credentials). */
const anyReady = async () => !!TOKEN || (CONFIGURED.some((r) => r.kind === 'gitlab') && await gitlab.gitlabReady());

/** Public liveness check, before sign-in: the deploy workflow's smoke test reads the commit it shipped. */
const COMMIT = process.env.APP_COMMIT?.trim() || 'dev';
app.get('/healthz', (c) => c.json({ ok: true, commit: COMMIT }));

app.use('*', compress());
app.use('*', async (c, next) => {
  if (SECRET_ID) {
    try {
      await loadSecrets();
    } catch (e) {
      console.error(`Could not read secret ${SECRET_ID}: ${e instanceof Error ? e.message : e}`);
      return c.text('Service is not configured.', 503);
    }
    // A deployment that reads private repositories must never be served without a password.
    if (!PASSWORD) return c.text('Service is not configured.', 503);
  }
  if (!PASSWORD) return next();
  return basicAuth({ username: process.env.MC_USER?.trim() || 'mission', password: PASSWORD, realm: 'Mission Control' })(c, next);
});

/** Demo mode: a sample repository served from demo/, no GitHub token needed (npm run demo). Its routes win. */
if (process.env.MC_DEMO === '1') { registerDemo(app, ROOT); console.log('Demo mode: serving the sample repository in demo/.'); }

app.get('/api/health', async (c) => c.json({ ok: true, github: await anyReady() }));

app.get('/api/repos', async (c) => {
  const list: RepoSummary[] = [];
  for (const r of CONFIGURED) if (await HOSTS[r.kind].ready()) list.push({ repo: r.repo, name: r.repo.split('/').pop()! });
  return c.json({ repos: list, github: await anyReady() });
});

app.get('/api/repos/:owner/:name', async (c) => {
  const repo = repoOf(c)?.repo;
  if (!repo) return c.json({ error: 'Use owner/name, or gitlab:group/project.' }, 400);
  try {
    const { payload, tag } = await loadRepo(repo, c.req.query('fresh') === '1');
    // The browser keeps its copy and asks whether it is still right: an unchanged backlog is not sent again.
    c.header('ETag', tag); c.header('Cache-Control', 'private, no-cache');
    return matches(c.req.header('if-none-match'), tag) ? c.body(null, 304) : c.json(payload);
  } catch (e) {
    return errorResponse(c, e);
  }
});

/** One issue's text: the list leaves the texts out. */
app.get('/api/repos/:owner/:name/issues/:number/text', async (c) => {
  const repo = repoOf(c)?.repo;
  const number = Number(c.req.param('number'));
  if (!repo || !Number.isInteger(number) || number < 1) return c.json({ error: 'Bad request.' }, 400);
  try {
    const h = host(repo);
    if (!(await h.ready())) return c.json({ error: h.missing }, 401);
    // From memory when this process has read it; a cold start reads the one issue.
    const issue = issueSync.issue(repo, number) ?? await brief(`text:${repo}#${number}`, async () => (await h.issues(repo, 'Status').byNumber([number]))[0]);
    if (!issue) return c.json({ error: 'No such issue.' }, 404);
    return c.json({ number, text: issueText(issue.body ?? '') });
  } catch (e) {
    return errorResponse(c, e);
  }
});

/** Issues whose text contains the words searched for. Titles and labels are searched in the browser. */
app.get('/api/repos/:owner/:name/search', async (c) => {
  const repo = repoOf(c)?.repo;
  if (!repo) return c.json({ error: 'Use owner/name, or gitlab:group/project.' }, 400);
  try {
    if (!issueSync.has(repo)) await loadRepo(repo);
    return c.json({ issues: searchTexts(issueSync.known(repo)?.issues ?? [], (c.req.query('q') ?? '').slice(0, 200)) });
  } catch (e) {
    return errorResponse(c, e);
  }
});

/** How long CI checks take, pass rates and merged PRs over the last 14 days. `read` < `total` means: ask again for more. */
app.get('/api/repos/:owner/:name/speed', async (c) => {
  const repo = repoOf(c)?.repo;
  if (!repo) return c.json({ error: 'Use owner/name, or gitlab:group/project.' }, 400);
  try {
    const h = host(repo);
    if (h.kind !== 'github') return c.json({ error: 'Release speed is available for GitHub repositories only.' }, 501);
    if (!(await h.ready())) return c.json({ error: h.missing }, 401);
    if (snapshots && !speedSync.has(repo)) {
      await snapshots.get(speedKey(repo)).then((s) => speedSync.restore(repo, s)).catch((e) => console.error(`${repo}: could not read the release speed history: ${e instanceof Error ? e.message : e}`));
    }
    const { payload, changed } = await speedSync.load(repo, speedSource(TOKEN, repo));
    // Awaited: Lambda freezes the process once the response is sent.
    if (snapshots && changed) await snapshots.put(speedKey(repo), speedSync.snapshot(repo)).catch((e) => console.error(`${repo}: could not save the release speed history: ${e instanceof Error ? e.message : e}`));
    return c.json(payload);
  } catch (e) {
    return errorResponse(c, e);
  }
});

/** Suggest a config for any repo (used by the setup view). */
app.get('/api/detect/:owner/:name', async (c) => {
  const ref = repoOf(c);
  if (!ref) return c.json({ error: 'Use owner/name, or gitlab:group/project.' }, 400);
  try {
    const { repo, kind } = ref;
    const h = HOSTS[kind];
    if (!(await h.ready())) return c.json({ error: h.missing }, 401);
    // What a few seconds of reading gives is enough to suggest a config from.
    if (snapshots && !issueSync.has(repo)) await restoreSnapshot(repo, snapshots);
    const { issues } = await issueSync.load(repo, h.issues(repo, 'Status'));
    return c.json({ config: detectConfig(repo, issues), issueCount: issues.length });
  } catch (e) {
    return errorResponse(c, e);
  }
});

/* ---------- Send to Claude ---------- */

/** Whether one issue can go to an agent now: its open blockers and sub-issues, read live from GitHub. */
app.get('/api/repos/:owner/:name/issues/:number/readiness', async (c) => {
  const repo = repoOf(c)?.repo;
  const number = Number(c.req.param('number'));
  if (!repo || !Number.isInteger(number)) return c.json({ error: 'Bad request.' }, 400);
  try {
    const h = host(repo);
    if (!(await h.ready())) return c.json({ error: h.missing }, 401);
    const [payload, r] = await Promise.all([loadRepo(repo).then((l) => l.payload), h.fetchReadiness(repo, number)]);
    const stage = stageOf(payload, number);
    return c.json({ ...r, check: dispatchCheck({ ...r, openBlockers: r.openBlockers.map((b) => b.number) }, stage) });
  } catch (e) {
    return errorResponse(c, e);
  }
});

/** Queue issues for the orchestrator: label mc:queued plus an agent-request comment on each. */
app.post('/api/repos/:owner/:name/dispatch', async (c) => {
  const repo = repoOf(c)?.repo;
  // JSON only: a cross-site form can't send this content type without a CORS preflight, which we never allow.
  if (!c.req.header('content-type')?.startsWith('application/json')) return c.json({ error: 'Send JSON.' }, 415);
  const body = (await c.req.json().catch(() => ({}))) as { issues?: unknown; note?: unknown; model?: unknown; effort?: unknown; host?: unknown };
  // Optional per-issue model and effort, sent as mc:model:* / mc:effort:* labels; anything not recognised is dropped.
  const own = runSettingLabels(body);
  const issues = Array.isArray(body.issues) ? [...new Set(body.issues.filter((n): n is number => Number.isInteger(n) && (n as number) > 0))] : [];
  // The machine that should build them: a host or a tag, sent as mc:host:*. Unlike a model, a bad one is an error, not dropped.
  const target = body.host === undefined || body.host === '' ? null : body.host;
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 2000) : '';
  if (!repo || !issues.length || issues.length > 25) return c.json({ error: 'Send between 1 and 25 issue numbers.' }, 400);
  if (target !== null && !isHostTarget(target)) return c.json({ error: 'A host or tag has letters, digits, dots, dashes and underscores, at most 42.' }, 400);
  try {
    const h = host(repo);
    if (!(await h.ready())) return c.json({ error: h.missing }, 401);
    const { payload } = await loadRepo(repo);
    if (!payload.config.agents?.dispatch) return c.json({ error: `Send to Claude is off for this repository. Add "agents": { "dispatch": true } to its ${h.configFile}.` }, 403);
    const agents = payload.config.agents;
    const pool = target ? poolHosts(mergeStatuses(await statuses(h, repo)), agents) : [];
    const results = [];
    // Read a few at a time (25 one after another could outlast a gateway); the writes below stay one by one, as GitHub asks.
    const ready = new Map<number, Awaited<ReturnType<Host['fetchReadiness']>>>();
    for (let i = 0; i < issues.length; i += 5) for (const r of await Promise.all(issues.slice(i, i + 5).map((n) => h.fetchReadiness(repo, n)))) ready.set(r.number, r);
    for (const n of issues) {
      const r = ready.get(n)!;
      const blockers = r.openBlockers.map((b) => b.number);
      const check = dispatchCheck({ ...r, openBlockers: blockers }, stageOf(payload, n));
      if (!check.ok) { results.push({ issue: n, queued: false, reason: check.reason }); continue; }
      const refused = target && assignProblem(target, pool, agents, { labels: r.labels.map((l) => l.name), owners: issueOwners(r) });
      if (refused) { results.push({ issue: n, queued: false, reason: refused }); continue; }
      // The machine first: a host that checks in between must not see a queued issue without it.
      if (target) await h.addLabels(repo, n, [HOST_LABEL + target]);
      await h.addLabels(repo, n, [QUEUED_LABEL, ...own]);
      await h.addComment(repo, n, [
        `agent-request: mission-control (queued ${new Date().toISOString()})`,
        '',
        blockers.length ? `The orchestrator starts this once ${blockers.map((b) => '#' + b).join(', ')} ${blockers.length > 1 ? 'are' : 'is'} closed.` : 'Ready: the orchestrator starts it when an agent slot is free.',
        ...(note ? ['', '**Note for the agent:**', '', ...note.split('\n').map((l) => '> ' + l)] : []),
      ].join('\n'));
      results.push({ issue: n, queued: true, reason: check.reason });
    }
    cache.delete(repo);
    return c.json({ results });
  } catch (e) {
    return errorResponse(c, e);
  }
});

/** The agent's worklog and open question on an issue, with the maintainer's replies. */
app.get('/api/repos/:owner/:name/issues/:number/agent', async (c) => {
  const repo = repoOf(c)?.repo;
  const number = Number(c.req.param('number'));
  if (!repo || !Number.isInteger(number)) return c.json({ error: 'Bad request.' }, 400);
  try {
    const h = host(repo);
    if (!(await h.ready())) return c.json({ error: h.missing }, 401);
    const t = agentThread(insiderComments(await brief(`thread:${repo}#${number}`, () => h.fetchComments(repo, number)), cache.get(repo)?.payload.config.agents?.trustedCommenters));
    return c.json({ question: t.question, entries: t.entries.slice(-15) });
  } catch (e) {
    return errorResponse(c, e);
  }
});

/** The maintainer answers the agent: a plain comment on the issue, which the orchestrator passes to the agent and records as a decision. */
app.post('/api/repos/:owner/:name/issues/:number/reply', async (c) => {
  const repo = repoOf(c)?.repo;
  const number = Number(c.req.param('number'));
  if (!c.req.header('content-type')?.startsWith('application/json')) return c.json({ error: 'Send JSON.' }, 415);
  const body = (await c.req.json().catch(() => ({}))) as { body?: unknown };
  const text = typeof body.body === 'string' ? body.body.trim() : '';
  if (!repo || !Number.isInteger(number) || !text || text.length > 8_000) return c.json({ error: 'Write an answer (up to 8,000 characters).' }, 400);
  if (/^agent-[a-z]+:/.test(text) || text.includes('<!-- mc -->')) return c.json({ error: "Answers can't start with an agent- prefix." }, 400);
  try {
    const h = host(repo);
    if (!(await h.ready())) return c.json({ error: h.missing }, 401);
    const { payload } = await loadRepo(repo);
    if (!payload.config.agents?.dispatch) return c.json({ error: 'Agents are off for this repository.' }, 403);
    await h.addComment(repo, number, text);
    short.delete(`thread:${repo}#${number}`);
    return c.json({ ok: true });
  } catch (e) {
    return errorResponse(c, e);
  }
});

/** Each host's latest heartbeat. */
const statuses = async (h: Host, repo: string): Promise<OrchestratorStatus[]> =>
  (await brief(`status:${repo}`, () => h.fetchStatusBodies(repo, STATUS_LABEL))).map(decodeStatus).filter((s): s is OrchestratorStatus => !!s);

/** The orchestrators' latest heartbeats (agents, queue, recent log), merged over every host. */
app.get('/api/repos/:owner/:name/orchestrator', async (c) => {
  const repo = repoOf(c)?.repo;
  if (!repo) return c.json({ error: 'Use owner/name, or gitlab:group/project.' }, 400);
  try {
    const h = host(repo);
    if (!(await h.ready())) return c.json({ status: null, online: false });
    // One heartbeat issue per host (a laptop, a cloud VM, ...), shown as one pool.
    const all = await statuses(h, repo);
    return c.json({ status: mergeStatuses(all), online: all.some((s) => isOnline(s)) });
  } catch (e) {
    return errorResponse(c, e);
  }
});

if (process.env.NODE_ENV === 'production') {
  app.use('/*', serveStatic({ root: resolve(ROOT, 'dist') }));
  app.get('*', serveStatic({ path: resolve(ROOT, 'dist/index.html') }));
}

/** A repository's issues and config. Everyone asking at the same time shares one read. */
async function loadRepo(repo: string, fresh = false): Promise<Loaded> {
  const hit = cache.get(repo);
  // While the first read goes on, each request does the next part of it.
  if (hit && !hit.payload.loading && Date.now() - hit.at < (fresh ? FRESH_MS : CACHE_MS)) return hit;
  const running = loading.get(repo);
  if (running) return running;
  const p = readRepo(repo, hit).finally(() => loading.delete(repo));
  loading.set(repo, p);
  return p;
}

async function readRepo(repo: string, hit: Loaded | undefined): Promise<Loaded> {
  const h = host(repo);
  if (!(await h.ready())) throw new GitHubError(h.missing, 401);
  if (snapshots && !issueSync.has(repo)) await restoreSnapshot(repo, snapshots);
  let stale = '';
  /** What went wrong, when an older copy can stand in; anything else is thrown. */
  const olderCopy = (e: unknown, have: boolean) => {
    if (!have || (e instanceof GitHubError && [401, 404, 422].includes(e.status))) throw e;
    stale = e instanceof Error ? e.message : String(e);
    console.error(`${repo}: ${stale}`);
  };
  let own = repoConfigs.get(repo);
  if (!own || Date.now() - own.at >= CONFIG_MS) {
    try { repoConfigs.set(repo, own = { at: Date.now(), config: (await h.fetchRepoConfig(repo)) as PartialConfig | null }); } catch (e) { olderCopy(e, !!own); }
  }
  const mine = privateConfig(ROOT, repo, CONFIGS);
  const base = own!.config || mine ? inheritConfig(TEMPLATE, repo, own!.config, mine) : null;
  const field = base?.statusSource?.startsWith('project:') ? base.statusSource.slice(8) : 'Status';
  let r: Omit<SyncResult, 'calls'>;
  try {
    const got = await issueSync.load(repo, h.issues(repo, field));
    if (process.env.MC_LOG_SYNC === '1') console.log(`${repo}: ${got.issues.length} of ${got.total} issues, ${got.calls} request${got.calls === 1 ? '' : 's'} this time`);
    r = got;
  } catch (e) {
    const known = issueSync.known(repo);
    olderCopy(e, !!known);
    r = known!;
  }
  // The heartbeat rewrites its issue every few minutes; it isn't part of the graph, so it mustn't make the list look changed.
  const issues = r.issues.filter((i) => !i.labels.some((l) => l.name === STATUS_LABEL)).map((i) => slim(i));
  const config = base ?? detectConfig(repo, issues);
  validateConfig(config);
  const payload: RepoPayload = {
    config, issues, source: h.kind, webUrl: hit?.payload.webUrl ?? (await h.webUrl(repo).catch(() => null)) ?? undefined, fetchedAt: new Date().toISOString(),
    ...(r.complete ? {} : { loading: { loaded: r.issues.length, total: r.total } }), ...(stale ? { stale } : {}),
  };
  const out = { at: Date.now(), payload, tag: payloadTag(payload) };
  cache.set(repo, out);
  // An unfinished first read is saved each time, so a new process doesn't start it over.
  if (snapshots && !stale && (!r.complete || hit?.payload.loading || Date.now() - (savedAt.get(repo) ?? 0) >= SNAPSHOT_EVERY_MS)) await saveSnapshot(repo, snapshots);
  return out;
}

/** The same answer for everyone who asks within SHORT_MS. */
function brief<T>(key: string, read: () => Promise<T>): Promise<T> {
  const hit = short.get(key);
  if (hit && Date.now() - hit.at < SHORT_MS) return hit.value as Promise<T>;
  for (const [k, v] of short) if (Date.now() - v.at >= SHORT_MS) short.delete(k);
  const value = read();
  short.set(key, { at: Date.now(), value });
  value.catch(() => short.delete(key));
  return value;
}

async function restoreSnapshot(repo: string, store: SnapshotStore) {
  try {
    const s = await store.get(snapshotKey(repo));
    if (s && issueSync.restore(repo, s)) savedAt.set(repo, Date.now());
  } catch (e) {
    console.error(`${repo}: could not read the cache snapshot: ${e instanceof Error ? e.message : e}`);
  }
}

/** Awaited, not fire-and-forget: Lambda freezes the process once the response is sent. */
async function saveSnapshot(repo: string, store: SnapshotStore) {
  const s = issueSync.snapshot(repo);
  if (!s) return;
  try {
    await store.put(snapshotKey(repo), s);
    savedAt.set(repo, Date.now());
  } catch (e) {
    console.error(`${repo}: could not save the cache snapshot: ${e instanceof Error ? e.message : e}`);
  }
}

function stageOf(p: RepoPayload, n: number): string {
  return buildGraph(p.config, p.issues).nodes.find((x) => x.issue === n)?.stage ?? 'backlog';
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function errorResponse(c: any, e: unknown) {
  if (e instanceof GitHubError) return c.json({ error: e.message }, e.status >= 400 && e.status < 600 ? e.status : 502);
  const msg = e instanceof Error ? e.message : String(e);
  console.error(msg);
  return c.json({ error: msg }, msg.startsWith('Invalid repo config') ? 422 : 500);
}

async function readSecret() {
  const { SecretsManagerClient, GetSecretValueCommand } = await import('@aws-sdk/client-secrets-manager');
  const out = await new SecretsManagerClient({}).send(new GetSecretValueCommand({ SecretId: SECRET_ID }));
  const v = JSON.parse(out.SecretString ?? '{}') as { GITHUB_TOKEN?: string; MC_PASSWORD?: string; MC_CONFIGS?: string | Record<string, PartialConfig> };
  TOKEN = v.GITHUB_TOKEN?.trim() || '';
  PASSWORD = v.MC_PASSWORD?.trim() || '';
  if (v.MC_CONFIGS) CONFIGS = parseConfigs(typeof v.MC_CONFIGS === 'string' ? v.MC_CONFIGS : JSON.stringify(v.MC_CONFIGS));
}

function loadDotEnv() {
  const p = resolve(ROOT, '.env');
  if (!existsSync(p)) return;
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
}

// Lambda Web Functions pass the address to bind as host:port.
const bind = process.env.AWS_LAMBDA_HTTP_ENDPOINT?.match(/^(.*):(\d+)$/);
const port = bind ? Number(bind[2]) : Number(process.env.PORT ?? 8787);
// MC_BIND=127.0.0.1 keeps a server on your own machine off the network: it acts with your GitHub or GitLab credentials.
const hostname = bind?.[1] ?? (process.env.MC_BIND?.trim() || undefined);
serve({ fetch: app.fetch, port, ...(hostname ? { hostname } : {}) }, () => console.log(`Mission Control API on http://localhost:${port}${TOKEN || CONFIGURED.some((r) => r.kind === 'gitlab') ? '' : ' (no GITHUB_TOKEN: no repositories can be read)'}`));
