/**
 * Where configs come from: the public template, and private ones that are never committed (git ignores everything in
 * configs/ but the template). A private config is a file configs/OWNER__NAME.json, in MC_CONFIG_DIR when that is set, or
 * an entry in MC_CONFIGS, a JSON object by repository ({"owner/name": {…}}) for a deployment without files of its own.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { configFile, type PartialConfig } from '../shared/config';
import type { RepoConfig } from '../shared/types';

export function readTemplate(root: string): RepoConfig {
  return JSON.parse(readFileSync(resolve(root, 'configs/template.json'), 'utf8'));
}

export function parseConfigs(json: string | undefined): Record<string, PartialConfig> {
  if (!json?.trim()) return {};
  try {
    const v = JSON.parse(json);
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  } catch { /* reported below, without the text: it is private */ }
  console.error('MC_CONFIGS is not a JSON object of configs by repository; ignoring it.');
  return {};
}

export function privateConfig(root: string, repo: string, inline: Record<string, PartialConfig> = {}): PartialConfig | null {
  const file = join(resolve(root, process.env.MC_CONFIG_DIR?.trim() || 'configs'), configFile(repo));
  if (existsSync(file)) {
    try { return JSON.parse(readFileSync(file, 'utf8')); } catch { throw new Error(`Invalid repo config: ${configFile(repo)} is not valid JSON.`); }
  }
  return inline[repo] ?? null;
}
