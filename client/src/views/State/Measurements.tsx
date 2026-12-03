import type { Measurement } from '../../../../shared/types';
import { formatDay } from '../../lib/dates';
import { routeHref } from '../../lib/route';
import { gradeClass } from '../../lib/grades';

/** `17.3M input`: input tokens in millions, one decimal; `–` for a record with no cost (imported). */
export function costText(tokens: number | null): string {
  return tokens === null ? '–' : `${(tokens / 1_000_000).toFixed(1)}M input`;
}

/** The change from the state before: `↑ 78 → 86`, `↓ 86 → 78`, `= 86`; `first state` for the repo's first record. */
function change(m: Measurement, first: boolean): { text: string; cls: string } | null {
  const score = m.overall.score;
  if (m.delta === null || score === null) return first ? { text: 'first state', cls: 'eq' } : null;
  if (m.delta === 0) return { text: `= ${score}`, cls: 'eq' };
  return { text: `${m.delta > 0 ? '↑' : '↓'} ${score - m.delta} → ${score}`, cls: m.delta > 0 ? 'up' : 'down' };
}

/** The newest records (newest first, as the API serves them), each linking to its Run page, and "All runs ›" to Trends. */
export function Measurements({ measurements, basisSize, rowId, today }: { measurements: Measurement[]; basisSize: number; rowId: string; today: string }) {
  const n = measurements.length;
  return (
    <section className="pane" aria-label="Measurements">
      <div className="sv-sect-head sv-tight">
        <h2 className="rv-sect-title">Measurements</h2>
        <span className="sm muted">
          the newest {n} run{n === 1 ? '' : 's'} · a run updates only the dimensions it measured
        </span>
        <span className="rv-sp" />
        <a className="sm sv-all" href={routeHref({ view: 'trends', rowId })}>
          All runs ›
        </a>
      </div>
      <div className="scroll">
        <div className="sv-tl" role="table" aria-label="Runs that built the state">
          <div className="sv-tr" role="row">
            {['When', 'Run', 'Measured', 'Cost', 'Overall after'].map((h) => (
              <div className="h" role="columnheader" key={h}>
                {h}
              </div>
            ))}
          </div>
          {measurements.map((m, i) => {
            // The list is newest first; its last row is the repo's first record when it reaches back as far as the state's basis.
            const delta = change(m, i === n - 1 && n >= basisSize);
            return (
              <div className="sv-tr" role="row" key={m.runId}>
                <div role="cell">
                  <a className="sv-when" href={routeHref({ view: 'run', rowId, runId: m.runId })}>
                    {formatDay(m.runDay, today)}
                  </a>
                </div>
                <div role="cell">
                  <span className="pill">{m.modeLabel}</span>
                  <span className="xs muted">
                    {m.dimCount} dimension{m.dimCount === 1 ? '' : 's'}
                  </span>
                </div>
                <div role="cell">
                  {m.dims === null ? (
                    <span className="pill">every dimension</span>
                  ) : m.dims.length === 0 ? (
                    <span className="muted">none scored</span>
                  ) : (
                    m.dims.map((d) => (
                      <span className="pill" key={d}>
                        {d}
                      </span>
                    ))
                  )}
                </div>
                <div role="cell" className="sm muted">
                  {costText(m.inputTokens)}
                </div>
                <div role="cell" className="sm">
                  <span className={`gr sm ${gradeClass(m.overall.score === null ? null : m.overall.grade)}`}>{m.overall.score === null ? '–' : (m.overall.grade ?? '–')}</span>
                  <b>{m.overall.score ?? '–'}</b>
                  {delta && <span className={delta.cls}>{delta.text}</span>}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}
