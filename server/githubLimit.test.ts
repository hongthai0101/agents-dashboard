import { describe, expect, it } from 'vitest';
import { RateLimits } from './githubLimit';

const H = (h: Record<string, string> = {}) => new Headers(h);
const setup = () => { const c = { t: 1_800_000_000_000 }; return { c, l: new RateLimits(() => c.t) }; };

describe('RateLimits', () => {
  it('a burst limit holds both APIs for as long as GitHub asks', () => {
    const { c, l } = setup();
    expect(l.refused('graphql', 403, H({ 'retry-after': '90' }), 'secondary rate limit')).toBe(true);
    expect(l.held('graphql')).toContain('2 minutes');
    expect(l.held('rest')).not.toBeNull();
    c.t += 90_000;
    expect(l.held('rest')).toBeNull();
  });

  it('a used-up hourly allowance holds only its own API, until it resets', () => {
    const { c, l } = setup();
    l.refused('graphql', 200, H({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(c.t / 1000 + 600) }), 'API rate limit exceeded', true);
    expect(l.held('rest')).toBeNull();
    c.t += 599_000; expect(l.held('graphql')).not.toBeNull();
    c.t += 1_000; expect(l.held('graphql')).toBeNull();
  });

  it('waits longer each time when GitHub names no time, and starts over after a good answer', () => {
    const { c, l } = setup();
    const wait = () => { l.refused('rest', 429, H(), 'slow down'); let n = 0; while (l.held('rest')) { c.t += 60_000; n++; } return n; };
    expect([wait(), wait(), wait()]).toEqual([1, 2, 4]);
    l.ok('rest');
    expect(wait()).toBe(1);
  });

  it('a missing permission is not a rate limit', () => {
    const { l } = setup();
    expect(l.refused('rest', 403, H({ 'x-ratelimit-remaining': '4000' }), 'Resource not accessible by personal access token')).toBe(false);
    expect(l.held('rest')).toBeNull();
  });
});
