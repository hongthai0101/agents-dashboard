import { describe, expect, it } from 'vitest';
import type { RawIssue, RepoConfig, RepoPayload } from '../shared/types';
import { buildGraph } from '../shared/adapter';
import { matches, payloadTag, searchTexts, slim } from './payload';
import template from '../configs/template.json';

const DAY = 86_400_000;
const raw = (number: number, body: string): RawIssue => ({
  number, title: `Issue ${number}`, body, state: 'open', labels: [], milestone: null, assignees: [], comments: 0, pull_request: null,
  metrics: { loc: 0, tests: 0, failing: 0 }, days_in_status: 0, status_since: '2026-12-01T00:00:00Z', project_status: null,
});
const config = template as unknown as RepoConfig;

describe('the issue list sent to the browser', () => {
  it('leaves the texts out, but keeps the links they make', () => {
    const issues = [raw(1, 'First'), raw(2, 'Follows #1')];
    const list = issues.map((i) => slim(i, Date.parse('2026-12-01T00:00:00Z') + 3 * DAY));
    expect(JSON.stringify(list)).not.toContain('Follows');
    expect(list[1].days_in_status).toBe(3);
    const links = (xs: RawIssue[]) => buildGraph(config, xs).links;
    expect(links(list)).toEqual(links(issues));
    expect(links(list).length).toBeGreaterThan(0);
    expect(buildGraph(config, list).nodes[0].text).toBeNull();
  });

  it('has the same tag until something other than the read time changes', () => {
    const p = (at: string, title = 'a'): RepoPayload => ({ config, issues: [{ ...raw(1, ''), title }], source: 'github', fetchedAt: at });
    expect(payloadTag(p('1'))).toBe(payloadTag(p('2')));
    expect(payloadTag(p('1'))).not.toBe(payloadTag(p('1', 'b')));
    const tag = payloadTag(p('1'));
    expect(matches(`W/${tag}`, tag)).toBe(true);
    expect(matches(`"x", ${tag}`, tag)).toBe(true);
    expect(matches(undefined, tag)).toBe(false);
  });

  it('texts can still be searched', () => {
    const issues = [raw(1, 'Refund the card'), raw(2, 'Card design'), raw(3, '')];
    expect(searchTexts(issues, 'CARD refund')).toEqual([1]);
    expect(searchTexts(issues, '  ')).toEqual([]);
  });
});
