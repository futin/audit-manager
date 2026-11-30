import type { TrendColumn, TrendsResponse } from '../../../../shared/types';
import { formatDay } from '../../lib/dates';

const HEIGHT = 180;
const SEGMENTS = [
  { key: 'M', label: 'Minor', color: 'var(--hairline2)' },
  { key: 'I', label: 'Important', color: 'var(--amber)' },
  { key: 'C', label: 'Critical', color: 'var(--red)' }
] as const;

function summary(columns: TrendColumn[], today: string): string {
  const parts = columns.map((c) => {
    const bits = SEGMENTS.slice()
      .reverse()
      .filter((s) => c.open[s.key] > 0)
      .map((s) => `${c.open[s.key]} ${s.label}`);
    return `${formatDay(c.runDay, today)} ${bits.length ? bits.join(' ') : 'none open'}`;
  });
  return `Open findings: ${parts.join('; ')}`;
}

/** Stacked Critical / Important / Minor open findings per run, the total above each bar, and the newest run's movement under them. */
export function OpenBars({ columns, newest, today }: { columns: TrendColumn[]; newest: TrendsResponse['newest']; today: string }) {
  const totals = columns.map((c) => c.open.C + c.open.I + c.open.M);
  const max = Math.max(1, ...totals);
  return (
    <section className="pane tr-bars" aria-label="Open findings per run">
      <div className="tr-title">
        <h2 className="tr-pt">Open findings per run</h2>
      </div>
      <div className="tr-chart" role="img" aria-label={summary(columns, today)}>
        {columns.map((c, i) => (
          <div className="tr-col" key={c.runId}>
            <span className="sm tr-total" data-total>
              {totals[i]}
            </span>
            <div className="tr-stack">
              {SEGMENTS.map((s) => (
                <i key={s.key} style={{ height: `${Math.round((c.open[s.key] / max) * HEIGHT)}px`, background: s.color }} />
              ))}
            </div>
          </div>
        ))}
      </div>
      <div className="tr-lbl">
        {columns.map((c) => (
          <div key={c.runId}>{formatDay(c.runDay, today)}</div>
        ))}
      </div>
      <div className="xs muted tr-legend">
        {[...SEGMENTS].reverse().map((s) => (
          <span className="tr-key" key={s.key}>
            <i style={{ background: s.color }} />
            {s.label}
          </span>
        ))}
        <span className="tr-sp" />
        {newest && <span>{`+${newest.new} new · −${newest.resolved} resolved · ${newest.refuted} refuted`}</span>}
      </div>
    </section>
  );
}
