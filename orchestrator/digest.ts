/**
 * Print the owner's digest (shared/digest.ts). Reads GitHub through `gh`, writes nothing there.
 *
 *   npm run digest -- --repo owner/name [--since 24h|3d|<ISO time>] [--all]
 *
 * Without --since it covers the time since the last such run on this machine (24 hours the first time) and remembers
 * this one, so nothing is shown twice or missed. With --since it remembers nothing. --all: everyone's issues.
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { STATUS_LABEL, decodeStatus, insiderComments, type AgentsConfig, type OrchestratorStatus, type ThreadComment } from '../shared/agents';
import { digest, isMine, parseSince, type DigestIssue } from '../shared/digest';

const run$ = promisify(execFile);
const argv = process.argv.slice(2);
const opt = (n: string) => { const i = argv.indexOf('--' + n); return i < 0 ? undefined : argv[i + 1]; };
const repo = opt('repo') ?? '';
if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) { console.error('Usage: npm run digest -- --repo owner/name [--since 24h] [--all]   (GitHub only)'); process.exit(1); }

const api = async <T>(path: string): Promise<T> => JSON.parse((await run$('gh', ['api', path], { maxBuffer: 64 * 1024 * 1024 })).stdout) as T;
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
type Raw = DigestIssue & { pull_request?: unknown; body: string | null };
type RawComment = ThreadComment & { issue_url: string; user?: { type?: string; login?: string }; author_association?: string };

async function main() {
  const seen = join(homedir(), '.mission-control', 'cockpit', `${repo.replace('/', '__')}.seen`);
  const asked = opt('since'), started = new Date().toISOString();
  const since = parseSince(asked ?? (existsSync(seen) ? readFileSync(seen, 'utf8') : '24h')) ?? (argv.includes('--since') ? null : parseSince('24h'));
  if (!since) { console.error('--since takes 24h, 3d or an ISO time.'); process.exit(1); }
  const me = argv.includes('--all') ? null : (await run$('gh', ['api', 'user', '--jq', '.login'])).stdout.trim();

  const [open, changed, recent, beats, cfg] = await Promise.all([
    pages<Raw>(`repos/${repo}/issues?state=open`),
    pages<Raw>(`repos/${repo}/issues?state=closed&since=${since}`),
    pages<RawComment>(`repos/${repo}/issues/comments?since=${since}`),
    pages<Raw>(`repos/${repo}/issues?state=open&labels=${encodeURIComponent(STATUS_LABEL)}`),
    api<{ content: string }>(`repos/${repo}/contents/.github/control-center.json`)
      .then((f) => (JSON.parse(Buffer.from(f.content, 'base64').toString('utf8')) as { agents?: AgentsConfig }).agents).catch(() => undefined),
  ]);
  const issues = [...open, ...changed].filter((i) => !i.pull_request);
  const extra = cfg?.trustedCommenters;
  const asking = issues.filter((i) => i.state === 'open' && isMine(me, i) && i.labels.some((l) => l.name === 'agent-state:needs-you'));
  const threads = new Map<number, ThreadComment[]>();
  for (let i = 0; i < asking.length; i += 5) await Promise.all(asking.slice(i, i + 5).map(async (x) => { threads.set(x.number, insiderComments(await pages<RawComment>(`repos/${repo}/issues/${x.number}/comments`), extra)); }));

  process.stdout.write(digest({
    repo, since, me, issues, threads, cfg,
    recent: insiderComments(recent, extra).map((c) => ({ issue: Number(c.issue_url.split('/').pop()), comment: c })),
    statuses: beats.map((i) => decodeStatus(i.body)).filter((s): s is OrchestratorStatus => !!s),
  }));
  if (asked === undefined) { mkdirSync(dirname(seen), { recursive: true }); writeFileSync(seen, started); }
}
main().catch((e) => { console.error(`Couldn't read ${repo}: ${String((e as { stderr?: string }).stderr || (e as Error).message).trim().split('\n')[0]}`); process.exit(1); });
