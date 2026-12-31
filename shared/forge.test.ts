import { afterEach, describe, expect, it } from 'vitest';
import { forge, forgeFromRemote, parseRepoRef, prRef, remoteParts, setForge } from './forge';

describe('repository references', () => {
  it('reads owner/name as GitHub and gitlab:group/project as GitLab, subgroups included', () => {
    expect(parseRepoRef('acme/shop')).toEqual({ kind: 'github', repo: 'acme/shop' });
    expect(parseRepoRef('github:acme/shop')).toEqual({ kind: 'github', repo: 'acme/shop' });
    expect(parseRepoRef('gitlab:acme-group/shop')).toEqual({ kind: 'gitlab', repo: 'acme-group/shop' });
    expect(parseRepoRef('gitlab:a/b/c.d')).toEqual({ kind: 'gitlab', repo: 'a/b/c.d' });
  });

  it('rejects malformed references', () => {
    expect(parseRepoRef('shop')).toBeNull();
    expect(parseRepoRef('a/b/c')).toBeNull(); // GitHub has no subgroups
    expect(parseRepoRef('gitlab:')).toBeNull();
    expect(parseRepoRef('bitbucket:a/b')).toBeNull();
    expect(parseRepoRef('gitlab:a/../b')).toBeNull();
    expect(parseRepoRef('./b')).toBeNull();
  });

  it('detects the forge from the origin remote, https or ssh, self-managed GitLab too', () => {
    expect(forgeFromRemote('https://github.com/acme/shop.git')).toEqual({ kind: 'github', repo: 'acme/shop', host: 'github.com' });
    expect(forgeFromRemote('git@github.com:acme/shop.git')).toEqual({ kind: 'github', repo: 'acme/shop', host: 'github.com' });
    expect(forgeFromRemote('https://gitlab.com/acme-group/shop.git\n')).toEqual({ kind: 'gitlab', repo: 'acme-group/shop', host: 'gitlab.com' });
    expect(forgeFromRemote('git@gitlab.com:acme-group/sub/app.git')).toEqual({ kind: 'gitlab', repo: 'acme-group/sub/app', host: 'gitlab.com' });
    expect(forgeFromRemote('ssh://git@gitlab.example.org:2222/team/app.git')).toEqual({ kind: 'gitlab', repo: 'team/app', host: 'gitlab.example.org' });
    expect(forgeFromRemote('https://oauth2:secret@gitlab.com/g/p')).toEqual({ kind: 'gitlab', repo: 'g/p', host: 'gitlab.com' });
    expect(forgeFromRemote('https://bitbucket.org/a/b.git')).toBeNull();
    // A self-managed GitLab under another name is given with --repo gitlab:…, and its address still comes from the remote.
    expect(remoteParts('git@code.example.org:team/sub/app.git')).toEqual({ host: 'code.example.org', repo: 'team/sub/app' });
  });
});

describe('forge words', () => {
  afterEach(() => setForge('github'));
  it('names change requests the way each host links them', () => {
    expect(prRef(12)).toBe('PR #12');
    setForge('gitlab');
    expect(prRef(12)).toBe('MR !12');
    expect(forge().prView(3)).toBe('glab mr view 3');
    expect(forge().reviewDeny).toContain('Bash(glab mr merge:*)');
  });
});
