import type { Meta, Run, StateSummary } from '../../../../shared/types';
import { isNotRequested } from '../../../../shared/derive';
import { isProvisional, shownPct } from '../../../../shared/provisional';
import { GradeChip } from '../../components/GradeChip';
import { Ledger } from '../../components/Ledger';
import { ScoreBar } from '../../components/ScoreBar';
import { SeverityCounts } from '../../components/Severity';
import { formatDay } from '../../lib/dates';
import { routeHref } from '../../lib/route';

type Props = {
  run: Run;
  /** The row's state now (`RowSummary.repoState`): a dimension this run did not touch shows its entry. */
  repoState: StateSummary | null;
  meta: Meta;
  rowId: string;
  today: string;
  /** The firm read threshold in whole percent (Settings): the Ledger tick, and the share under it that reads provisional. */
  firmReadPct: number;
  /** Found was clicked: the findings list filters to this dimension and scrolls into view. */
  onFound(dim: string): void;
};

const HEADS: [string, string?, boolean?][] = [
  ['Dimension'],
  ['Score'],
  ['Mode'],
  ['Changed', 'Files read in this run because they changed, were never read, or were read under an older rubric', true],
  ['Importers', 'Files read in this run because they import a changed file', true],
  ['Re-check', 'Unchanged files read again in this run (~15%)', true],
  ['Ledger · files read so far', "Coverage ledger: how many of the dimension's files the auditors have read so far, over all runs, at their current version"],
  ['Found']
];

type Kind = 'ran' | 'out' | 'skipped';

function Mode({ kind, run, dim }: { kind: Kind; run: Run; dim: string }) {
  if (kind === 'out') return <span className="pill">not in run</span>;
  if (kind === 'skipped') return <span className="pill">skipped</span>;
  // The skill writes `mode full` (reason "quick tier") for every quick dimension, so the tier decides first.
  if (run.tier === 'quick') return <span className="pill">quick</span>;
  const mode = run.mode?.[dim]?.mode;
  if (mode === 'delta') return <span className="pill">incremental</span>;
  if (mode === 'full') return <span className="pill k">full</span>;
  return <span className="muted">–</span>;
}

/** Changed / Importers / Re-check, first match wins (spec O1): no buckets or a quick tier → –; full → all or dispatched of scope, –, –; else the counts. */
function bucketCells(run: Run, dim: string): { text: string; zero: boolean }[] {
  const b = run.dimensions[dim]?.buckets;
  const dash = { text: '–', zero: true };
  if (!b || run.tier === 'quick') return [dash, dash, dash];
  if (run.mode?.[dim]?.mode === 'full') {
    const text = b.deferred ? `${b.dispatched} of ${b.inScope}` : 'all';
    return [{ text, zero: false }, dash, dash];
  }
  const changed = b.changed + (b.unread ?? 0) + (b.stale ?? 0);
  return [changed, b.dependents, b.sample].map((n) => ({ text: String(n), zero: n === 0 }));
}

/** The Run view's report card: one row per dimension in the skill's order. Cells are grid children; rows are `display: contents`. */
/** The Found button's title: what it does, or — when the Minors weigh other than their count in the score — both numbers. */
function foundTitle(res: Run['dimensions'][string] | undefined): string {
  if (res?.minorsWeighed === undefined) return "Show this dimension's findings below";
  const n = res.M ?? 0;
  return `${n} Minor ${n === 1 ? 'finding' : 'findings'}, weighed as ${res.minorsWeighed}`;
}

export function ReportCard({ firmReadPct, run, repoState, meta, rowId, today, onFound }: Props) {
  const inRun = new Set(run.dims.run);
  const skipReason = new Map(run.dims.skipped.map((s) => [s.dim, s.reason]));
  const kindOf = (d: string): Kind => (inRun.has(d) ? 'ran' : skipReason.has(d) && !isNotRequested(skipReason.get(d) as string) ? 'skipped' : 'out');
  const found = new Set(run.findings.flatMap((f) => f.dimensions));

  return (
    <section className="pane" aria-label="Report card">
      <div className="rv-card-head">
        <h2 className="rv-sect-title">Report card</h2>
        <span className="sm muted">what this run measured</span>
        <span className="rv-sp" />
        <div className="rv-legend xs muted">
          <span>
            <span className="pill">incremental</span>changed files, their importers, a ~15% re-check
          </span>
          <span>
            <span className="pill k">full</span>ignores prior coverage within budget
          </span>
        </div>
      </div>
      <div className="rv-scroll">
        <div className="rl" role="table" aria-label="Dimensions of this run">
          <div role="row" className="rl-r">
            {HEADS.map(([label, title, n]) => (
              <div key={label} role="columnheader" className={n ? 'h n' : 'h'} title={title}>
                {label}
              </div>
            ))}
          </div>
          {meta.dimensions.map((d) => {
            const kind = kindOf(d);
            const res = run.dimensions[d];
            const entry = repoState?.dims[d];
            const measured = entry && entry.status === 'measured' ? entry : null;
            const b = res?.buckets;
            const share = b?.readShare ?? null;
            const read = share === null || !b ? null : Math.round(share * b.inScope);
            const pct = share === null ? null : shownPct(share);
            const [ch, im, re] = kind === 'ran' ? bucketCells(run, d) : [0, 0, 0].map(() => ({ text: '–', zero: true }));
            return (
              <div key={d} role="row" className={kind === 'ran' ? 'rl-r' : 'rl-r dim'}>
                <div role="cell">
                  <div className="rl-w">
                    <b>{d}</b>
                    <span className="xs muted rl-line">
                      {kind === 'ran' && res?.summary}
                      {kind === 'skipped' && skipReason.get(d)}
                      {kind === 'out' && measured && (
                        <>
                          <a href={routeHref({ view: 'state', rowId })}>on State</a> · measured {formatDay(measured.runDay, today)}
                        </>
                      )}
                    </span>
                  </div>
                </div>
                <div role="cell">
                  {kind === 'ran' && (
                    <>
                      <GradeChip grade={res?.grade} />
                      {typeof res?.score === 'number' && (
                        <>
                          <span className="rl-s">{res.score}</span>
                          <ScoreBar score={res.score} grade={res.grade} className="rl-bar" />
                        </>
                      )}
                    </>
                  )}
                  {kind === 'out' && measured && (
                    <>
                      <GradeChip grade={measured.grade} />
                      <span className="rl-s">{measured.score}</span>
                      {/* An empty track: the score is State's, not this run's (Run.dc.html's bN bar). */}
                      <ScoreBar score={null} grade={null} className="rl-bar" />
                    </>
                  )}
                  {kind === 'skipped' && <span className="muted">–</span>}
                </div>
                <div role="cell">
                  <Mode kind={kind} run={run} dim={d} />
                </div>
                {[ch, im, re].map((c, i) => (
                  <div role="cell" key={i} className="n">
                    <span className={c.zero ? 'z' : undefined}>{c.text}</span>
                  </div>
                ))}
                <div role="cell">
                  {kind === 'ran' && (
                    <Ledger
                      firmPct={firmReadPct}
                      share={share}
                      read={read ?? undefined}
                      inScope={b?.inScope}
                      tip={
                        read === null || pct === null
                          ? undefined
                          : `The auditors have read ${read} of the ${b?.inScope} files in this dimension's scope so far (${pct}%), counting every run${
                              isProvisional(share, firmReadPct) ? `. Under ${firmReadPct}% (Settings), the score counts findings in read files only: provisional` : ''
                            }`
                      }
                    />
                  )}
                </div>
                <div role="cell">
                  {kind === 'ran' &&
                    (found.has(d) ? (
                      <button type="button" className="found" title={foundTitle(res)} onClick={() => onFound(d)}>
                        <SeverityCounts counts={res ?? {}} />
                        <span className="rv-sp" />
                        <span className="muted go">›</span>
                      </button>
                    ) : (
                      <SeverityCounts counts={res ?? {}} />
                    ))}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}
