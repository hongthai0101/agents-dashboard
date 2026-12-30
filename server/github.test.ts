import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Reply = { status?: number; body?: unknown; headers?: Record<string, string> };
const node = (number: number) => ({
  number, title: `Issue ${number}`, body: 'text', url: 'u', state: 'OPEN', stateReason: null, createdAt: '2026-01-01T00:00:00Z', closedAt: null, updatedAt: '2026-01-02T00:00:00Z',
  comments: { totalCount: 0 }, labels: { nodes: [] }, milestone: null, assignees: { nodes: [] }, parent: null, closedByPullRequestsReferences: { nodes: [] }, projectItems: { nodes: [] },
});
const page = (numbers: number[], next: string | null = null): Reply => ({ body: { data: { repository: { issues: { totalCount: 99, pageInfo: { hasNextPage: !!next, endCursor: next }, nodes: numbers.map(node) } } } } });

/** GitHub, answering each request in turn. Each test gets the module afresh: it remembers limits and page sizes. */
async function github(replies: Reply[]) {
  vi.resetModules();
  const asked: { size?: number; cursor?: string | null }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_: string, init: RequestInit) => {
    asked.push((JSON.parse(String(init.body)) as { variables: { size: number } }).variables);
    const r = replies.shift();
    if (!r) throw new Error('asked more often than expected');
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200, headers: r.headers });
  }));
  return { gh: await import('./github'), asked };
}

describe('reading issues from GitHub', () => {
  beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => undefined); });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

  it('asks for a smaller page when GitHub times out, from the same place, and keeps to it', async () => {
    const { gh, asked } = await github([{ status: 502 }, { status: 504 }, page([1, 2], 'c2'), page([3])]);
    const src = gh.issueSource('t', 'o/r');
    const p = await src.page('open', 'c1');
    expect(p).toMatchObject({ next: 'c2', total: 99 });
    await src.page('open', p.next);
    expect(asked.map((a) => [a.size, a.cursor])).toEqual([[50, 'c1'], [25, 'c1'], [12, 'c1'], [12, 'c2']]);
  });

  it('gives up when even the smallest page fails', async () => {
    const { gh, asked } = await github(Array.from({ length: 4 }, () => ({ status: 502 })));
    await expect(gh.issueSource('t', 'o/r').page('open', null)).rejects.toMatchObject({ status: 502 });
    expect(asked.map((a) => a.size)).toEqual([50, 25, 12, 10]);
  });

  it('after a slow timeout leaves the smaller page to the next request', async () => {
    const { gh } = await github([]);
    let t = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => t);
    vi.stubGlobal('fetch', async () => { t += 10_000; return new Response('{}', { status: 502 }); });
    expect(await gh.issueSource('t', 'o/r').page('open', 'c1')).toEqual({ issues: [], next: 'c1', again: true });
  });

  it('stops asking while GitHub is limiting us, and says for how long', async () => {
    const { gh, asked } = await github([{ status: 403, body: { message: 'You have exceeded a secondary rate limit.' }, headers: { 'retry-after': '120' } }]);
    const src = gh.issueSource('t', 'o/r');
    await expect(src.page('open', null)).rejects.toMatchObject({ status: 429, message: expect.stringContaining('about 2 minutes') });
    await expect(src.page('open', null)).rejects.toMatchObject({ status: 429 });
    await expect(gh.fetchStatusBodies('t', 'o/r', 'l')).rejects.toMatchObject({ status: 429 });
    expect(asked).toHaveLength(1);
  });

  it('saves the allowance for what matters when little is left', async () => {
    const { gh } = await github([{ ...page([1]), headers: { 'x-ratelimit-remaining': '400', 'x-ratelimit-reset': String(Date.now() / 1000 + 600) } }]);
    const src = gh.issueSource('t', 'o/r');
    expect(src.roomy!()).toBe(true);
    await src.page('open', null);
    expect(src.roomy!()).toBe(false);
  });

  it('a missing issue among several asked for by number is left out', async () => {
    const { gh } = await github([{ body: { data: { repository: { i1: node(1), i2: null } }, errors: [{ type: 'NOT_FOUND', message: 'no 2' }] } }]);
    expect((await gh.issueSource('t', 'o/r').byNumber([1, 2])).map((i) => i.number)).toEqual([1]);
  });
});
