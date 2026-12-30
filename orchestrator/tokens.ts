/**
 * Several Claude accounts for one host. When Claude's usage limit stops a run, the host moves to
 * the next account instead of pausing, and pauses only when every account is limited, until the first one resets.
 *
 * The accounts' tokens come from MC_CLAUDE_TOKENS, or from the AWS secret named by MC_CLAUDE_TOKENS_SECRET_ID. With
 * neither, or with one token, nothing changes: runs use the host's own Claude sign-in and a limit pauses the host.
 * A token is never written to a log, a note or the state file: accounts are named by their place in the list.
 *
 * One account can be the reserve: it is used only while every other account is limited, and only
 * while under RESERVE_LIMIT of its own limit, so the rest of it is left for its owner. It is always last in the list.
 */

/** The share of the reserve account's limit that agents may use (0.8 = 80%). */
export const RESERVE_LIMIT = 0.8;

/** Which account new runs use, and when each limited account resets (ms), by its place in the list. */
export interface TokenState { active: number; limited: Record<string, number> }
export const freshTokens = (): TokenState => ({ active: 0, limited: {} });

const isToken = (t: unknown): t is string => typeof t === 'string' && /^sk-ant-[\w-]+$/.test(t.trim());
/**
 * The accounts in a secret or variable. JSON: a list, or `{"tokens": [...], "reserve": "..."}`. Plain text: tokens
 * split by lines, spaces or commas, the reserve one written `reserve=<token>`. The reserve token is put last, and
 * `reserve` is its place (null when there is none, or when it is the only token: one account is never held back).
 */
export function parseAccounts(raw: string | null | undefined): { tokens: string[]; reserve: number | null } {
  const text = (raw ?? '').trim();
  if (!text) return { tokens: [], reserve: null };
  let list: unknown[] | null = null;
  let held: string | null = null;
  try {
    const j: unknown = JSON.parse(text);
    if (Array.isArray(j)) list = j;
    else if (j && typeof j === 'object') {
      const o = j as { tokens?: unknown; reserve?: unknown };
      list = Array.isArray(o.tokens) ? o.tokens : [];
      if (isToken(o.reserve)) held = o.reserve.trim();
    }
  } catch { /* plain text */ }
  if (!list) {
    list = [];
    for (const word of text.split(/[\s,]+/)) {
      const m = word.match(/^reserve[=:](.+)$/i);
      if (m && isToken(m[1])) held ??= m[1];
      else list.push(word);
    }
  }
  const tokens = [...new Set(list.filter(isToken).map((t) => t.trim()))].filter((t) => t !== held);
  if (!held) return { tokens, reserve: null };
  if (!tokens.length) return { tokens: [held], reserve: null };
  return { tokens: [...tokens, held], reserve: tokens.length };
}
export const parseTokens = (raw: string | null | undefined): string[] => parseAccounts(raw).tokens;

/** How a run signs in with `token`: a plan token (`claude setup-token`) or an API key. The other one is cleared. */
export function authEnv(token: string): Record<string, string | undefined> {
  return token.startsWith('sk-ant-oat')
    ? { CLAUDE_CODE_OAUTH_TOKEN: token, ANTHROPIC_API_KEY: undefined }
    : { ANTHROPIC_API_KEY: token, CLAUDE_CODE_OAUTH_TOKEN: undefined };
}

/** A run's log name carries the account it ran on (`…-acct2-1796403447080.log`), so a limit is charged to that one. */
export const logTag = (tag: string, index: number, count: number) => (count > 1 ? `${tag}-acct${index + 1}` : tag);
export function accountOf(log: string | null | undefined): number | null {
  const m = (log ?? '').match(/-acct(\d+)-\d+\.log$/);
  return m ? Number(m[1]) - 1 : null;
}

/** Record that account `index` is limited until `until`. */
export function markLimited(t: TokenState, index: number, until: number): void {
  t.limited[index] = Math.max(t.limited[index] ?? 0, until);
}

/**
 * The account to use now. The active one while it isn't limited; else the next one in the list that isn't; the
 * reserve account (`reserve`, the last one) only when every other one is limited. With every account limited, the
 * one that resets first, and `wait` is when (ms). Limits that have passed are dropped.
 */
export function nextAccount(t: TokenState, count: number, now = Date.now(), reserve: number | null = null): { index: number; wait: number | null } {
  for (const k of Object.keys(t.limited)) if (t.limited[k] <= now || Number(k) >= count) delete t.limited[k];
  const usual = reserve === null ? count : count - 1;
  const start = t.active < usual ? t.active : 0;
  for (let step = 0; step < usual; step++) {
    const i = (start + step) % usual;
    if (!t.limited[i]) return { index: i, wait: null };
  }
  if (reserve !== null && !t.limited[reserve]) return { index: reserve, wait: null };
  let first = 0;
  for (let i = 1; i < count; i++) if (t.limited[i] < t.limited[first]) first = i;
  return { index: first, wait: t.limited[first] };
}

type Window = { utilization?: unknown; resetsAt?: unknown };
/**
 * Whether a run's stream-json log says its account has used `limit` or more of a limit window (5-hour or weekly).
 * Read from the log's last `rate_limit_event`. Returns when the account may be used again (ms): the latest reset of
 * the windows at or over `limit`, or 15 minutes from `now` when the event names none. null while under `limit`, and
 * when the log holds no such event.
 */
export function spentUntil(logText: string, limit = RESERVE_LIMIT, now = Date.now()): number | null {
  const at = logText.lastIndexOf('"type":"rate_limit_event"');
  if (at < 0) return null;
  const end = logText.indexOf('\n', at);
  const line = logText.slice(logText.lastIndexOf('\n', at) + 1, end < 0 ? logText.length : end);
  let info: (Window & { unifiedWindows?: Record<string, Window | undefined> }) | undefined;
  try { info = (JSON.parse(line) as { rate_limit_info?: typeof info }).rate_limit_info; } catch { return null; }
  if (!info) return null;
  let until: number | null = null;
  for (const w of [info, ...Object.values(info.unifiedWindows ?? {})]) {
    if (!w || typeof w.utilization !== 'number' || w.utilization < limit) continue;
    // Claude Code gives the reset in seconds.
    const reset = typeof w.resetsAt === 'number' && w.resetsAt > 0 ? (w.resetsAt < 1e11 ? w.resetsAt * 1000 : w.resetsAt) : 0;
    until = Math.max(until ?? 0, reset > now ? reset : now + 15 * 60_000);
  }
  return until;
}
