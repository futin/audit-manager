import type { Meta, Run } from '../../../../shared/types';
import { gradeClass } from '../../lib/grades';


export function Grade({ grade, big, title }: { grade: string | null | undefined; big?: boolean; title?: string }) {
  return (
    <span className={`gr${big ? ' big' : ''} ${gradeClass(grade)}`} title={title}>
      {grade ?? '–'}
    </span>
  );
}

/** A count a record may lack or carry malformed (validateRun does not require C/I/M on a card): only an integer ≥ 0 prints, anything else is `–`. */
const count = (n: unknown): string => (Number.isInteger(n) && (n as number) >= 0 ? String(n) : '–');

const MODE_LABEL = { delta: 'incremental', full: 'full' } as const;

function RunCard({ run, dim }: { run: Run; dim: string }) {
  const result = run.dimensions[dim];
  const mode = run.mode?.[dim];
  const b = result?.buckets;
  const share = b?.readShare ?? null;
  const pct = share === null ? null : Math.round(share * 100);
  const cim = `${count(result?.C)} · ${count(result?.I)} · ${count(result?.M)}`;
  return (
    <div className="rv-card">
      <div className="rv-card-top">
        <Grade grade={result?.grade} />
        {typeof result?.score === 'number' && <b className="rv-card-score">{result.score}</b>}
        <h3 className="rv-card-name">{dim}</h3>
        <span className="rv-sp" />
        {mode && <span className="pill">{MODE_LABEL[mode.mode]}</span>}
      </div>
      {result?.summary && <div className="sm rv-card-sum">{result.summary}</div>}
      <div className="rv-card-cov xs muted">
        <span className="mono rv-cim">{cim}</span>
        <span>C · I · M</span>
        <span className="rv-sp" />
        <span>{pct === null || !b ? 'no coverage ledger' : `read ${pct}% of ${b.inScope}`}</span>
      </div>
      {pct !== null && (
        <div className="rv-bar" role="img" aria-label={`coverage ${pct} percent`}>
          <i style={{ width: `${pct}%` }} />
        </div>
      )}
      {b && (
        <div className="xs muted">
          {mode?.mode === 'full' ? (mode.reason ? `full run — ${mode.reason}` : 'full run') : `${b.changed} changed · ${b.dependents} importers · ${b.sample} re-checked`}
        </div>
      )}
    </div>
  );
}

/** One card per `dims.run` dimension in the skill's order, a muted card per skipped one, then the dimensions in neither list. */
export function ReportCards({ run, meta }: { run: Run; meta: Meta }) {
  const ran = meta.dimensions.filter((d) => run.dims.run.includes(d));
  const skipped = run.dims.skipped;
  const absent = meta.dimensions.filter((d) => !run.dims.run.includes(d) && !skipped.some((s) => s.dim === d));
  return (
    <section aria-label="Report card">
      <div className="rv-sect-head">
        <h2 className="rv-sect-title">Report card</h2>
        <span className="sm muted">
          incremental = only files changed since the last audit, files that import them, and a ~15% re-check of the rest · full = every file in scope
        </span>
      </div>
      <div className="rv-cards">
        {ran.map((d) => (
          <RunCard key={d} run={run} dim={d} />
        ))}
        {skipped.map((s) => (
          <div className="rv-card muted-card" key={s.dim}>
            <div className="rv-card-top">
              <Grade grade={null} />
              <h3 className="rv-card-name">{s.dim}</h3>
              <span className="rv-sp" />
              <span className="pill">skipped</span>
            </div>
            <div className="sm rv-card-sum">{s.reason}</div>
          </div>
        ))}
      </div>
      {absent.length > 0 && <div className="sm muted rv-absent">Not in this run: {absent.join(', ')}</div>}
    </section>
  );
}
