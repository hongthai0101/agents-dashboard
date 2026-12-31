/**
 * Holds back requests after GitHub limits them, for as long as GitHub asks. GitHub has two kinds of limit:
 *  - secondary (too many requests in a burst): 403, 429 or, for GraphQL, 200. One limit covers REST and GraphQL;
 *  - primary (the hourly allowance is used up): `x-ratelimit-remaining: 0`. REST and GraphQL each have their own.
 * Asking again during a limit can make it last longer.
 * https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api
 */
export type Api = 'rest' | 'graphql';
interface Hold { until: number; reason: string }

/** The wait when GitHub names none: a minute, doubled each time the limit is hit again, up to 15 minutes. */
const FIRST_WAIT_MS = 60_000, MAX_WAIT_MS = 15 * 60_000;

export class RateLimits {
  private holds: Record<Api, Hold> = { rest: { until: 0, reason: '' }, graphql: { until: 0, reason: '' } };
  private remaining: Record<Api, { n: number; reset: number }> = { rest: { n: Infinity, reset: 0 }, graphql: { n: Infinity, reset: 0 } };
  private strikes = 0;
  constructor(private now = () => Date.now()) {}

  /** What to tell the user while requests to this API are held back; null when it may be asked. */
  held(api: Api): string | null {
    const { until, reason } = this.holds[api];
    const left = until - this.now();
    if (left <= 0) return null;
    const minutes = Math.ceil(left / 60_000);
    return `GitHub is limiting this server's requests. Trying again in about ${minutes} minute${minutes === 1 ? '' : 's'}. GitHub says: ${reason}`;
  }

  /** Requests (REST) or points (GraphQL) left in the current hour, as GitHub last reported; Infinity when not known. */
  left(api: Api): number {
    const r = this.remaining[api];
    return r.reset && r.reset <= this.now() ? Infinity : r.n;
  }

  /** Note what a response's headers say is left. */
  seen(api: Api, headers: Headers) {
    const n = number(headers, 'x-ratelimit-remaining');
    if (n !== null) this.remaining[api] = { n, reset: (number(headers, 'x-ratelimit-reset') ?? 0) * 1000 };
  }

  /** Reads a refusal. When it is a rate limit, starts holding requests back and returns true. `limited`: GraphQL's error type said so. */
  refused(api: Api, status: number, headers: Headers, message: string, limited = false): boolean {
    const after = number(headers, 'retry-after');
    const spent = headers.get('x-ratelimit-remaining') === '0';
    const refusal = status === 403 || status === 429;
    if (!limited && !/rate limit/i.test(message) && status !== 429 && !(refusal && (after !== null || spent))) return false;
    const now = this.now(), reset = number(headers, 'x-ratelimit-reset');
    // Requests already under way when the limit hit are refused too: they are the same strike.
    if (Math.max(this.holds.rest.until, this.holds.graphql.until) <= now) this.strikes++;
    const wait = after !== null ? after * 1000
      : spent && reset !== null ? reset * 1000 - now
      : Math.min(MAX_WAIT_MS, FIRST_WAIT_MS * 2 ** (this.strikes - 1));
    const hold = { until: now + Math.max(1000, wait), reason: message || `HTTP ${status}` };
    const primary = spent && after === null;
    for (const a of primary ? [api] : (['rest', 'graphql'] as const)) if (hold.until > this.holds[a].until) this.holds[a] = hold;
    return true;
  }

  /** GitHub answered normally: the next limit starts from the shortest wait again. */
  ok(api: Api) { if (this.holds[api].until <= this.now()) this.strikes = 0; }
}

function number(headers: Headers, name: string): number | null {
  const v = headers.get(name);
  return v !== null && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null;
}
