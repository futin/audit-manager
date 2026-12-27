import { useLayoutEffect, useRef, useState } from 'react';
import { ERROR_CODES } from '../../../../shared/errors';
import type { Meta, RowSummary, RunDetail, RunListItem } from '../../../../shared/types';
import { useRowLoad } from '../../hooks/useRowLoad';
import { ApiError, getJson } from '../../lib/api';
import { openingDim, type DimFilter, type Tab } from '../../lib/findings';
import { todayLocal } from '../../lib/dates';
import { bareRowText } from '../../lib/rows';
import { routeHref } from '../../lib/route';
import { PAGE_TOP, writeScroll } from '../../lib/scroll';
import { CodeText } from '../../components/CodeText';
import { LoadError } from '../../components/LoadError';
import { FindingsList } from './FindingsList';
import { RepoHeader } from '../../components/RepoHeader';
import { ReportCard } from './ReportCard';
import { RunHeader } from './RunHeader';
import { RunTiles } from './RunTiles';
import './Run.css';

export type RunViewProps = {
  rows: RowSummary[];
  meta: Meta;
  rowId: string;
  runId?: string;
  findingId?: string;
  /** The findings filter the address names. */
  dim?: string;
  tab?: Tab;
  /** The Score is firm at board setting (percent); a dimension read less than this shows its score provisional. */
  firmReadPct: number;
  /** The browser's local day; a prop so a test can pin it. */
  today?: string;
};

type Loaded = { detail: RunDetail; runs: RunListItem[] };

/** One audited repo's page: header with ‹ › and the run picker, summary tiles, report cards, findings, and what the run did not cover (a collapsed section). */
export function RunView({ rows, meta, rowId, runId, findingId, dim, tab, firmReadPct, today = todayLocal() }: RunViewProps) {
  const row = rows.find((r) => r.id === rowId);
  const wanted = runId ?? row?.latest?.runId;
  const key = `${rowId}|${wanted}`;
  // Changes when the row's run set does: a new run moves the latest id, a removed older run the count. A refetch trigger only, never part of `key`, so the
  // old run and picker stay on screen until the new answer arrives.
  const runSet = `${row?.latest?.runId}|${row?.runCount}`;
  // Enabled only once `wanted` is known, so the load never sees it undefined.
  const current = useRowLoad<Loaded>(key, row?.state === 'ok' && wanted !== undefined, runSet, async (signal) => {
    const base = `/api/rows/${encodeURIComponent(rowId)}/runs`;
    const [detail, runs] = await Promise.all([
      getJson<RunDetail>(`${base}/${encodeURIComponent(wanted as string)}`, { signal }),
      getJson<RunListItem[]>(base, { signal })
    ]);
    return { detail, runs };
  });
  // The findings' dimension filter, tagged with the run it belongs to. `found` counts the report card's Found clicks, so the list, which owns the tab, can move
  // off one the new filter leaves empty.
  const [filterOn, setFilterOn] = useState<{ runId: string; dim: DimFilter }>({ runId: '', dim: null });
  const [found, setFound] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  // Set anew during render whenever another run, or none, is on screen (RunView is not keyed on the run): a run opens on the dimension its address names, else
  // on All, and so does a run reopened later, even one left before the next had loaded.
  const loadedRun = current && 'loaded' in current ? current.loaded.detail.run : undefined;
  const opening = { runId: loadedRun?.runId ?? '', dim: loadedRun ? openingDim(loadedRun, meta.dimensions, dim, findingId) : null };
  if (filterOn.runId !== opening.runId) setFilterOn(opening);
  // An address that names a dimension (a State card's Open row) asks for its findings, so the page opens on the list and not on the report card above it.
  // Once per run: later values of the prop are the list's own writes echoed back. The board keeps its scroll position from page to page, so the jump is taken
  // back on the way out, before the next page can set a position of its own. jsdom has no scrollIntoView.
  useLayoutEffect(() => {
    if (opening.dim === null) return;
    list.current?.scrollIntoView?.({ block: 'start' });
    return () => writeScroll(PAGE_TOP);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opening.runId]);

  if (!row) return <p className="rv-state">No such repo.</p>;
  if (row.state !== 'ok') {
    return (
      <section className="rv" data-view="run">
        <RepoHeader row={row} active="run" />
        <p className="rv-state muted">{bareRowText(row)}</p>
      </section>
    );
  }

  const header = (picker?: React.ReactNode, id?: string) => <RepoHeader row={row} runId={id} active="run" picker={picker} />;

  if (current && 'error' in current) {
    const e = current.error;
    return (
      <section className="rv" data-view="run">
        {header()}
        <LoadError error={e} onRetry={current.retry}>
          {e instanceof ApiError && e.status === 404 && e.code === ERROR_CODES.noSuchRun && (
            <>
              {' '}
              <a href={routeHref({ view: 'run', rowId })}>Latest run</a>
            </>
          )}
        </LoadError>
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
  // This pass still holds the old filter when the run just changed.
  const filter = (filterOn.runId === run.runId ? filterOn : opening).dim;
  const onFilter = (d: DimFilter) => setFilterOn({ runId: run.runId, dim: d });
  const onFound = (d: string) => {
    onFilter(d);
    setFound((n) => n + 1);
    // jsdom has no scrollIntoView.
    list.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  };
  return (
    <section className="rv" data-view="run">
      {header(<RunHeader
        open={{ runId: run.runId, runDay: detail.runDay, imported: run.imported !== undefined, tier: run.tier, commit: run.commit }}
        runs={runs}
        href={(id) => routeHref({ view: 'run', rowId, runId: id })}
        today={today}
        dimCount={meta.dimensions.length}
      />, run.runId)}
      {current.stale && <LoadError inline error={current.stale.error} onRetry={current.stale.retry} />}
      <RunTiles detail={detail} meta={meta} rowId={rowId} today={today} firmReadPct={firmReadPct} />
      <ReportCard firmReadPct={firmReadPct} run={run} repoState={row.repoState} meta={meta} rowId={rowId} today={today} onFound={onFound} />
      <div ref={list}>
        <FindingsList
          key={run.runId}
          run={run}
          rowId={rowId}
          findingId={findingId}
          routeTab={tab}
          today={today}
          dims={meta.dimensions}
          filter={filter}
          onFilter={onFilter}
          found={found}
        />
      </div>
      {run.notCovered && run.notCovered.length > 0 && (
        <details className="pane rv-nc">
          <summary>Not covered ({run.notCovered.length})</summary>
          <ul className="sm rv-notcovered">
            {run.notCovered.map((b, i) => (
              <li key={i}>
                <CodeText text={b} />
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
