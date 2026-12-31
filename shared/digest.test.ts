import { describe, expect, it } from 'vitest';
import type { OrchestratorStatus, ThreadComment } from './agents';
import { digest, oneLine, parseSince, settled, type DigestInput, type DigestIssue } from './digest';
import { setForge } from './forge';

const now = Date.parse('2026-12-31T12:00:00Z');
const ago = (h: number) => new Date(now - h * 3_600_000).toISOString();
const issue = (number: number, labels: string[], over: Partial<DigestIssue> = {}): DigestIssue =>
  ({ number, title: `Issue ${number}`, html_url: `https://x/${number}`, state: 'open', closed_at: null, user: { login: 'Dana' }, labels: labels.map((name) => ({ name })), ...over });
const status = (host: string, h: number, over: Partial<OrchestratorStatus> = {}): OrchestratorStatus => ({ host, at: ago(h), intervalSeconds: 60, maxParallel: 2, agents: [], queue: [], log: [], ...over });
const say = (body: string, h: number): ThreadComment => ({ body, created_at: ago(h), html_url: 'https://x/c' });
const base = (over: Partial<DigestInput>): DigestInput => ({ repo: 'acme/shop', since: ago(24), now, me: 'dana', issues: [], threads: new Map(), recent: [], statuses: [status('build-1', 0)], ...over });

describe("the owner's digest", () => {
  it('puts what waits first: open questions with their kind and recommendation, ready PRs, stopped agents', () => {
    const run = (n: number, state: 'ready' | 'needs-you', note?: string) => ({ issue: n, key: '#' + n, name: 'a', state, round: 1, pr: n + 100, since: ago(1), note });
    const out = digest(base({
      issues: [issue(1, ['agent:a', 'agent-state:needs-you']), issue(2, ['agent:a', 'agent-state:ready']), issue(3, ['agent:a', 'agent-state:needs-you'])],
      threads: new Map([[1, [say('agent-question: Drop CSV export?\n<!-- mc-question {"kind":"scope","options":["Keep it","Drop it"],"recommended":0} -->', 5)]], [3, []]]),
      statuses: [status('build-1', 0, { agents: [run(2, 'ready'), run(3, 'needs-you', 'Still failing after 2 fix rounds')] })],
    }));
    expect(out).toContain('## Waiting for you (3)');
    expect(out).toContain('- **Question (scope)**, for 5 h: [#1](https://x/1) Issue 1. Drop CSV export? The agent recommends: Keep it.');
    expect(out).toContain('- **Ready to merge:** [#2](https://x/2) Issue 2, PR #102');
    expect(out).toContain('- **Stopped:** [#3](https://x/3) Issue 3, PR #103. Still failing after 2 fix rounds');
  });
  it('lists everything settled without the owner since then, and nothing older', () => {
    const c = '**Settled by the Cockpit** (routine question; reply here to overrule it)\n\n**Decision:** Use the existing client.\n**Why:** …';
    const out = digest(base({ issues: [issue(1, [])], recent: [{ issue: 1, comment: say(c, 3) }, { issue: 1, comment: say('agent-proceed: went with option A', 2) }, { issue: 1, comment: say(c, 30) }, { issue: 1, comment: say('Thanks', 1) }] }));
    expect(out.match(/by the Cockpit/g)).toHaveLength(1);
    expect(out).toContain('Use the existing client. ([by the Cockpit](https://x/c))');
    expect(out).toContain('went with option A ([by the agent itself](https://x/c))');
  });
  it("shows only the owner's issues, by mc:owner: label or else author, unless asked for all", () => {
    const issues = [issue(1, ['mc:queued']), issue(2, ['mc:queued', 'mc:owner:sam']), issue(3, ['mc:queued', 'mc:owner:dana'], { user: { login: 'sam' } })];
    expect(digest(base({ issues }))).toContain('## Queued (2)');
    expect(digest(base({ issues, me: null }))).toContain('## Queued (3)');
  });
  it('says what is finished, and why a queued issue waits', () => {
    const out = digest(base({
      issues: [issue(1, [], { state: 'closed', closed_at: ago(2) }), issue(2, [], { state: 'closed', closed_at: ago(50) }), issue(3, [], { state: 'closed', closed_at: ago(2), state_reason: 'not_planned' }), issue(4, ['mc:queued', 'mc:host:macos']), issue(5, ['mc:queued'])],
      statuses: [status('build-1', 0, { queue: [{ issue: 5, key: '#5', waitingOn: [4] }] }), status('dana-mac', 3, { tags: ['macos'] })],
    }));
    expect(out).toContain('## Finished (1)');
    expect(out).toContain('Issue 4, waiting for macos, offline for 3 h');
    expect(out).toContain('Issue 5, blocked by #4');
    expect(out).toContain('Hosts offline: dana-mac (last seen 3 h ago).');
  });
  it("writes a merge request the way GitLab links it", () => {
    setForge('gitlab');
    const out = digest(base({ issues: [issue(2, ['agent:a', 'agent-state:ready'])], statuses: [status('h', 0, { agents: [{ issue: 2, key: '#2', name: 'a', state: 'ready', round: 1, pr: 102, since: ago(1) }] })] }));
    setForge('github');
    expect(out).toContain('MR !102');
  });

  it('is short when there is nothing', () => expect(digest(base({}))).toBe('# acme/shop: since 24 h ago, issues of dana\n\nNothing waits for you, and nothing happened.\n'));
  it("keeps other people's text on one line, without hidden comments", () => {
    expect(oneLine('a\n\n# b <!-- hidden --> c')).toBe('a # b c');
    expect(oneLine('x'.repeat(300))).toHaveLength(200);
    expect(settled('We settled it')).toBeNull();
  });
  it('reads 24h, 3d and ISO times', () => {
    expect(parseSince('24h', now)).toBe(ago(24));
    expect(parseSince('3d', now)).toBe(ago(72));
    expect(parseSince('2026-12-30T12:00:00Z', now)).toBe(ago(24));
    expect(parseSince('soon', now)).toBeNull();
  });
});
