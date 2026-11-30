import type { TrendColumn, TrendsResponse } from '../../../../shared/types';
import { formatDay } from '../../lib/dates';

const HEIGHT = 180;
// Painting order: the stack is column-reverse, so the first entry sits at the bottom. Critical and Important are the base, Minor the cap, as the mock.
const SEGMENTS = [
  { key: 'C', label: 'Critical', color: 'var(--red)' },
  { key: 'I', label: 'Important', color: 'var(--amber)' },
  { key: 'M', label: 'Minor', color: 'var(--hairline2)' }
] as const;

/** Segment height in px: proportional to the tallest bar, but never under 2 px for a non-zero count, so a lone Critical stays visible. */
function segmentPx(n: number, max: number): number {
  return n > 0 ? Math.max(2, Math.round((n / max) * HEIGHT)) : 0;
}

function summary(columns: TrendColumn[], today: string): string {
  const parts = columns.map((c) => {
    const bits = SEGMENTS.filter((s) => c.open[s.key] > 0).map((s) => `${c.open[s.key]} ${s.label}`);
    return `${formatDay(c.runDay, today)} ${bits.length ? bits.join(' ') : 'none open'}`;
  });
  return `Open findings: ${parts.join('; ')}`;
}

/** Stacked Critical / Important / Minor open findings per run, the total above each bar, and the newest run's movement, dated, under them. */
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
                <i key={s.key} data-seg={s.key} style={{ height: `${segmentPx(c.open[s.key], max)}px`, background: s.color }} />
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
        {SEGMENTS.map((s) => (
          <span className="tr-key" key={s.key}>
            <i style={{ background: s.color }} />
            {s.label}
          </span>
        ))}
        <span className="tr-sp" />
        {newest && <span>{`${formatDay(columns[columns.length - 1].runDay, today)}: +${newest.new} new · −${newest.resolved} resolved · ${newest.refuted} refuted`}</span>}
      </div>
    </section>
  );
}
