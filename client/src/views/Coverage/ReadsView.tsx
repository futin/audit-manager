import { useEffect, useRef, type ReactNode } from 'react';
import { ERROR_CODES } from '../../../../shared/errors';
import type { AgentRow, CoverageSummary, DimensionRow, FileSort } from '../../../../shared/coverage';
import type { Meta, RowSummary, RunDetail, RunListItem } from '../../../../shared/types';
import { LoadError } from '../../components/LoadError';
import { RepoHeader } from '../../components/RepoHeader';
import { isReadable, isUnavailable, useCoverage, type CoverageParams } from '../../hooks/useCoverage';
import { useRowLoad } from '../../hooks/useRowLoad';
import { ApiError, getJson } from '../../lib/api';
import { todayLocal } from '../../lib/dates';
import { bareRowText } from '../../lib/rows';
import { routeHref, type FileAt, type PlanQuery, type ReadsQuery } from '../../lib/route';
import { RunHeader } from '../Run/RunHeader';
import { FileList } from './FileList';
import { LineExplorer } from './LineExplorer';
import { useListScroll } from './useListScroll';
import { NextPlan } from './NextPlan';
import { CoverageLoadError, Notice, RunNotice } from './Notice';
import { PlanCards } from './PlanCards';
import { readsColumns } from './readsColumns';
import { ReadsFilters } from './ReadsFilters';
import { ReadsSummary, SIGNAL_LABELS } from './ReadsSummary';
import { shardAgents, toggleFor } from './toggles';
import '../Run/Run.css';
import './Coverage.css';
import './Reads.css';

export type ReadsViewProps = {
  rows: RowSummary[];
  meta: Meta;
  rowId: string;
  runId: string;
  /** The filters and the list's controls, from the address. */
  query: ReadsQuery;
  /** The page is Next run. */
  next?: boolean;
  /** Next run's own filters, from the address. */
  plan?: PlanQuery;
  /** The page is one file, at this place in it. */
  file?: FileAt;
  /** The browser's local day; a prop so a test can pin it. */
  today?: string;
};

/** Run › Reads: what one deep audit read. */
export function ReadsView({ rows, meta, rowId, runId, query, next = false, plan = {}, file, today = todayLocal() }: ReadsViewProps) {
  const row = rows.find((r) => r.id === rowId);
  const runSet = `${row?.latest?.runId}|${row?.runCount}`;
  // The run's detail for the header, and the runs for the picker.
  const loaded = useRowLoad<{ detail: RunDetail; runs: RunListItem[] }>(`${rowId}|${runId}`, row?.state === 'ok', runSet, async (signal) => {
    const base = `/api/rows/${encodeURIComponent(rowId)}/runs`;
    const [detail, runs] = await Promise.all([
      getJson<RunDetail>(`${base}/${encodeURIComponent(runId)}`, { signal }),
      getJson<RunListItem[]>(base, { signal })
    ]);
    return { detail, runs };
  });
  const run = loaded && 'loaded' in loaded ? loaded.loaded.runs.find((r) => r.runId === runId) : undefined;
  // Quick and imported runs keep no evidence, and that of another scope is not looked up under this one, so none is asked for.
  const enabled = run?.inCoverage === true;
  const otherScope = run !== undefined && !run.inCoverage && !run.imported && run.tier !== null && run.tier !== 'quick';
  const { dim, shard, agent, confidence, attempts, verification, signal, sort, q = '' } = query;
  const base = { confidence, attempts, verification };
  const filters = { ...base, dim, shard, agent };
  const scoped = dim !== undefined || agent !== undefined;
  const refresh = { enabled, refresh: runSet };
  const summary = useCoverage('summary', rowId, runId, filters, refresh);
  // Under a dimension, shard or agent the summary counts only that one, and the cards and pickers still show them all.
  const wide = useCoverage('summary', rowId, runId, base, { enabled: enabled && scoped, refresh: runSet });
  // What stays on screen while a new filter's answer is on its way. Two rows of one repository can hold the same run id.
  const audit = `${rowId}|${runId}`;
  // The summary's place while a new filter's answer is on its way, so the page does not jump and the open metric stays open.
  const last = useRef<{ audit: string; summary: CoverageSummary } | undefined>(undefined);
  if (summary.data && isReadable(summary.data.status) && summary.data.totals) last.current = { audit, summary: summary.data };
  // The filters change what is counted, not the evidence it is counted from.
  const evidence = last.current?.audit === audit ? last.current.summary.snapshot : undefined;
  // The list is kept behind the plan and behind a file, as it was left, so the way back finds its loaded pages. There it asks for nothing by itself, nor for a
  // filter changed on a file's page. A link straight to either asks for no list.
  const left = useRef<{ audit: string; query: CoverageParams } | undefined>(undefined);
  if (!next && !file && enabled) left.current = { audit, query: { ...filters, signal, sort, q } };
  const listed = left.current?.audit === audit ? left.current.query : undefined;
  const files = useCoverage('files', rowId, runId, listed ?? {}, {
    enabled: enabled && listed !== undefined,
    shown: !next && !file,
    refresh: runSet,
    evidence,
    // The numbers above the list are of the evidence it was counted from before.
    onRestart: () => {
      summary.retry();
      wide.retry();
    }
  });
  const held = useRef<{ audit: string; counted: string; dimensions: DimensionRow[]; verificationAgents: AgentRow[]; parentSession: string | null } | undefined>(undefined);
  // The cards count under the confidence and the toggles alone, never under a picked dimension, shard or agent.
  const counted = JSON.stringify(base);
  const cards = scoped ? wide.data : summary.data;
  if (cards && isReadable(cards.status) && cards.totals)
    held.current = { audit, counted, dimensions: cards.dimensions, verificationAgents: cards.verificationAgents, parentSession: cards.parentSession };
  const shown = held.current?.audit === audit ? held.current : undefined;
  const listAddress = (patch: ReadsQuery = {}) => routeHref({ view: 'reads', rowId, runId, ...filters, signal, sort, q, ...patch });
  useListScroll(file ? 'file' : next ? 'other' : 'list', listAddress());
  const fileAddress = (at: FileAt, patch: ReadsQuery = {}) => routeHref({ view: 'reads-file', rowId, runId, ...filters, signal, sort, q, ...patch, ...at });
  // With a file open, a filter changes what is counted and leaves the file on screen.
  const address = (patch: ReadsQuery) =>
    file ? fileAddress({ v: file.v, line: file.line, lo: file.lo, hi: file.hi }, patch) : listAddress(patch);
  // A link can name an agent without the toggle that counts it. It reads as all zeros until the toggle is on.
  const agents = shown && [...shardAgents(shown.dimensions), ...shown.verificationAgents];
  const picked = agents?.find((a) => a.agentId === agent);
  const toggle = picked ? toggleFor(picked) : undefined;
  const needed = toggle !== undefined && !query[toggle] ? toggle : undefined;
  // The saved plan takes none of these filters, and the corrected address is the Reads page's: following it would leave the plan.
  const corrected = !next && needed ? address({ [needed]: true }) : undefined;
  useEffect(() => {
    if (corrected) window.location.replace(corrected);
  }, [corrected]);

  if (!row) return <p className="cv-state">No such repo.</p>;

  const page = (below: ReactNode, picker?: ReactNode) => (
    <section className="cv" data-view="reads">
      <RepoHeader row={row} runId={runId} active="run" picker={picker} />
      {below}
    </section>
  );
  if (row.state !== 'ok') return page(<p className="cv-state muted">{bareRowText(row)}</p>);
  if (loaded && 'error' in loaded) {
    const e = loaded.error;
    return page(
      <LoadError error={e} onRetry={loaded.retry}>
        {e instanceof ApiError && e.status === 404 && e.code === ERROR_CODES.noSuchRun && (
          <>
            {' '}
            <a href={routeHref({ view: 'run', rowId })}>Latest run</a>
          </>
        )}
      </LoadError>
    );
  }
  if (!loaded) return page(null);

  const { detail, runs } = loaded.loaded;
  const { stale } = loaded;
  const picker = (
    <RunHeader
      open={{ runId, runDay: detail.runDay, imported: detail.run.imported !== undefined, tier: detail.run.tier, commit: detail.run.commit }}
      runs={runs.filter((r) => r.inCoverage)}
      href={(id) => routeHref({ view: next ? 'reads-next' : 'reads', rowId, runId: id })}
      today={today}
      dimCount={meta.dimensions.length}
      noun="deep run"
    />
  );
  const report = (
    <a className="chip cv-chip" href={routeHref({ view: 'run', rowId, runId })}>
      Open its report ›
    </a>
  );
  if (!enabled)
    return page(
      <>
        {stale && <LoadError inline error={stale.error} onRetry={stale.retry} />}
        {otherScope ? (
          <Notice title="Audited under another scope" action={report}>
            This repo is registered under a different scope now, so what this run read is not looked up here. Its report and grades are unaffected.
          </Notice>
        ) : (
          <Notice title="Summary only" action={report}>
            Quick and imported runs keep no record of which lines were read.
          </Notice>
        )}
      </>,
      picker
    );

  const go = (patch: ReadsQuery) => {
    window.location.hash = address(patch);
  };
  const retry = () => {
    summary.retry();
    wide.retry();
    files.retry();
    stale?.retry();
  };

  // A 503 wins over every other state, whichever request met it. The list behind the plan or a file has no say on that page.
  const errors = [summary.error, wide.error, file || next ? null : files.error];
  const busy = errors.find(isUnavailable);
  if (busy) return page(<CoverageLoadError error={busy} onRetry={retry} />, picker);
  // The page stays when a summary fails: over the held numbers, over the plan without its shard count, and over the filter boxes without their other choices.
  // The run itself and its summary mostly fail to refresh for the same reason, so they share one message, whose Retry asks for what failed.
  const failed = summary.error ?? stale?.error;
  const retryFailed = () => {
    if (summary.error) summary.retry();
    stale?.retry();
  };
  const summaryError = failed && <LoadError inline error={failed} onRetry={retryFailed} />;
  const wideError = scoped && wide.error && <LoadError inline error={wide.error} onRetry={wide.retry} />;
  if (next)
    return page(
      <>
        {summaryError}
        <NextPlan
          key={audit}
          rowId={rowId}
          runId={runId}
          runs={runs}
          shards={summary.data?.preview?.shards ?? null}
          back={{ href: routeHref({ ...query, view: 'reads', rowId, runId }), label: '‹ Reads' }}
          filter={plan}
          onFilter={(patch) => {
            window.location.hash = routeHref({ ...query, view: 'reads-next', rowId, runId, bucket: plan.bucket, planDim: plan.planDim, ...patch });
          }}
          compare
          report={report}
          refresh={runSet}
          evidence={evidence}
          today={today}
        />
      </>,
      picker
    );
  const filterRow = (
    <ReadsFilters
      rowId={rowId}
      runId={runId}
      query={query}
      dimensions={shown?.dimensions ?? []}
      verificationAgents={shown?.verificationAgents ?? []}
      go={go}
    />
  );
  const data = summary.data;
  const readable = data !== null && isReadable(data.status) && data.totals !== null;
  // The filter row stays, so the filter that met the error can be cleared.
  if (summary.error && !readable)
    return page(
      <>
        {filterRow}
        <CoverageLoadError error={summary.error} onRetry={retry} />
      </>,
      picker
    );
  if (data && !readable) return page(<RunNotice page="reads" answer={data} report={report} onRetry={retry} />, picker);
  // Nothing of the run is known yet: it may turn out to have no numbers at all. A picked agent also waits until it is known to be counted.
  if ((!data && !shown) || needed || (agent !== undefined && !shown && !wide.error)) return page(null, picker);

  const update = data?.update;
  const tone = update?.state === 'pending' ? 'a' : 'r';
  const totalled = data ?? (last.current?.audit === audit ? last.current.summary : undefined);
  const note = update && (
    <div className={`rd-note sm ${tone}`} role="status">
      <span className={`dot ${tone}`} />
      <span>
        {update.state === 'pending' ? (
          'An evidence update for this run is waiting to be ingested.'
        ) : (
          <>
            An evidence update for this run was rejected (<code className="cv-code">{update.code}</code>).
          </>
        )}
      </span>
    </div>
  );
  if (file)
    return page(
      <>
        {filterRow}
        {summaryError}
        {wideError}
        {note}
        <LineExplorer
          key={`${audit}|${file.v}`}
          rowId={rowId}
          runId={runId}
          filters={filters}
          at={file}
          href={fileAddress}
          back={listAddress()}
          runs={runs}
          refresh={runSet}
          evidence={evidence}
          today={today}
        />
      </>,
      picker
    );
  return page(
    <>
      {filterRow}
      {summaryError}
      {note}
      {totalled && (
        // Hidden rather than gone: the old numbers hold the place without being read as the new filter’s.
        <div style={data ? undefined : { visibility: 'hidden' }}>
          <ReadsSummary summary={totalled} query={query} go={go} />
        </div>
      )}
      {wideError}
      {shown && !(scoped && wide.error && !wide.data) && (
        // Hidden like the summary while the numbers on them are still the old toggle's.
        <div style={shown.counted === counted ? undefined : { visibility: 'hidden' }}>
          <PlanCards
            dimensions={shown.dimensions}
            query={query}
            parentSession={shown.parentSession}
            agentsUrl={meta.agentsUrl}
            picked={dim}
            onPick={(d) => go({ dim: d === dim ? undefined : d, shard: undefined, agent: undefined })}
          />
        </div>
      )}
      <FileList
        columns={readsColumns((f) => fileAddress({ v: f.fileKey }), dim)}
        chips={data ? SIGNAL_LABELS.map(([code, label]) => ({ code, label, count: data.signals[code] })) : []}
        signal={signal}
        onSignal={(next) => go({ signal: next })}
        sort={sort ?? 'repeats'}
        onSort={(next: FileSort) => go({ sort: next === 'repeats' ? undefined : next })}
        q={q}
        // Typing replaces the history entry, so Back leaves the search rather than undoing it letter by letter.
        onSearch={(next) => window.location.replace(address({ q: next }))}
        narrowed={false}
        whole="in the list"
        sortWords={false}
        page={files.data}
        problem={
          files.data && !isReadable(files.data.status) ? (
            <p className="sm" role="alert">
              The files could not be read ({files.data.code ?? files.data.status}).
            </p>
          ) : undefined
        }
        error={files.error}
        onRetry={files.retry}
        loadingMore={files.loadingMore}
        onMore={files.loadMore}
        unknown={data?.totals?.lowerBound === true}
      />
    </>,
    picker
  );
}
