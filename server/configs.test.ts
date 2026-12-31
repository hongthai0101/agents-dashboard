import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildGraph, validateConfig } from '../shared/adapter';
import { inheritConfig, merge } from '../shared/config';
import { parseConfigs, privateConfig, readTemplate } from './configs';

const ROOT = resolve(import.meta.dirname, '..');
const template = readTemplate(ROOT);

describe('a repository config', () => {
  it('is the template, when nothing else is said', () => {
    const c = inheritConfig(template, 'acme/shop');
    expect(c).toMatchObject({ repo: 'acme/shop', name: 'shop', primary: template.primary, statuses: template.statuses });
    expect(() => validateConfig(c)).not.toThrow();
  });

  it('only says what differs; the private one wins over the repository\'s own', () => {
    const c = inheritConfig(template, 'acme/shop', { name: 'Shop', agents: { dispatch: true, maxParallel: 2 } }, { agents: { maxParallel: 5 }, filters: ['type'] });
    expect(c.name).toBe('Shop');
    expect(c.agents).toMatchObject({ ownerName: template.agents!.ownerName, dispatch: true, maxParallel: 5 });
    expect(c.filters).toEqual(['type']);
    expect(template.agents!.dispatch).toBe(false); // the template itself is unchanged
  });

  it('with dimensions of its own drops the template\'s choices that need others', () => {
    const c = inheritConfig(template, 'acme/shop', { dimensions: [{ id: 'status', label: 'Status', from: 'status' }, { id: 'team', label: 'Team', from: 'label:team' }] });
    expect(c).toMatchObject({ primary: 'team', priority: null, filters: [] });
    expect(c.links).toContain('strand:team');
    expect(c.links).not.toContain('strand:area');
    expect(() => validateConfig(c)).not.toThrow();
    expect(() => buildGraph(c, [])).not.toThrow();
  });

  it('cannot reach into object prototypes', () => {
    merge({ a: {} }, JSON.parse('{"__proto__":{"bad":1},"a":{"__proto__":{"bad":1}}}'));
    expect(({} as { bad?: number }).bad).toBeUndefined();
  });
});

describe('private configs', () => {
  const dirs: string[] = [];
  const root = () => { const d = mkdtempSync(join(tmpdir(), 'mc-')); dirs.push(d); mkdirSync(join(d, 'configs')); return d; };
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true }); });

  it('come from a file, or from MC_CONFIGS', () => {
    vi.stubEnv('MC_CONFIG_DIR', '');
    const r = root();
    writeFileSync(join(r, 'configs/acme__shop.json'), '{"name":"From a file"}');
    const inline = parseConfigs('{"acme/shop":{"name":"Inline"},"acme/web":{"name":"Web"}}');
    expect(privateConfig(r, 'acme/shop', inline)).toEqual({ name: 'From a file' });
    expect(privateConfig(r, 'acme/web', inline)).toEqual({ name: 'Web' });
    expect(privateConfig(r, 'acme/none', inline)).toBeNull();
  });

  it('a mistake in one is reported without its contents', () => {
    vi.stubEnv('MC_CONFIG_DIR', '');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(parseConfigs('{"secret-project"')).toEqual({});
    expect(log.mock.calls.join()).not.toContain('secret-project');
    const r = root();
    writeFileSync(join(r, 'configs/acme__shop.json'), 'secret-project');
    expect(() => privateConfig(r, 'acme/shop')).toThrow(/not valid JSON/);
  });

  // The rule in AGENT.md: this repository is public, and holds no config of a real project.
  it('are never committed: git ignores everything in configs/ but the template', () => {
    const git = (...a: string[]) => execFileSync('git', ['-C', ROOT, ...a], { encoding: 'utf8' }).split('\n').filter(Boolean);
    expect(git('ls-files', 'configs')).toEqual(['configs/template.json']);
    expect(git('check-ignore', '--no-index', 'configs/acme__shop.json', '.env', '.env.production')).toHaveLength(3);
    expect(git('ls-files').filter((f) => /(^|\/)\.env/.test(f) && !f.endsWith('.env.example'))).toEqual([]);
  });
});
