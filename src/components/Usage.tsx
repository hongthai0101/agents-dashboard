import { between, totalTokens, type Tokens } from '../../shared/usage';
import type { GraphNode } from '../../shared/types';
import { PALETTE, fmt } from '../theme';
import { useMC } from '../store';

const DAY = 86_400_000;
const day = (msAgo: number) => new Date(Date.now() - msAgo).toISOString().slice(0, 10);
const usd = (n: number) => (n >= 100 ? `$${Math.round(n).toLocaleString('en-US')}` : `$${n.toFixed(2)}`);
const mtok = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : fmt(Math.round(n)));
/** The change from `was` to `now` as "+12%", or "" with nothing to compare. */
const delta = (now: number, was: number) => (was > 0 ? `${now >= was ? '+' : '−'}${Math.round((Math.abs(now - was) / was) * 100)}%` : '');
const perRun = (t: Tokens) => (t.runs ? totalTokens(t) / t.runs : 0);

/** The orchestrators' Claude spend: the last 7 days against the 7 before, and a bar per day for the last 30. */
export function UsageCard() {
  const u = useMC((s) => s.orch?.status?.usage);
  if (!u?.days.length) return null;
  const week = between(u, day(6 * DAY), day(-DAY)), prev = between(u, day(13 * DAY), day(6 * DAY));
  const days = Array.from({ length: 30 }, (_, i) => day((29 - i) * DAY)).map((d) => u.days.find((x) => x.date === d) ?? { date: d, costUsd: 0, runs: 0 });
  const max = Math.max(0.01, ...days.map((d) => d.costUsd));
  // Spending less is the good direction, so a fall shows as "up" (green).
  const cls = (now: number, was: number) => (now > was ? 'down' : 'up');
  return (
    <section className="usage">
      <div className="eyebrow">Claude usage <span>7 days vs the 7 before</span></div>
      <div className="kpis" style={{ marginTop: 8 }}>
        <Kpi b={usd(week.costUsd)} i="Cost" e={<em className={cls(week.costUsd, prev.costUsd)}>{delta(week.costUsd, prev.costUsd)}</em>} />
        <Kpi b={mtok(totalTokens(week))} i="Tokens" e={<em className={cls(totalTokens(week), totalTokens(prev))}>{delta(totalTokens(week), totalTokens(prev))}</em>} />
        <Kpi b={week.runs} i="Runs" e={<em style={{ color: 'var(--ink-3)' }}>{prev.runs} before</em>} />
        <Kpi b={mtok(perRun(week))} i="Tokens per run" e={<em className={cls(perRun(week), perRun(prev))}>{delta(perRun(week), perRun(prev))}</em>} />
      </div>
      <div className="hist" style={{ marginTop: 10 }} role="img" aria-label={`Claude cost per day for the last 30 days, highest ${usd(max)}`}>
        {days.map((d) => <div key={d.date} className="col" title={`${d.date}: ${usd(d.costUsd)} · ${d.runs} runs`}><div style={{ height: (d.costUsd / max) * 50, background: PALETTE.progress }} /></div>)}
      </div>
      <div className="hist-x"><span>{days[0].date.slice(5)}</span><span>cost per day</span><span>{days[29].date.slice(5)}</span></div>
      <p className="note" style={{ marginTop: 6 }}>From each run's own report (Claude Code's cost estimate). Tokens include cache reads.</p>
    </section>
  );
}

/** One line in the Inspector: what this issue's agent runs have used so far. */
export function IssueUsage({ n }: { n: GraphNode }) {
  const k = useMC((s) => s.orch?.status?.usage)?.keys.find((x) => x.key === n.id);
  if (!k) return null;
  const kinds = Object.entries(k.byKind).filter(([, c]) => c > 0).map(([kind, c]) => `${kind} ${usd(c)}`).join(' · ');
  return <p className="note">Claude: <b>{mtok(totalTokens(k))}</b> tokens · <b>{usd(k.costUsd)}</b> over {k.runs} run{k.runs === 1 ? '' : 's'}{kinds ? ` (${kinds})` : ''}</p>;
}

function Kpi({ b, i, e }: { b: React.ReactNode; i: string; e: React.ReactNode }) {
  return <div className="kpi"><b>{b}</b><i>{i}</i>{e}</div>;
}
