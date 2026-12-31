import { describe, expect, it } from 'vitest';
import { glIssue } from './forge-gitlab';
import { describeScope, inScope, issueOwners, parseScope, resolveScope } from './scope';

const issue = (login: string | null, labels: string[] = []) => ({ user: login ? { login } : null, labels: labels.map((name) => ({ name })) });

describe('issue scope: each person\'s hosts work on their own issues', () => {
  it('works on every issue by default and with "all"', () => {
    for (const raw of [undefined, '', 'all', 'mine,all']) expect(resolveScope(raw, 'sam')).toEqual({ all: true });
    expect(inScope({ all: true }, issue('someone'))).toBe(true);
  });
  it('"mine" is the GitHub login of the host\'s gh account', () => {
    expect(resolveScope('mine', 'SamDev')).toEqual({ all: false, logins: ['samdev'] });
    expect(resolveScope('@me', 'sam')).toEqual({ all: false, logins: ['sam'] });
  });
  it('takes named logins, with or without mine, case-insensitively', () => {
    expect(resolveScope('Alice, @bob ,mine', 'sam')).toEqual({ all: false, logins: ['alice', 'bob', 'sam'] });
    expect(parseScope('alice')).toEqual({ all: false, mine: false, logins: ['alice'] });
  });
  it('starts nothing when "mine" has no login to stand for', () => {
    const s = resolveScope('mine', null);
    expect(s).toEqual({ all: false, logins: [] });
    expect(inScope(s, issue('sam'))).toBe(false);
    expect(describeScope(s)).toContain('nobody');
  });
  it('an issue belongs to its author', () => {
    const mine = resolveScope('mine', 'sam');
    expect(inScope(mine, issue('Sam'))).toBe(true);
    expect(inScope(mine, issue('alice'))).toBe(false);
    expect(inScope(mine, issue(null))).toBe(false);
  });
  it('mc:owner:<login> hands an issue to someone else, over its author', () => {
    expect(issueOwners(issue('alice', ['mc:owner:Sam', 'module:crm']))).toEqual(['sam']);
    expect(inScope(resolveScope('mine', 'sam'), issue('alice', ['mc:owner:sam']))).toBe(true);
    expect(inScope(resolveScope('mine', 'alice'), issue('alice', ['mc:owner:sam']))).toBe(false);
    expect(issueOwners(issue('alice', ['mc:owner:sam', 'mc:owner:@bob']))).toEqual(['sam', 'bob']);
  });
});

it('reads the author of a GitLab issue', () => {
  const i = glIssue({ iid: 3, title: 't', state: 'opened', description: null, labels: ['mc:queued'], author: { username: 'Sam' } });
  expect(inScope(resolveScope('sam', null), i)).toBe(true);
  expect(inScope(resolveScope('alice', null), i)).toBe(false);
});
