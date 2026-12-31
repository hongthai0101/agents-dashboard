/**
 * Which machine starts an issue. By default any host may start any issue of the shared queue. A label `mc:host:<x>`
 * keeps an issue for the host named x, or for the hosts with the tag x (`agents.hosts`); several such labels mean any
 * of them. Without a label, an `agents.assign` rule can choose from the issue's other labels. Names and tags are
 * compared without regard to case.
 */
import { isOnline, type AgentsConfig, type OrchestratorStatus } from './agents';

export const HOST_LABEL = 'mc:host:';
export const OWNER_LABEL_PREFIX = 'mc:owner:';

const low = (s: string) => s.trim().toLowerCase();
const uniq = (l: string[]) => [...new Set(l)];

/** A host name or tag that fits in a label (GitHub allows 50 characters). */
export const isHostTarget = (x: unknown): x is string => typeof x === 'string' && /^[a-z0-9][a-z0-9._-]{0,41}$/i.test(x);

/** One orchestrator host as assignment sees it. */
export interface HostFacts {
  host: string; at: string; online: boolean;
  tags?: string[];
  /** It runs a version that reads mc:host: labels. An older one would start the issue anyway. */
  assigns?: boolean;
  /** It takes only issues of its own queue (--queue), so nothing of the shared queue can be assigned to it. */
  ownQueue?: string;
  /** Whose issues it works on, when not everyone's. */
  scopeLogins?: string[];
}
type HostConfig = Pick<AgentsConfig, 'hosts' | 'assign'>;

/** What agents.hosts says about a host. */
export function hostSettings(host: string, hosts: AgentsConfig['hosts']): NonNullable<AgentsConfig['hosts']>[string] {
  return Object.entries(hosts ?? {}).find(([name]) => low(name) === low(host))?.[1] ?? {};
}

/** The hosts or tags the issue's own mc:host: labels name. */
export const hostLabels = (labels: string[]): string[] =>
  uniq(labels.filter((l) => l.toLowerCase().startsWith(HOST_LABEL)).map((l) => l.slice(HOST_LABEL.length).trim()).filter(Boolean));

/** The hosts or tags that may start an issue: its labels, else the rules that match one of its labels. Empty: any host. */
export function wantedHosts(labels: string[], cfg: HostConfig = {}): string[] {
  const own = hostLabels(labels);
  if (own.length) return own;
  const has = new Set(labels.map(low));
  return uniq((cfg.assign ?? []).filter((r) => r.label && r.host && has.has(low(r.label))).map((r) => r.host.trim()));
}

/** Whether a host is one of those wanted, by name or tag. Nobody in particular wanted: every host is. */
export function isWanted(wanted: string[], h: { host: string; tags?: string[] }): boolean {
  if (!wanted.length) return true;
  const mine = new Set([h.host, ...(h.tags ?? [])].map(low));
  return wanted.some((w) => mine.has(low(w)));
}

/** The hosts of one heartbeat, or of several merged ones, that share the queue. Tags from the config count for a host that reports none yet. */
export function poolHosts(st: OrchestratorStatus | null | undefined, cfg: HostConfig = {}, now = Date.now()): HostFacts[] {
  if (!st) return [];
  return (st.hosts ?? [{ ...st, online: isOnline(st, now) }]).filter((h) => !h.ownQueue)
    .map((h) => ({ host: h.host, at: h.at, online: h.online, assigns: h.assigns, scopeLogins: h.scopeLogins, tags: uniq([...(h.tags ?? []), ...(hostSettings(h.host, cfg.hosts).tags ?? [])]) }));
}

const since = (ms: number) => { const m = Math.max(1, Math.round(ms / 60_000)); return m < 60 ? `${m} min` : m < 1440 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} d`; };

/** Why a queued issue waits for its machine, or null when any host, or one that is online, can start it. */
export function waitingForHost(wanted: string[], hosts: HostFacts[], now = Date.now()): string | null {
  if (!wanted.length) return null;
  const match = hosts.filter((h) => isWanted(wanted, h));
  if (match.some((h) => h.online)) return null;
  const who = wanted.join(' or ');
  if (!match.length) return `waiting for ${who}, but no host has that name or tag`;
  return `waiting for ${who}, offline for ${since(now - Math.max(...match.map((h) => Date.parse(h.at))))}`;
}

/**
 * Whether any host may take the issue now although it was meant for another (agents.assignFallbackMinutes): its machines
 * have all been offline that long, counted from when the issue was sent if that was later. A name no host has ever had
 * counts from when the issue was sent.
 */
export function assignmentLapsed(o: { wanted: string[]; hosts: HostFacts[]; minutes?: number; requestedAt?: string; now?: number }): boolean {
  if (!o.wanted.length || !o.minutes || !(o.minutes > 0)) return false;
  const match = o.hosts.filter((h) => isWanted(o.wanted, h));
  if (match.some((h) => h.online)) return false;
  const from = Math.max(...[...match.map((h) => Date.parse(h.at)), Date.parse(o.requestedAt ?? '')].filter(Number.isFinite));
  return Number.isFinite(from) && (o.now ?? Date.now()) - from >= o.minutes * 60_000;
}

/** The machines Send to Claude can offer: known hosts and tags. None while an online host would ignore the choice. */
export function hostChoices(hosts: HostFacts[], cfg: HostConfig = {}): { hosts: string[]; tags: string[] } {
  if (hosts.some((h) => h.online && !h.assigns)) return { hosts: [], tags: [] };
  const names = new Map([...hosts.map((h) => h.host), ...Object.keys(cfg.hosts ?? {})].filter(isHostTarget).map((n) => [low(n), n] as const));
  const tags = new Map([...hosts.flatMap((h) => h.tags ?? []), ...Object.values(cfg.hosts ?? {}).flatMap((h) => h.tags ?? [])].filter(isHostTarget).map((t) => [low(t), t] as const));
  return { hosts: [...names.values()].sort(), tags: [...tags.values()].filter((t) => !names.has(low(t))).sort() };
}

/** Why an issue can't be assigned to `target`, or null when it can. */
export function assignProblem(target: string, hosts: HostFacts[], cfg: HostConfig, issue: { labels: string[]; owners: string[] }): string | null {
  const old = hosts.filter((h) => h.online && !h.assigns);
  if (old.length) return `${old.map((h) => h.host).join(', ')} runs an older Mission Control that would start the issue anyway. Update it first.`;
  const known = hostChoices(hosts, cfg);
  if (![...known.hosts, ...known.tags].some((x) => low(x) === low(target))) return `No host has the name or tag ${target}.`;
  const now = hostLabels(issue.labels);
  if (now.length && !(now.length === 1 && low(now[0]) === low(target))) return `Already assigned to ${now.join(' or ')}. Change its ${HOST_LABEL} label first.`;
  // Assigning never spends someone else's Claude plan: a host that works on its own people's issues keeps doing so.
  const match = hosts.filter((h) => isWanted([target], h));
  if (match.length && match.every((h) => h.scopeLogins && !issue.owners.some((o) => h.scopeLogins!.includes(o)))) {
    return `${match.map((h) => h.host).join(' and ')} only ${match.length > 1 ? 'work' : 'works'} on issues of ${uniq(match.flatMap((h) => h.scopeLogins!)).join(', ') || 'nobody'}, and this one belongs to ${issue.owners.join(', ') || 'nobody'}.`;
  }
  return null;
}

/** The people an issue belongs to: its mc:owner: labels, else its author. Lower case. */
export function issueOwners(issue: { user?: { login: string } | null; labels: ({ name: string } | string)[] }): string[] {
  const named = issue.labels
    .map((l) => (typeof l === 'string' ? l : l.name))
    .filter((n) => n.toLowerCase().startsWith(OWNER_LABEL_PREFIX))
    .map((n) => n.slice(OWNER_LABEL_PREFIX.length).trim().replace(/^@/, '').toLowerCase())
    .filter(Boolean);
  if (named.length) return uniq(named);
  return issue.user?.login ? [issue.user.login.toLowerCase()] : [];
}
