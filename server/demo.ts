/**
 * Demo mode (MC_DEMO=1, or `npm run demo`): Mission Control with a made-up repository and no GitHub token.
 * It serves the sample backlog in demo/ and fakes just enough of the agent side (a running orchestrator, agents in
 * every state, an agent question) to try every screen. Send to Claude works in memory only: nothing leaves your
 * machine and nothing is saved.
 */
import { summarize, type RunUsage } from '../shared/usage';
import { speedDays, summarizeSpeed, type JobRec, type PrRec, type RunRec } from '../shared/speed';
import type { Hono } from 'hono';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildGraph, issueText } from '../shared/adapter';
import { searchTexts, slim } from './payload';
import { HOST_LABEL, isHostTarget } from '../shared/hosts';
import { AGENT_STATES, QUEUED_LABEL, agentInfo, runSettingLabels, dispatchCheck, type AgentState, type OrchestratorStatus } from '../shared/agents';
import type { RawIssue, RepoConfig, RepoPayload } from '../shared/types';

export const DEMO_REPO = 'northwind/outfitters';

export function registerDemo(app: Hono, root: string) {
  const read = <T>(p: string): T => JSON.parse(readFileSync(resolve(root, p), 'utf8'));
  const config = read<RepoConfig>('demo/northwind.config.json');
  const issues = read<RawIssue[]>('demo/northwind.issues.json');
  const started = Date.now();
  const payload = (): RepoPayload => ({ config, issues: issues.map((i) => slim(i)), source: 'github', fetchedAt: new Date().toISOString() });
  const byNumber = (n: number) => issues.find((i) => i.number === n);
  const keyOf = (i: RawIssue) => i.title.split(':')[0];
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  // A couple of issues wait on others, so the blocked state shows too.
  const blockedBy: Record<number, number[]> = { [issues[issues.length - 1].number]: [issues[0].number], [issues[issues.length - 2].number]: [issues[1].number] };

  app.get('/api/health', (c) => c.json({ ok: true, github: true, demo: true }));
  app.get('/api/repos', (c) => c.json({ repos: [{ repo: DEMO_REPO, name: config.name }], github: true, demo: true }));
  app.get(`/api/repos/${DEMO_REPO}`, (c) => c.json(payload()));
  app.get(`/api/repos/${DEMO_REPO}/speed`, (c) => c.json(demoSpeed()));
  app.get(`/api/detect/${DEMO_REPO}`, (c) => c.json({ config, issueCount: issues.length }));

  app.get(`/api/repos/${DEMO_REPO}/search`, (c) => c.json({ issues: searchTexts(issues, c.req.query('q') ?? '') }));
  app.get(`/api/repos/${DEMO_REPO}/issues/:number/text`, (c) => {
    const i = byNumber(Number(c.req.param('number')));
    return i ? c.json({ number: i.number, text: issueText(i.body ?? '') }) : c.json({ error: 'No such issue in the demo.' }, 404);
  });

  app.get(`/api/repos/${DEMO_REPO}/issues/:number/readiness`, (c) => {
    const i = byNumber(Number(c.req.param('number')));
    if (!i) return c.json({ error: 'No such issue in the demo.' }, 404);
    const openBlockers = (blockedBy[i.number] ?? []).map((n) => byNumber(n)!).filter((b) => b.state === 'open').map((b) => ({ number: b.number, title: b.title }));
    const stage = buildGraph(config, issues).nodes.find((n) => n.issue === i.number)?.stage ?? 'backlog';
    const check = dispatchCheck({ ...i, openBlockers: openBlockers.map((b) => b.number), openSubIssues: 0 }, stage);
    return c.json({ number: i.number, title: i.title, openBlockers, openSubIssues: 0, check });
  });

  app.post(`/api/repos/${DEMO_REPO}/dispatch`, async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { issues?: number[]; model?: unknown; effort?: unknown; host?: unknown };
    const results = (body.issues ?? []).map((n) => {
      const i = byNumber(n);
      if (!i) return { issue: n, queued: false, reason: 'No such issue in the demo.' };
      for (const name of [QUEUED_LABEL, ...runSettingLabels(body), ...(isHostTarget(body.host) ? [HOST_LABEL + body.host] : [])]) if (!i.labels.some((l) => l.name === name)) i.labels.push({ name });
      return { issue: n, queued: true, reason: 'Queued (demo: nothing is sent anywhere).' };
    });
    return c.json({ results });
  });

  app.get(`/api/repos/${DEMO_REPO}/issues/:number/agent`, (c) => {
    const i = byNumber(Number(c.req.param('number')));
    const a = i ? agentInfo(i.labels.map((l) => l.name)) : null;
    const entries = a?.name ? [
      { kind: 'log' as const, body: `agent-log: Plan for ${keyOf(i!)}: read the spec and the decisions log, write the tests first, then the change.`, at: ago(95) },
      { kind: 'log' as const, body: 'agent-log: Tests written and failing for the right reason; implementing now.', at: ago(40) },
    ] : [];
    const question = a?.state === 'needs-you'
      ? { kind: 'question' as const, body: 'agent-question: Should returns older than 30 days be refused, or allowed with a store-credit refund only?', at: ago(12) }
      : null;
    return c.json({ question, entries: question ? [...entries, question] : entries });
  });
  app.post(`/api/repos/${DEMO_REPO}/issues/:number/reply`, (c) => c.json({ ok: true }));

  app.get(`/api/repos/${DEMO_REPO}/orchestrator`, (c) => {
    const agents = issues.flatMap((i) => {
      const a = agentInfo(i.labels.map((l) => l.name));
      if (!a.name || !a.state || !(a.state in AGENT_STATES)) return [];
      return [{ issue: i.number, key: keyOf(i), name: a.name, state: a.state as AgentState, round: a.state === 'fixing' ? 2 : 1, pr: i.pull_request?.number ?? null, since: ago(30 + (i.number % 7) * 9) }];
    });
    const queue = issues.filter((i) => i.labels.some((l) => l.name === QUEUED_LABEL)).map((i) => ({ issue: i.number, key: keyOf(i), waitingOn: blockedBy[i.number] ?? [] }));
    const at = new Date(Math.max(started, Date.now() - 20_000)).toISOString(), slots = config.agents?.maxParallel ?? 4;
    const status: OrchestratorStatus = {
      host: 'demo-host', at, intervalSeconds: 60, maxParallel: slots,
      hosts: [
        { host: 'demo-host', at, online: true, agents: agents.length, maxParallel: slots, tags: ['linux', 'server'], assigns: true },
        { host: 'demo-mac', at: ago(130), online: false, agents: 0, maxParallel: 1, tags: ['macos'], assigns: true },
      ],
      agents, queue,
      log: [
        { at: ago(3), issue: agents[0]?.issue ?? null, msg: 'author pushed a fix; three fresh reviewers started' },
        { at: ago(18), issue: queue[0]?.issue ?? null, msg: 'queued: waiting for a free agent slot' },
        { at: ago(41), issue: null, msg: 'orchestrator started (demo)' },
      ],
      usage: demoUsage(issues.slice(0, 24).map(keyOf)),
    };
    return c.json({ status, online: true });
  });
}

/** Two weeks of made-up CI runs and PRs for the Release speed tab: the web tests slow down and fail a little more in the last week. */
function demoSpeed() {
  const now = Date.now(), runs: RunRec[] = [], prs: PrRec[] = [];
  speedDays(now).forEach((day, d) => {
    for (let r = 0; r < 8 + ((d * 5) % 7); r++) {
      const seed = d * 13 + r * 7, slow = d > 6 ? 1.2 : 1, on = r % 3 ? 'pr' as const : 'queue' as const;
      const job = (name: string, minutes: number, failEvery: number): JobRec => [name, seed % failEvery === 3 ? 0 : 1, Math.round(minutes * (0.8 + (seed % 9) / 20) * 10) / 10, 0];
      const jobs = [job('web tests', 9 * slow, d > 6 ? 8 : 13), job('api tests', 6, 17), job('typecheck', 1.8, 29), ...(on === 'queue' ? [job('end-to-end', 14 * slow, 11)] : [])];
      runs.push({ id: d * 100 + r, attempt: 1, day, on, workflow: 'ci', conclusion: jobs.every((j) => j[1]) ? 'success' : 'failure', minutes: Math.max(...jobs.map((j) => j[2])) + 0.6, jobs });
      if (on === 'queue') prs.push({ number: d * 100 + r, closed: day, merged: seed % 12 !== 1 });
    }
  });
  return { ...summarizeSpeed(DEMO_REPO, runs, prs, now), errors: [], more: false };
}

/** A month of made-up Claude runs for the demo's usage card: steady work, a little cheaper per run in the last week. */
function demoUsage(keys: string[]) {
  const runs: RunUsage[] = [];
  const now = Date.now();
  for (let d = 29; d >= 0; d--) {
    for (let r = 0; r < 4 + ((d * 7) % 5); r++) {
      const scale = (d < 7 ? 0.7 : 1) * (0.6 + ((d * 13 + r * 7) % 10) / 10);
      runs.push({ key: keys[(d + r) % keys.length], kind: ['author', 'review', 'fix'][r % 3], at: new Date(now - d * 86_400_000 - r * 3_600_000).toISOString(),
        runs: 1, input: Math.round(4_000 * scale), output: Math.round(18_000 * scale), cacheRead: Math.round(900_000 * scale), cacheWrite: Math.round(60_000 * scale), costUsd: Math.round(1.9 * scale * 100) / 100 });
    }
  }
  return summarize(runs, now);
}
