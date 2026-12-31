import { describe, expect, it } from 'vitest';
import { overBudget, DEFAULT_BUDGET, refundReview, reopenFailed, reviewsToRun, type Run } from './plan';

const S1 = 'a'.repeat(40), S2 = 'b'.repeat(40);
const API = ['apps/api/app/orders.py', 'apps/api/tests/test_orders.py'];
const WEB = ['apps/web/src/routes/orders.tsx'];
const pass = (sha?: string) => ({ verdict: 'pass' as const, sha });
const fail = (sha?: string) => ({ verdict: 'fail' as const, sha });

describe('reviewsToRun: only the reviewers a commit needs', () => {
  it('first review of a PR with screen files runs all three', () => {
    expect(reviewsToRun({ sha: S1, reviews: {}, prFiles: [...API, ...WEB], sinceUiPass: null }).run).toEqual(['spec', 'ui', 'code']);
  });
  it('a PR with no screen file gets no UI reviewer', () => {
    const p = reviewsToRun({ sha: S1, reviews: {}, prFiles: API, sinceUiPass: null });
    expect(p.run).toEqual(['spec', 'code']);
    expect(p.kept.ui).toContain('no screen files');
  });
  it('runs the UI reviewer when the file list is not known', () => {
    expect(reviewsToRun({ sha: S1, reviews: {}, prFiles: null, sinceUiPass: null }).run).toEqual(['spec', 'ui', 'code']);
  });
  it('after a fix, only the reviewer that failed and the code reviewer run again', () => {
    const p = reviewsToRun({ sha: S2, reviews: { spec: pass(S1), ui: pass(S1), code: fail(S1) }, prFiles: [...API, ...WEB], sinceUiPass: API });
    expect(p.run).toEqual(['code']);
    expect(Object.keys(p.kept)).toEqual(['spec', 'ui']);
  });
  it('a failed spec review runs again; the code reviewer runs even after its pass', () => {
    expect(reviewsToRun({ sha: S2, reviews: { spec: fail(S1), ui: pass(S1), code: pass(S1) }, prFiles: [...API, ...WEB], sinceUiPass: API }).run).toEqual(['spec', 'code']);
  });
  it('the UI reviewer runs again when a screen file changed since its pass, or when that is not known', () => {
    const reviews = { spec: pass(S1), ui: pass(S1), code: pass(S1) };
    expect(reviewsToRun({ sha: S2, reviews, prFiles: [...API, ...WEB], sinceUiPass: WEB }).run).toEqual(['ui', 'code']);
    expect(reviewsToRun({ sha: S2, reviews, prFiles: [...API, ...WEB], sinceUiPass: null }).run).toEqual(['ui', 'code']);
  });
  it('screen files that came in with a merge of main are not the PR\'s change', () => {
    const p = reviewsToRun({ sha: S2, reviews: { spec: pass(S1), ui: pass(S1), code: pass(S1) }, prFiles: [...API, ...WEB], sinceUiPass: ['apps/web/src/routes/other.tsx'] });
    expect(p.run).toEqual(['code']);
  });
  it('a failed UI review runs again, even on a PR with no screen file left', () => {
    expect(reviewsToRun({ sha: S2, reviews: { spec: pass(S1), ui: fail(S1), code: pass(S1) }, prFiles: API, sinceUiPass: null }).run).toEqual(['ui', 'code']);
  });
  it('a verdict on this same commit stands (a usage limit or a hung reviewer restarts only the others)', () => {
    const p = reviewsToRun({ sha: S1, reviews: { spec: pass(S1), code: fail(S1) }, prFiles: [...API, ...WEB], sinceUiPass: null });
    expect(p.run).toEqual(['ui']);
  });
  it('a pass recorded before commits were tracked (no sha) is not trusted', () => {
    expect(reviewsToRun({ sha: S2, reviews: { spec: pass(), ui: pass(), code: pass() }, prFiles: [...API, ...WEB], sinceUiPass: null }).run).toEqual(['spec', 'ui', 'code']);
  });
});

describe('refundReview: a review round the usage limit cut off does not count toward the loop railguard', () => {
  it('gives one round of that commit back', () => {
    expect(refundReview({ [S1]: 2, [S2]: 1 }, S1)).toEqual({ [S1]: 1, [S2]: 1 });
  });
  it('changes nothing without a commit or a counted round', () => {
    expect(refundReview({ [S1]: 0 }, S1)).toEqual({ [S1]: 0 });
    expect(refundReview({ [S1]: 1 }, null)).toEqual({ [S1]: 1 });
    expect(refundReview(undefined, S1)).toBeUndefined();
  });
  it('so a commit cut off twice can still be reviewed', () => {
    const cut = { runs: 6, reviewRounds: refundReview(refundReview({ [S1]: 2 }, S1), S1) } as unknown as Run;
    expect(overBudget(cut, 'review', 3, S1, [], DEFAULT_BUDGET, 0)).toBeNull();
    expect(overBudget({ runs: 6, reviewRounds: { [S1]: 2 } } as unknown as Run, 'review', 3, S1, [], DEFAULT_BUDGET, 0)?.scope).toBe('issue');
  });
});

describe("reopenFailed: the maintainer's answer gets a failed review run again on the same commit", () => {
  it('keeps a fail on the same commit until there is an answer, then runs only that reviewer', () => {
    const reviews = { spec: fail(S1), ui: pass(S1), code: pass(S1) };
    const files = [...API, ...WEB];
    expect(reviewsToRun({ sha: S1, reviews, prFiles: files, sinceUiPass: null }).run).toEqual([]);
    reopenFailed(reviews);
    expect(reviews.spec.verdict).toBe('fail');
    expect(reviewsToRun({ sha: S1, reviews, prFiles: files, sinceUiPass: null }).run).toEqual(['spec']);
  });
  it('runs a failed UI review again too, even when the PR no longer has screen files', () => {
    const reviews = { spec: pass(S1), ui: fail(S1), code: pass(S1) };
    reopenFailed(reviews);
    expect(reviewsToRun({ sha: S1, reviews, prFiles: API, sinceUiPass: null }).run).toEqual(['ui']);
  });
});
