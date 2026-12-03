import { useEffect, useState } from 'react';
import { ERROR_CODES } from '../../../../shared/errors';
import type { Meta, RowSummary, RunDetail, RunListItem } from '../../../../shared/types';
import { ApiDownError, ApiError, getJson, isAbort } from '../../lib/api';
import { todayLocal } from '../../lib/dates';
import { bareRowText } from '../../lib/rows';
import { routeHref } from '../../lib/route';
import { Findings } from './Findings';
import { RepoHeader } from './RepoHeader';
import { ReportCard } from './ReportCard';
import { RunHeader } from './RunHeader';
import { RunTiles } from './RunTiles';
import { inlineMd } from '../../lib/inlineMd';
import './Run.css';

export type RunViewProps = {
  rows: RowSummary[];
  meta: Meta;
  rowId: string;
  runId?: string;
  findingId?: string;
  /** The browser's local day; a prop so a test can pin it. */
  today?: string;
};

type Loaded = { detail: RunDetail; runs: RunListItem[] };
type State = { key: string; loaded: Loaded } | { key: string; error: Error } | null;

/** One entry per run id, the first: the record the server opens for that id (`rows.service.ts` `find`). ‹ ›, the picker and its presets read this list. */
function firstPerId(runs: RunListItem[]): RunListItem[] {
  const seen = new Set<string>();
  return runs.filter((r) => {
    if (seen.has(r.runId)) return false;
    seen.add(r.runId);
    return true;
  });
}

/** One audited repo's page: header with ‹ › and the run picker, summary tiles, report cards, findings, and what the run did not cover (a collapsed section). */
export function RunView({ rows, meta, rowId, runId, findingId, today = todayLocal() }: RunViewProps) {
  const row = rows.find((r) => r.id === rowId);
  const wanted = runId ?? row?.latest?.runId;
  const key = `${rowId}|${wanted}`;
  // Changes when the row's run set does: a new run moves the latest id, a removed older run the count. A refetch trigger only, never part of `key`, so the
  // old run and picker stay on screen until the new answer arrives.
  const runSet = `${row?.latest?.runId}|${row?.runCount}`;
  const [state, setState] = useState<State>(null);

  useEffect(() => {
    if (!row || row.state !== 'ok' || wanted === undefined) return;
    let live = true;
    // Aborted in the cleanup, so a superseded fetch stops; its AbortError, like any late answer, never reaches setState.
    const ctl = new AbortController();
    const { signal } = ctl;
    const base = `/api/rows/${encodeURIComponent(rowId)}/runs`;
    Promise.all([getJson<RunDetail>(`${base}/${encodeURIComponent(wanted)}`, { signal }), getJson<RunListItem[]>(base, { signal })]).then(
      ([detail, runs]) => live && setState({ key, loaded: { detail, runs: firstPerId(runs) } }),
      (error: unknown) => live && !isAbort(error) && setState({ key, error: error instanceof Error ? error : new Error(String(error)) })
    );
    return () => {
      live = false;
      ctl.abort();
    };
    // `row` is read for its state and its run set only; a refreshed rows list refetches when the run set changes, not on every new row object.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, row?.state, runSet]);

  if (!row) return <p className="rv-state">No such repo.</p>;
  if (row.state !== 'ok') {
    return (
      <section className="rv" data-view="run">
        <RepoHeader row={row} active="run" />
        <p className="rv-state muted">{bareRowText(row)}</p>
      </section>
    );
  }

  const current = state && state.key === key ? state : null;
  const header = (picker?: React.ReactNode, id?: string) => <RepoHeader row={row} runId={id} active="run" picker={picker} />;

  if (current && 'error' in current) {
    const e = current.error;
    const text = e instanceof ApiDownError ? 'The board API is not reachable.' : e.message;
    return (
      <section className="rv" data-view="run">
        {header()}
        <p className="rv-state" role="alert">
          {text}
          {e instanceof ApiError && e.status === 404 && e.code === ERROR_CODES.noSuchRun && (
            <>
              {' '}
              <a href={routeHref({ view: 'run', rowId })}>Latest run</a>
            </>
          )}
        </p>
      </section>
    );
  }
  if (!current) {
    return (
      <section className="rv" data-view="run">
        {header()}
      </section>
    );
  }

  const { detail, runs } = current.loaded;
  const run = detail.run;
  return (
    <section className="rv" data-view="run">
      {header(<RunHeader detail={detail} runs={runs} rowId={rowId} today={today} dimCount={meta.dimensions.length} />, run.runId)}
      <RunTiles detail={detail} meta={meta} rowId={rowId} today={today} />
      <ReportCard run={run} repoState={row.repoState} meta={meta} rowId={rowId} today={today} onFound={() => undefined} />
      <Findings key={run.runId} run={run} rowId={rowId} findingId={findingId} today={today} />
      {run.notCovered && run.notCovered.length > 0 && (
        <details className="pane rv-nc">
          <summary>Not covered ({run.notCovered.length})</summary>
          <ul className="sm rv-notcovered">
            {run.notCovered.map((b, i) => (
              <li key={i}>{inlineMd(b)}</li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
