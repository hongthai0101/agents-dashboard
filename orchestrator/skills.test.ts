import { describe, expect, it } from 'vitest';
import { availableSkills, missingSkills, skillTools, unusedSkills, usedSkills } from './skills';
import { reviewerPrompt } from './reviewers';
import { step, type Observation, type Run } from './plan';

const line = (o: unknown) => JSON.stringify(o);
const call = (id: string, skill: string) => line({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Skill', input: { skill } }] } });
const back = (id: string, is_error?: boolean) => line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'x', ...(is_error ? { is_error } : {}) }] } });

describe('required skills', () => {
  it('reads what a session has from its first line, built-in commands included', () => {
    const log = [line({ type: 'active_goal' }), line({ type: 'system', subtype: 'init', slash_commands: ['security-review', 'code-review'], skills: ['code-review', 'design:critique'] })].join('\n');
    expect(availableSkills(log)).toEqual(['security-review', 'code-review', 'design:critique']);
    expect(missingSkills(['security-review', 'critique', 'motion'], availableSkills(log)!)).toEqual(['motion']);
    expect(availableSkills('Error: not signed in')).toBeNull();
  });
  it('matches a plugin only when the config names one', () => {
    expect(missingSkills(['design:critique'], ['other:critique'])).toEqual(['design:critique']);
    expect(missingSkills(['/Critique'], ['other:critique'])).toEqual([]);
  });
  it('counts a skill only when its call came back without an error', () => {
    const log = [call('a', 'security-review'), back('a'), call('b', 'motion'), back('b', true), call('c', 'impeccable'), '{"type":"user","mess'].join('\n');
    expect(usedSkills(log)).toEqual(['security-review']);
    expect(unusedSkills(['security-review', 'motion', 'impeccable'], log)).toEqual(['motion', 'impeccable']);
    expect(unusedSkills(['motion'], [log, call('d', 'motion'), back('d')].join('\n'))).toEqual([]);
  });
  it('does not take the words in a prompt or a file for a call', () => {
    expect(usedSkills(line({ type: 'user', message: { content: 'Run "tool_use" Skill security-review' } }))).toEqual([]);
  });
  it('takes review for code-review, its other name', () => expect(unusedSkills(['code-review'], [call('a', 'review'), back('a')].join('\n'))).toEqual([]));
  it("allows the skills under the host's own names", () => {
    expect(skillTools(['critique'], ['design:critique', 'x'])).toEqual(['Skill(critique)', 'Skill(critique *)', 'Skill(design:critique)', 'Skill(design:critique *)']);
    expect(skillTools([], null)).toEqual([]);
  });
  it('tells the reviewer only when there are some', () => {
    const o = { repo: 'acme/shop', issue: 7, title: 'x', pr: 90, sha: 'abc', base: 'origin/main', sources: ['x'], scratch: '/tmp/s' };
    expect(reviewerPrompt('code', { ...o, skills: ['security-review'] })).toContain('Required skills: `security-review`');
    expect(reviewerPrompt('code', o)).not.toContain('Required skills');
  });
});

describe('a pass without a required skill', () => {
  const run = (over: Partial<Run> = {}): Run => ({ issue: 1, key: '#1', title: 't', name: 'a', branch: 'b', dir: '/d', state: 'reviewing', round: 0, since: '', sessionId: null, log: '', pid: null, pr: 9, reviewedSha: 'abcdef123', runs: 1,
    reviews: { spec: { pid: 1, log: '', verdict: 'pass' }, ui: { pid: 1, log: '', verdict: 'pass' }, code: { pid: 1, log: '', verdict: 'running' } }, ...over } as Run);
  const seen = { authorAlive: false, authorResult: null, question: null, quietMinutes: 0, issueClosed: false, pr: { number: 9, state: 'open', headSha: 'abcdef123' }, ci: { ok: true, failing: [] },
    reviewers: { code: { alive: false, result: null, skipped: ['security-review'] } } } as unknown as Observation;
  const lim = { maxFixRounds: 2, stallMinutes: 30, hungMinutes: 60 };
  it('starts that reviewer again once', () => expect(step(run(), seen, lim)).toEqual([{ do: 'review', sha: 'abcdef123', restart: true }]));
  it('keeps the verdicts the others gave meanwhile', () => {
    const pass = { verdict: 'pass' as const, findings: [] };
    const r = run(); r.reviews.spec!.verdict = 'running';
    expect(step(r, { ...seen, reviewers: { ...seen.reviewers, spec: { alive: false, result: pass } } }, lim)).toEqual([{ do: 'record-reviews', results: { spec: pass } }, { do: 'review', sha: 'abcdef123', restart: true }]);
  });
  it('then goes to a person, not to the author, and never counts as passed', () => {
    const acts = step(run({ reviewRestarts: ['abcdef123'] }), seen, lim);
    expect(acts).toMatchObject([{ do: 'state', state: 'needs-you' }]);
    expect((acts[0] as { note: string }).note).toContain('`security-review`');
    expect(step(run({ reviewRestarts: ['abcdef123'], state: 'needs-you' }), seen, lim)).toEqual([]);
  });
});
