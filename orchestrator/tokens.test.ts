import { describe, expect, it } from 'vitest';
import { accountOf, authEnv, freshTokens, logTag, markLimited, nextAccount, parseAccounts, parseTokens, spentUntil } from './tokens';

const A = 'sk-ant-oat01-aaa', B = 'sk-ant-oat01-bbb', C = 'sk-ant-api03-ccc';
const NOW = Date.UTC(2026, 11, 4, 18, 0);
const MIN = 60_000;

describe('parseTokens: the Claude accounts of a host', () => {
  it('reads one token per line', () => expect(parseTokens(`${A}\n${B}\n${C}\n`)).toEqual([A, B, C]));
  it('reads a JSON list, and a JSON object with tokens', () => {
    expect(parseTokens(JSON.stringify([A, B]))).toEqual([A, B]);
    expect(parseTokens(JSON.stringify({ tokens: [A, C] }))).toEqual([A, C]);
  });
  it('reads the single token a host had before', () => expect(parseTokens(A)).toEqual([A]));
  it('drops repeats and anything that is not a token', () => expect(parseTokens(`${A}, ${A} placeholder ${B}`)).toEqual([A, B]));
  it('is empty for nothing', () => { expect(parseTokens('')).toEqual([]); expect(parseTokens(undefined)).toEqual([]); });
});

describe('authEnv', () => {
  it('signs a plan token in as one, and clears an API key', () => expect(authEnv(A)).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: A, ANTHROPIC_API_KEY: undefined }));
  it('signs an API key in as one, and clears a plan token', () => expect(authEnv(C)).toEqual({ ANTHROPIC_API_KEY: C, CLAUDE_CODE_OAUTH_TOKEN: undefined }));
});

describe('a log names the account its run used, never the token', () => {
  it('round-trips through the log name', () => {
    expect(accountOf(`/logs/${logTag('ENG-12-fix1', 1, 3)}-1796403447080.log`)).toBe(1);
    expect(logTag('ENG-12-fix1', 1, 3)).not.toContain('sk-ant');
  });
  it('adds nothing with one account, and such a log names none', () => {
    expect(logTag('ENG-12-fix1', 0, 1)).toBe('ENG-12-fix1');
    expect(accountOf('/logs/ENG-12-fix1-1796403447080.log')).toBeNull();
  });
});

describe('nextAccount: rotate on a usage limit', () => {
  it('stays on the active account while it is not limited', () => {
    expect(nextAccount({ active: 1, limited: {} }, 3, NOW)).toEqual({ index: 1, wait: null });
  });
  it('moves to the next account when the active one is limited', () => {
    const t = freshTokens();
    markLimited(t, 0, NOW + 30 * MIN);
    expect(nextAccount(t, 3, NOW)).toEqual({ index: 1, wait: null });
  });
  it('wraps round, skipping limited accounts', () => {
    const t = { active: 2, limited: { 2: NOW + 30 * MIN, 0: NOW + 10 * MIN } };
    expect(nextAccount(t, 3, NOW)).toEqual({ index: 1, wait: null });
  });
  it('with every account limited, waits for the one that resets first', () => {
    const t = { active: 0, limited: { 0: NOW + 30 * MIN, 1: NOW + 10 * MIN, 2: NOW + 20 * MIN } };
    expect(nextAccount(t, 3, NOW)).toEqual({ index: 1, wait: NOW + 10 * MIN });
  });
  it('uses an account again once its limit has reset', () => {
    const t = { active: 0, limited: { 0: NOW - MIN, 1: NOW + 10 * MIN } };
    expect(nextAccount(t, 2, NOW)).toEqual({ index: 0, wait: null });
    expect(t.limited).toEqual({ 1: NOW + 10 * MIN });
  });
  it('a late limit message from an account already left keeps the longer reset', () => {
    const t = freshTokens();
    markLimited(t, 0, NOW + 30 * MIN);
    markLimited(t, 0, NOW + 5 * MIN);
    expect(t.limited[0]).toBe(NOW + 30 * MIN);
  });
  it('forgets accounts that are no longer in the list', () => {
    const t = { active: 2, limited: { 2: NOW + 30 * MIN } };
    expect(nextAccount(t, 2, NOW)).toEqual({ index: 0, wait: null });
  });
  it('with one account, a limit is a wait, as before', () => {
    const t = freshTokens();
    markLimited(t, 0, NOW + 30 * MIN);
    expect(nextAccount(t, 1, NOW)).toEqual({ index: 0, wait: NOW + 30 * MIN });
  });
});

describe('the reserve account: last resort, and only up to 80% of its limit', () => {
  it('is named in JSON or as reserve=<token>, and always goes last', () => {
    expect(parseAccounts(JSON.stringify({ tokens: [A, B], reserve: C }))).toEqual({ tokens: [A, B, C], reserve: 2 });
    expect(parseAccounts(`reserve=${A}\n${B}\n${C}`)).toEqual({ tokens: [B, C, A], reserve: 2 });
    expect(parseAccounts(JSON.stringify({ tokens: [A, B, C], reserve: B }))).toEqual({ tokens: [A, C, B], reserve: 2 });
  });
  it('is not held back when it is the only account, and there is none unless one is named', () => {
    expect(parseAccounts(`reserve=${A}`)).toEqual({ tokens: [A], reserve: null });
    expect(parseAccounts(`${A}\n${B}`)).toEqual({ tokens: [A, B], reserve: null });
  });
  it('is not used while another account is free, even when it is the active one', () => {
    expect(nextAccount({ active: 2, limited: { 0: NOW + 30 * MIN } }, 3, NOW, 2)).toEqual({ index: 1, wait: null });
    expect(nextAccount({ active: 1, limited: { 1: NOW + 30 * MIN } }, 3, NOW, 2)).toEqual({ index: 0, wait: null });
  });
  it('is used once every other account is limited', () => {
    expect(nextAccount({ active: 0, limited: { 0: NOW + 30 * MIN, 1: NOW + 10 * MIN } }, 3, NOW, 2)).toEqual({ index: 2, wait: null });
  });
  it('goes back to a usual account as soon as one resets', () => {
    expect(nextAccount({ active: 2, limited: { 0: NOW + 30 * MIN, 1: NOW - MIN } }, 3, NOW, 2)).toEqual({ index: 1, wait: null });
  });
  it('once it is spent too, the host waits for the first reset', () => {
    const t = { active: 2, limited: { 0: NOW + 30 * MIN, 1: NOW + 10 * MIN, 2: NOW + 200 * MIN } };
    expect(nextAccount(t, 3, NOW, 2)).toEqual({ index: 1, wait: NOW + 10 * MIN });
  });

  const event = (info: object) => `{"type":"assistant","message":{}}\n${JSON.stringify({ type: 'rate_limit_event', rate_limit_info: info, uuid: 'u', session_id: 's' })}\n{"type":"assistant"}\n`;
  const secs = (ms: number) => Math.round(ms / 1000);
  it('is under its share while every limit window is under 80%', () => {
    expect(spentUntil(event({ status: 'allowed', utilization: 0.79, resetsAt: secs(NOW + 60 * MIN) }), 0.8, NOW)).toBeNull();
    expect(spentUntil('{"type":"assistant"}\n', 0.8, NOW)).toBeNull();
  });
  it('is spent at 80% of the 5-hour window, until that window resets', () => {
    expect(spentUntil(event({ status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.8, resetsAt: secs(NOW + 60 * MIN) }), 0.8, NOW)).toBe(NOW + 60 * MIN);
  });
  it('is spent at 80% of the weekly window, until the weekly reset', () => {
    const windows = { five_hour: { utilization: 0.3, resetsAt: secs(NOW + 60 * MIN) }, seven_day: { utilization: 0.85, resetsAt: secs(NOW + 3000 * MIN) } };
    expect(spentUntil(event({ status: 'allowed', utilization: 0.3, resetsAt: secs(NOW + 60 * MIN), unifiedWindows: windows }), 0.8, NOW)).toBe(NOW + 3000 * MIN);
  });
  it('reads the last event of the log', () => {
    const log = event({ status: 'allowed', utilization: 0.9, resetsAt: secs(NOW + 60 * MIN) }) + event({ status: 'allowed', utilization: 0.1, resetsAt: secs(NOW + 300 * MIN) });
    expect(spentUntil(log, 0.8, NOW)).toBeNull();
  });
  it('waits 15 minutes when the event names no reset', () => {
    expect(spentUntil(event({ status: 'allowed_warning', utilization: 0.95 }), 0.8, NOW)).toBe(NOW + 15 * MIN);
  });
});
