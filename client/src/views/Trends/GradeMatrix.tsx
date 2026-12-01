import type { TrendColumn } from '../../../../shared/types';
import { formatDay } from '../../lib/dates';

const GRADE_CLASS: Record<string, string> = { A: 'gG', B: 'gG', C: 'gC', D: 'gD', F: 'gF' };

/** Overall then each dimension, one column per run, oldest left; a carried grade is outlined, no grade is a dash. */
export function GradeMatrix({ columns, dimensions, today }: { columns: TrendColumn[]; dimensions: string[]; today: string }) {
  const rows: { name: string; cells: { grade: string | null; carried: boolean }[] }[] = [
    { name: 'overall', cells: columns.map((c) => ({ grade: c.overall, score: c.overallScore, carried: false })) },
    ...dimensions.map((d) => ({ name: d, cells: columns.map((c) => c.grades[d] ?? { grade: null, score: null, carried: false }) }))
  ];
  return (
    <section className="pane" aria-label="Grades across runs">
      <div className="tr-title">
        <h2 className="tr-pt">Grades across runs</h2>
        <span className="sm muted">outlined = dimension not run that time, last grade carried</span>
      </div>
      <div className="tr-scroll">
        <div className="tr-mx" role="table" aria-label="Grade per dimension per run" style={{ gridTemplateColumns: `130px repeat(${columns.length}, 104px)` }}>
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
              {r.cells.map((c, j) => (
                <div role="cell" key={columns[j].runId}>
                  {c.carried ? (
                    <span className="gr tr-carried carried" title="carried from an earlier run">
                      {c.grade ?? '–'}
                    </span>
                  ) : (
                    <span className={`gr ${(c.grade && GRADE_CLASS[c.grade]) || 'gN'}`}>{c.grade ?? '–'}</span>
                  )}
                </div>
              ))}
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
