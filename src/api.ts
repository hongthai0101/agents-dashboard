import type { OrchestratorStatus, ThreadEntry } from '../shared/agents';
import type { SpeedPayload } from '../shared/speed';
import type { RepoConfig, RepoPayload, RepoSummary } from '../shared/types';

export class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}
async function get<T>(url: string): Promise<T> {
  const res = await fetch(url);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError((body as { error?: string }).error ?? `Request failed (${res.status})`, res.status);
  return body as T;
}
async function post<T>(url: string, data: unknown): Promise<T> {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string }).error ?? `Request failed (${res.status})`);
  return body as T;
}
/** owner/name in a URL. A GitLab subgroup's extra slashes travel as `~` (repoOf in server/index.ts). */
export const path = (repo: string) => { const [owner, ...rest] = repo.split('/'); return `${encodeURIComponent(owner)}/${encodeURIComponent(rest.join('~'))}`; };

export const api = {
  repos: () => get<{ repos: RepoSummary[]; github: boolean }>('/api/repos'),
  repo: (repo: string, fresh = false) => get<RepoPayload>(`/api/repos/${path(repo)}${fresh ? '?fresh=1' : ''}`),
  text: (repo: string, n: number) => get<{ number: number; text: string }>(`/api/repos/${path(repo)}/issues/${n}/text`),
  search: (repo: string, q: string) => get<{ issues: number[] }>(`/api/repos/${path(repo)}/search?q=${encodeURIComponent(q)}`),
  speed: (repo: string) => get<SpeedPayload>(`/api/repos/${path(repo)}/speed`),
  detect: (repo: string) => get<{ config: RepoConfig; issueCount: number }>(`/api/detect/${path(repo)}`),
  readiness: (repo: string, n: number) => get<Readiness>(`/api/repos/${path(repo)}/issues/${n}/readiness`),
  dispatch: (repo: string, issues: number[], note: string, run: { model?: string; effort?: string; host?: string } = {}) => post<{ results: DispatchResult[] }>(`/api/repos/${path(repo)}/dispatch`, { issues, note, ...run }),
  agent: (repo: string, n: number) => get<{ question: ThreadEntry | null; entries: ThreadEntry[] }>(`/api/repos/${path(repo)}/issues/${n}/agent`),
  reply: (repo: string, n: number, body: string) => post<{ ok: true }>(`/api/repos/${path(repo)}/issues/${n}/reply`, { body }),
  orchestrator: (repo: string) => get<{ status: OrchestratorStatus | null; online: boolean }>(`/api/repos/${path(repo)}/orchestrator`),
};
export interface Readiness { number: number; title: string; openBlockers: { number: number; title: string }[]; openSubIssues: number; check: { ok: boolean; reason: string } }
export interface DispatchResult { issue: number; queued: boolean; reason: string }
