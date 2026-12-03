import type { TrendColumn } from '../../../../shared/types';
import { bandScale, gradeClass, type Band } from '../../lib/grades';
import { formatDay } from '../../lib/dates';

type Cell = { grade: string | null; score: number | null; carried: boolean; notApplicable?: { reason: string } };

/**
 * The state's overall then each dimension, one column per run, oldest left; a carried grade is outlined with its score muted, no grade is a dash, and a
 * dimension the state holds as not applicable is an empty cell titled with the reason.
 */
export function GradeMatrix({ columns, dimensions, bands, today }: { columns: TrendColumn[]; dimensions: string[]; bands: Band[]; today: string }) {
  const rows: { name: string; cells: Cell[] }[] = [
    { name: 'overall', cells: columns.map((c) => ({ grade: c.overall, score: c.overallScore, carried: false })) },
    ...dimensions.map((d) => ({ name: d, cells: columns.map((c) => c.grades[d] ?? { grade: null, score: null, carried: false }) }))
  ];
  const regraded = columns.filter((c) => c.regraded).length;
  return (
    <section className="pane" aria-label="Grades across runs">
      <div className="tr-title">
        <h2 className="tr-pt">Grades across runs</h2>
        <span className="sm muted">
          {`health score 0–100 · ${bandScale(bands)} · outlined = not measured by that run, the state kept its last score · overall = the state's overall after that run`}
        </span>
      </div>
      <div className="tr-scroll">
        <div className="tr-mx" role="table" aria-label="Grade per dimension per run" style={{ gridTemplateColumns: `130px repeat(${columns.length}, 116px)` }}>
          <div role="row" className="tr-mrow">
            <div role="columnheader" className="tr-h">
              Dimension
            </div>
            {columns.map((c) => (
              <div role="columnheader" className="tr-h" key={c.runId}>
                {formatDay(c.runDay, today)} · {c.tier ?? '–'}
              </div>
            ))}
          </div>
          {rows.map((r, i) => (
            <div role="row" className="tr-mrow" key={r.name}>
              <div role="rowheader" style={{ fontWeight: i === 0 ? 700 : 500 }}>
                {r.name}
              </div>
              {r.cells.map((c, j) =>
                c.notApplicable ? (
                  <div role="cell" key={columns[j].runId} title={c.notApplicable.reason} />
                ) : (
                  <div role="cell" key={columns[j].runId}>
                    {c.carried ? (
                      <span className="gr tr-carried carried" title="carried from an earlier run">
                        {c.grade ?? '–'}
                      </span>
                    ) : (
                      <span className={`gr ${gradeClass(c.grade)}`}>{c.grade ?? '–'}</span>
                    )}
                    {c.score !== null && <span className={`tr-sc${c.carried ? ' carried' : ''}`}>{c.score}</span>}
                  </div>
                )
              )}
            </div>
          ))}
        </div>
      </div>
      {regraded > 0 && (
        <div className="xs muted tr-regraded">
          {regraded} of {columns.length} runs regraded with the current rule ·{' '}
          {regraded === 1 ? 'its markdown report still prints' : 'their markdown reports still print'} the older letter
        </div>
      )}
    </section>
  );
}
