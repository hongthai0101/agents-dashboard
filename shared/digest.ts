/**
 * The owner's digest: what waits for them, what was settled for them, and what happened to their issues since they last
 * looked. Built from the same labels, comments and heartbeats as everything else (docs/COCKPIT.md, "The digest").
 */
import { agentInfo, agentThread, isOnline, type AgentsConfig, type OrchestratorStatus, type ThreadComment } from './agents';
import { prRef } from './forge';
import { issueOwners, poolHosts, waitingForHost, wantedHosts } from './hosts';

export interface DigestIssue {
  number: number; title: string; html_url: string; state: 'open' | 'closed'; state_reason?: string | null; closed_at: string | null;
  user: { login: string } | null; labels: { name: string }[];
}
export interface DigestInput {
  repo: string; since: string; now?: number;
  /** Only this login's issues; null: everyone's. */
  me: string | null;
  issues: DigestIssue[];
  /** All comments of the issues that wait for a person. */
  threads: Map<number, ThreadComment[]>;
  /** Comments anywhere in the repository since `since`, by people who belong to it. */
  recent: { issue: number; comment: ThreadComment }[];
  statuses: OrchestratorStatus[];
  cfg?: Pick<AgentsConfig, 'hosts' | 'assign'>;
}

/** Whether an issue is this person's: its mc:owner: labels, else its author. */
export const isMine = (me: string | null, i: Pick<DigestIssue, 'user' | 'labels'>): boolean => me === null || issueOwners(i).includes(me.toLowerCase());

const age = (ms: number) => { const m = Math.max(1, Math.round(ms / 60_000)); return m < 60 ? `${m} min` : m < 2880 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} days`; };
/** One line of someone else's text: no line breaks, no HTML comments, not too long. */
export function oneLine(s: string, max = 200): string {
  const t = s.replace(/<!--[\s\S]*?-->/g, ' ').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1).trimEnd() + '…' : t;
}

/** What a comment settled without the owner, or null: the Cockpit's own answers, and agents that went ahead (agents.autoProceed). */
export function settled(body: string): { by: string; what: string } | null {
  const t = body.trim();
  if (t.startsWith('**Settled by the Cockpit**')) return { by: 'the Cockpit', what: oneLine(t.match(/\*\*Decision:\*\*\s*([^\n]+)/)?.[1] ?? t.split('\n').slice(1).join(' ')) };
  if (t.startsWith('agent-proceed:')) return { by: 'the agent itself', what: oneLine(t.slice('agent-proceed:'.length)) };
  return null;
}

export function digest(o: DigestInput): string {
  const now = o.now ?? Date.now();
  const mine = o.issues.filter((i) => isMine(o.me, i) && !i.labels.some((l) => l.name === 'mc:orchestrator'));
  const byNumber = new Map(mine.map((i) => [i.number, i]));
  const link = (i: DigestIssue) => `[#${i.number}](${i.html_url}) ${oneLine(i.title, 90)}`;
  const agents = new Map(o.statuses.flatMap((s) => s.agents.map((a) => [a.issue, { ...a, host: s.host }] as const)));
  const pr = (n: number | null | undefined) => (n ? `, ${prRef(n)}` : '');
  const hosts = o.statuses.flatMap((s) => poolHosts({ ...s, hosts: undefined }, o.cfg, now));

  const waits: string[] = [], building: string[] = [], queued: string[] = [];
  for (const i of mine.filter((x) => x.state === 'open')) {
    const labels = i.labels.map((l) => l.name), a = agentInfo(labels), run = agents.get(i.number);
    if (a.state === 'needs-you') {
      const q = agentThread(o.threads.get(i.number) ?? []).question;
      const rec = q?.question && q.question.recommended !== null ? ` The agent recommends: ${oneLine(q.question.options[q.question.recommended], 80)}.` : '';
      waits.push(q ? `- **Question${q.question?.kind ? ` (${q.question.kind})` : ''}**, for ${age(now - Date.parse(q.at))}: ${link(i)}. ${oneLine(q.body)}${rec}`
        : `- **Stopped:** ${link(i)}${pr(run?.pr)}. ${oneLine(run?.note ?? 'The last comments on the issue say why.')}`);
    } else if (a.state === 'ready') waits.push(`- **Ready to merge:** ${link(i)}${pr(run?.pr)}`);
    else if (a.state === 'stalled') waits.push(`- **Stalled:** ${link(i)}${run ? ` on ${run.host}` : ''}. ${oneLine(run?.note ?? '')}`.trimEnd());
    else if (a.queued) {
      const away = waitingForHost(wantedHosts(labels, o.cfg), hosts, now);
      const blockers = o.statuses.flatMap((s) => s.queue).find((q) => q.issue === i.number)?.waitingOn ?? [];
      queued.push(`- ${link(i)}${blockers.length ? `, blocked by ${blockers.map((n) => '#' + n).join(', ')}` : away ? `, ${away}` : ''}`);
    } else if (a.name && a.state) building.push(`- ${link(i)}: ${a.state}${run?.round ? `, round ${run.round}` : ''}${pr(run?.pr)}${run ? ` (${run.host})` : ''}`);
  }
  const forYou = o.recent.flatMap(({ issue, comment }) => {
    const i = byNumber.get(issue), s = i && comment.created_at >= o.since ? settled(comment.body) : null;
    return i && s ? [`- ${link(i)}: ${s.what} ([by ${s.by}](${comment.html_url ?? i.html_url}))`] : [];
  });
  const closed = mine.filter((i) => i.state === 'closed' && i.closed_at && i.closed_at >= o.since && i.state_reason !== 'not_planned').map((i) => `- ${link(i)}`);
  const away = o.statuses.filter((s) => !isOnline(s, now)).map((s) => `${s.host} (last seen ${age(now - Date.parse(s.at))} ago)`);

  const part = (title: string, l: string[]) => (l.length ? [`## ${title}`, '', ...l, ''] : []);
  const body = [
    ...part(`Waiting for you (${waits.length})`, waits),
    ...part('Settled for you: reply on the issue to overrule', forYou),
    ...part(`Finished (${closed.length})`, closed),
    ...part(`Being built (${building.length})`, building),
    ...part(`Queued (${queued.length})`, queued),
  ];
  return [
    `# ${o.repo}: since ${age(now - Date.parse(o.since))} ago${o.me ? `, issues of ${o.me}` : ''}`, '',
    ...(body.length ? body : ['Nothing waits for you, and nothing happened.', '']),
    ...(!o.statuses.length ? ['No orchestrator has ever reported here, so no agents run.', ''] : away.length ? [`Hosts offline: ${away.join(', ')}.`, ''] : []),
  ].join('\n').trimEnd() + '\n';
}

/** `24h`, `3d` or an ISO time, as an ISO time; null when it is neither. */
export function parseSince(s: string, now = Date.now()): string | null {
  const m = /^(\d{1,4})([hd])$/.exec(s.trim());
  const t = m ? now - Number(m[1]) * (m[2] === 'h' ? 3_600_000 : 86_400_000) : Date.parse(s);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}
