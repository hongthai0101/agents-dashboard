/**
 * Whose issues a host works on. Several people can run an orchestrator on the same repository, each
 * with their own machine, `gh` sign-in and Claude plan. With a scope, a host starts agents only on issues that belong to
 * its people, and leaves everyone else's queued issues to their own hosts.
 *
 * An issue belongs to the person who opened it (its GitHub author). A label `mc:owner:<login>` hands it to someone
 * else, and wins over the author; several such labels give it to each of them.
 *
 * The scope comes from the host's `--issues` flag, else the repo's `agents.issueScope`:
 *   all             every queued issue (the default, as before)
 *   mine            issues of the GitHub account this host's `gh` is signed in as
 *   alice,bob       issues of these GitHub logins (for a shared bot account on a cloud host, say)
 */
export const OWNER_LABEL_PREFIX = 'mc:owner:';

export type IssueScope = { all: true } | { all: false; logins: string[] };

/** The scope as written (flag or config), before `mine` is resolved. `mine` can sit next to other logins. */
export function parseScope(raw: string | undefined | null): { all: true } | { all: false; mine: boolean; logins: string[] } {
  const parts = (raw ?? '').split(',').map((p) => p.trim().replace(/^@/, '')).filter(Boolean);
  if (!parts.length || parts.some((p) => p.toLowerCase() === 'all')) return { all: true };
  const mine = parts.some((p) => p.toLowerCase() === 'mine' || p.toLowerCase() === 'me');
  const logins = [...new Set(parts.filter((p) => !['mine', 'me'].includes(p.toLowerCase())).map((p) => p.toLowerCase()))];
  return { all: false, mine, logins };
}

/** The scope with `mine` replaced by this host's GitHub login. */
export function resolveScope(raw: string | undefined | null, me: string | null): IssueScope {
  const p = parseScope(raw);
  if (p.all) return p;
  const logins = [...new Set([...p.logins, ...(p.mine && me ? [me.toLowerCase()] : [])])];
  return { all: false, logins };
}

/** The people an issue belongs to: its mc:owner: labels, else its author. Lower case. */
export function issueOwners(issue: { user?: { login: string } | null; labels: ({ name: string } | string)[] }): string[] {
  const named = issue.labels
    .map((l) => (typeof l === 'string' ? l : l.name))
    .filter((n) => n.toLowerCase().startsWith(OWNER_LABEL_PREFIX))
    .map((n) => n.slice(OWNER_LABEL_PREFIX.length).trim().replace(/^@/, '').toLowerCase())
    .filter(Boolean);
  if (named.length) return [...new Set(named)];
  return issue.user?.login ? [issue.user.login.toLowerCase()] : [];
}

/** Whether this host works on the issue. */
export function inScope(scope: IssueScope, issue: Parameters<typeof issueOwners>[0]): boolean {
  if (scope.all) return true;
  return issueOwners(issue).some((o) => scope.logins.includes(o));
}

/** How the heartbeat and the start-up line say it. */
export function describeScope(scope: IssueScope): string {
  return scope.all ? 'every queued issue' : `issues of ${scope.logins.join(', ') || 'nobody (no GitHub login found)'}`;
}
