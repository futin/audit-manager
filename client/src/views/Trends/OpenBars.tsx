import type { TrendColumn } from '../../../../shared/types';
import { Tip } from '../../components/Tip';
import { formatDay } from '../../lib/dates';
import { otherNewWords } from '../../lib/findings';
import { dayTime, runTime } from '../../lib/format';

const HEIGHT = 180;
/** A column's narrowest width in px (Trends.css's min-width): below it the bars scroll instead of squeezing. A shown split needs the wider one. */
const COL_MIN = 52;
const COL_MIN_SPLIT = 84;
// Painting order: the stack is column-reverse, so the first entry sits at the bottom. Critical and Important are the base, Minor the cap, as the mock.
export const SEGMENTS = [
  { key: 'C', label: 'Critical', color: 'var(--red)' },
  { key: 'I', label: 'Important', color: 'var(--amber)' },
  // The mock's --minor (#c9c9c6) has no theme token; --hairline2 is the closest grey defined in every palette.
  { key: 'M', label: 'Minor', color: 'var(--hairline2)' }
] as const;

/** Segment height in px: proportional to the tallest bar, but never under 2 px for a non-zero count, so a lone Critical stays visible. */
function segmentPx(n: number, max: number): number {
  return n > 0 ? Math.max(2, Math.round((n / max) * HEIGHT)) : 0;
}

/** A run's new findings in words: the total, and its parts when the run can tell new code from old. */
function newWords(c: TrendColumn): string {
  const p = c.addedParts;
  return p ? `${c.added} new (${[`${p.introduced} introduced`, ...otherNewWords(p)].join(', ')})` : `${c.added} new`;
}

function summary(columns: TrendColumn[], today: string): string {
  const parts = columns.map((c) => {
    const bits = SEGMENTS.filter((s) => c.open[s.key] > 0).map((s) => `${c.open[s.key]} ${s.label}`);
    return `${formatDay(c.runDay, today)} ${bits.length ? bits.join(' ') : 'none open'}, ${newWords(c)}, ${c.resolved} resolved`;
  });
  return `Open findings: ${parts.join('; ')}`;
}

/**
 * Stacked Critical / Important / Minor open findings after each run: the total above each bar, the day under it
 * (with the run's local time when that day has several columns), then that run's +new and −resolved counts; a run with `addedParts` shows +introduced
 * and +other new (older code, filed by a script, not dated) instead of +new. Each bar carries its Tip.
 */
export function OpenBars({ columns, today }: { columns: TrendColumn[]; today: string }) {
  const totals = columns.map((c) => c.open.C + c.open.I + c.open.M);
  const max = Math.max(1, ...totals);
  const perDay = new Map<string, number>();
  for (const c of columns) perDay.set(c.runDay, (perDay.get(c.runDay) ?? 0) + 1);
  const split = columns.some((c) => c.addedParts !== null);
  return (
    <section className="pane tr-bars" aria-label="Open findings per run">
      <div className="tr-title">
        <h2 className="tr-pt">Open findings after each run</h2>
        <span className="sm muted">
          under each bar: <span className="tr-new">{split ? '+introduced' : '+new'}</span> {split && (
            <>
              <span className="tr-oth">+other new</span>{' '}
            </>
          )}
          <span className="tr-res">−resolved</span> in that run
        </span>
        <span className="tr-sp" />
        {SEGMENTS.map((s) => (
          <span className="xs muted tr-key" key={s.key}>
            <i style={{ background: s.color }} />
            {s.label}
          </span>
        ))}
      </div>
      {/* One scroller for the bars, their days and their flow, so the three rows stay aligned when the range is wider than the pane. */}
      <div className="tr-bscroll">
        <div className={`tr-bgrid${split ? ' split' : ''}`} style={{ minWidth: `${columns.length * (split ? COL_MIN_SPLIT : COL_MIN) + 16}px` }}>
          <div className="tr-chart" role="img" aria-label={summary(columns, today)}>
            {columns.map((c, i) => (
              // A run id is unique in the range; the index only guards a record the API listed twice.
              <div className={`tr-col${i >= columns.length / 2 ? ' tl' : ''}`} key={`${c.runId}|${i}`}>
                <Tip
                  float
                  text={`${dayTime(c.runDay, c.runId, c.imported, today)} · ${totals[i]} open: ${c.open.C} Critical, ${c.open.I} Important, ${c.open.M} Minor · +${newWords(c)}, −${c.resolved} resolved`}
                >
                  <div className="tr-bar" data-bar>
                    <span className="sm tr-total" data-total>
                      {totals[i]}
                    </span>
                    <div className="tr-stack">
                      {SEGMENTS.map((s) => (
                        <i key={s.key} data-seg={s.key} style={{ height: `${segmentPx(c.open[s.key], max)}px`, background: s.color }} />
                      ))}
                    </div>
                  </div>
                </Tip>
              </div>
            ))}
          </div>
          <div className="tr-lbl">
            {columns.map((c, i) => (
              <div key={`${c.runId}|${i}`} data-day>
                <b>{formatDay(c.runDay, today)}</b>
                {(perDay.get(c.runDay) ?? 0) > 1 ? (runTime(c.runId, c.imported) ?? '') : ''}
              </div>
            ))}
          </div>
          <div className="tr-flow xs">
            {columns.map((c, i) => (
              <div key={`${c.runId}|${i}`} data-flow>
                <span className="tr-new">+{c.addedParts ? c.addedParts.introduced : c.added}</span>{' '}
                {c.addedParts && (
                  <>
                    <span className="tr-oth">+{c.addedParts.older + c.addedParts.script + c.addedParts.undated}</span>{' '}
                  </>
                )}
                <span className="tr-res">−{c.resolved}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
