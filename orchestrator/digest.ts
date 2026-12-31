/**
 * Print the owner's digest (shared/digest.ts). Reads GitHub through `gh` or GitLab through `glab`, writes nothing there.
 *
 *   npm run digest -- --checkout <project folder> [--since 24h|3d|<ISO time>] [--all]
 *   npm run digest -- --repo owner/name|gitlab:group/project …
 *
 * Without --since it covers the time since the last such run on this machine (24 hours the first time) and remembers
 * this one, so nothing is shown twice or missed. With --since it remembers nothing. --all: everyone's issues.
 */
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { STATUS_LABEL, decodeStatus, insiderComments, type AgentsConfig, type OrchestratorStatus, type ThreadComment } from '../shared/agents';
import { digest, isMine, parseSince, type DigestIssue } from '../shared/digest';
import { forgeFromRemote, parseRepoRef, setForge } from '../shared/forge';
import { withStderr } from './forge';
import { gitlabForge, glIssue, type GlIssue } from './forge-gitlab';
import { trustedForge } from './trust';

const run$ = promisify(execFile);
const argv = process.argv.slice(2);
const opt = (n: string) => { const i = argv.indexOf('--' + n); return i < 0 ? undefined : argv[i + 1]; };
const folder = opt('checkout') && resolve(opt('checkout')!.replace(/^~(?=\/|$)/, homedir()));
const ref = (() => {
  if (argv.includes('--repo')) return parseRepoRef(opt('repo') ?? '');
  if (!folder) return null;
  try { return forgeFromRemote(execFileSync('git', ['-C', folder, 'remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })); } catch { return null; }
})();
if (!ref) { console.error('Usage: npm run digest -- --checkout <project folder> | --repo owner/name|gitlab:group/project [--since 24h] [--all]\nThe folder needs an origin remote on GitHub, or on a host with "gitlab" in its name; otherwise add --repo gitlab:group/project.'); process.exit(1); }
const { repo, kind } = ref;
setForge(kind);
/** Where the CLI runs: glab takes a self-managed GitLab's address from the project folder's remote. */
const cwd = folder && existsSync(folder) ? folder : homedir();

const api = async <T>(path: string): Promise<T> => {
  try { return JSON.parse((await run$(kind === 'gitlab' ? 'glab' : 'gh', ['api', path], { cwd, maxBuffer: 64 * 1024 * 1024 })).stdout) as T; } catch (e) { throw withStderr(e); }
};
async function pages<T>(path: string, most = 20): Promise<T[]> {
  const out: T[] = [];
  for (let p = 1; p <= most; p++) {
    const batch = await api<T[]>(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${p}`);
    out.push(...batch);
    if (batch.length < 100) return out;
  }
  console.error(`Only the first ${most * 100} results of ${path.split('?')[0]} were read, so something may be missing.`);
  return out;
}
/** Run `f` on each item, five at a time. */
async function each<T>(items: T[], f: (x: T) => Promise<void>) { for (let i = 0; i < items.length; i += 5) await Promise.all(items.slice(i, i + 5).map(f)); }

/** What the digest needs from the code host. Comments are only those by people who may write to the repository. */
interface Read {
  me(): Promise<string>;
  /** Open issues, and those closed or changed since then. */
  issues(since: string): Promise<DigestIssue[]>;
  beats(): Promise<string[]>;
  config(): Promise<AgentsConfig | undefined>;
  /** The comments since then on `mine`, and every comment on those of them that wait for a person. */
  comments(since: string, mine: DigestIssue[], asking: DigestIssue[], extra?: string[]): Promise<{ recent: { issue: number; comment: ThreadComment }[]; threads: Map<number, ThreadComment[]> }>;
}
const agentsIn = (text: string) => (JSON.parse(text) as { agents?: AgentsConfig }).agents;

type RawComment = ThreadComment & { issue_url: string; user?: { type?: string; login?: string }; author_association?: string };
const github: Read = {
  me: async () => (await api<{ login: string }>('user')).login,
  issues: async (since) => (await Promise.all([pages<DigestIssue & { pull_request?: unknown }>(`repos/${repo}/issues?state=open`), pages<DigestIssue & { pull_request?: unknown }>(`repos/${repo}/issues?state=closed&since=${since}`)])).flat().filter((i) => !i.pull_request),
  beats: async () => (await pages<{ body: string | null }>(`repos/${repo}/issues?state=open&labels=${encodeURIComponent(STATUS_LABEL)}`)).map((i) => i.body ?? ''),
  config: async () => agentsIn(Buffer.from((await api<{ content: string }>(`repos/${repo}/contents/.github/control-center.json`)).content, 'base64').toString('utf8')),
  async comments(since, _mine, asking, extra) {
    const threads = new Map<number, ThreadComment[]>();
    const [recent] = await Promise.all([
      pages<RawComment>(`repos/${repo}/issues/comments?since=${since}`),
      each(asking, async (x) => { threads.set(x.number, insiderComments(await pages<RawComment>(`repos/${repo}/issues/${x.number}/comments`), extra)); }),
    ]);
    return { recent: insiderComments(recent, extra).map((c) => ({ issue: Number(c.issue_url.split('/').pop()), comment: c })), threads };
  },
};

/** A self-managed GitLab gives times in its own time zone, and the digest compares them as text. */
const utc = (t: string) => new Date(t).toISOString();
const changed = new Map<number, string>();
const gl = gitlabForge(repo, cwd, homedir());
const issuesPath = `projects/${encodeURIComponent(repo)}/issues`;
const gitlab: Read = {
  me: () => gl.me(),
  async issues(since) {
    type Raw = GlIssue & { web_url: string; closed_at: string | null; updated_at: string };
    const all = (await Promise.all([pages<Raw>(`${issuesPath}?state=opened`), pages<Raw>(`${issuesPath}?state=closed&updated_after=${since}`)])).flat();
    for (const i of all) changed.set(i.iid, i.updated_at);
    return all.map((i) => ({ ...glIssue(i), user: i.author?.username ? { login: i.author.username } : null, html_url: i.web_url, closed_at: i.closed_at && utc(i.closed_at) }));
  },
  beats: async () => (await pages<GlIssue>(`${issuesPath}?state=opened&labels=${encodeURIComponent(STATUS_LABEL)}`)).map((i) => i.description ?? ''),
  async config() {
    for (const f of ['.gitlab/control-center.json', '.github/control-center.json']) { const t = await gl.fileText(f); if (t) return agentsIn(t); }
    return undefined;
  },
  // GitLab has no list of a project's comments, so read those of each of the owner's issues that changed.
  async comments(since, mine, asking, extra) {
    const me = await gl.me(), trusted = trustedForge(gl, { extra: () => extra, me: () => me });
    const threads = new Map<number, ThreadComment[]>(), recent: { issue: number; comment: ThreadComment }[] = [];
    await each(mine.filter((i) => asking.includes(i) || Date.parse(changed.get(i.number) ?? '') >= Date.parse(since)), async (i) => {
      const cs = await trusted.issueComments(i.number);
      threads.set(i.number, cs);
      recent.push(...cs.map((c) => ({ issue: i.number, comment: { ...c, created_at: utc(c.created_at) } })));
    });
    return { recent, threads };
  },
};

async function main() {
  const host = kind === 'gitlab' ? gitlab : github;
  const seen = join(homedir(), '.mission-control', 'cockpit', `${repo.replaceAll('/', '__')}.seen`);
  const asked = opt('since'), started = new Date().toISOString();
  const since = parseSince(asked ?? (existsSync(seen) ? readFileSync(seen, 'utf8') : '24h')) ?? (argv.includes('--since') ? null : parseSince('24h'));
  if (!since) { console.error('--since takes 24h, 3d or an ISO time.'); process.exit(1); }
  const me = argv.includes('--all') ? null : await host.me();

  const [issues, beats, cfg] = await Promise.all([host.issues(since), host.beats(), host.config().catch(() => undefined)]);
  const mine = issues.filter((i) => isMine(me, i) && !i.labels.some((l) => l.name === STATUS_LABEL));
  const asking = mine.filter((i) => i.state === 'open' && i.labels.some((l) => l.name === 'agent-state:needs-you'));
  const { recent, threads } = await host.comments(since, mine, asking, cfg?.trustedCommenters);

  process.stdout.write(digest({ repo, since, me, issues, threads, cfg, recent, statuses: beats.map(decodeStatus).filter((s): s is OrchestratorStatus => !!s) }));
  if (asked === undefined) { mkdirSync(dirname(seen), { recursive: true }); writeFileSync(seen, started); }
}
main().catch((e) => { console.error(`Couldn't read ${repo}: ${(e as Error).message.trim().split('\n')[0]}`); process.exit(1); });
