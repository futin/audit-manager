import { useRef, useState, type ReactNode } from 'react';
import type { CoverageCurrent, CurrentDimension, CurrentSignal, FileSort, PreviewSummary } from '../../../../shared/coverage';
import type { RowSummary, RunListItem } from '../../../../shared/types';
import { LoadError } from '../../components/LoadError';
import { RepoHeader } from '../../components/RepoHeader';
import { isReadable, isUnavailable, useCoverage } from '../../hooks/useCoverage';
import { useRowLoad } from '../../hooks/useRowLoad';
import { getJson } from '../../lib/api';
import { formatDay, todayLocal } from '../../lib/dates';
import { bareRowText } from '../../lib/rows';
import { routeHref, type CoverageQuery, type FileAt, type PlanQuery } from '../../lib/route';
import { Decision, DimensionChip, FileList, pathColumn, stripColumn, type FileColumn } from './FileList';
import { LineExplorer } from './LineExplorer';
import { NextPlan } from './NextPlan';
import { useListScroll } from './useListScroll';
import { atLeast, count, percent, previewReasonsText, runName } from './words';
import { CoverageLoadError, Notice, removalDay, RETENTION, UNAFFECTED, UnsupportedSchema } from './Notice';
import './Coverage.css';

export type CoverageViewProps = {
  rows: RowSummary[];
  rowId: string;
  /** The list's controls, from the address. */
  query: CoverageQuery;
  /** The page is Next run. */
  next?: boolean;
  /** Next run's own filters, from the address. */
  plan?: PlanQuery;
  /** The page is one file, at this place in it. */
  file?: FileAt;
  /** The browser's local day; a prop so a test can pin it. */
  today?: string;
};

const SIGNAL_LABELS: [CurrentSignal, string][] = [['missing_evidence', 'Missing evidence'], ['stuck', 'Stuck'], ['reassigned_unchanged', 'Reassigned unchanged']];

const noAudits = (
  <Notice title="No deep audits yet">
    Coverage shows what the auditors of deep audits have read. Run <code className="cv-code">/audit deep</code> in this repo to get the first one.
  </Notice>
);

/** The notice for an answer with no numbers. */
function unreadableNotice(current: CoverageCurrent, retry: () => void): ReactNode {
  const { status, code } = current;
  if (status === 'unsupported-schema') return <UnsupportedSchema code={code} />;
  if (status === 'range-too-large')
    return (
      <Notice title="The newest audit holds too much evidence to read at once.">
        {current.tooLarge && `It holds over ${count(current.tooLarge.limit)} evidence rows.`}
      </Notice>
    );
  if (status === 'pending') return <Notice alert title="Evidence is waiting to be ingested." onRetry={retry} />;
  if (status === 'rejected')
    return (
      <Notice red title={<>The evidence was rejected (<code className="cv-code">{code}</code>).</>}>
        {UNAFFECTED}
      </Notice>
    );
  if (status === 'removed')
    return (
      <Notice title="The evidence of these audits was removed">
        {RETENTION} {current.removedAt && `The last of it was removed on ${removalDay(current.removedAt)}. `}
        {UNAFFECTED}
      </Notice>
    );
  return <Notice title="No local read history">The evidence of these audits was recorded on another machine, or before evidence was kept. Coverage fills from the next deep audit on.</Notice>;
}

/** The audits added up: those with evidence and those without. */
function ReadSoFar({ current, runs, rowId, today }: { current: CoverageCurrent; runs: RunListItem[]; rowId: string; today: string }) {
  const [open, setOpen] = useState(false);
  const { included, missing } = current.runs;
  const totals = current.totals!;
  const audits = included.length + missing.length;
  const byId = new Map(runs.map((r) => [r.runId, r]));
  const days = [...included, ...missing.map((m) => m.runId)].flatMap((id) => (id && byId.get(id)?.runDay) || []).sort();
  const first = days.length > 0 ? formatDay(days[0], today) : null;
  const last = days.length > 0 ? formatDay(days[days.length - 1], today) : null;
  const span = first === null ? '' : first === last ? `, ${first}` : `, ${first} to ${last}`;
  const window = audits === 1 ? `one deep audit${span}` : `the last ${audits} deep audits together${span}`;
  const bound = atLeast(totals.lowerBound);
  const unopened = totals.filesInScope - totals.filesTouched;
  const share = totals.coverage === null ? 0 : totals.coverage * 100;

  return (
    <section className="pane cv-pane" aria-label="Read so far">
      <div className="cv-title">
        <span className="cv-pt">Read so far</span>
        <span className="sm muted">{window}</span>
        <span className="cv-sp" />
        {missing.length === 0 ? (
          <span className="pill g">
            <span className="dot g" />
            {audits === 1 ? 'has evidence' : `all ${audits} have evidence`}
          </span>
        ) : (
          <>
            <span className="pill a">
              <span className="dot cv-amber" />
              {included.length} of {audits} have evidence
            </span>
            <button type="button" className="cv-link u sm" aria-expanded={open} onClick={() => setOpen(!open)}>
              {missing.length} missing ›
            </button>
          </>
        )}
      </div>
      {open && missing.length > 0 && (
        <p className="sm cv-ink2">
          No evidence for{' '}
          {missing.map((m, i) => {
            const run = m.runId === null ? undefined : byId.get(m.runId);
            return (
              <span key={m.runId ?? `${m.file}-${m.round}`}>
                {i > 0 && ', '}
                {m.runId === null ? (
                  (m.file ?? `round ${m.round}`)
                ) : (
                  <a className="cv-link u" href={routeHref({ view: 'run', rowId, runId: m.runId })}>
                    {run ? runName(run.runDay, run.runId, run.imported, today) : m.runId}
                  </a>
                )}
                {m.state === 'pending' && ' · waiting'}
                {m.state === 'rejected' && ' · rejected'}
                {m.state === 'removed' && ' · removed'}
              </span>
            );
          })}
          . What {missing.length === 1 ? 'it' : 'they'} read is not counted.
        </p>
      )}
      <div className="cv-share">
        <div>
          <div className="cv-big">
            {percent(totals.coverage, totals.lowerBound)}
          </div>
          <div className="sm muted">of all lines</div>
        </div>
        <div className="cv-col">
          <span className="bar cv-bar-lg">
            <i className="bL" style={{ width: `${share.toFixed(1)}%` }} />
          </span>
          <div className="cv-counts sm">
            <span>
              <b>{bound}{count(totals.uniqueLines)}</b> of {count(totals.lines)} lines
            </span>
            <span>
              <b>{bound}{count(totals.filesTouched)}</b> of {count(totals.filesInScope)} files opened
            </span>
            <span>
              <b>{count(unopened)}</b> {unopened === 1 ? 'file' : 'files'} {totals.lowerBound ? 'with no read known' : 'never opened'}
            </span>
          </div>
        </div>
      </div>
      <span className="xs muted">
        {current.leftOut > 0 && `${current.leftOut === 1 ? '1 older audit holds' : `${current.leftOut} older audits hold`} too much evidence to add as well. `}
        A file that changed after an audit read it counts as unread again.
      </span>
    </section>
  );
}

function ByDimension({ current, runs, picked, onPick, today }: { current: CoverageCurrent; runs: RunListItem[]; picked?: string; onPick(dim: string): void; today: string }) {
  const audits = current.runs.included.length + current.runs.missing.length;
  const byId = new Map(runs.map((r) => [r.runId, r]));
  const sentence = (d: CurrentDimension) => {
    if (d.censusOnly) return 'Counted by a script, not read by an auditor.';
    if (d.runId === null) return audits === 1 ? 'Not part of the only deep audit.' : `Not part of the last ${audits} deep audits.`;
    return null;
  };
  return (
    <section className="pane cv-pane" aria-label="By dimension">
      <div className="cv-title">
        <span className="cv-pt">By dimension</span>
        <span className="sm muted">least read first · pick one to filter the files</span>
      </div>
      <div className="cv-scroll">
        <table className="cv-table cv-dims" aria-label="Dimensions">
          <thead>
            <tr>
              <th>Dimension</th>
              <th>Lines read</th>
              <th className="r" aria-label="Share" />
              <th className="r">Lines</th>
              <th className="r">Files opened</th>
              <th className="r">Last audit</th>
            </tr>
          </thead>
          <tbody>
            {current.dimensions.map((d) => {
              const why = sentence(d);
              if (why !== null)
                return (
                  <tr key={d.dim}>
                    <td className="muted">{d.dim}</td>
                    <td className="muted" colSpan={5}>
                      {why}
                    </td>
                  </tr>
                );
              const run = byId.get(d.runId!);
              return (
                <tr key={d.dim}>
                  <td>
                    <button type="button" className={picked === d.dim ? 'chip cv-chip on' : 'cv-link'} aria-pressed={picked === d.dim} onClick={() => onPick(d.dim)}>
                      {d.dim}
                    </button>
                  </td>
                  <td>
                    <span className="bar">
                      <i className="bL" style={{ width: `${((d.coverage ?? 0) * 100).toFixed(1)}%` }} />
                    </span>
                  </td>
                  <td className="r">
                    <b>{percent(d.coverage, d.lowerBound)}</b>
                  </td>
                  <td className="r">
                    {atLeast(d.lowerBound)}{count(d.uniqueLines)} of {count(d.lines)}
                  </td>
                  <td className="r">
                    {atLeast(d.lowerBound)}{count(d.filesTouched)} of {count(d.filesInScope)}
                  </td>
                  <td className="r muted">{run ? formatDay(run.runDay, today) : '–'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** “58 unread, 38 re-checked”: the buckets the next audit would read, the empty ones left out. */
function planned(totals: NonNullable<PreviewSummary['totals']>): string {
  const words = [['changed', 'changed'], ['dependents', 'dependents'], ['unread', 'unread'], ['stale', 'stale'], ['sample', 're-checked']] as const;
  return words.filter(([bucket]) => totals[bucket] > 0).map(([bucket, word]) => `${count(totals[bucket])} ${word}`).join(', ');
}

function NextAudit({ current, runs, rowId, today }: { current: CoverageCurrent; runs: RunListItem[]; rowId: string; today: string }) {
  const { preview, newestRunId } = current;
  const totals = preview?.totals ?? null;
  // Run ids start with their UTC stamp, so they sort by time.
  const newerWithout = newestRunId !== null && current.runs.missing.some((m) => m.runId !== null && m.runId > newestRunId);
  const planner = newerWithout ? runs.find((r) => r.runId === newestRunId) : undefined;
  // The buckets count a file in each dimension that picks it, the sentence's first number only once.
  const perDimension = totals
    ? [planned(totals), totals.deferred > 0 && `${count(totals.deferred)} still ${totals.deferred === 1 ? 'waits' : 'wait'}`].filter(Boolean).join(', ')
    : '';
  return (
    <a className="pane cv-next" href={routeHref({ view: 'coverage-next', rowId })}>
      <span className="cv-pt">Next deep audit</span>
      {!totals && <span className="pill a">no plan saved</span>}
      <span className="sm cv-ink2">
        {totals ? (
          <>
            would read {count(preview!.files ?? 0)} {preview!.files === 1 ? 'file' : 'files'}
            {perDimension && ` · counted per dimension: ${perDimension}`}
          </>
        ) : (
          preview && previewReasonsText(preview.reasons, preview.status)
        )}
        {planner && ` · planned by the audit of ${formatDay(planner.runDay, today)}`}
      </span>
      <span className="cv-sp" />
      <span className="sm cv-see">See the plan ›</span>
    </a>
  );
}

/** One audited repo's Coverage page: what the deep audits have read of it up to now. */
export function CoverageView({ rows, rowId, query, next = false, plan = {}, file, today = todayLocal() }: CoverageViewProps) {
  const row = rows.find((r) => r.id === rowId);
  const runSet = `${row?.latest?.runId}|${row?.runCount}`;
  // The runs list says whether there is a deep audit of this scope at all, without which no coverage is asked for, and gives each audit's day.
  const runs = useRowLoad<RunListItem[]>(rowId, row?.state === 'ok', runSet, (signal) => getJson<RunListItem[]>(`/api/rows/${encodeURIComponent(rowId)}/runs`, { signal }));
  const list = runs && 'loaded' in runs ? runs.loaded : [];
  const enabled = list.some((r) => r.inCoverage);
  // The list is kept behind the plan and behind a file, so the way back finds its loaded pages, and asks for nothing by itself there. The plan's address
  // carries no list controls, so the list keeps its own; a file's address carries them, for a reload. A link straight to either asks for no list.
  const left = useRef<{ rowId: string; query: CoverageQuery } | undefined>(undefined);
  if (!next && !file) left.current = { rowId, query };
  const listed = left.current?.rowId === rowId ? left.current.query : undefined;
  const { dim, signal, sort, q = '' } = (file ? query : listed) ?? query;
  useListScroll(file ? 'file' : next ? 'other' : 'list', routeHref({ view: 'coverage', rowId, dim, signal, sort, q }));
  const summary = useCoverage('summary', rowId, null, {}, { enabled, refresh: runSet });
  const files = useCoverage('files', rowId, null, { dim, q, signal, sort }, {
    enabled: enabled && listed !== undefined,
    shown: !next && !file,
    refresh: runSet,
    evidence: summary.data?.snapshot,
    // The numbers above the list are of the evidence it was counted from before.
    onRestart: summary.retry
  });

  if (!row) return <p className="cv-state">No such repo.</p>;

  const address = (patch: CoverageQuery) => routeHref({ view: 'coverage', rowId, dim, signal, sort, q, ...patch });
  const go = (patch: CoverageQuery) => {
    window.location.hash = address(patch);
  };
  const retry = () => {
    // An answer without numbers is what the reader waits on, whatever the list met.
    if (!files.error || summary.error || !summary.data || !isReadable(summary.data.status)) summary.retry();
    files.retry();
    if (runs && 'loaded' in runs) runs.stale?.retry();
  };
  const page = (below: ReactNode) => (
    <section className="cv" data-view="coverage">
      <RepoHeader row={row} active="coverage" />
      {below}
    </section>
  );

  if (row.state === 'folder-not-found' || row.state === 'unreadable') return page(<p className="cv-state muted">{bareRowText(row)}</p>);
  if (row.state === 'no-run-record') return page(noAudits);
  if (runs && 'error' in runs) return page(<LoadError error={runs.error} onRetry={runs.retry} />);
  if (!runs) return page(null);
  if (!enabled)
    return page(
      <>
        {runs.stale && <LoadError inline error={runs.stale.error} onRetry={runs.stale.retry} />}
        {noAudits}
      </>
    );

  // A 503 wins over every other state, whichever request met it. The list behind the plan or a file has no say on that page.
  const listError = file || next ? null : files.error;
  const busy = [summary.error, listError].find(isUnavailable);
  if (busy) return page(<CoverageLoadError error={busy} onRetry={retry} />);
  const current = summary.data;
  // The held numbers stay when asking for them again fails; without any, the error is all there is.
  if (summary.error && !(current && isReadable(current.status))) return page(<CoverageLoadError error={summary.error} onRetry={retry} />);
  if (!current) return page(null);
  if (!isReadable(current.status) || !current.totals) return page(unreadableNotice(current, retry));

  // One message when the summary and the runs list both failed to refresh: they mostly fail for the same reason. Its Retry asks for what failed.
  const failed = summary.error ?? runs.stale?.error;
  const retryFailed = () => {
    if (summary.error) summary.retry();
    runs.stale?.retry();
  };
  const kept = (below: ReactNode) =>
    page(
      <>
        {failed && <LoadError inline error={failed} onRetry={retryFailed} />}
        {below}
      </>
    );

  if (next)
    return kept(
      current.newestRunId !== null && (
        <NextPlan
          key={`${rowId}|${current.newestRunId}`}
          rowId={rowId}
          runId={current.newestRunId}
          runs={list}
          shards={current.preview?.shards ?? null}
          back={{ href: address({}), label: '‹ Coverage' }}
          filter={plan}
          onFilter={(patch) => {
            window.location.hash = routeHref({ view: 'coverage-next', rowId, bucket: plan.bucket, planDim: plan.planDim, ...patch });
          }}
          report={
            <a className="cv-link u sm" href={routeHref({ view: 'run', rowId, runId: current.newestRunId })}>
              Open its report ›
            </a>
          }
          refresh={runSet}
          evidence={current.snapshot}
          today={today}
        />
      )
    );

  if (file)
    return kept(
      <LineExplorer
        key={`${rowId}|${file.v}`}
        rowId={rowId}
        runId={null}
        filters={{}}
        at={file}
        href={(at) => routeHref({ view: 'coverage-file', rowId, dim, signal, sort, q, ...at })}
        back={address({})}
        runs={list}
        refresh={runSet}
        evidence={current.snapshot}
        today={today}
      />
    );

  const picked = current.dimensions.find((d) => d.dim === dim);
  const signals = picked?.signals ?? current.signals;
  const bound = current.totals.lowerBound;
  const columns: FileColumn[] = [
    pathColumn((f) => routeHref({ view: 'coverage-file', rowId, dim, signal, sort, q, v: f.fileKey })),
    stripColumn,
    { head: 'Lines', sort: 'lines', right: true, cell: (f) => (f.lines === null ? '–' : count(f.lines)) },
    { head: 'Read', sort: 'coverage', right: true, cell: (f) => percent(f.coverage, f.evidence === 'partial') },
    { head: bound ? 'No read' : 'Never read', right: true, cell: (f) => (f.lines === null ? '–' : count(f.lines - f.uniqueLines)) },
    { head: 'Audits', right: true, cell: (f) => count(f.runs) },
    { head: 'Next', cell: (f) => <Decision entries={f.next} dim={dim} words={(e) => e.bucket ?? '–'} /> }
  ];

  return kept(
    <>
      <ReadSoFar current={current} runs={list} rowId={rowId} today={today} />
      <ByDimension current={current} runs={list} picked={dim} onPick={(d) => go({ dim: d === dim ? undefined : d })} today={today} />
      <NextAudit current={current} runs={list} rowId={rowId} today={today} />
      <FileList
        columns={columns}
        chips={SIGNAL_LABELS.map(([code, label]) => ({ code, label, count: signals[code] }))}
        picker={<DimensionChip value={dim} dims={current.dimensions.filter((d) => !d.censusOnly).map((d) => d.dim)} onPick={(d) => go({ dim: d })} />}
        signal={signal}
        onSignal={(next) => go({ signal: next as CurrentSignal | undefined })}
        sort={sort ?? 'coverage'}
        onSort={(next: FileSort) => go({ sort: next === 'coverage' ? undefined : next })}
        q={q}
        // Typing replaces the history entry, so Back leaves the search rather than undoing it letter by letter.
        onSearch={(next) => window.location.replace(address({ q: next }))}
        narrowed={dim !== undefined}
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
        unknown={bound}
      />
    </>
  );
}
