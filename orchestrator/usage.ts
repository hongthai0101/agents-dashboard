/**
 * Reads each Claude run's stream-json log for the tokens and cost it used (shared/usage.ts says why).
 * Logs are named `<tag>[-acctN]-<ms>.log` (index.ts, claude()); the tag starts with the issue key, such as
 * `ENG-12-author` or `ENG-12-review-code`. Older logs on disk are read too, so the history starts before this code.
 */
import type { RunUsage, Tokens } from '../shared/usage';

/** What a run did, from the end of its tag: author, answer, resume, fix, review, or the whole tag (decision-scribe). */
const KIND = /^(.+?)-(author|answer|resume|fix\d*|review(?:-[\w]+)?|repair\w*|mainfix\w*)$/;

/** The issue key, the kind of run and its start time from a log file name, or null when it isn't a run log. */
export function logInfo(file: string): { key: string; kind: string; at: string } | null {
  const m = file.match(/^(.+?)(?:-acct\d+)?-(\d{12,14})\.log$/);
  if (!m) return null;
  const k = m[1].match(KIND);
  const kind = k ? k[2].replace(/\d+$/, '').replace(/^review-.*/, 'review') : m[1];
  return { key: k ? k[1] : m[1], kind, at: new Date(Number(m[2])).toISOString() };
}

type Usage = { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
const tokensOf = (u: Usage | undefined): Omit<Tokens, 'runs' | 'costUsd'> => ({
  input: u?.input_tokens ?? 0, output: u?.output_tokens ?? 0, cacheRead: u?.cache_read_input_tokens ?? 0, cacheWrite: u?.cache_creation_input_tokens ?? 0,
});

/**
 * The tokens a finished run used. The final `result` line has the run's totals and cost. A run stopped before it
 * (a usage limit, a hung agent the orchestrator stopped) has none, so its assistant messages are added up instead,
 * each message once (stream-json repeats a message per content block), with no cost: `final` says the run is over.
 */
export function runTokens(log: string, final: boolean): Tokens | null {
  const lines = log.trimEnd().split('\n');
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 50); i--) {
    if (!/"type"\s*:\s*"result"/.test(lines[i])) continue;
    try {
      const j = JSON.parse(lines[i]) as { type?: string; usage?: Usage; total_cost_usd?: number };
      if (j.type === 'result' && j.usage) return { runs: 1, ...tokensOf(j.usage), costUsd: j.total_cost_usd ?? 0 };
    } catch { /* not JSON */ }
  }
  if (!final) return null;
  const seen = new Map<string, Usage>();
  for (const line of lines) {
    if (!/"type"\s*:\s*"assistant"/.test(line)) continue;
    try {
      const j = JSON.parse(line) as { type?: string; message?: { id?: string; usage?: Usage } };
      if (j.type === 'assistant' && j.message?.usage) seen.set(j.message.id ?? String(seen.size), j.message.usage);
    } catch { /* not JSON */ }
  }
  if (!seen.size) return null;
  const sum = [...seen.values()].reduce((a, u) => { const t = tokensOf(u); return { input: a.input + t.input, output: a.output + t.output, cacheRead: a.cacheRead + t.cacheRead, cacheWrite: a.cacheWrite + t.cacheWrite }; }, tokensOf(undefined));
  return { runs: 1, ...sum, costUsd: 0 };
}

/**
 * Whether the graph trial runs this issue without the code graph: half the issue keys, picked by a hash of the key,
 * so every run of one issue (author, fixes, reviews) is on the same side. A run tag without an issue key keeps the graph.
 */
export function graphTrialOff(tag: string): boolean {
  const k = tag.match(KIND);
  if (!k) return false;
  let h = 0;
  for (const ch of k[1]) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % 2 === 1;
}

/** The first line of a run's log when the graph trial runs it without the code graph (index.ts, claude()). */
export const GRAPH_OFF_LINE = JSON.stringify({ type: 'mc_graph', graph: 'off' });

/** A graph.sh call that asks the graph something: not its hooks, its refresh or its help. */
const GRAPH_LOOKUP = /scripts\/agent\/graph\.sh["']?\s+(?!hook\b|refresh\b|_run\b|-h\b|--help\b)\S/;

/**
 * How the run used the code graph: its graph.sh lookups, each tool call once (stream-json can repeat a
 * message), and whether the graph trial turned the graph off for it.
 */
export function graphUse(log: string): { graphCalls: number; graphOff: boolean } {
  const ids = new Set<string>();
  let n = 0;
  for (const line of log.split('\n')) {
    if (!line.includes('graph.sh') || !/"type"\s*:\s*"assistant"/.test(line)) continue;
    try {
      const j = JSON.parse(line) as { message?: { content?: { type?: string; id?: string; name?: string; input?: { command?: string } }[] } };
      for (const c of j.message?.content ?? []) {
        if (c.type !== 'tool_use' || c.name !== 'Bash' || !GRAPH_LOOKUP.test(c.input?.command ?? '')) continue;
        if (c.id) { if (ids.has(c.id)) continue; ids.add(c.id); }
        n++;
      }
    } catch { /* not JSON */ }
  }
  return { graphCalls: n, graphOff: log.startsWith(GRAPH_OFF_LINE) };
}

/** A log nobody has written to for this long belongs to a run that is over, result line or not. */
export const QUIET_MS = 2 * 60 * 60 * 1000;

/** Logs read per check at most, so catching up on months of old logs never holds up a check. */
export const MAX_READS = 200;

/** Runs older than this are dropped from usage.json and their logs are no longer read. */
export const KEEP_MS = 90 * 86_400_000;

/**
 * Record the runs whose logs finished since the last call. `seen` (kept in usage.json) holds the names already
 * recorded; a log still being written is left for a later call, and only its tail is read until then.
 * Returns the newly recorded runs.
 */
export function collect(files: { name: string; mtimeMs: number; tail: () => string; read: () => string }[], seen: Set<string>, now = Date.now(), max = MAX_READS): RunUsage[] {
  const out: RunUsage[] = [];
  let reads = 0;
  for (const f of files) {
    if (seen.has(f.name)) continue;
    const info = logInfo(f.name);
    if (!info || now - Date.parse(info.at) > KEEP_MS) continue;   // told apart by its name alone, nothing read
    if (reads++ >= max) break;   // the first check after an upgrade catches up on old logs over a few checks
    const quiet = now - f.mtimeMs > QUIET_MS;
    const t = runTokens(quiet ? f.read() : f.tail(), quiet);
    if (t) out.push({ ...info, ...t, ...graphUse(f.read()) });
    if (t || quiet) seen.add(f.name);
  }
  return out;
}

/** Drop runs and seen names past KEEP_MS. */
export function prune(runs: RunUsage[], seen: Set<string>, now = Date.now()): RunUsage[] {
  for (const name of seen) { const i = logInfo(name); if (!i || now - Date.parse(i.at) > KEEP_MS) seen.delete(name); }
  return runs.filter((r) => now - Date.parse(r.at) <= KEEP_MS);
}
