import type { RunDetail } from '../../../../shared/types';
import { modeNote, tierMode } from '../../../../shared/derive';
import { formatDay } from '../../lib/dates';
import { routeHref } from '../../lib/route';
import { Grade } from './ReportCards';

const num = (n: number) => n.toLocaleString('en-US');

function locText(run: RunDetail['run']): string {
  const loc = run.census?.loc;
  if (!loc) return '–';
  return loc.source === null || loc.source === undefined ? `${num(loc.total)} total` : `${num(loc.source)} source · ${num(loc.total)} total`;
}

/** "held by <dim> (<score>)", the held-by dimension's own score; null when the run is not capped. */
function heldByText(run: RunDetail['run']): string | null {
  const dim = run.overall?.heldBy;
  if (!dim) return null;
  const score = run.dimensions[dim]?.score;
  return score === null || score === undefined ? `held by ${dim}` : `held by ${dim} (${score})`;
}

/**
 * The summary strip: overall grade (with the state after the run when the run did not measure the whole state), mode, LOC, dimensions, agents, prior
 * run and, when the run's `.md` exists, the Markdown report link.
 */
export function Facts({ detail, rowId, today }: { detail: RunDetail; rowId: string; today: string }) {
  const { run, prior } = detail;
  const note = modeNote(detail.mode);
  const held = heldByText(run);
  const printed = detail.regraded?.printed ?? null;
  const overallLine = printed !== null ? `regraded — report printed ${printed}` : held;
  const score = run.overall?.score;
  const after = detail.stateAfter;
  return (
    <section className="pane" aria-label="Run summary">
      <div className="rv-facts">
        <div className="rv-facts-main">
          <div className="rv-fact-grade" data-fact="overall">
            <Grade grade={run.overall?.grade} big title={printed !== null && held ? held : undefined} />
            <div className="rv-fact">
              <b>{run.overall?.grade && typeof score === 'number' ? `Overall ${run.overall.grade} ${score}` : 'Overall –'}</b>
              {overallLine && <span>{overallLine}</span>}
              {/* Drawn only when this run left part of its state to earlier runs (spec "Run view"). */}
              {after && (
                <span>
                  <a href={routeHref({ view: 'state', rowId })}>
                    {`state after this run: ${after.score === null ? '–' : `${after.grade ?? ''} ${after.score}`.trim()}`}
                  </a>
                </span>
              )}
            </div>
          </div>
          <div className="rv-fact" data-fact="mode">
            <b>{tierMode(detail.mode)}</b>
            {note && <span>{note}</span>}
          </div>
          <div className="rv-fact" data-fact="loc">
            <b>{locText(run)}</b>
            <span>LOC</span>
          </div>
          <div className="rv-fact" data-fact="dimensions">
            <b>
              {run.dims.run.length} run · {run.dims.skipped.length} skipped
            </b>
            <span>dimensions</span>
          </div>
          <div className="rv-fact" data-fact="agents">
            <b>{run.cost ? `${run.cost.agents} agents` : '–'}</b>
            <span>{run.cost ? 'auditors + skeptics' : 'agents'}</span>
          </div>
          <div className="rv-fact" data-fact="prior">
            {prior ? (
              <>
                <b>
                  <a href={routeHref({ view: 'run', rowId, runId: prior.runId })}>{formatDay(prior.runDay, today)}</a>
                </b>
                <span>prior run</span>
              </>
            ) : (
              <b>first record</b>
            )}
          </div>
        </div>
        {detail.hasReport && (
          <a className="chip" href={`/api/rows/${encodeURIComponent(rowId)}/runs/${encodeURIComponent(run.runId)}/report`} target="_blank" rel="noopener">
            Markdown report
          </a>
        )}
      </div>
    </section>
  );
}
