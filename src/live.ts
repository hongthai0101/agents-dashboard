import { api } from './api';
import { useMC } from './store';

/** Live updates: poll the server every minute (or use what another tab just read, see cache.ts) and report status changes. */
export function startLive(): () => void {
  const timer = window.setInterval(() => {
    const s = useMC.getState();
    if (s.repo && s.graph && !document.hidden) void s.loadRepo(s.repo, { refresh: true });
  }, 60_000);
  // The orchestrator every 30 s, or every 10 s for a few minutes after Send to Claude (and the issues every 20 s, so labels show too).
  let last = 0, tick = 0;
  const orch = window.setInterval(() => {
    const s = useMC.getState(); if (document.hidden) return;
    const watching = Date.now() < s.orchWatchUntil;
    if (!watching && Date.now() - last < 30_000) return;
    last = Date.now();
    void s.loadOrch();
    if (watching && ++tick % 2 === 0 && s.repo && s.graph) void s.loadRepo(s.repo, { refresh: true, force: true });
  }, 10_000);
  // Searching also looks through the issues' texts, which only the server has: asked once the typing pauses.
  let asking = 0;
  const search = useMC.subscribe((s, was) => {
    if (s.query === was.query && s.repo === was.repo) return;
    clearTimeout(asking);
    const { query, repo } = s;
    if (!repo || query.trim().length < 3) return;
    asking = window.setTimeout(() => {
      api.search(repo, query).then(({ issues }) => { const now = useMC.getState(); if (now.query === query && now.repo === repo) now.set({ textHits: { query, issues: new Set(issues) } }); })
        .catch(() => undefined); // titles and labels are still searched
    }, 300);
  });
  return () => { clearInterval(timer); clearInterval(orch); clearTimeout(asking); search(); };
}
