/**
 * Whose comments count. Comments on an issue or PR are the orchestrator's input: a plain one is the owner's decision, and
 * `hold` or `restart` on the heartbeat issue is a command. On a public repository anyone can comment, so only comments by
 * people who can write to the repository are read, plus the logins in agents.trustedCommenters. The filter sits on the
 * forge itself, so no reader of comments can forget it.
 */
import type { Forge, ForgeComment } from './forge';

/** GitHub's author_association for people the owner let in. Used when the permission itself can't be read. */
const INSIDERS = ['OWNER', 'MEMBER', 'COLLABORATOR'];
const KEEP_MS = 10 * 60_000;

const lower = (s: string) => s.trim().replace(/^@/, '').toLowerCase();

export interface TrustOptions {
  /** Logins trusted without write access (agents.trustedCommenters), read at every check. */
  extra: () => string[] | undefined;
  /** The login the orchestrator posts as. */
  me: () => string | null;
  /** Told once per comment that was left out. */
  ignored?: (c: ForgeComment, issue: number) => void;
  now?: () => number;
}

/** The same forge, whose comment lists hold only trusted comments. */
export function trustedForge<F extends Pick<Forge, 'issueComments' | 'prComments' | 'canWrite'>>(forge: F, o: TrustOptions): F & { trusted(login: string | undefined, association?: string): Promise<boolean> } {
  const now = o.now ?? Date.now;
  const known = new Map<string, { ok: boolean | null; at: number }>();
  const told = new Set<number>();

  /** Whether the login may write; null when the host refuses to say. A passing failure throws, so the check is retried, not guessed. */
  async function canWrite(login: string): Promise<boolean | null> {
    const k = lower(login);
    const hit = known.get(k);
    if (hit && now() - hit.at < KEEP_MS) return hit.ok;
    const ok = await forge.canWrite(login);
    known.set(k, { ok, at: now() });
    return ok;
  }
  const named = (login: string) => lower(login) === lower(o.me() ?? '') || (o.extra() ?? []).some((x) => lower(x) === lower(login));

  async function person(login: string | undefined, association?: string): Promise<boolean> {
    if (!login) return false;
    return named(login) || ((await canWrite(login)) ?? INSIDERS.includes(association ?? ''));
  }
  async function trusted(c: ForgeComment): Promise<boolean> {
    // An app acts here only because someone with admin access installed it. Its comments are never read as the owner's (isHuman).
    if (c.user?.type === 'Bot') return true;
    return person(c.user?.login, c.association);
  }
  async function only(n: number, cs: ForgeComment[]): Promise<ForgeComment[]> {
    const out: ForgeComment[] = [];
    for (const c of cs) {
      if (await trusted(c)) { out.push(c); continue; }
      if (!told.has(c.id)) { told.add(c.id); o.ignored?.(c, n); }
    }
    return out;
  }
  return {
    ...forge,
    issueComments: async (n: number) => only(n, await forge.issueComments(n)),
    prComments: async (n: number) => only(n, await forge.prComments(n)),
    trusted: person,
  };
}
