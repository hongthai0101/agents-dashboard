import { describe, expect, it } from 'vitest';
import { ApiCache, type Cached, type CacheStore } from './cache';

function setup() {
  const db = new Map<string, Cached<unknown>>(), clock = { t: 1_000_000 };
  const store: CacheStore = {
    get: async (k) => db.get(k) ?? null, put: async (k, value, at) => void db.set(k, { value, at }),
    touch: async (k, at) => { const e = db.get(k); if (e) db.set(k, { ...e, at }); }, drop: async (k) => void db.delete(k),
  };
  return { clock, tab: () => new ApiCache(store, () => clock.t) };
}

describe('ApiCache', () => {
  it('lets a second tab use the first tab\'s answer until it is too old', async () => {
    const { clock, tab } = setup();
    let asked = 0;
    const ask = async () => ++asked;
    const a = tab(), b = tab();
    expect(await a.shared('k', 50, ask)).toBe(1);
    clock.t += 30;
    expect(await b.shared('k', 50, ask)).toBe(1);
    clock.t += 30;
    expect(await b.shared('k', 50, ask)).toBe(2);
  });
  it('keeps an unchanged value current with touch', async () => {
    const { clock, tab } = setup();
    const c = tab();
    await c.put('k', 'v'); clock.t += 100; await c.touch('k');
    expect(await c.get('k', 50)).toEqual({ value: 'v', at: clock.t });
    await c.drop('k');
    expect(await c.get('k')).toBeNull();
  });
  it('ignores entries over a week old, or from a clock that was ahead', async () => {
    const { clock, tab } = setup();
    const c = tab();
    await c.put('k', 'v'); clock.t += 8 * 86_400_000;
    expect(await c.get('k')).toBeNull();
    await c.put('k', 'v'); clock.t -= 10;
    expect(await c.get('k')).toBeNull();
  });
  it('asks every time when storage is missing or broken', async () => {
    const fail = async () => { throw new Error('no storage'); };
    for (const c of [new ApiCache(null), new ApiCache({ get: fail, put: fail, touch: fail, drop: fail })]) {
      let asked = 0;
      await c.shared('k', 50, async () => ++asked);
      expect(await c.shared('k', 50, async () => ++asked)).toBe(2);
    }
  });
});
