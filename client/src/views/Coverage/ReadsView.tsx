import { useEffect, useRef, type ReactNode } from 'react';
import { ERROR_CODES } from '../../../../shared/errors';
import type { CoverageSummary, DimensionRow, FileSort } from '../../../../shared/coverage';
import type { Meta, RowSummary, RunDetail, RunListItem } from '../../../../shared/types';
import { ApiDown } from '../../components/ApiDown';
import { RepoHeader } from '../../components/RepoHeader';
import { isReadable, isUnavailable, useCoverage } from '../../hooks/useCoverage';
import { useRowLoad } from '../../hooks/useRowLoad';
import { ApiDownError, ApiError, getJson } from '../../lib/api';
import { todayLocal } from '../../lib/dates';
import { bareRowText } from '../../lib/rows';
import { routeHref, type ReadsQuery } from '../../lib/route';
import { RunHeader } from '../Run/RunHeader';
import { FileList } from './FileList';
import { Notice, UNAFFECTED, UnsupportedSchema } from './Notice';
import { PlanCards } from './PlanCards';
import { readsColumns } from './readsColumns';
import { ReadsFilters } from './ReadsFilters';
import { ReadsSummary, SIGNAL_LABELS } from './ReadsSummary';
import { toggleFor } from './toggles';
import { count } from './words';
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
  /** The browser's local day; a prop so a test can pin it. */
  today?: string;
};

/** The notice for a run whose evidence gives no numbers. */
function unreadableNotice(summary: CoverageSummary, report: ReactNode, retry: () => void): ReactNode {
  const { status, code } = summary;
  if (status === 'unsupported-schema') return <UnsupportedSchema code={code} />;
  if (status === 'pending') return <Notice alert title="Evidence for this run is waiting to be ingested." onRetry={retry} />;
  if (status === 'rejected')
    return (
      <Notice red title={<>This run’s evidence was rejected (<code className="cv-code">{code}</code>).</>}>
        {UNAFFECTED}
      </Notice>
    );
  if (status === 'range-too-large')
    return (
      <Notice title="This audit holds too much evidence to read at once." action={report}>
        {summary.tooLarge && `It holds over ${count(summary.tooLarge.limit)} evidence rows.`}
      </Notice>
    );
  return (
    <Notice title="No local read history" action={report}>
      This run’s evidence was recorded on another machine, or before evidence was kept. Its report and grades are unaffected.
    </Notice>
  );
}

/** Run › Reads: what one deep audit read. */
export function ReadsView({ rows, meta, rowId, runId, query, today = todayLocal() }: ReadsViewProps) {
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
  // Quick and imported runs keep no evidence, so none is asked for.
  const enabled = run !== undefined && run.tier === 'deep' && !run.imported;
  const { dim, shard, agent, confidence, attempts, verification, signal, sort, q = '' } = query;
  const base = { confidence, attempts, verification };
  const filters = { ...base, dim, shard, agent };
  const scoped = dim !== undefined || agent !== undefined;
  const refresh = { enabled, refresh: runSet };
  const summary = useCoverage('summary', rowId, runId, filters, refresh);
  // Under a dimension, shard or agent the summary counts only that one, and the cards and pickers still show them all.
  const wide = useCoverage('summary', rowId, runId, base, { enabled: enabled && scoped, refresh: runSet });
  const files = useCoverage('files', rowId, runId, { ...filters, signal, sort, q }, refresh);
  // What stays on screen while a new filter's answer is on its way. Two rows of one repository can hold the same run id.
  const audit = `${rowId}|${runId}`;
  const held = useRef<{ audit: string; dimensions: DimensionRow[]; parentSession: string | null; lowerBound: boolean }>();
  const cards = scoped ? wide.data : summary.data;
  if (cards && isReadable(cards.status) && cards.totals)
    held.current = { audit, dimensions: cards.dimensions, parentSession: cards.parentSession, lowerBound: cards.totals.lowerBound };
  const shown = held.current?.audit === audit ? held.current : undefined;
  // The summary's place while a new filter's answer is on its way, so the page does not jump and the open metric stays open.
  const last = useRef<{ audit: string; summary: CoverageSummary }>();
  if (summary.data && isReadable(summary.data.status) && summary.data.totals) last.current = { audit, summary: summary.data };
  const address = (patch: ReadsQuery) => routeHref({ view: 'reads', rowId, runId, ...filters, signal, sort, q, ...patch });
  // A link can name an agent without the toggle that counts it. It reads as all zeros until the toggle is on.
  const picked = shown?.dimensions.flatMap((d) => d.shards.flatMap((s) => [s.agent, ...s.otherAttempts])).find((a) => a && a.agentId === agent);
  const toggle = picked ? toggleFor(picked) : undefined;
  const needed = toggle !== undefined && !query[toggle] ? toggle : undefined;
  const corrected = needed && address({ [needed]: true });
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
      <p className="cv-state" role="alert">
        {e instanceof ApiDownError ? 'The board API is not reachable.' : e.message}
        {e instanceof ApiError && e.status === 404 && e.code === ERROR_CODES.noSuchRun && (
          <>
            {' '}
            <a href={routeHref({ view: 'run', rowId })}>Latest run</a>
          </>
        )}
      </p>
    );
  }
  if (!loaded) return page(null);

  const { detail, runs } = loaded.loaded;
  const picker = (
    <RunHeader
      open={{ runId, runDay: detail.runDay, imported: detail.run.imported !== undefined, tier: detail.run.tier, commit: detail.run.commit }}
      runs={runs.filter((r) => r.tier === 'deep' && !r.imported)}
      href={(id) => routeHref({ view: 'reads', rowId, runId: id })}
      today={today}
      dimCount={meta.dimensions.length}
      noun="deep run"
    />
  );
  const report = (
    <a className="cv-link u sm" href={routeHref({ view: 'run', rowId, runId })}>
      Open its report ›
    </a>
  );
  if (!enabled)
    return page(
      <Notice title="Summary only" action={report}>
        Quick and imported runs keep no record of which lines were read.
      </Notice>,
      picker
    );

  const go = (patch: ReadsQuery) => {
    window.location.hash = address(patch);
  };
  const retry = () => {
    summary.retry();
    wide.retry();
    files.retry();
  };

  // A 503 wins over every other state, whichever request met it.
  const errors = [summary.error, wide.error, files.error];
  const busy = errors.find(isUnavailable);
  if (busy) return page(<Notice alert title={busy.message} onRetry={retry} />, picker);
  if (errors.some((e) => e instanceof ApiDownError)) return page(<ApiDown onRetry={retry} />, picker);
  // The filter row stays, so the filter that met the error can be cleared.
  if (summary.error)
    return page(
      <>
        <ReadsFilters rowId={rowId} runId={runId} query={query} dimensions={shown?.dimensions ?? []} go={go} />
        <p className="cv-state" role="alert">
          {summary.error.message}
        </p>
      </>,
      picker
    );
  const data = summary.data;
  const readable = data !== null && isReadable(data.status) && data.totals !== null;
  if (data && !readable) return page(unreadableNotice(data, report, retry), picker);
  // Nothing of the run is known yet: it may turn out to have no numbers at all. A picked agent also waits until it is known to be counted.
  if ((!data && !shown) || needed || (agent !== undefined && !shown && !wide.error)) return page(null, picker);

  const update = data?.update;
  const tone = update?.state === 'pending' ? 'a' : 'r';
  const totalled = data ?? (last.current?.audit === audit ? last.current.summary : undefined);
  return page(
    <>
      <ReadsFilters rowId={rowId} runId={runId} query={query} dimensions={shown?.dimensions ?? []} go={go} />
      {update && (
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
      )}
      {totalled && (
        // Hidden rather than gone: the old numbers hold the place without being read as the new filter’s.
        <div style={data ? undefined : { visibility: 'hidden' }}>
          <ReadsSummary summary={totalled} query={query} go={go} />
        </div>
      )}
      {scoped && wide.error ? (
        <p className="sm" role="alert">
          {wide.error.message}
        </p>
      ) : (
        shown && (
          <PlanCards
            dimensions={shown.dimensions}
            query={query}
            lowerBound={shown.lowerBound}
            parentSession={shown.parentSession}
            agentsUrl={meta.agentsUrl}
            picked={dim}
            onPick={(d) => go({ dim: d === dim ? undefined : d, shard: undefined, agent: undefined })}
          />
        )
      )}
      <FileList
        columns={readsColumns((f) => routeHref({ view: 'reads-file', rowId, runId, ...filters, signal, sort, q, v: f.fileKey }), dim)}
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
        page={files.data}
        problem={
          files.error ? (
            <p className="sm" role="alert">
              {files.error.message}
            </p>
          ) : files.data && !isReadable(files.data.status) ? (
            <p className="sm" role="alert">
              The files could not be read ({files.data.code ?? files.data.status}).
            </p>
          ) : undefined
        }
        loadingMore={files.loadingMore}
        onMore={files.loadMore}
        unknown={data?.totals?.lowerBound === true}
      />
    </>,
    picker
  );
}
