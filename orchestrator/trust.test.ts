import { describe, expect, it } from 'vitest';
import { trustedForge } from './trust';
import { glCanWrite } from '../shared/forge';
import { insiderComments } from '../shared/agents';
import type { ForgeComment } from './forge';

const c = (id: number, login: string | null, body = 'Use Postgres.', o: Partial<ForgeComment> = {}): ForgeComment =>
  ({ id, body, created_at: '2026-12-01T00:00:00Z', ...(login ? { user: { type: 'User', login } } : {}), ...o });

function setup(cs: ForgeComment[], writers: Record<string, boolean | null | Error>, extra: string[] = []) {
  const asked: string[] = []; const ignored: number[] = [];
  let t = 0;
  const f = trustedForge({
    issueComments: async (_n: number) => cs, prComments: async (_n: number) => cs,
    canWrite: async (l: string) => { asked.push(l); const w = l in writers ? writers[l] : false; if (w instanceof Error) throw w; return w; },
  }, { extra: () => extra, me: () => 'host-bot', ignored: (x) => ignored.push(x.id), now: () => t });
  return { f, asked, ignored, later: (ms: number) => { t += ms; } };
}
const ids = (cs: ForgeComment[]) => cs.map((x) => x.id);

describe('trustedForge: whose comments the orchestrator reads', () => {
  it('keeps people who can write and leaves strangers out, on issues and PRs', async () => {
    const { f, ignored } = setup([c(1, 'dana'), c(2, 'stranger'), c(3, 'stranger', 'agent-question: which key?'), c(4, 'stranger', 'restart')], { dana: true });
    expect(ids(await f.issueComments(7))).toEqual([1]);
    expect(ids(await f.prComments(7))).toEqual([1]);
    expect(ignored).toEqual([2, 3, 4]); // each once
  });
  it("doesn't take a read-only organisation member for a writer, whatever the association says", async () => {
    const { f } = setup([c(1, 'reader', 'x', { association: 'MEMBER' })], { reader: false });
    expect(await f.issueComments(7)).toEqual([]);
  });
  it('falls back to the association when the host refuses to name the permission', async () => {
    const { f } = setup([c(1, 'dana', 'x', { association: 'COLLABORATOR' }), c(2, 'eve', 'x', { association: 'CONTRIBUTOR' }), c(3, 'gl')], { dana: null, eve: null, gl: null });
    expect(ids(await f.issueComments(7))).toEqual([1]);
  });
  it('trusts itself, apps and agents.trustedCommenters without asking, and nobody without an account', async () => {
    const { f, asked } = setup([c(1, 'Host-Bot'), c(2, 'ci[bot]', 'x', { user: { type: 'Bot', login: 'ci[bot]' } }), c(3, 'Pam'), c(4, null)], {}, ['@pam']);
    expect(ids(await f.issueComments(7))).toEqual([1, 2, 3]);
    expect(asked).toEqual([]);
  });
  it('fails the read on a passing error, so a comment is retried rather than lost', async () => {
    const { f } = setup([c(1, 'dana')], { dana: new Error('HTTP 502') });
    await expect(f.issueComments(7)).rejects.toThrow('502');
  });
  it('asks once per person, and again after ten minutes', async () => {
    const { f, asked, later } = setup([c(1, 'dana'), c(2, 'dana')], { dana: true });
    await f.issueComments(7); await f.issueComments(8);
    expect(asked).toEqual(['dana']);
    later(11 * 60_000); await f.issueComments(7);
    expect(asked).toEqual(['dana', 'dana']);
  });
  it('says whether an issue author is trusted, for auto-dispatch', async () => {
    const { f } = setup([], { dana: true, odd: null });
    expect([await f.trusted('dana'), await f.trusted('stranger'), await f.trusted('odd'), await f.trusted('odd', 'OWNER'), await f.trusted(undefined)]).toEqual([true, false, false, true, false]);
  });
});

it('GitLab: Developer access or more, for exactly this username', () => {
  const m = [{ username: 'dana', access_level: 30 }, { username: 'dan', access_level: 20 }];
  expect([glCanWrite(m, 'Dana'), glCanWrite(m, 'dan'), glCanWrite(m, 'da')]).toEqual([true, false, false]);
});

it("the dashboard leaves strangers' comments out too, and keeps GitLab's", () => {
  const u = (login: string, author_association?: string, type = 'User') => ({ user: { type, login }, author_association });
  const kept = insiderComments([u('dana', 'OWNER'), u('eve', 'NONE'), u('x[bot]', 'NONE', 'Bot'), u('gl'), u('pam', 'NONE')], ['pam']);
  expect(kept.map((x) => x.user.login)).toEqual(['dana', 'x[bot]', 'gl', 'pam']);
});
