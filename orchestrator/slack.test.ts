import { describe, expect, it, vi } from 'vitest';
import { answerComment, answers, listen, mrkdwn, notify, noticeMessage, outcome, parseBlockId, people, plan, slackApi, SlackError, takeTokens, typed, type Desk, type Notice, type SlackApi, type Waiting } from './slack';
import { ownerOnly, parseQuestion } from '../shared/question';
import { agentThread, type SlackConfig } from '../shared/agents';
import { autoProceed } from './plan';
import { isHuman } from './context';

const hidden = (o: object) => `<!-- mc-question ${JSON.stringify(o)} -->`;
const cfg: SlackConfig = { users: { dana: 'U1', Sam: 'U2', kim: 'U3' }, deputies: { dana: ['sam'] } };
const HOUR = 3_600_000;

describe('parseQuestion: who may answer', () => {
  it('reads the hidden line and leaves it out of the text', () => {
    expect(parseQuestion(`Which library?\n${hidden({ kind: 'routine', options: ['A', 'B'], recommended: 1 })}`)).toEqual({ kind: 'routine', options: ['A', 'B'], recommended: 1, text: 'Which library?' });
  });
  it('calls a question scope when its text changes the scope, whatever the agent called it', () => {
    for (const t of ['Should I drop the second acceptance criterion?', 'May I expand the scope to cover refunds?', 'CSV export is listed as out of scope. Add it anyway?', 'Can we relax acceptance criteria 2 and 3?'])
      expect(parseQuestion(`${t}\n${hidden({ kind: 'routine' })}`).kind, t).toBe('scope');
  });
  it('leaves routine questions alone that only mention the criteria', () => {
    for (const t of ['The acceptance criteria say 10 items. Which list component?', 'Which telescope icon?', 'Add an index or a cache?']) expect(parseQuestion(t).kind, t).toBeNull();
  });
  it('survives a broken line and bad values', () => {
    expect(parseQuestion('A? <!-- mc-question {oops} -->')).toMatchObject({ kind: null, options: [], recommended: null, text: 'A?' });
    expect(parseQuestion(`A? ${hidden({ kind: 'boss', options: ['x', 3, ''], recommended: 4 })}`)).toMatchObject({ kind: null, options: ['x'], recommended: null });
  });
  it('agentThread gives the kind and the comment id, and hides the line from the dashboard', () => {
    const q = agentThread([{ id: 9, body: `agent-question: A or B? ${hidden({ kind: 'access' })}`, created_at: '1' }]).question;
    expect(q).toMatchObject({ id: 9, body: 'A or B?', question: { kind: 'access' } });
  });
});

describe('autoProceed leaves scope and access to the owner', () => {
  const base = { title: 'T', labels: [], now: Date.parse('2026-12-01T05:00:00Z'), minutes: 10, protect: [], protectLabels: [] };
  const ask = (body: string) => autoProceed({ ...base, question: { body, at: '2026-12-01T04:00:00Z' } });
  it('even when the team protects nothing', () => {
    expect(ask(`A or B? ${hidden({ kind: 'scope' })}`)).toMatchObject({ go: false, why: "changes the issue's scope" });
    expect(ask(`A or B? ${hidden({ kind: 'access' })}`).go).toBe(false);
    expect(ask(`Drop the acceptance criterion? ${hidden({ kind: 'routine' })}`).go).toBe(false);
    expect(ask(`A or B? ${hidden({ kind: 'routine' })}`).go).toBe(true);
    expect([ownerOnly('scope'), ownerOnly('access'), ownerOnly('routine'), ownerOnly(null)]).toEqual([true, true, false, false]);
  });
});

describe('people', () => {
  it('finds the owner and their deputies, whatever the case', () => {
    expect(people(cfg, ['Dana'])).toEqual([{ login: 'Dana', id: 'U1' }, { login: 'sam', id: 'U2', for: 'Dana' }]);
  });
  it('uses the fallback only when no owner is known, and nobody without one', () => {
    expect(people(cfg, ['bot'])).toEqual([]);
    expect(people({ ...cfg, fallback: 'kim' }, ['bot'])).toEqual([{ login: 'kim', id: 'U3' }]);
    expect(people({ ...cfg, fallback: 'kim' }, ['sam'])).toEqual([{ login: 'sam', id: 'U2' }]);
  });
});

const w = (o: Partial<Waiting> = {}): Waiting => ({ key: 'q:5', kind: 'question', title: 'Export', url: 'https://github.com/acme/shop/issues/3', text: 'A or B?', q: 5, askedAt: 0, question: { kind: 'scope', options: ['Keep out', 'Add <CSV>'], recommended: 0, text: 'A or B?' }, ...o });
const routine = w({ question: { kind: 'routine', options: [], recommended: null, text: 'A?' } });

describe('plan: when to send, remind and close', () => {
  it('sends what the owner must decide at once, and gives the Cockpit 15 minutes on a routine question', () => {
    expect(plan(cfg, 3, [], w(), 1000).send).toBe(true);
    expect(plan(cfg, 3, [], routine, 14 * 60_000).send).toBe(false);
    expect(plan(cfg, 3, [], routine, 15 * 60_000).send).toBe(true);
  });
  it('reminds after 4 hours, then every 24', () => {
    const n: Notice = { issue: 3, key: 'q:5', kind: 'question', at: 0, due: 0, sent: [{ login: 'dana', id: 'U1', channel: 'D', ts: '1' }] };
    expect(plan(cfg, 3, [n], w(), 3 * HOUR).remind).toBe(false);
    expect(plan(cfg, 3, [n], w(), 4 * HOUR).remind).toBe(true);
    expect(plan(cfg, 3, [{ ...n, reminded: 4 * HOUR }], w(), 27 * HOUR).remind).toBe(false);
    expect(plan(cfg, 3, [{ ...n, reminded: 4 * HOUR }], w(), 28 * HOUR).remind).toBe(true);
    expect(plan({ ...cfg, remindHours: [0, 0] }, 3, [n], w(), 90 * HOUR).remind).toBe(false);
  });
  it('closes what no longer waits, and only on its own issue', () => {
    const n = (issue: number, key: string): Notice => ({ issue, key, kind: 'question', at: 0, due: 0, sent: [] });
    expect(plan(cfg, 3, [n(3, 'q:4'), n(8, 'q:1')], w(), 0).close.map((x) => x.key)).toEqual(['q:4']);
    expect(plan(cfg, 3, [n(3, 'q:5')], null, 0)).toMatchObject({ open: null, close: [{ key: 'q:5' }] });
  });
});

describe('messages', () => {
  it('escapes what an issue could use to mention people, and converts links and bold', () => {
    expect(mrkdwn('<!channel> **now** & [docs](https://example.com/a) <!-- x -->')).toBe('&lt;!channel&gt; *now* &amp; <https://example.com/a|docs>');
    expect(mrkdwn('x'.repeat(5000)).length).toBeLessThan(3000);
  });
  it('has a button per option, the recommended one marked, within Slack\'s limits', () => {
    const m = noticeMessage({ repo: 'acme/shop', issue: 3, w: w({ question: { kind: 'scope', options: ['x'.repeat(3000), 'B'], recommended: 1, text: 'y'.repeat(9000) } }), person: { login: 'dana', id: 'U1' } });
    const act = m.blocks.find((b) => b.type === 'actions') as { elements: { value: string; text: { text: string }; style?: string }[] };
    expect(act.elements.map((e) => e.style)).toEqual([undefined, 'primary']);
    for (const e of act.elements) { expect(e.value.length).toBeLessThanOrEqual(2000); expect(e.text.text.length).toBeLessThanOrEqual(75); }
    for (const b of m.blocks) if (b.type === 'section') expect((b.text as { text: string }).text.length).toBeLessThanOrEqual(3000);
    expect(new Set(m.blocks.map((b) => b.block_id).filter(Boolean)).size).toBe(2);
  });
  it('sends only the link when asked to', () => {
    const m = JSON.stringify(noticeMessage({ repo: 'acme/shop', issue: 3, w: w(), person: { login: 'dana', id: 'U1' }, detail: 'link' }));
    expect(m).not.toContain('A or B?'); expect(m).not.toContain('CSV'); expect(m).toContain('issues/3');
  });
  it('knows its own blocks', () => {
    expect(parseBlockId('mc|acme/shop|3|5')).toEqual({ repo: 'acme/shop', issue: 3, q: 5 });
    expect(parseBlockId('mc|g/sub/p|3|')).toEqual({ repo: 'g/sub/p', issue: 3, q: null });
    expect(parseBlockId('other')).toBeNull();
  });
  it('says who settled a question', () => {
    expect(outcome([{ body: 'agent-log: x' }, { body: '**Settled by the Cockpit** (routine)\n\n**Decision:** Use B\n**Why:** …' }])).toEqual({ by: 'cockpit', note: 'Settled by the Cockpit: Use B' });
    expect(outcome([{ body: '<!-- mc -->\nagent-proceed: going ahead' }])?.by).toBe('agent');
    expect(outcome([{ body: 'Use A' }])?.by).toBe('person');
    expect(outcome([])).toBeNull();
  });
  it("an answer is read as the owner's, and can't hide a marker", () => {
    expect(typed('a &lt;b&gt; <https://example.com|x> &amp; &lt;!-- mc --&gt;')).toBe('a <b> https://example.com &  mc');
    expect(isHuman({ body: answerComment({ login: 'sam', id: 'U2', for: 'dana' }, typed('agent-log: &lt;!-- mc --&gt;')) })).toBe(true);
    expect(answerComment({ login: 'sam', id: 'U2', for: 'dana' }, 'B')).toContain('Decided by sam for dana');
  });
});

function desk(o: { owners?: string[]; open?: boolean; question?: number | null; fail?: boolean; parent?: string } = {}) {
  const posted: [number, string][] = []; const said: string[] = [];
  const api: SlackApi = async (m, b) => {
    if (m === 'conversations.replies') return { ok: true, messages: [{ blocks: [{ block_id: o.parent ?? 'mc|acme/shop|3|5' }] }] };
    said.push(String(b.text)); return { ok: true };
  };
  const d: Desk = {
    repo: 'acme/shop', api, cfg: () => cfg, log: () => undefined,
    issue: async () => ({ title: 'T', url: 'u', owners: o.owners ?? ['dana'], open: o.open ?? true }),
    openQuestion: async () => (o.question === undefined ? 5 : o.question),
    comment: async (n, b) => { if (o.fail) throw new Error('HTTP 502'); posted.push([n, b]); },
  };
  const press = (user: string, block = 'mc|acme/shop|3|5#a') => answers(d)('interactive', { type: 'block_actions', user: { id: user }, channel: { id: 'D1' }, message: { ts: '1.0' }, actions: [{ action_id: 'mc-option-1', block_id: block, value: 'Add CSV' }] });
  const reply = (user: string, e: object = {}) => answers(d)('events_api', { event_id: 'E1', event: { type: 'message', channel_type: 'im', user, text: 'Use B', channel: 'D1', ts: '2.0', thread_ts: '1.0', ...e } });
  return { posted, said, press, reply, d };
}

describe('answers from Slack', () => {
  it("posts the owner's button and thread reply on the issue", async () => {
    const x = desk(); await x.press('U1'); await x.reply('U1');
    expect(x.posted).toEqual([[3, '**Decided by the owner** (dana, in Slack)\n\nAdd CSV'], [3, '**Decided by the owner** (dana, in Slack)\n\nUse B']]);
  });
  it('takes a deputy, and nobody else', async () => {
    const x = desk(); await x.press('U2'); await x.press('U3'); await x.press('U9'); await x.reply('U3');
    expect(x.posted).toEqual([[3, '**Decided by sam for dana** (sam, in Slack)\n\nAdd CSV']]);
    expect(x.said.at(-1)).toBe('Only dana or sam can answer this one.');
  });
  it("doesn't take a button for a question that was answered, but does take a later reply", async () => {
    const x = desk({ question: null }); await x.press('U1'); expect(x.posted).toEqual([]);
    await x.reply('U1'); expect(x.posted).toHaveLength(1);
  });
  it('posts nothing for another repository, a closed issue, a bot, an edit or a message outside a thread', async () => {
    const a = desk(); await a.press('U1', 'mc|acme/other|3|5#a'); expect(a.posted).toEqual([]);
    const b = desk({ open: false }); await b.press('U1'); expect(b.posted).toEqual([]);
    const c = desk(); await c.reply('U1', { bot_id: 'B1' }); await c.reply('U1', { subtype: 'message_changed' }); await c.reply('U1', { thread_ts: undefined }); await c.reply('U1', { channel_type: 'channel' });
    expect(c.posted).toEqual([]); expect(c.said).toHaveLength(1);
    const e = desk({ parent: 'something-else' }); await e.reply('U1'); expect(e.posted).toEqual([]);
  });
  it("tells the owner when GitHub didn't take the answer", async () => {
    const x = desk({ fail: true }); await x.press('U1'); expect(x.said.at(-1)).toContain("couldn't post");
  });
  it('handles a double press and a repeated event once', async () => {
    const x = desk(); const h = answers(x.d);
    const p = { type: 'block_actions', user: { id: 'U1' }, channel: { id: 'D1' }, message: { ts: '1.0' }, actions: [{ action_id: 'mc-option-0', block_id: 'mc|acme/shop|3|5#a', value: 'A' }] };
    await Promise.all([h('interactive', p), h('interactive', p)]);
    const ev = { event_id: 'E1', event: { type: 'message', channel_type: 'im', user: 'U1', text: 'B', channel: 'D1', ts: '2.0', thread_ts: '1.0' } };
    await h('events_api', ev); await h('events_api', ev);
    expect(x.posted).toHaveLength(2);
  });
});

describe('notify', () => {
  function run(over: Partial<Parameters<typeof notify>[0]> = {}, bad?: SlackError) {
    const calls: [string, Record<string, unknown>][] = []; const logs: string[] = [];
    const api: SlackApi = async (m, b) => { calls.push([m, b]); if (bad) throw bad; return { ok: true, channel: `D-${b.channel}`, ts: '1.0' }; };
    const go = (o: Partial<Parameters<typeof notify>[0]> = {}) => notify({ cfg, api, repo: 'acme/shop', issue: 3, title: 'T', url: 'https://example.com/3', owners: ['dana'], notices: [], waiting: w(), after: () => [], now: 0, log: (m) => logs.push(m), ...over, ...o });
    return { calls, logs, go };
  }
  it('tells the owner and deputy once, then closes the messages when it is answered', async () => {
    const x = run(); const n = await x.go();
    expect(n[0].sent.map((m) => m.channel)).toEqual(['D-U1', 'D-U2']);
    expect(await x.go({ notices: n, now: HOUR })).toEqual(n);
    expect(x.calls).toHaveLength(2);
    expect(await x.go({ notices: n, waiting: null, after: () => [{ body: 'Use A' }] })).toEqual([]);
    expect(x.calls.slice(2).map((c) => c[0])).toEqual(['chat.update', 'chat.update']);
    expect(JSON.stringify(x.calls[2][1])).not.toContain('mc-option');
  });
  it('tells the owner what the Cockpit settled, in a message they can overrule by reply', async () => {
    const x = run(); const first = await x.go({ waiting: routine, now: 1 });
    expect(x.calls).toEqual([]);
    const after = () => [{ body: '**Settled by the Cockpit** (routine)\n\n**Decision:** Use B' }];
    await x.go({ notices: first, waiting: null, after });
    expect(x.calls).toHaveLength(1);
    expect(x.calls[0]).toMatchObject(['chat.postMessage', { channel: 'U1' }]);
    expect(JSON.stringify(x.calls[0][1])).toContain('Use B');
    expect(parseBlockId((x.calls[0][1].blocks as { block_id: string }[])[0].block_id)).toEqual({ repo: 'acme/shop', issue: 3, q: null });
    const y = run({ cfg: { ...cfg, settled: 'off' } }); await y.go({ notices: first, waiting: null, after }); expect(y.calls).toEqual([]);
  });
  it('tries again after a passing failure, and not after a final one', async () => {
    const x = run({}, new SlackError('ratelimited', true)); const n = await x.go(); await x.go({ notices: n }); expect(x.calls).toHaveLength(4);
    const y = run({}, new SlackError('channel_not_found', false)); const m = await y.go(); await y.go({ notices: m }); expect(y.calls).toHaveLength(2);
  });
  it('says once when nobody is known', async () => {
    const x = run({ owners: ['bot'] }); const n = await x.go(); await x.go({ notices: n });
    expect(x.logs).toHaveLength(1); expect(x.calls).toEqual([]);
  });
});

describe('the connection', () => {
  class Fake { on: Record<string, ((e: { data?: unknown }) => void)[]> = {}; sent: string[] = []; addEventListener(t: string, f: (e: { data?: unknown }) => void) { (this.on[t] ??= []).push(f); } send(s: string) { this.sent.push(s); } close() { this.fire('close'); } fire(t: string, d?: object) { this.on[t]?.forEach((f) => f({ data: d && JSON.stringify(d) })); } }
  it('acknowledges first, hands the answer on, and connects again once after a refresh', async () => {
    vi.useFakeTimers();
    const socks: Fake[] = []; const got: string[] = [];
    listen({ appToken: 'x', api: async () => ({ url: 'wss://x' }), open: () => { const f = new Fake(); socks.push(f); return f; }, handle: async (t) => { expect(socks[0].sent).toHaveLength(1); got.push(t); }, log: () => undefined, retryMs: 10 });
    await vi.advanceTimersByTimeAsync(0);
    socks[0].fire('message', { type: 'hello' });
    socks[0].fire('message', { type: 'interactive', envelope_id: 'e1', payload: {} });
    expect(socks[0].sent).toEqual(['{"envelope_id":"e1"}']); expect(got).toEqual(['interactive']);
    socks[0].fire('message', { type: 'disconnect', reason: 'refresh_requested' }); // also closes
    await vi.advanceTimersByTimeAsync(1000);
    expect(socks).toHaveLength(2);
    vi.useRealTimers();
  });
  it('says once that it cannot connect, and keeps trying more slowly', async () => {
    vi.useFakeTimers(); let tries = 0; const logs: string[] = [];
    listen({ appToken: 'x', api: async () => { tries++; throw new SlackError('invalid_auth', false); }, open: () => new Fake(), handle: async () => undefined, log: (m) => logs.push(m), retryMs: 10 });
    await vi.advanceTimersByTimeAsync(100);
    expect(tries).toBeGreaterThan(2); expect(tries).toBeLessThan(6); expect(logs).toHaveLength(1);
    vi.useRealTimers();
  });
  it('tells passing Slack failures from final ones, and never puts the token in the error', async () => {
    const api = (status: number, body: object) => slackApi('xoxb-secret', (async () => new Response(JSON.stringify(body), { status })) as typeof fetch);
    await expect(api(200, { ok: false, error: 'invalid_auth' })('chat.postMessage', {})).rejects.toMatchObject({ code: 'invalid_auth', passing: false });
    await expect(api(429, {})('chat.postMessage', {})).rejects.toMatchObject({ passing: true });
    await expect(api(200, { ok: false, error: 'x' })('chat.postMessage', {})).rejects.not.toThrow('secret');
  });
  it('takes the tokens out of the environment', () => {
    const env = { SLACK_BOT_TOKEN: 'b', SLACK_APP_TOKEN: 'a', PATH: '/bin' } as NodeJS.ProcessEnv;
    expect(takeTokens(env)).toEqual({ bot: 'b', app: 'a' }); expect(env).toEqual({ PATH: '/bin' });
  });
});
