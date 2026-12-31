import { create } from 'zustand';
import { buildGraph } from '../shared/adapter';
import type { Graph, GraphNode, RepoPayload, RepoSummary, Stage } from '../shared/types';
import { ApiError, api } from './api';
import { cache, cacheKey } from './cache';
import { AGENT_STATES, type OrchestratorStatus } from '../shared/agents';

export interface FeedItem { id: string; status: string; msg: string; at: number }

interface State {
  repos: RepoSummary[];
  githubEnabled: boolean;
  repo: string | null;
  graph: Graph | null;
  source: RepoPayload['source'] | null;
  /** The repository's web address (GitHub or GitLab), for links. */
  webUrl: string | null;
  loading: boolean;
  /** Why the repository could not be shown. */
  error: string | null;
  /** Why the graph on screen could not be refreshed; cleared by the next refresh that works. */
  stale: string | null;
  /** A first read still going on: how many issues are here so far. */
  progress: { loaded: number; total: number } | null;
  /** Issues whose text matches the search, found by the server (the browser doesn't have the texts). */
  textHits: { query: string; issues: Set<number> } | null;
  version: number;
  groupBy: string;
  selected: string | null;
  hovered: string | null;
  query: string;
  filters: Record<string, string>;
  /** Leave closed issues out of the graph and the issue list (default). Saved per browser. */
  openOnly: boolean;
  setOpenOnly(on: boolean): void;
  panes: { left: boolean; right: boolean };
  setupOpen: boolean;
  /** The issue finder popup: blocked issues, or every issue by title. */
  finder: null | 'blocked' | 'all';
  feed: FeedItem[];
  lastEvent: { id: string; at: number } | null;
  /** Nodes picked for the dispatch dock (shift-click or Add to batch). */
  picked: string[];
  /** Nodes just sent to Claude (id → when), so their robot shows before GitHub's labels catch up. */
  sent: Record<string, number>;
  /** How agents are drawn on the graph: the robot (default) or the hero squad. Saved per browser. */
  agentLook: 'robot' | 'heroes';
  /** Poll the orchestrator often until then (after Send to Claude). */
  orchWatchUntil: number;
  markSent(ids: string[]): void;
  orch: { status: OrchestratorStatus | null; online: boolean } | null;
  togglePick(id: string): void;
  loadOrch(): Promise<void>;
  init(): Promise<void>;
  /**
   * Show a repository: its last known data first, when this browser has it, then what changed since.
   * `refresh` updates the one on screen and may use another tab's recent answer, unless `force`d.
   * `quiet` updates without live events: what changed while the app was closed is not news to celebrate.
   */
  loadRepo(repo: string, opts?: { refresh?: boolean; force?: boolean; quiet?: boolean }): Promise<void>;
  set(p: Partial<State>): void;
  select(id: string | null): void;
  togglePane(side: 'left' | 'right', open?: boolean): void;
  pushEvent(n: GraphNode, msg: string): void;
  /** Agent issues that just completed: their robot dances, polishes, rockets off, then fireworks (graph/Celebration.tsx). */
  celebrations: { id: string; at: number; agent: string }[];
  celebrate(id: string, agent: string): void;
  /** Show every issue of finished milestones in the 3D graph, instead of one folded node each (shared/fold.ts). Saved per browser. */
  showDone: boolean;
  /** Finished milestones unfolded one at a time (by clicking their folded node). */
  openDone: string[];
  setShowDone(v: boolean): void;
  unfold(milestone: string): void;
}

const store = {
  get: (k: string) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* ignore */ } },
};

/** The issues and config the current graph was built from, to tell whether a poll changed anything. */
let lastData = '';
/** The repository asked for last: an answer for another one arrives too late to show. */
let wanted = '';
/** How recent another tab's answer must be to use it instead of asking: just under the polling intervals in live.ts. */
const SHARE_REPO_MS = 50_000, SHARE_ORCH_MS = 25_000;

/** Dance 30 s, polish 5 s, rocket off ~2.5 s, fireworks 5 s. */
export const CELEBRATION_MS = 42_500;

export const useMC = create<State>((set, get) => ({
  repos: [], githubEnabled: false, repo: null, graph: null, source: null, webUrl: null, loading: true, error: null, stale: null, progress: null, textHits: null, version: 0,
  groupBy: 'status', selected: null, hovered: null, query: '', filters: {},
  panes: { left: store.get('pane-left') !== '0', right: store.get('pane-right') !== '0' },
  openOnly: store.get('open-only') !== '0',
  setOpenOnly: (openOnly) => { store.set('open-only', openOnly ? '1' : '0'); set({ openOnly }); },
  agentLook: store.get('agent-look') === 'heroes' ? 'heroes' : 'robot',
  celebrations: [],
  showDone: store.get('show-done') === '1', openDone: [],
  setupOpen: false, finder: null, feed: [], lastEvent: null, picked: [], orch: null, sent: {}, orchWatchUntil: 0,

  async init() {
    try {
      const list = api.repos();
      const saved = store.get('repo');
      // Don't wait for the list when this browser already knows the repository it will most likely open.
      const early = saved && (await cache.get(cacheKey.repo(saved))) ? saved : null;
      if (early) void get().loadRepo(early);
      const { repos, github } = await list;
      set({ repos, githubEnabled: github });
      const start = repos.find((r) => r.repo === saved)?.repo ?? repos[0]?.repo;
      if (start && (start === early || (early && wanted !== early))) return;
      if (start) await get().loadRepo(start);
      else set({ graph: null, repo: null, loading: false, error: github ? 'No repositories configured. Set MC_REPOS on the server.' : 'The server has no GitHub token or GitLab sign-in, so no repositories can be read.' });
    } catch (e) {
      set({ loading: false, error: (e as Error).message });
    }
  },

  async loadRepo(repo, opts = {}) {
    const key = cacheKey.repo(repo);
    let first: RepoPayload | null = null;
    if (!opts.refresh) {
      wanted = repo;
      set({ loading: true, error: null, stale: null, progress: null });
      const known = await cache.get<RepoPayload>(key);
      if (wanted !== repo) return;
      if (known) {
        try { buildGraph(known.value.config, known.value.issues); first = known.value; } catch { void cache.drop(key); }
        if (first && Date.now() - known.at > SHARE_REPO_MS) setTimeout(() => void get().loadRepo(repo, { refresh: true, quiet: true }), 0);
      }
    }
    try {
      const shared = opts.refresh && !opts.force ? await cache.get<RepoPayload>(key, SHARE_REPO_MS) : null;
      const other = shared && !shared.value.loading ? shared : null;
      const p = first ?? other?.value ?? (await api.repo(repo, opts.refresh));
      if (wanted !== repo) return;
      const prev = get().graph;
      const data = JSON.stringify([p.config, p.issues]);
      // The rest of a first read: ask again right away, or after a while when the code host said no.
      if (p.loading && p !== first) setTimeout(() => { if (wanted === repo) void get().loadRepo(repo, { refresh: true, force: true, quiet: true }); }, p.stale ? 30_000 : 250);
      const about = { source: p.source, webUrl: p.webUrl ?? null, error: null, stale: p.stale ?? null, progress: p.loading ?? null };
      // Issues that arrive during a first read are not news.
      const quiet = opts.quiet || !!p.loading || !!get().progress;
      if (!first && !other) void (data === lastData ? cache.touch(key) : cache.put(key, p));
      if (opts.refresh && data === lastData && prev && prev.config.repo === repo) {
        // Most polls bring nothing new: keep the graph, so the 3D scene isn't laid out and rebuilt for nothing.
        set({ ...about, version: get().version + 1 });
        return;
      }
      const graph = buildGraph(p.config, p.issues);
      lastData = data;
      if (opts.refresh && prev && prev.config.repo === repo) {
        if (quiet) {
          set({ graph, ...about, feed: seedFeed(graph), version: get().version + 1 });
          return;
        }
        // Compare each issue with itself by issue number: a key like ABC-2 can be reused by several issues
        // (an old closed one and a new open one), and matching by key made the closed one look newly done every poll.
        // Report what changed since the last poll as live events.
        const old = new Map(prev.nodes.map((n) => [n.issue, n.status]));
        for (const n of graph.nodes) {
          const was = old.get(n.issue);
          if (was && was !== n.status) get().pushEvent(n, `${n.id} ${n.title} moved to ${graph.config.statuses.find((s) => s.id === n.status)?.label}`);
        }
        // An agent's issue reached done: celebrate it.
        const oldNode = new Map(prev.nodes.map((n) => [n.issue, n]));
        for (const n of graph.nodes) {
          const was = oldNode.get(n.issue);
          const agent = n.agent.name ?? was?.agent.name;
          if (was && was.stage !== 'merged' && n.stage === 'merged' && agent) get().celebrate(n.id, agent);
        }
        const oldAgent = new Map(prev.nodes.map((n) => [n.issue, n.agent.state]));
        for (const n of graph.nodes) {
          const was = oldAgent.get(n.issue);
          if (n.agent.state && was !== undefined && was !== n.agent.state) get().pushEvent(n, `${n.id} agent ${n.agent.name ?? ''}: ${AGENT_STATES[n.agent.state].label}`);
        }
        const live = new Set(graph.nodes.filter((n) => n.stage === 'backlog' && !n.agent.queued && !n.agent.name).map((n) => n.id));
        set({ picked: get().picked.filter((id) => live.has(id)) });
        set({ graph, ...about, version: get().version + 1 });
        return;
      }
      store.set('repo', repo);
      set({
        repo, graph, ...about, loading: false, version: get().version + 1,
        groupBy: 'status', selected: null, hovered: null, query: '', filters: {}, feed: seedFeed(graph), lastEvent: null,
        picked: [], orch: null, sent: {}, openDone: [],
      });
      void get().loadOrch();
    } catch (e) {
      // No longer allowed to read it: don't keep a copy. (A 403 can also be GitHub's rate limit, when the copy is most useful.)
      const denied = e instanceof ApiError && [401, 404].includes(e.status);
      if (denied) void cache.drop(key);
      if (wanted !== repo) return;
      const msg = (e as Error).message;
      // A refresh that failed for now (a rate limit, the code host down) leaves the last graph usable.
      if (!denied && get().graph && get().repo === repo) set({ loading: false, error: null, stale: msg });
      else set({ loading: false, error: msg, stale: null });
      if (get().progress && !denied) setTimeout(() => { if (wanted === repo) void get().loadRepo(repo, { refresh: true, force: true, quiet: true }); }, 30_000);
    }
  },

  set: (p) => set(p),
  markSent: (ids) => {
    const g = get().graph; const now = Date.now();
    set((s) => ({ sent: { ...s.sent, ...Object.fromEntries(ids.map((id) => [id, now])) } }));
    for (const id of ids) { const n = g?.nodes.find((x) => x.id === id); if (n) get().pushEvent(n, `${n.id} ${n.title} sent to Claude`); }
    // Watch the orchestrator closely for a few minutes so the new agent shows up as soon as it's picked up.
    set({ orchWatchUntil: now + 5 * 60_000 });
    void get().loadOrch();
  },
  togglePick: (id) => set((s) => ({ picked: s.picked.includes(id) ? s.picked.filter((x) => x !== id) : [...s.picked, id].slice(-25) })),
  async loadOrch() {
    const repo = get().repo;
    if (!repo || !get().graph?.config.agents?.dispatch) return set({ orch: null });
    // Right after Send to Claude, always ask: another tab's answer may be from before.
    const share = Date.now() < get().orchWatchUntil ? -1 : SHARE_ORCH_MS;
    try { const o = await cache.shared(cacheKey.orchestrator(repo), share, () => api.orchestrator(repo)); if (get().repo === repo) set({ orch: o }); } catch { /* keep the last one */ }
  },
  select: (id) => set((s) => {
    // Selecting a finished issue (from the issue list, say) unfolds its milestone so the issue can be seen.
    const ms = id ? s.graph?.nodes.find((n) => n.id === id && n.stage === 'merged')?.milestone : null;
    return { selected: id, panes: id ? { ...s.panes, right: true } : s.panes, ...(ms && !s.openDone.includes(ms) ? { openDone: [...s.openDone, ms] } : {}) };
  }),
  togglePane: (side, open) => set((s) => {
    const v = open ?? !s.panes[side];
    store.set('pane-' + side, v ? '1' : '0');
    return { panes: { ...s.panes, [side]: v } };
  }),
  celebrate: (id, agent) => {
    if (get().celebrations.some((c) => c.id === id)) return;
    const at = Date.now();
    set((s) => ({ celebrations: [...s.celebrations, { id, at, agent }] }));
    setTimeout(() => set((s) => ({ celebrations: s.celebrations.filter((c) => !(c.id === id && c.at === at)) })), CELEBRATION_MS + 500);
  },
  setShowDone: (v) => { store.set('show-done', v ? '1' : '0'); set({ showDone: v, openDone: [] }); },
  unfold: (milestone) => set((s) => ({ openDone: s.openDone.includes(milestone) ? s.openDone : [...s.openDone, milestone] })),
  pushEvent: (n, msg) => set((s) => ({ feed: [{ id: n.id, status: n.status, msg, at: Date.now() }, ...s.feed].slice(0, 30), lastEvent: { id: n.id, at: Date.now() } })),
}));

const seedFeed = (graph: Graph): FeedItem[] => graph.nodes.filter((n) => n.stage !== 'backlog').sort((a, b) => a.age - b.age).slice(0, 6)
  .map((n, i) => ({ id: n.id, status: n.status, msg: describe(n, n.stage), at: Date.now() - (14 + i * 37) * 60_000 }));

export function describe(n: GraphNode, stage: Stage, label?: string): string {
  if (stage === 'progress') return `@${n.who ?? 'someone'} is working on ${n.id} ${n.title}`;
  if (stage === 'pr') return label && label !== 'PR submitted' && label !== 'In review' ? `${n.id} ${n.title} moved to ${label}` : `PR #${n.pr} opened for ${n.id} ${n.title}`;
  if (stage === 'merged') return `PR #${n.pr ?? '?'} merged · ${n.id} ${n.title}`;
  return `${n.id} ${n.title} added to backlog`;
}

/**
 * The node list after search and filters, as a Set of ids (null = no filtering). The scene asks every frame, so
 * the answer is kept until the graph, the query or the filters change.
 */
let visMemo: { graph: Graph | null; query: string; filters: Record<string, string> | null; textHits: State['textHits']; out: Set<string> | null } = { graph: null, query: '', filters: null, textHits: null, out: null };
export function visibleIds(s: Pick<State, 'graph' | 'query' | 'filters' | 'textHits'>): Set<string> | null {
  const { graph, query, filters, textHits } = s;
  if (visMemo.graph === graph && visMemo.query === query && visMemo.filters === filters && visMemo.textHits === textHits) return visMemo.out;
  const out = computeVisible(graph, query, filters, textHits);
  visMemo = { graph, query, filters, textHits, out };
  return out;
}
function computeVisible(graph: Graph | null, query: string, filters: Record<string, string>, textHits: State['textHits']): Set<string> | null {
  if (!graph) return null;
  const active = Object.entries(filters).filter(([, v]) => v);
  if (!query && !active.length) return null;
  const q = query.toLowerCase().replace(/^#/, '');
  const hits = textHits?.query === query ? textHits.issues : null;
  return new Set(graph.nodes.filter((n) => active.every(([k, v]) => n.dim[k] === v)
    && (!q || hits?.has(n.issue) || `${n.id} ${n.title} ${n.text ?? ''} ${n.issue} ${n.pr ?? ''} ${n.who ?? ''} ${n.labels.join(' ')}`.toLowerCase().includes(q))).map((n) => n.id));
}
