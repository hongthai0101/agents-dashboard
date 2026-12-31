/**
 * Slack (optional, docs/SLACK.md): what needs the owner reaches them as a direct message, and their answer goes back to the
 * issue as a comment. GitHub stays the record: nothing here changes a run, it only posts the comment the orchestrator reads
 * on its next check. The connection is Slack's Socket Mode, opened from this host, so nothing has to reach the host.
 */
import type { AgentsConfig, SlackConfig } from '../shared/agents';
import { forge } from '../shared/forge';
import type { AgentQuestion } from '../shared/question';

/* ---------- who ---------- */
const low = (s: string) => s.trim().replace(/^@/, '').toLowerCase();
const byLogin = (r: Record<string, string> | undefined, login: string) => Object.entries(r ?? {}).find(([l]) => low(l) === low(login))?.[1];

export interface Person { login: string; id: string; /** Set for a deputy: whose answer it is. */ for?: string }
/** The people a message about an issue goes to, who are also the only ones who may answer it: its owners, else the fallback, with their deputies. */
export function people(cfg: SlackConfig, owners: string[]): Person[] {
  const mapped = owners.filter((o) => byLogin(cfg.users, o));
  const base = mapped.length ? mapped : cfg.fallback ? [cfg.fallback] : [];
  const out: Person[] = [];
  const add = (login: string, whose?: string) => {
    const id = byLogin(cfg.users, login);
    if (id && !out.some((p) => p.id === id)) out.push({ login, id, ...(whose ? { for: whose } : {}) });
  };
  for (const o of base) add(o);
  for (const o of base) for (const d of Object.entries(cfg.deputies ?? {}).find(([l]) => low(l) === low(o))?.[1] ?? []) add(d, o);
  return out;
}

/* ---------- what: the messages ---------- */
export type NoticeKind = 'question' | 'stop' | 'ready';
/** One thing that waits for a person, as this host remembers it. */
export interface Notice {
  issue: number; key: string; kind: NoticeKind;
  /** When it came up (ms), and when the last reminder went out. */
  at: number; reminded?: number;
  /** Not sent before then (ms): a routine question leaves the Cockpit time to settle it. */
  due: number;
  sent: { login: string; id: string; channel: string; ts: string }[];
  /** The issue's owners when it came up. */
  owners?: string[];
  /** People Slack refused for good (an unknown user, say). */
  failed?: string[];
}
export interface Waiting { key: string; kind: NoticeKind; title: string; url: string; text: string; question?: AgentQuestion; /** The question comment's id. */ q?: number; askedAt?: number }

const HOUR = 3_600_000;
export const ROUTINE_WAIT_MIN = 15;

/** What to do with an issue's notices now. `waiting`: what waits for a person on it at this moment, or null. */
export function plan(cfg: SlackConfig, issue: number, notices: Notice[], waiting: Waiting | null, now: number): { open: Notice | null; close: Notice[]; send: boolean; remind: boolean } {
  const mine = notices.filter((n) => n.issue === issue);
  const close = mine.filter((n) => n.key !== waiting?.key);
  if (!waiting) return { open: null, close, send: false, remind: false };
  const routine = waiting.question?.kind === 'routine';
  const at = waiting.askedAt ?? now;
  const open = mine.find((n) => n.key === waiting.key)
    ?? { issue, key: waiting.key, kind: waiting.kind, at, due: routine ? at + (cfg.routineAfterMinutes ?? ROUTINE_WAIT_MIN) * 60_000 : now, sent: [] };
  const [first, every] = [cfg.remindHours?.[0] ?? 4, cfg.remindHours?.[1] ?? 24];
  const last = open.reminded ?? Number.NEGATIVE_INFINITY;
  const remind = open.sent.length > 0 && first > 0 && (open.reminded ? every > 0 && now - last >= every * HOUR : now - Math.max(open.at, open.due) >= first * HOUR);
  return { open, close, send: now >= open.due, remind };
}

/** Text for Slack's mrkdwn: its three control characters escaped (so nothing in an issue can mention a channel), and GitHub's bold and links converted. */
export function mrkdwn(s: string, max = 2_800): string {
  const t = s.replace(/<!--[\s\S]*?-->/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/\*\*(.+?)\*\*/g, '*$1*').replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s|]+)\)/g, '<$2|$1>').trim();
  return t.length > max ? t.slice(0, max).replace(/[&<][^;>]*$/, '') + '…' : t;
}
const plain = (s: string, max: number) => (s.length > max ? s.slice(0, max - 1) + '…' : s);

/** Marks our blocks with what they are about, so any host can handle an answer: `mc|repo|issue|question comment`. */
const blockId = (repo: string, issue: number, q?: number) => `mc|${repo}|${issue}|${q ?? ''}`;
export function parseBlockId(id: string | undefined): { repo: string; issue: number; q: number | null } | null {
  const m = id?.match(/^mc\|([^|]+)\|(\d+)\|(\d*)$/);
  return m ? { repo: m[1], issue: Number(m[2]), q: m[3] ? Number(m[3]) : null } : null;
}

type Block = Record<string, unknown>;
export interface Message { text: string; blocks: Block[] }

export function noticeMessage(o: { repo: string; issue: number; w: Waiting; person: Person; detail?: SlackConfig['detail'] }): Message {
  const { w } = o;
  const q = w.question;
  const what = w.kind === 'ready' ? 'Ready for you to merge' : w.kind === 'stop' ? 'Needs you'
    : q?.kind === 'scope' ? 'Needs you: a change to the scope' : q?.kind === 'access' ? 'Needs you: access' : 'Needs you: a question';
  const head = `*${what}*${o.person.for ? ` (you stand in for ${mrkdwn(o.person.for)})` : ''}\n<${w.url}|#${o.issue} ${mrkdwn(w.title, 200).replace(/\|/g, '/')}>`;
  const id = blockId(o.repo, o.issue, w.q);
  const blocks: Block[] = [{ type: 'section', block_id: id, text: { type: 'mrkdwn', text: head } }];
  const full = o.detail !== 'link';
  if (full && w.text) blocks.push({ type: 'section', text: { type: 'mrkdwn', text: mrkdwn(q?.text ?? w.text) || '(no text)' } });
  if (full && q?.options.length) {
    // The buttons are short, so the options are written out above them.
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: q.options.map((x, i) => `*${i + 1}.* ${mrkdwn(x, 500)}${i === q.recommended ? '  ★ _recommended_' : ''}`).join('\n') } });
    blocks.push({ type: 'actions', block_id: `${id}#a`, elements: q.options.map((x, i) => ({
      type: 'button', action_id: `mc-option-${i}`, value: plain(x, 1_900), text: { type: 'plain_text', text: plain(`${i + 1}. ${x}`, 72) }, ...(i === q.recommended ? { style: 'primary' } : {}),
    })) });
  }
  const how = w.kind === 'ready' ? `Merge it on ${forge().name}, or reply in this thread to tell the agent what to change.`
    : w.kind === 'stop' ? 'Reply in this thread to tell the agent how to go on.' : `${full && q?.options.length ? 'Press a button, or reply' : 'Reply'} in this thread. Your answer is posted on the issue.`;
  blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: how }] });
  return { text: `${what}: #${o.issue} ${plain(w.title, 200)}`, blocks };
}

/** The same message once nothing waits any more: no buttons, and what came of it. */
export function closedMessage(o: { repo: string; issue: number; title: string; url: string; note: string }): Message {
  return { text: `#${o.issue}: ${o.note}`, blocks: [{ type: 'section', block_id: blockId(o.repo, o.issue), text: { type: 'mrkdwn', text: `~Needs you~ ${mrkdwn(o.note, 600)}\n<${o.url}|#${o.issue} ${mrkdwn(o.title, 200).replace(/\|/g, '/')}>` } }] };
}

/** Who settled a question, from the comments after it: the Cockpit, the agent's own standing rule, or a person. */
export function outcome(after: { body: string }[]): { by: 'cockpit' | 'agent' | 'person'; note: string } | null {
  for (const c of after) {
    const b = c.body.replace(/<!--[\s\S]*?-->/g, '').trim();
    if (b.startsWith('**Settled by the Cockpit**')) return { by: 'cockpit', note: `Settled by the Cockpit: ${firstDecision(b)}` };
    if (b.startsWith('agent-proceed:')) return { by: 'agent', note: 'The agent went ahead with its own recommendation.' };
    if (!/^agent-[a-z]+:/.test(b) && !c.body.includes('<!-- mc -->')) return { by: 'person', note: 'Answered.' };
  }
  return null;
}
const firstDecision = (b: string) => plain((b.match(/\*\*Decision:\*\*\s*(.+)/)?.[1] ?? 'see the issue').trim(), 300);

/* ---------- the answer ---------- */
/** Slack's text as typed: its escapes undone, links as their address, and no hidden markers that would make the orchestrator skip it. */
export function typed(s: string): string {
  return s.replace(/<(https?:[^|>]+)(?:\|[^>]*)?>/g, '$1').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/<!--|-->/g, '').trim();
}
export function answerComment(p: Person, text: string): string {
  return `**${p.for ? `Decided by ${p.login} for ${p.for}` : 'Decided by the owner'}** (${p.login}, in Slack)\n\n${text}`;
}

export type SlackApi = (method: string, body: Record<string, unknown>) => Promise<Record<string, unknown>>;
export interface Desk {
  repo: string;
  cfg: () => SlackConfig | undefined;
  api: SlackApi;
  /** The issue's title, address and owners. */
  issue(n: number): Promise<{ title: string; url: string; owners: string[]; open: boolean }>;
  /** The comment id of the question that is open on the issue or its PR now, or null. */
  openQuestion(n: number): Promise<number | null>;
  comment(n: number, body: string): Promise<void>;
  log(issue: number | null, msg: string): void;
}

interface Payload {
  type?: string; user?: { id?: string }; channel?: { id?: string }; message?: { ts?: string; blocks?: { block_id?: string }[] };
  actions?: { action_id?: string; block_id?: string; value?: string }[];
  event_id?: string;
  event?: { type?: string; subtype?: string; bot_id?: string; channel_type?: string; user?: string; text?: string; channel?: string; ts?: string; thread_ts?: string };
}

/** Handles what Slack sends: a pressed option, or a reply in the thread of one of our messages. */
export function answers(d: Desk) {
  const busy = new Set<string>();
  const seen = new Set<string>();
  const say = (channel: string, thread_ts: string, text: string) => d.api('chat.postMessage', { channel, thread_ts, text: mrkdwn(text) }).catch(() => undefined);

  async function give(at: { repo: string; issue: number; q: number | null }, user: string, channel: string, ts: string, text: string, button: boolean) {
    const cfg = d.cfg();
    if (!cfg) return;
    if (low(at.repo) !== low(d.repo)) return void await say(channel, ts, `This Slack app also serves another repository, so I can't pass this on. Please answer on the issue itself (${at.repo}#${at.issue}).`);
    const lock = `${at.issue}:${at.q ?? ''}`;
    if (button && busy.has(lock)) return;
    busy.add(lock);
    try {
      const i = await d.issue(at.issue);
      const who = people(cfg, i.owners).find((p) => p.id === user);
      if (!who) return void await say(channel, ts, `Only ${people(cfg, i.owners).map((p) => p.login).join(' or ') || 'the owner'} can answer this one.`);
      if (!i.open) return void await say(channel, ts, 'This issue is closed, so I posted nothing.');
      if (button && at.q !== null && (await d.openQuestion(at.issue)) !== at.q) return void await say(channel, ts, 'This question was already answered. Reply in this thread if you want to change the answer.');
      const clean = typed(text);
      if (!clean) return;
      await d.comment(at.issue, answerComment(who, clean));
      d.log(at.issue, `answer from ${who.login} in Slack posted on the issue`);
      await say(channel, ts, `Posted on the issue: ${plain(clean, 300)}`);
    } catch (e) {
      d.log(at.issue, `couldn't pass on an answer from Slack: ${(e as Error).message.split('\n')[0]}`);
      await say(channel, ts, "I couldn't post your answer on the issue. Please answer there directly.");
    } finally { busy.delete(lock); }
  }

  return async function handle(type: string, p: Payload): Promise<void> {
    if (type === 'interactive' && p.type === 'block_actions') {
      const a = p.actions?.[0];
      const at = parseBlockId(a?.block_id?.replace(/#a$/, ''));
      if (!a?.action_id?.startsWith('mc-option-') || !at || !p.user?.id || !p.channel?.id || !p.message?.ts) return;
      return give(at, p.user.id, p.channel.id, p.message.ts, a.value ?? '', true);
    }
    const e = p.event;
    if (type !== 'events_api' || e?.type !== 'message' || e.channel_type !== 'im' || e.subtype || e.bot_id || !e.user || !e.channel || !e.ts) return;
    // Slack repeats an event it got no answer to in time.
    if (p.event_id) { if (seen.has(p.event_id)) return; seen.add(p.event_id); if (seen.size > 500) seen.delete([...seen][0]); }
    if (!e.thread_ts || e.thread_ts === e.ts) return void await say(e.channel, e.ts, 'Please reply in the thread of the question you mean, so I know which issue it is for.');
    // The message may have been sent by another host, so read what it is about from the message itself.
    let at: ReturnType<typeof parseBlockId> = null;
    try {
      const r = (await d.api('conversations.replies', { channel: e.channel, ts: e.thread_ts, limit: 1 })) as { messages?: { blocks?: { block_id?: string }[] }[] };
      at = r.messages?.[0]?.blocks?.map((b) => parseBlockId(b.block_id)).find(Boolean) ?? null;
    } catch (err) {
      d.log(null, `couldn't read a Slack thread: ${(err as Error).message}`);
      return void await say(e.channel, e.thread_ts, "I couldn't read which issue this is about. Please answer on the issue itself.");
    }
    if (at) await give(at, e.user, e.channel, e.thread_ts, e.text ?? '', false);
  };
}

/* ---------- the connection ---------- */
export class SlackError extends Error {
  constructor(readonly code: string, /** Worth trying again later. */ readonly passing: boolean) { super(`Slack: ${code}`); }
}
/** Slack's Web API with the bot token. Reads take form fields; JSON is accepted for writes only. */
export function slackApi(token: string, fetcher: typeof fetch = fetch): SlackApi {
  return async (method, body) => {
    const read = method === 'conversations.replies';
    const res = await fetcher(`https://slack.com/api/${method}`, {
      method: 'POST', signal: AbortSignal.timeout(15_000),
      headers: { authorization: `Bearer ${token}`, 'content-type': read ? 'application/x-www-form-urlencoded' : 'application/json; charset=utf-8' },
      body: read ? new URLSearchParams(Object.entries(body).map(([k, v]) => [k, String(v)])).toString() : JSON.stringify(body),
    }).catch((e: Error) => { throw new SlackError(e.message, true); });
    if (res.status === 429 || res.status >= 500) throw new SlackError(`HTTP ${res.status}`, true);
    const j = (await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }))) as { ok?: boolean; error?: string };
    if (!j.ok) throw new SlackError(j.error ?? 'unknown_error', ['ratelimited', 'internal_error', 'fatal_error', 'service_unavailable', 'request_timeout'].includes(j.error ?? ''));
    return j;
  };
}

interface Socket { addEventListener(t: string, f: (e: { data?: unknown }) => void): void; send(s: string): void; close(): void }
/** Listen for answers until the process ends: reconnects when Slack refreshes the connection, slower after each failure. */
export function listen(o: { appToken: string; handle: (type: string, payload: Payload) => Promise<void>; log: (msg: string) => void; open?: (url: string) => Socket; api?: SlackApi; retryMs?: number }): void {
  const WS = (globalThis as { WebSocket?: new (url: string) => Socket }).WebSocket;
  if (!o.open && !WS) { o.log('Slack answers need Node 22 or newer on this host. Messages are still sent; answer them on the issue.'); return; }
  const open = o.open ?? ((url: string) => new WS!(url));
  const api = o.api ?? slackApi(o.appToken);
  const base = o.retryMs ?? 2_000;
  let failures = 0; let said = '';
  const again = () => { const t = setTimeout(connect, Math.min(base * 2 ** failures, 300_000)); (t as { unref?: () => void }).unref?.(); failures++; };
  async function connect(): Promise<void> {
    let url: string;
    try { url = String((await api('apps.connections.open', {})).url); } catch (e) {
      const why = (e as Error).message;
      if (why !== said) { said = why; o.log(`can't listen for answers from Slack (${why}); trying again`); }
      return again();
    }
    let done = false;
    const next = () => { if (!done) { done = true; again(); } };
    try {
      const ws = open(url);
      ws.addEventListener('message', (ev) => {
        let m: { type?: string; envelope_id?: string; payload?: Payload; reason?: string };
        try { m = JSON.parse(String(ev.data)); } catch { return; }
        if (m.type === 'hello') { failures = 0; if (said) { said = ''; o.log('listening for answers from Slack again'); } return; }
        // A refresh: open the next connection now; this one finishes by itself.
        if (m.type === 'disconnect') { failures = 0; next(); ws.close(); return; }
        if (!m.envelope_id) return;
        ws.send(JSON.stringify({ envelope_id: m.envelope_id })); // Slack wants it within 3 seconds, so before any work
        void o.handle(m.type ?? '', m.payload ?? {}).catch((e: Error) => o.log(`couldn't handle a Slack answer: ${e.message.split('\n')[0]}`));
      });
      ws.addEventListener('close', next);
      ws.addEventListener('error', next);
    } catch { next(); }
  }
  void connect();
}

/* ---------- each check ---------- */
/** Send, remind and close for one issue. Returns the issue's notices to keep. */
export async function notify(o: {
  cfg: SlackConfig; api: SlackApi; repo: string; issue: number; title: string; url: string; owners: string[];
  notices: Notice[]; waiting: Waiting | null; /** Comments after the question that was open, when it no longer is. */ after: (key: string) => { body: string }[]; now: number;
  log: (msg: string) => void;
}): Promise<Notice[]> {
  const p = plan(o.cfg, o.issue, o.notices, o.waiting, o.now);
  for (const n of p.close) {
    const out = n.kind === 'question' ? outcome(o.after(n.key)) : null;
    const note = out?.note ?? 'Nothing waits for you here any more.';
    for (const m of n.sent) await o.api('chat.update', { channel: m.channel, ts: m.ts, ...closedMessage({ repo: o.repo, issue: o.issue, title: o.title, url: o.url, note }) }).catch(() => undefined);
    // What was settled for the owner: said once, so they can overrule it.
    if (out && out.by !== 'person' && o.cfg.settled !== 'off') for (const m of n.sent.length ? n.sent : people(o.cfg, o.owners).filter((x) => !x.for).map((x) => ({ channel: x.id, ts: '' }))) {
      const said = closedMessage({ repo: o.repo, issue: o.issue, title: o.title, url: o.url, note: '' });
      (said.blocks[0] as { text: { text: string } }).text.text = `*Settled for you.* ${mrkdwn(out.note, 600)}\n<${o.url}|#${o.issue} ${mrkdwn(o.title, 200).replace(/\|/g, '/')}>\nReply in this thread to overrule it.`;
      await o.api('chat.postMessage', { channel: m.channel, ...(m.ts ? { thread_ts: m.ts } : {}), unfurl_links: false, unfurl_media: false, blocks: said.blocks, text: `Settled for you: #${o.issue}` })
        .catch((e: Error) => o.log(`couldn't tell the owner in Slack what was settled: ${e.message}`));
    }
  }
  const n = p.open;
  if (!n || !o.waiting) return [];
  if (p.send) {
    const who = people(o.cfg, o.owners);
    if (!who.length && !n.failed) { n.failed = []; o.log(`nobody to tell in Slack: agents.slack.users has no entry for ${o.owners.join(', ') || 'its owner'}, and there is no fallback`); }
    for (const person of who) {
      if (n.sent.some((m) => m.id === person.id) || n.failed?.includes(person.id)) continue;
      try {
        const r = await o.api('chat.postMessage', { channel: person.id, unfurl_links: false, unfurl_media: false, ...noticeMessage({ repo: o.repo, issue: o.issue, w: o.waiting, person, detail: o.cfg.detail }) });
        n.sent.push({ login: person.login, id: person.id, channel: String(r.channel), ts: String(r.ts) });
        o.log(`told ${person.login} in Slack`);
      } catch (e) {
        if (!(e instanceof SlackError && e.passing)) (n.failed ??= []).push(person.id);
        o.log(`couldn't tell ${person.login} in Slack: ${(e as Error).message}`);
      }
    }
  }
  if (p.remind) {
    n.reminded = o.now;
    for (const m of n.sent) await o.api('chat.postMessage', { channel: m.channel, thread_ts: m.ts, reply_broadcast: true, text: 'Still waiting for you.' }).catch(() => undefined);
  }
  return [n];
}

/** The tokens, taken out of the environment so no agent, reviewer or start script this process starts inherits them. */
export function takeTokens(env: NodeJS.ProcessEnv = process.env): { bot?: string; app?: string } {
  const t = { bot: env.SLACK_BOT_TOKEN?.trim() || undefined, app: env.SLACK_APP_TOKEN?.trim() || undefined };
  delete env.SLACK_BOT_TOKEN; delete env.SLACK_APP_TOKEN;
  return t;
}
/** Whether this repository uses Slack: only when its config has a slack block with someone in it. */
export const slackOn = (a: Pick<AgentsConfig, 'slack'>): boolean => !!a.slack && Object.keys(a.slack.users ?? {}).length > 0;
