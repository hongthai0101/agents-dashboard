/** What the browser gets: the issue list without the issues' texts, which are read when one is opened. */
import { createHash } from 'node:crypto';
import { references } from '../shared/adapter';
import type { RawIssue, RepoPayload } from '../shared/types';

const DAY = 86_400_000;

/** An issue for the list. Thousands of texts are megabytes, more than some hosts let a response be. */
export function slim(i: RawIssue, now = Date.now()): RawIssue {
  const { body, status_since, ...rest } = i;
  return { ...rest, refs: i.refs ?? references(body ?? ''), days_in_status: status_since ? Math.max(0, Math.round((now - Date.parse(status_since)) / DAY)) : i.days_in_status };
}

/** Changes when the payload does, whatever time it was read. */
export function payloadTag(p: RepoPayload): string {
  const { fetchedAt: _, ...rest } = p;
  return `"${createHash('sha1').update(JSON.stringify(rest)).digest('base64url')}"`;
}

/** Whether the browser already has this one (If-None-Match; a proxy that compresses marks tags as weak). */
export const matches = (header: string | undefined, tag: string) => !!header && header.split(',').some((t) => t.trim().replace(/^W\//, '') === tag);

/** Numbers of the issues whose text contains every word. */
export function searchTexts(issues: RawIssue[], q: string): number[] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  return issues.filter((i) => { const t = (i.body ?? '').toLowerCase(); return words.every((w) => t.includes(w)); }).map((i) => i.number);
}
