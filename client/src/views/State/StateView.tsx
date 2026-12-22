import { useEffect, useState } from 'react';
import type { Box, Meta, RowSummary, StateView as StateViewData } from '../../../../shared/types';
import { useLiveRun } from '../../hooks/useLiveRun';
import { useRowLoad } from '../../hooks/useRowLoad';
import { ApiDownError, dismissLive, getState } from '../../lib/api';
import { todayLocal } from '../../lib/dates';
import { bareRowText } from '../../lib/rows';
import { routeHref } from '../../lib/route';
import { RepoHeader } from '../../components/RepoHeader';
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
  /** The Score is firm at board setting (percent); a dimension read less than this shows its score provisional. */
  firmReadPct: number;
  /** The browser's local day; a prop so a test can pin it. */
  today?: string;
};

export type StateData = NonNullable<StateViewData['state']>;

/** A repo's landing page (`State.dc.html`): every dimension's latest measurement, the overall they make, and the records that built it. */
export function StateView({ rows, meta, rowId, staleDays, firmReadPct, today = todayLocal() }: StateViewProps) {
  const row = rows.find((r) => r.id === rowId);
  // Refetch when the row's run set changes (a new run, a removed one); never part of `key`, so the old state stays on screen until the new answer lands.
  const runSet = `${row?.latest?.runId}|${row?.runCount}`;
  // The Run modal: the card it was opened from, or null for the summary; undefined while closed.
  const [runFrom, setRunFrom] = useState<string | null | undefined>(undefined);
  const current = useRowLoad<StateViewData>(rowId, row?.state === 'ok', runSet, (signal) => getState(rowId, { signal }));
  // The run view: boxes of what is running or just ended, refetched every 5 s while one is live and the tab is not hidden (board-run spec §6).
  const { view: runView, drop, reload } = useLiveRun(rowId, row?.state === 'ok', runSet);
  // Elapsed times read this clock; it moves with every poll and a minute tick, so a quiet box does not freeze.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
  }, [runView]);
  const dismiss = (box: Box) => {
    // A refused or failed dismissal leaves the box where it was; the next read restores whatever the board holds.
    dismissLive(rowId, box.loopId ? { loopId: box.loopId } : { launchId: box.launchId }).then(
      () => drop(box.launchId),
      () => undefined
    );
  };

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
  // Measured cards first, the empty ones (never requested, not applicable) after them; each group keeps the registry's order.
  const measured = (dim: string) => state.dims[dim]?.status === 'measured';
  const cardOrder = [...meta.dimensions.filter(measured), ...meta.dimensions.filter((d) => !measured(d))];
  return (
    <section className="rv" data-view="state">
      {header}
      <StateSummary
        state={state}
        dims={meta.dimensions}
        staleDays={staleDays}
        firmReadPct={firmReadPct}
        today={today}
        onRun={() => setRunFrom(null)}
        busy={runView?.busy.repo ?? null}
        box={runView?.repo ?? null}
        bands={meta.bands}
        now={now}
        onDismiss={dismiss}
      />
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
            <span>
              <span className="rsb rsb-mini" aria-hidden="true">
                <span className="rsb-track">
                  <i className="rsb-fill bG" style={{ width: '40%' }} />
                  <i className="rsb-unread" style={{ width: '60%' }} />
                </span>
                <span className="rsb-tick" style={{ left: `${firmReadPct}%` }} />
              </span>
              files read · tick: score firm at {firmReadPct}%
            </span>
          </div>
        </div>
        <div className="sv-cards">
          {cardOrder.map((dim) => (
            <DimensionCard
              key={dim}
              dim={dim}
              entry={state.dims[dim] ?? null}
              heldBy={state.overall.heldBy}
              overall={state.overall.score}
              openHref={newestRunId === undefined ? undefined : routeHref({ view: 'run', rowId, runId: newestRunId })}
              staleDays={staleDays}
              firmReadPct={firmReadPct}
              today={today}
              onRun={() => setRunFrom(dim)}
              busy={runView?.busy.dims[dim] ?? null}
              box={runView?.dims[dim] ?? null}
              bands={meta.bands}
              now={now}
              onDismiss={dismiss}
            />
          ))}
        </div>
      </section>
      <Measurements measurements={state.measurements} basisSize={state.basis.size} rowId={rowId} today={today} />
      {runFrom !== undefined && (
        <RunModal rowId={rowId} repoName={row.name} firmReadPct={firmReadPct} state={state} dims={meta.dimensions} scriptDims={meta.scriptDimensions} bands={meta.bands} from={{ dim: runFrom }} onLaunched={reload} onClose={() => setRunFrom(undefined)} today={today} />
      )}
    </section>
  );
}
