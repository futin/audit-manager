import { useState } from 'react';
import type { Meta, RowSummary, StateView as StateViewData } from '../../../../shared/types';
import { useRowLoad } from '../../hooks/useRowLoad';
import { ApiDownError, getState } from '../../lib/api';
import { todayLocal } from '../../lib/dates';
import { bareRowText } from '../../lib/rows';
import { routeHref } from '../../lib/route';
import { RepoHeader } from '../Run/RepoHeader';
import { DimensionCard } from './DimensionCard';
import { Measurements } from './Measurements';
import { RunModal } from './RunModal';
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

/** A repo's landing page (`State.dc.html`): every dimension's latest measurement, the overall they make, and the records that built it. */
export function StateView({ rows, meta, rowId, staleDays, today = todayLocal() }: StateViewProps) {
  const row = rows.find((r) => r.id === rowId);
  // Refetch when the row's run set changes (a new run, a removed one); never part of `key`, so the old state stays on screen until the new answer lands.
  const runSet = `${row?.latest?.runId}|${row?.runCount}`;
  // The Run modal: the card it was opened from, or null for the summary; undefined while closed.
  const [runFrom, setRunFrom] = useState<string | null | undefined>(undefined);
  const current = useRowLoad<StateViewData>(rowId, row?.state === 'ok', runSet, (signal) => getState(rowId, { signal }));

  if (!row) return <p className="rv-state">No such repo.</p>;
  const header = <RepoHeader row={row} active="state" />;

  // A row with no valid record or no folder has no state: the Run view's empty state for that row state, from the rows list or the answer.
  const bareState = row.state !== 'ok' ? row.state : current && 'loaded' in current && current.loaded.state === null ? current.loaded.rowState : null;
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
  const state = current && 'loaded' in current ? current.loaded.state : null;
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
      <StateSummary state={state} dims={meta.dimensions} staleDays={staleDays} today={today} onRun={() => setRunFrom(null)} />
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
              onRun={() => setRunFrom(dim)}
            />
          ))}
        </div>
      </section>
      <Measurements measurements={state.measurements} basisSize={state.basis.size} rowId={rowId} today={today} />
      {runFrom !== undefined && (
        <RunModal rowId={rowId} repoName={row.name} state={state} dims={meta.dimensions} bands={meta.bands} from={{ dim: runFrom }} onClose={() => setRunFrom(undefined)} today={today} />
      )}
    </section>
  );
}
