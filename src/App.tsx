import { Component, Suspense, lazy, useEffect, useState, type ReactNode } from 'react';
import { Header, type View } from './components/Header';
import { StatsPanel } from './components/StatsPanel';
import { Inspector } from './components/Inspector';
import { DispatchDock } from './components/Agents';
import { ModuleCompletion } from './components/ModuleCompletion';
import { Hud } from './components/Hud';
import { SetupDialog } from './components/SetupDialog';
import { Finder, blockReason } from './components/Finder';
import { useMC } from './store';
import { startLive } from './live';
import { perspectives } from './graph/layout';

// Loaded when first shown: the 3D graph brings three.js, most of the app's code, and the panels don't have to wait for it.
const GraphCanvas = lazy(() => import('./graph/Scene').then((m) => ({ default: m.GraphCanvas })));
const Architecture = lazy(() => import('./components/Architecture').then((m) => ({ default: m.Architecture })));
const ReleaseSpeed = lazy(() => import('./components/ReleaseSpeed').then((m) => ({ default: m.ReleaseSpeed })));

const Busy = ({ children }: { children: ReactNode }) => <div className="overlay-msg"><span className="spinner" />{children}</div>;

/** A part that can't be loaded, usually because a new version was deployed while the app was open. */
class Reload extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (!this.state.failed) return this.props.children;
    return <div className="overlay-msg err" style={{ pointerEvents: 'auto' }}><b>This part of the app couldn't be shown.</b><span>There may be a new version.</span><button className="btn" onClick={() => location.reload()}>Reload</button></div>;
  }
}

const viewFromHash = (): View => (location.hash === '#architecture' ? 'architecture' : location.hash === '#speed' ? 'speed' : 'graph');

export function App() {
  const [view, setView] = useState(viewFromHash);
  const panes = useMC((s) => s.panes);
  const graph = useMC((s) => s.graph);
  const loading = useMC((s) => s.loading);
  const error = useMC((s) => s.error);
  const stale = useMC((s) => s.stale);
  const progress = useMC((s) => s.progress);

  useEffect(() => { void useMC.getState().init(); return startLive(); }, []);
  useEffect(() => { const f = () => setView(viewFromHash()); addEventListener('hashchange', f); return () => removeEventListener('hashchange', f); }, []);
  useEffect(() => { if (graph) document.title = `${graph.config.name} Mission Control`; }, [graph]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const s = useMC.getState();
      if ((e.target as HTMLElement).closest('input,select,textarea')) { if (e.key === 'Escape') (e.target as HTMLElement).blur(); return; }
      if (e.key === 'Escape') { if (s.finder) s.set({ finder: null }); else if (s.setupOpen) s.set({ setupOpen: false }); else s.select(null); }
      if (e.key === '/') { e.preventDefault(); document.getElementById('q')?.focus(); }
      if ((e.key === 'b' || e.key === 'B') && !e.metaKey && !e.ctrlKey && s.graph) { e.preventDefault(); s.set({ finder: s.finder ? null : s.graph.nodes.some((n) => blockReason(n, s.orch?.status)) ? 'blocked' : 'all' }); }
      if ((e.key === 'i' || e.key === 'I') && !e.metaKey && !e.ctrlKey && s.graph) { e.preventDefault(); s.set({ finder: s.finder === 'all' ? null : 'all' }); }
      if ((e.key === 'o' || e.key === 'O') && !e.metaKey && !e.ctrlKey && s.graph) { e.preventDefault(); s.setOpenOnly(!s.openOnly); }
      if (e.key === '[') s.togglePane('left');
      if (e.key === ']') s.togglePane('right');
      const view = /^[1-9]$/.test(e.key) && s.graph ? perspectives(s.graph)[+e.key - 1] : undefined;
      if (view) s.set({ groupBy: view.id });
    };
    addEventListener('keydown', onKey); return () => removeEventListener('keydown', onKey);
  }, []);

  return (
    <div className="app">
      <Header view={view} />
      {view === 'architecture' ? <main className="view"><Reload key="architecture"><Suspense fallback={<Busy>Loading…</Busy>}><Architecture /></Suspense></Reload></main> : view === 'speed' ? <main className="view"><Reload key="speed"><Suspense fallback={<Busy>Loading…</Busy>}><ReleaseSpeed /></Suspense></Reload></main> : (
        <main className="view">
          <div className={`cc${panes.left ? '' : ' no-left'}${panes.right ? '' : ' no-right'}`}>
            <aside className="left" aria-label="Project stats">{graph && <StatsPanel />}</aside>
            <section className="stage" aria-label="3D issue graph. Drag to rotate, drag a node to move it, scroll or pinch to zoom, click a node to read it.">
              {graph && <Reload key="graph"><Suspense fallback={<Busy>Loading the graph…</Busy>}><GraphCanvas /></Suspense></Reload>}
              <Hud />
              <DispatchDock />
              {loading && <Busy>Loading issues…</Busy>}
              {error && <div className="overlay-msg err"><b>Couldn't load this repository.</b><span>{error}</span></div>}
              {stale && !error ? <div className="stale-note" role="status"><b>Showing the last loaded issues.</b> {stale}</div>
                : progress && !loading && !error && <div className="stale-note busy" role="status"><b>Loading issues</b> {progress.loaded.toLocaleString()} of {progress.total.toLocaleString()}</div>}
              <SetupDialog />
              <Finder />
            </section>
            <aside className="right" aria-label="Inspector" aria-live="polite">{graph && <><ModuleCompletion /><Inspector /></>}</aside>
          </div>
        </main>
      )}
    </div>
  );
}
