import { describe, expect, it } from 'vitest';
import { mergeStatuses, type OrchestratorStatus } from './agents';
import { assignProblem, assignmentLapsed, hostChoices, hostSettings, isHostTarget, isWanted, poolHosts, waitingForHost, wantedHosts } from './hosts';

const now = Date.parse('2026-12-31T12:00:00Z');
const ago = (min: number) => new Date(now - min * 60_000).toISOString();
const st = (host: string, min: number, extra: Partial<OrchestratorStatus> = {}): OrchestratorStatus =>
  ({ host, at: ago(min), intervalSeconds: 60, maxParallel: 2, agents: [], queue: [], log: [], assigns: true, ...extra });
const cfg = {
  hosts: { 'build-1': { tags: ['linux', 'server'], maxParallel: 4 }, 'Dana-Mac': { tags: ['macos'] } },
  assign: [{ label: 'area:ios', host: 'macos' }],
};
const pool = (...l: OrchestratorStatus[]) => poolHosts(mergeStatuses(l, now), cfg, now);

describe('which machine an issue is for', () => {
  it('is any machine without a label or rule', () => {
    expect(wantedHosts(['bug'], cfg)).toEqual([]);
    expect(isWanted([], { host: 'x' })).toBe(true);
  });
  it('matches a host by name or tag, whatever the case, and any one of several labels', () => {
    expect(isWanted(wantedHosts(['mc:host:Build-1']), { host: 'build-1' })).toBe(true);
    expect(isWanted(wantedHosts(['mc:host:macos']), { host: 'Dana-Mac', tags: ['macOS'] })).toBe(true);
    expect(isWanted(wantedHosts(['mc:host:macos', 'mc:host:build-1']), { host: 'build-1' })).toBe(true);
    expect(isWanted(wantedHosts(['mc:host:macos']), { host: 'build-1', tags: ['linux'] })).toBe(false);
  });
  it('follows an assign rule, unless the issue has its own label', () => {
    expect(wantedHosts(['Area:iOS'], cfg)).toEqual(['macos']);
    expect(wantedHosts(['area:ios', 'mc:host:build-1'], cfg)).toEqual(['build-1']);
  });
  it('reads a host settings entry whatever the case', () => {
    expect(hostSettings('dana-mac', cfg.hosts).tags).toEqual(['macos']);
    expect(hostSettings('other', cfg.hosts)).toEqual({});
  });
  it('accepts only names that fit in a label', () => {
    expect(isHostTarget('Sams-MacBook-Pro.lan')).toBe(true);
    for (const bad of ['', 'a b', 'a,b', '-x', 'x'.repeat(43), 3, null]) expect(isHostTarget(bad)).toBe(false);
  });
});

describe('the hosts Mission Control knows', () => {
  it('reads one heartbeat and several alike, with tags from the config, and leaves out hosts with a queue of their own', () => {
    expect(pool(st('build-1', 1))).toMatchObject([{ host: 'build-1', online: true, tags: ['linux', 'server'] }]);
    expect(pool(st('build-1', 1), st('Dana-Mac', 60, { tags: ['macos', 'laptop'] }), st('solo', 1, { ownQueue: 'solo' }))).toMatchObject([
      { host: 'build-1', online: true }, { host: 'Dana-Mac', online: false, tags: ['macos', 'laptop'] },
    ]);
  });
  it('says what an issue waits for only while none of its machines is online', () => {
    const hosts = pool(st('build-1', 1), st('Dana-Mac', 120));
    expect(waitingForHost([], hosts, now)).toBeNull();
    expect(waitingForHost(['linux'], hosts, now)).toBeNull();
    expect(waitingForHost(['macos', 'build-1'], hosts, now)).toBeNull();
    expect(waitingForHost(['macos'], hosts, now)).toBe('waiting for macos, offline for 2 h');
    expect(waitingForHost(['windows'], hosts, now)).toBe('waiting for windows, but no host has that name or tag');
  });
});

describe('assignmentLapsed (assignFallbackMinutes)', () => {
  const hosts = pool(st('build-1', 1), st('Dana-Mac', 120));
  const o = { wanted: ['macos'], hosts, minutes: 60, now };
  it('never moves an issue unless the repo asks for it', () => expect(assignmentLapsed({ ...o, minutes: undefined })).toBe(false));
  it('never moves an issue whose machine is online, however busy', () => expect(assignmentLapsed({ ...o, wanted: ['build-1'], requestedAt: ago(900) })).toBe(false));
  it('counts from when the machine went offline, or from when the issue was sent if that was later', () => {
    expect(assignmentLapsed({ ...o, requestedAt: ago(500) })).toBe(true);
    expect(assignmentLapsed({ ...o, requestedAt: ago(10) })).toBe(false);
    expect(assignmentLapsed({ ...o, minutes: 180, requestedAt: ago(500) })).toBe(false);
  });
  it('counts from the request for a name no host ever had, and waits when that is unknown', () => {
    expect(assignmentLapsed({ ...o, wanted: ['typo'], requestedAt: ago(61) })).toBe(true);
    expect(assignmentLapsed({ ...o, wanted: ['typo'] })).toBe(false);
  });
});

describe('assigning from Mission Control', () => {
  const issue = { labels: ['bug'], owners: ['dana'] };
  const hosts = pool(st('build-1', 1), st('Dana-Mac', 120, { scopeLogins: ['dana'] }));
  it('offers hosts and tags, known from heartbeats or the config', () => {
    expect(hostChoices(hosts, cfg)).toEqual({ hosts: ['Dana-Mac', 'build-1'], tags: ['linux', 'macos', 'server'] });
    expect(assignProblem('MACOS', hosts, cfg, issue)).toBeNull();
    expect(assignProblem('build-2', hosts, cfg, issue)).toContain('No host');
  });
  it('is off while an online host would ignore it; an offline old one does not matter', () => {
    const old = pool(st('build-1', 1), st('old', 1, { assigns: undefined }));
    expect(hostChoices(old, cfg)).toEqual({ hosts: [], tags: [] });
    expect(assignProblem('build-1', old, cfg, issue)).toContain('old runs an older');
    expect(assignProblem('build-1', pool(st('build-1', 1), st('old', 900, { assigns: undefined })), cfg, issue)).toBeNull();
  });
  it("refuses to put someone's issue on a host that works for other people only", () => {
    expect(assignProblem('macos', hosts, cfg, { labels: [], owners: ['sam'] })).toBe('Dana-Mac only works on issues of dana, and this one belongs to sam.');
    expect(assignProblem('build-1', hosts, cfg, { labels: [], owners: ['sam'] })).toBeNull();
  });
  it('does not add a second machine to an issue that has one', () => {
    expect(assignProblem('build-1', hosts, cfg, { ...issue, labels: ['mc:host:macos'] })).toContain('Already assigned to macos');
    expect(assignProblem('macos', hosts, cfg, { ...issue, labels: ['mc:host:macos'] })).toBeNull();
  });
});
