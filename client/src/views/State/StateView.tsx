import { useEffect, useState } from 'react';
import type { Meta, RowSummary, StateView as StateViewData } from '../../../../shared/types';
import { ApiDownError, getState, isAbort } from '../../lib/api';
import { todayLocal } from '../../lib/dates';
import { bareRowText } from '../../lib/rows';
import { routeHref } from '../../lib/route';
import { RepoHeader } from '../Run/RepoHeader';
import { DimensionCard } from './DimensionCard';
import { Measurements } from './Measurements';
import { StateSummary } from './StateSummary';
import '../Run/Run.css';
import './State.css';

export type StateViewProps = {
  rows: RowSummary[];
  meta: Meta;
  rowId: string;
  /** The Stale after board setting: a dimension measured more days ago than this is stale. */
  staleDays: number;
  /** The browser's local day; a prop so a test can pin it. */
  today?: string;
};

export type StateData = NonNullable<StateViewData['state']>;

type Loaded = { key: string; view: StateViewData } | { key: string; error: Error } | null;

/** A repo's landing page (`State.dc.html`): every dimension's latest measurement, the overall they make, and the records that built it. */
export function StateView({ rows, meta, rowId, staleDays, today = todayLocal() }: StateViewProps) {
  const row = rows.find((r) => r.id === rowId);
  // Refetch when the row's run set changes (a new run, a removed one); never part of `key`, so the old state stays on screen until the new answer lands.
  const runSet = `${row?.latest?.runId}|${row?.runCount}`;
  const [loaded, setLoaded] = useState<Loaded>(null);

  useEffect(() => {
    if (!row || row.state !== 'ok') return;
    let live = true;
    const ctl = new AbortController();
    getState(rowId, { signal: ctl.signal }).then(
      (view) => live && setLoaded({ key: rowId, view }),
      (error: unknown) => live && !isAbort(error) && setLoaded({ key: rowId, error: error instanceof Error ? error : new Error(String(error)) })
    );
    return () => {
      live = false;
      ctl.abort();
    };
    // `row` is read for its state and run set only, so a refreshed rows list refetches when the run set changes, not on every new row object.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rowId, row?.state, runSet]);

  if (!row) return <p className="rv-state">No such repo.</p>;
  const header = <RepoHeader row={row} active="state" />;
  const current = row.state === 'ok' && loaded && loaded.key === rowId ? loaded : null;

  // A row with no valid record or no folder has no state: the Run view's empty state for that row state, from the rows list or the answer.
  const bareState = row.state !== 'ok' ? row.state : current && 'view' in current && current.view.state === null ? current.view.rowState : null;
  if (bareState && bareState !== 'ok') {
    return (
      <section className="rv" data-view="state">
        {header}
        <p className="rv-state muted">{bareRowText({ ...row, state: bareState })}</p>
      </section>
    );
  }
  if (current && 'error' in current) {
    return (
      <section className="rv" data-view="state">
        {header}
        <p className="rv-state" role="alert">
          {current.error instanceof ApiDownError ? 'The board API is not reachable.' : current.error.message}
        </p>
      </section>
    );
  }
  const state = current && 'view' in current ? current.view.state : null;
  if (!state) {
    return (
      <section className="rv" data-view="state">
        {header}
      </section>
    );
  }

  // The Open chips lead to the newest record: its findings are the ones the chips count.
  const newestRunId = state.measurements[0]?.runId;
  return (
    <section className="rv" data-view="state">
      {header}
      <StateSummary state={state} dims={meta.dimensions} staleDays={staleDays} today={today} />
      <section aria-label="Dimensions">
        <div className="sv-sect-head">
          <h2 className="rv-sect-title">Dimensions</h2>
          <span className="sm muted">the latest measurement of each</span>
          <span className="rv-sp" />
          <div className="sv-legend">
            <span>
              <span className="pill sv-k">audit</span>auditors read the code
            </span>
            <span>
              <span className="sv-ring" aria-hidden="true" />
              measured over {staleDays} days ago
            </span>
          </div>
        </div>
        <div className="sv-cards">
          {meta.dimensions.map((dim) => (
            <DimensionCard
              key={dim}
              dim={dim}
              entry={state.dims[dim] ?? null}
              heldBy={state.overall.heldBy}
              overall={state.overall.score}
              openHref={newestRunId === undefined ? undefined : routeHref({ view: 'run', rowId, runId: newestRunId })}
              staleDays={staleDays}
              today={today}
            />
          ))}
        </div>
      </section>
      <Measurements measurements={state.measurements} basisSize={state.basis.size} rowId={rowId} today={today} />
    </section>
  );
}
