import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildGraph } from './adapter';
import { doneMilestones, foldDone, foldId } from './fold';
import type { RawIssue, RepoConfig } from './types';

const load = <T>(p: string): T => JSON.parse(readFileSync(new URL('../' + p, import.meta.url), 'utf8'));
const cfg = load<RepoConfig>('shared/__fixtures__/northwind.config.json');

const merged = { number: 9, state: 'closed' as const, merged: true, additions: 100, deletions: 0 };
const issue = (number: number, milestone: string | null, done: boolean, body = ''): RawIssue => ({
  number, title: `NW-${number}: thing`, body, state: done ? 'closed' : 'open', labels: [], milestone: milestone ? { title: milestone } : null,
  assignees: [], comments: 0, pull_request: done ? { ...merged, number: 500 + number } : null,
  metrics: { loc: done ? 100 : 0, tests: 0, failing: 0 }, days_in_status: 1, project_status: null,
});
// M0 and M1 are finished; M2 still has open work. #5 (in M2) references #1 and #2, both in M0.
const raws = [issue(1, 'M0', true), issue(2, 'M0', true, 'see #1'), issue(3, 'M1', true), issue(4, 'M1', true),
  issue(5, 'M2', false, 'needs #1 and #2'), issue(6, 'M2', true), issue(7, null, true)];
const g = buildGraph({ ...cfg, links: ['body-references'] }, raws);

describe('foldDone', () => {
  it('finds milestones where every issue is done', () => expect([...doneMilestones(g).keys()].sort()).toEqual(['M0', 'M1']));

  it('replaces each finished milestone with one node standing for its issues', () => {
    const f = foldDone(g, { showDone: false });
    expect(f.nodes.map((n) => n.id).sort()).toEqual([foldId('M0'), foldId('M1'), '#5', '#6', '#7'].sort());
    const m0 = f.nodes.find((n) => n.id === foldId('M0'))!;
    expect(m0.members?.sort()).toEqual(['#1', '#2']);
    expect(m0.stage).toBe('merged');
    expect(m0.milestone).toBe('M0');
  });

  it('moves links onto the folded node, drops links inside it and merges duplicates', () => {
    const f = foldDone(g, { showDone: false });
    expect(f.links.map((l) => [l.source, l.target])).toEqual([['#5', foldId('M0')]]);
  });

  it('folds nothing when done milestones are shown', () => expect(foldDone(g, { showDone: true })).toBe(g));

  it('leaves an opened milestone, or one with an issue to keep, unfolded', () => {
    expect(foldDone(g, { showDone: false, open: ['M0'] }).nodes.some((n) => n.id === '#1')).toBe(true);
    const kept = foldDone(g, { showDone: false, keep: ['#3'] });
    expect(kept.nodes.some((n) => n.id === '#3')).toBe(true);
    expect(kept.nodes.some((n) => n.id === foldId('M0'))).toBe(true);
  });
});
