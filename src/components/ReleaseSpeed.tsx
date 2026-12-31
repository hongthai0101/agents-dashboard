import { useEffect, useRef, useState } from 'react';
import type { CheckSpeed, Pair, SpeedPayload } from '../../shared/speed';
import { api } from '../api';
import { cache, cacheKey } from '../cache';
import { useMC } from '../store';

const FRESH_MS = 5 * 60_000;
const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
const dayLabel = (d: string) => `${Number(d.slice(8))} ${new Date(d).toLocaleString('en', { month: 'short', timeZone: 'UTC' })}`;

/** The repository's stats: this browser's copy first, then new ones, asking on while the server is still reading history. */
function useSpeed(repo: string | null) {
  const [data, setData] = useState<SpeedPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setData(null); setError(null);
    if (!repo) return;
    let on = true, timer = 0;
    const key = cacheKey.speed(repo);
    const later = (ms: number) => { if (on) timer = window.setTimeout(load, ms); };
    const load = async () => {
      if (document.hidden) return later(5_000);
      try {
        const known = await cache.get<SpeedPayload>(key, FRESH_MS);
        const p = known && !known.value.more ? known.value : await api.speed(repo);
        if (!on) return;
        if (p !== known?.value) void cache.put(key, p);
        setData(p); setError(null);
        // A pause after an error, so a failing GitHub isn't asked again and again.
        later(!p.more ? FRESH_MS : p.errors.length ? 60_000 : 500);
      } catch (e) {
        if (!on) return;
        setError((e as Error).message); later(60_000);
      }
    };
    void cache.get<SpeedPayload>(key).then((known) => { if (on && known) setData(known.value); return load(); });
    return () => { on = false; clearTimeout(timer); };
  }, [repo]);
  return { data, error };
}

export function ReleaseSpeed() {
  const repo = useMC((s) => s.repo);
  const appError = useMC((s) => s.error);
  const { data, error } = useSpeed(repo);
  const [picked, setPicked] = useState<string | null>(null);
  if (!data) {
    const failed = error ?? (repo ? null : appError);
    return <div className="speed"><p className={failed ? 'speed-note bad' : 'speed-note'} role="status">{failed ?? 'Reading CI runs from GitHub…'}</p></div>;
  }
  const { checks, days } = data;
  const run = checks.find((c) => c.whole === 'pr');
  const current = checks.find((c) => c.name === picked) ?? checks[0];
  const failing = checks.filter((c) => !c.whole && sum(c.failed)).sort((a, b) => sum(b.failed) - sum(a.failed));
  return (
    <div className="speed">
      <div className="speed-in">
        {[...(error ? [error] : []), ...data.errors].map((m) => <p key={m} className="speed-note bad" role="alert">{m}</p>)}
        {(data.more || data.paused) && data.total > 0 && (
          <p className="speed-note" role="status">
            {data.paused ? 'Paused so GitHub\'s hourly request limit isn\'t used up. ' : 'Reading history, newest first. '}
            Check times come from {data.read.toLocaleString('en-US')} of {data.total.toLocaleString('en-US')} runs so far.
          </p>
        )}
        <section className="speed-kpis" aria-label="PR stats, last 7 days">
          <Stat label="Merged PRs per hour" v={data.mergedPerHour} />
          <Stat label="PRs merged" v={data.merged} />
          <Stat label="CI pass rate" v={data.ciPass} unit="%" judge />
          <Stat label="Merge queue pass rate" v={data.queuePass} unit="%" judge />
        </section>
        {data.mergedPerDay.some((d) => d.merged) && <section className="speed-card speed-short"><MergeRate perDay={data.mergedPerDay} days={days} /></section>}
        {run?.median[0] != null && <h1>A typical CI run on a PR takes {run.median[0]} minutes</h1>}
        {current ? (
          <section className="speed-two">
            <div className="speed-card">
              <h2>How long each check takes</h2>
              <p>Median time when it passes over the last 7 days, and the change from the week before. Select one to see it over time.</p>
              <CheckList checks={checks} current={current.name} pick={setPicked} />
            </div>
            <div className="speed-card speed-over"><OverTime c={current} days={days} /></div>
          </section>
        ) : !data.more && !data.errors.length && <p className="speed-note">No CI runs on pull requests in the last 14 days.</p>}
        {failing.length > 0 && (
          <section className="speed-card speed-scroll">
            <h2>Failures by check and day</h2>
            <p>Failed jobs, {dayLabel(days[0])} to {dayLabel(days[days.length - 1])}. Brighter means more.</p>
            <Failures checks={failing} days={days} />
          </section>
        )}
        <p className="speed-foot">
          The last 7 days against the 7 before; days are UTC.{data.workflow ? ` Pass rates and whole runs are for the ${data.workflow} workflow.` : ''} Cancelled
          and skipped jobs are left out, and so are checks that rarely ran and jobs that only collect results.
        </p>
      </div>
    </div>
  );
}

function Stat({ label, v: [now, before], unit = '', judge = false }: { label: string; v: Pair; unit?: string; judge?: boolean }) {
  // More or fewer merged PRs isn't good or bad by itself, so only the pass rates get a colour.
  const up = judge && now != null && before != null && now !== before ? now > before : null;
  return (
    <div className="kpi">
      <i>{label}</i><b>{now == null ? '—' : `${now}${unit}`}</b>
      <em className={up == null ? '' : up ? 'up' : 'down'}>{before == null ? 'nothing the week before' : `${up == null ? '' : up ? '▲ ' : '▼ '}${before}${unit} the week before`}</em>
    </div>
  );
}

function change([now, before]: Pair) {
  if (now == null || before == null) return '';
  const d = Math.round((now - before) * 10) / 10;
  return d ? `${d > 0 ? '+' : '−'}${Math.abs(d).toFixed(1)} min` : 'same';
}

function CheckList({ checks, current, pick }: { checks: CheckSpeed[]; current: string; pick: (n: string) => void }) {
  const max = Math.max(0.1, ...checks.map((c) => c.median[0] ?? 0));
  return (
    <div className="speed-list">
      {checks.map((c, i) => (
        <button key={c.name} className={c.whole && !checks[i + 1]?.whole ? 'end' : ''} aria-pressed={c.name === current} onClick={() => pick(c.name)}>
          <span>{c.name}</span>
          <span className="track"><i style={{ width: `${((c.median[0] ?? 0) / max) * 100}%` }} /></span>
          <b>{c.median[0] == null ? '—' : `${c.median[0].toFixed(1)} min`}</b>
          <small>{change(c.median)}</small>
        </button>
      ))}
    </div>
  );
}

const LEFT = 46, RIGHT = 14, TOP = 18, BOTTOM = 26;
function OverTime({ c, days }: { c: CheckSpeed; days: string[] }) {
  return <LineChart title={`${c.name} over time`} sub="Median minutes per day" days={days} values={c.perDay} say={(v) => (v == null ? 'no passing runs' : `${v} min`)} />;
}

function MergeRate({ perDay, days }: { perDay: SpeedPayload['mergedPerDay']; days: string[] }) {
  return <LineChart title="Merged PRs per hour, by day" sub="Merged PRs divided by 24 hours; today counts the hours so far" days={days} values={perDay.map((d) => d.perHour)}
    say={(v, i) => `${v} per hour, ${perDay[i].merged} merged${i === days.length - 1 ? ' so far' : ''}`} />;
}

interface Line { title: string; sub: string; days: string[]; values: (number | null)[]; say: (v: number | null, i: number) => string }
function LineChart({ title, sub, days, values: v, say: text }: Line) {
  const box = useRef<HTMLDivElement>(null);
  const [{ w, h }, setSize] = useState({ w: 480, h: 240 });
  const [at, setAt] = useState<number | null>(null);
  useEffect(() => {
    const ro = new ResizeObserver(([e]) => setSize({ w: Math.max(200, e.contentRect.width), h: Math.max(120, e.contentRect.height) }));
    ro.observe(box.current!);
    return () => ro.disconnect();
  }, []);
  const max = Math.max(0.1, ...v.map((x) => x ?? 0));
  const step = [0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 30, 60, 120].find((s) => max / s <= 4) ?? Math.ceil(max / 4);
  const lines = Math.ceil(max / step), top = lines * step;
  const gap = (w - LEFT - RIGHT) / (v.length - 1);
  const x = (i: number) => LEFT + i * gap, y = (m: number) => h - BOTTOM - (m / top) * (h - TOP - BOTTOM);
  const path = v.map((m, i) => (m == null ? '' : `${i && v[i - 1] != null ? 'L' : 'M'}${x(i)} ${y(m)}`)).join('');
  const say = (i: number) => `${dayLabel(days[i])}: ${text(v[i], i)}`;
  return (
    <>
      <h2>{title}</h2>
      <p>{at == null ? sub : say(at)}</p>
      <div ref={box} className="speed-plot">
        <svg width={w} height={h} role="img" aria-label={`${title}. ${days.map((_, i) => say(i)).join(', ')}`} onPointerLeave={() => setAt(null)}>
          {Array.from({ length: lines + 1 }, (_, i) => i * step).map((m) => (
            <g key={m}><line x1={38} x2={w} y1={y(m)} y2={y(m)} className={m ? '' : 'base'} /><text x={32} y={y(m) + 4} textAnchor="end">{Math.round(m * 10) / 10}</text></g>
          ))}
          {[0, 4, 8, v.length - 1].map((i) => <text key={i} x={x(i)} y={h - 4} textAnchor={i === 0 ? 'start' : i === v.length - 1 ? 'end' : 'middle'}>{dayLabel(days[i])}</text>)}
          <path d={path} />
          {v.map((m, i) => m != null && <circle key={i} cx={x(i)} cy={y(m)} r={at === i ? 6 : 4} />)}
          {v.map((_, i) => <rect key={i} x={x(i) - gap / 2} y={0} width={gap} height={h} onPointerEnter={() => setAt(i)} onPointerDown={() => setAt(i)} />)}
        </svg>
      </div>
    </>
  );
}

function Failures({ checks, days }: { checks: CheckSpeed[]; days: string[] }) {
  const max = Math.max(...checks.flatMap((c) => c.failed));
  return (
    <table className="speed-heat">
      <thead><tr><th scope="col"><span className="sr">Check</span></th>{days.map((d) => <th key={d} scope="col" title={dayLabel(d)}>{Number(d.slice(8))}</th>)}</tr></thead>
      <tbody>
        {checks.map((c) => (
          <tr key={c.name}>
            <th scope="row">{c.name}</th>
            {c.failed.map((n, i) => (
              <td key={days[i]} title={`${c.name}, ${dayLabel(days[i])}: ${n} failed of ${c.finished[i]}`}
                style={n ? { background: `rgba(255,92,122,${(0.18 + 0.5 * Math.sqrt(n / max)).toFixed(2)})` } : undefined}>{n || ''}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
