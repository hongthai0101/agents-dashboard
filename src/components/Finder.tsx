import { useEffect, useMemo, useRef, useState } from 'react';
import type { GraphNode } from '../../shared/types';
import { doneMilestones } from '../../shared/fold';
import type { OrchestratorStatus } from '../../shared/agents';
import { focusNode } from '../graph/rig';
import { useMC } from '../store';
import { colorOf } from '../theme';

/** Why an issue is stuck, or null if it isn't. Agents that need the maintainer come first, then stalls, then dependencies. */
export function blockReason(n: GraphNode, st: OrchestratorStatus | null | undefined): { rank: number; text: string } | null {
  if (n.stage === 'merged') return null;
  const waits = st?.queue.find((q) => q.issue === n.issue)?.waitingOn ?? [];
  const on = (xs: number[]) => xs.map((x) => '#' + x).join(', ');
  switch (n.agent.state) {
    case 'needs-you': return { rank: 0, text: `Agent ${n.agent.name ?? ''} needs your answer`.replace('  ', ' ') };
    case 'stalled': return { rank: 1, text: `Agent ${n.agent.name ?? ''} stalled`.replace('  ', ' ') };
    case 'blocked': return { rank: 2, text: waits.length ? `Waiting on ${on(waits)}` : 'Waiting on dependencies' };
  }
  if (n.agent.queued && waits.length) return { rank: 2, text: `Queued, waiting on ${on(waits)}` };
  return null;
}

export function useBlocked(): { n: GraphNode; why: string }[] {
  const g = useMC((s) => s.graph);
  const orch = useMC((s) => s.orch);
  return useMemo(() => (g?.nodes ?? []).map((n) => ({ n, b: blockReason(n, orch?.status) }))
    .filter((x) => x.b).sort((a, b) => a.b!.rank - b.b!.rank || a.n.issue - b.n.issue)
    .map(({ n, b }) => ({ n, why: b!.text })), [g, orch]);
}

/** Open issues only, or all of them: applies to the graph and the issue list. */
function OpenSwitch() {
  const g = useMC((s) => s.graph);
  const openOnly = useMC((s) => s.openOnly);
  if (!g) return null;
  const pick = (on: boolean) => useMC.getState().setOpenOnly(on);
  return (
    <div className="open-switch" role="group" aria-label="Which issues to show">
      <button aria-pressed={openOnly} onClick={() => pick(true)} title="Show open issues only (O)">Open <b className="mono">{g.nodes.filter((n) => n.open).length}</b></button>
      <button aria-pressed={!openOnly} onClick={() => pick(false)} title="Show closed issues too (O)">All <b className="mono">{g.nodes.length}</b></button>
    </div>
  );
}

/** Top-right buttons on the graph: the issue list (always), and how many issues are blocked. */
export function BlockedIndicator() {
  const g = useMC((s) => s.graph);
  const openOnly = useMC((s) => s.openOnly);
  const blocked = useBlocked();
  if (!g) return null;
  const n = blocked.length;
  const open = (finder: 'blocked' | 'all') => useMC.getState().set({ finder });
  return (
    <div className="finder-btns">
      <OpenSwitch />
      {!!n && (
        <button className="blocked-ind on" onClick={() => open('blocked')} title={`${n} blocked issue${n > 1 ? 's' : ''}: list them (B)`}>
          <span className="ind-dot" aria-hidden />{n} blocked
        </button>
      )}
      {!openOnly && <DoneToggle />}
      <button className="blocked-ind" onClick={() => open('all')} title="List issues by title (I)">
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden><path d="M2 4h12M2 8h12M2 12h8" /></svg>List
      </button>
    </div>
  );
}

/**
 * Finished milestones are drawn folded, one node each (shared/fold.ts), because drawing hundreds of finished issues
 * slowed the graph down. This switch shows all their issues, or folds them back. With "Open" on they are left out anyway.
 */
function DoneToggle() {
  const g = useMC((s) => s.graph);
  const showDone = useMC((s) => s.showDone);
  const opened = useMC((s) => s.openDone.length);
  const done = useMemo(() => (g ? doneMilestones(g) : new Map()), [g]);
  if (!done.size) return null;
  const issues = [...done.values()].reduce((s, l) => s + l.length, 0);
  const unfolded = showDone || opened > 0;
  return (
    <button className="blocked-ind" aria-pressed={showDone} onClick={() => useMC.getState().setShowDone(!unfolded)}
      title={unfolded ? 'Fold finished milestones into one node each (faster)' : `Show the ${issues} issues of ${done.size} finished milestone${done.size > 1 ? 's' : ''}`}>
      {unfolded ? 'Fold done' : 'Show done'} <b className="mono">{done.size}</b>
    </button>
  );
}

const PAGE = 200;

/** Popup listing blocked issues (or every issue) by title; picking one flies the camera to its node. */
export function Finder() {
  const tab = useMC((s) => s.finder);
  const g = useMC((s) => s.graph);
  const openOnly = useMC((s) => s.openOnly);
  const blocked = useBlocked();
  const [q, setQ] = useState('');
  const [cur, setCur] = useState(0);
  /** Rows drawn so far: more are added when the list is scrolled near its end, so thousands of issues open at once. */
  const [shown, setShown] = useState(PAGE);
  /** Module / milestone filters (the repo's filter dimensions), kept between openings. */
  const [dims, setDims] = useState<Record<string, string>>({});
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const close = () => useMC.getState().set({ finder: null });

  useEffect(() => { if (tab) { setQ(''); setCur(0); setTimeout(() => input.current?.focus(), 0); } }, [tab]);
  useEffect(() => { setCur(0); setShown(PAGE); }, [q, tab, dims, openOnly]);
  useEffect(() => { setDims({}); }, [g?.config.repo]);

  const rows = useMemo(() => {
    if (!g || !tab) return [];
    const why = new Map(blocked.map((b) => [b.n.id, b.why]));
    const base = tab === 'blocked' ? blocked.map((b) => b.n)
      : g.nodes.filter((n) => n.open || !openOnly).sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
    const s = q.trim().toLowerCase().replace(/^#/, '');
    const on = Object.entries(dims).filter(([, v]) => v);
    return base.filter((n) => on.every(([k, v]) => n.dim[k] === v) && (!s || `${n.id} ${n.issue} ${n.title}`.toLowerCase().includes(s)))
      .map((n) => ({ n, why: why.get(n.id) ?? null }));
  }, [g, tab, blocked, q, dims, openOnly]);

  useEffect(() => { list.current?.querySelector<HTMLElement>(`[data-i="${cur}"]`)?.scrollIntoView({ block: 'nearest' }); }, [cur]);

  useEffect(() => { if (cur >= shown - 1) setShown(cur + PAGE); }, [cur, shown]);

  if (!tab || !g) return null;
  const go = (n: GraphNode) => { close(); useMC.getState().set({ query: '', filters: {} }); useMC.getState().select(n.id); focusNode(n.id); };
  const status = (n: GraphNode) => g.config.statuses.find((x) => x.id === n.status);
  return (
    <div className="finder-wrap" onClick={(e) => e.target === e.currentTarget && close()}>
      <div className="finder" role="dialog" aria-modal="true" aria-label="Find an issue">
        <div className="finder-tabs" role="tablist">
          <button role="tab" aria-selected={tab === 'blocked'} onClick={() => useMC.getState().set({ finder: 'blocked' })}>Blocked <b className={blocked.length ? 'amb' : ''}>{blocked.length}</b></button>
          <button role="tab" aria-selected={tab === 'all'} onClick={() => useMC.getState().set({ finder: 'all' })}>{openOnly ? 'Open issues' : 'All issues'} <b>{openOnly ? g.nodes.filter((n) => n.open).length : g.nodes.length}</b></button>
          <button className="close" onClick={close} aria-label="Close">Esc</button>
        </div>
        <input ref={input} className="finder-q" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter by title, key or issue number" aria-label="Filter issues"
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setCur((c) => Math.min(rows.length - 1, c + 1)); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setCur((c) => Math.max(0, c - 1)); }
            else if (e.key === 'Enter' && rows[cur]) go(rows[cur].n);
            else if (e.key === 'Escape') { e.stopPropagation(); close(); }
          }} />
        <div className="finder-filters">
          {tab === 'all' && <OpenSwitch />}
          {g.config.filters.map((fid) => {
            const grp = g.groups.find((x) => x.id === fid);
            if (!grp) return null;
            return (
              <select key={fid} aria-label={`Filter by ${grp.label.toLowerCase()}`} value={dims[fid] ?? ''} className={dims[fid] ? 'on' : ''}
                onChange={(e) => setDims((d) => ({ ...d, [fid]: e.target.value }))}>
                <option value="">All {grp.label.toLowerCase()}{grp.label.endsWith('s') ? '' : 's'}</option>
                {grp.order.map((v) => <option key={v} value={v}>{grp.names[v] ?? v}</option>)}
              </select>
            );
          })}
          <span className="note">{rows.length} shown</span>
          {Object.values(dims).some(Boolean) && <button className="linkish" onClick={() => setDims({})}>Clear</button>}
        </div>
        <ul ref={list} className="finder-list" role="listbox" aria-label={tab === 'blocked' ? 'Blocked issues' : openOnly ? 'Open issues' : 'All issues'}
          onScroll={(e) => { const l = e.currentTarget; if (shown < rows.length && l.scrollHeight - l.scrollTop - l.clientHeight < 600) setShown((n) => n + PAGE); }}>
          {rows.slice(0, shown).map(({ n, why }, i) => (
            <li key={n.id} role="option" aria-selected={i === cur} data-i={i} onMouseEnter={() => setCur(i)} onClick={() => go(n)}>
              <i className="sw" style={{ background: colorOf(status(n)?.color ?? 'backlog') }} />
              <span className="mono fid">{n.id}</span>
              <span className="ftitle">{n.title}</span>
              {why ? <span className="fwhy amb">{why}</span> : <span className="fwhy">{status(n)?.label}</span>}
            </li>
          ))}
          {!rows.length && <li className="note empty-row">{tab === 'blocked' && !q ? 'Nothing is blocked right now.' : 'No issue matches.'}</li>}
        </ul>
        <div className="finder-foot note">↑ ↓ to move · Enter to open the issue · I lists issues, B the blocked ones</div>
      </div>
    </div>
  );
}
