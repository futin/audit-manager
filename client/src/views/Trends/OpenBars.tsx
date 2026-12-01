import type { TrendColumn } from '../../../../shared/types';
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
    return `${formatDay(c.runDay, today)} ${bits.length ? bits.join(' ') : 'none open'}, ${c.added} new, ${c.resolved} resolved`;
  });
  return `Open findings: ${parts.join('; ')}`;
}

/** Stacked Critical / Important / Minor open findings per run, the total above each bar, and under each date that run's +new and −resolved counts. */
export function OpenBars({ columns, today }: { columns: TrendColumn[]; today: string }) {
  const totals = columns.map((c) => c.open.C + c.open.I + c.open.M);
  const max = Math.max(1, ...totals);
  const found = columns.reduce((n, c) => n + c.added, 0);
  const resolved = columns.reduce((n, c) => n + c.resolved, 0);
  return (
    <section className="pane tr-bars" aria-label="Open findings per run">
      <div className="tr-title">
        <h2 className="tr-pt">Open findings per run</h2>
        <span className="tr-sp" />
        <span className="sm muted">
          in range: <span className="tr-new">+{found} found</span> · <span className="tr-res">−{resolved} resolved</span> · {totals[totals.length - 1] ?? 0} open now
        </span>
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
      <div className="tr-flow xs">
        {columns.map((c) => (
          <div key={c.runId} data-flow>
            <span className="tr-new">+{c.added}</span> <span className="tr-res">−{c.resolved}</span>
          </div>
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
        <span>
          under each bar: <span className="tr-new">+new</span> <span className="tr-res">−resolved</span> in that run
        </span>
      </div>
    </section>
  );
}
