/**
 * Repository configs inherit from the public template, configs/template.json. A config, committed to its own repository
 * or kept private in configs/, only says what differs from it:
 *
 *   template  ←  the repository's .github/control-center.json  ←  the private configs/OWNER__NAME.json
 *
 * Objects are merged key by key; a list or a plain value replaces the one it overrides.
 */
import type { DimensionDef, LinkRule, RepoConfig } from './types';

export type PartialConfig = { [K in keyof RepoConfig]?: NonNullable<RepoConfig[K]> extends object ? Partial<NonNullable<RepoConfig[K]>> | RepoConfig[K] : RepoConfig[K] };

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** `over` on top of `base`, without changing either. */
export function merge<T>(base: T, over: unknown): T {
  if (over === undefined) return base;
  if (!isObject(base) || !isObject(over)) return over as T;
  const out: Record<string, unknown> = { ...base };
  // "__proto__" as a key would set the prototype instead of a value.
  for (const [k, v] of Object.entries(over)) if (k !== '__proto__') out[k] = merge(out[k], v);
  return out as T;
}

/** The whole config for a repository: the template with each layer on top, the most specific one last. */
export function inheritConfig(template: RepoConfig, repo: string, ...layers: (PartialConfig | null | undefined)[]): RepoConfig {
  const own = layers.filter((l): l is PartialConfig => !!l).reduce<PartialConfig>((a, l) => merge(a, l), {});
  const cfg = merge(template, own);
  // The template's name says nothing about this repository, and a config may not claim to be another one.
  cfg.repo = repo;
  cfg.name = own.name ?? repo.split('/').pop()!;
  if (own.dimensions && Array.isArray(cfg.dimensions)) {
    // The template's choices that name a dimension this repository doesn't have make way for one that it has.
    const dims = cfg.dimensions as DimensionDef[], has = (id: string | null | undefined) => dims.some((d) => d.id === id);
    if (own.primary === undefined && !has(cfg.primary)) cfg.primary = (dims.find((d) => d.from.startsWith('label:') && d.id !== 'priority') ?? dims.find((d) => d.from !== 'status') ?? dims[0])?.id ?? '';
    if (own.priority === undefined && !has(cfg.priority)) cfg.priority = null;
    if (own.filters === undefined) cfg.filters = cfg.filters.filter(has);
    if (own.links === undefined) {
      cfg.links = cfg.links.filter((l) => !l.startsWith('strand:') || has(l.slice(7)));
      if (!cfg.links.some((l) => l.startsWith('strand:'))) cfg.links = [...cfg.links, `strand:${cfg.primary}` as LinkRule];
    }
  }
  return cfg;
}

/** configs/OWNER__NAME.json */
export const configFile = (repo: string) => `${repo.replaceAll('/', '__')}.json`;
