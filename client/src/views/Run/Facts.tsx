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

/** The summary strip: overall grade, mode, LOC, dimensions, agents, prior run and the Markdown report link. */
export function Facts({ detail, rowId, today }: { detail: RunDetail; rowId: string; today: string }) {
  const { run, prior } = detail;
  const note = modeNote(detail.mode);
  return (
    <section className="pane" aria-label="Run summary">
      <div className="rv-facts">
        <div className="rv-facts-main">
          <div className="rv-fact-grade" data-fact="overall">
            <Grade grade={run.overall?.grade} big />
            <div className="rv-fact">
              <b>Overall {run.overall?.grade ?? '–'}</b>
              {run.overall?.bump && <span>one-letter bump applied</span>}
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
        <a className="chip" href={`/api/rows/${encodeURIComponent(rowId)}/runs/${encodeURIComponent(run.runId)}/report`} target="_blank" rel="noopener">
          Markdown report
        </a>
      </div>
    </section>
  );
}
