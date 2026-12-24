import { useRef, type ReactNode } from 'react';
import type { CoverageNext, PlanBucket, Transition } from '../../../../shared/coverage';
import type { RunListItem } from '../../../../shared/types';
import { ApiDown } from '../../components/ApiDown';
import { useCopy } from '../../components/copy';
import { Segmented } from '../../components/Segmented';
import { isReadable, isUnavailable, useCoverage } from '../../hooks/useCoverage';
import { ApiDownError } from '../../lib/api';
import type { PlanQuery } from '../../lib/route';
import { DimensionChip, ShowMore } from './FileList';
import { Notice, RunNotice } from './Notice';
import { count, dayName, modeText, planReasonText, previewReasonsText, previewReasonText, runName } from './words';
import './Reads.css';
import './NextPlan.css';

type Props = {
  rowId: string;
  /** The audit whose saved plan this is. */
  runId: string;
  /** The repo's runs, for the days of this audit and of the one the plan is compared with. */
  runs: RunListItem[];
  /** The plan's shard count, which its preview summary holds and `/next` does not. */
  shards: number | null;
  back: { href: string; label: string };
  /** The tab and the dimension of the list, held by the page's address so a reload and a copied link keep them. */
  filter: PlanQuery;
  onFilter(patch: PlanQuery): void;
  /** Say how a later audit's actual plan came out. Only the page of one audit does. */
  compare?: boolean;
  /** The link to this audit's report, for the notices that offer it. */
  report: ReactNode;
  refresh: string;
  today: string;
};

const PICKED: PlanBucket[] = ['changed', 'dependents', 'unread', 'stale', 'sample'];
const TOTALS: PlanBucket[] = [...PICKED, 'deferred', 'skipped'];
const TABS = [['picked', 'Picked'], ['deferred', 'Deferred'], ['skipped', 'Skipped']] as const;
type Tab = (typeof TABS)[number][0];

const sum = (totals: Record<PlanBucket, number>, buckets: PlanBucket[]) => buckets.reduce((n, b) => n + totals[b], 0);
const many = (n: number, one: string) => `${count(n)} ${n === 1 ? one : `${one}s`}`;

function Fact({ value, label }: { value: string; label: string }) {
  return (
    <div>
      <b>{value}</b>
      <span>{label}</span>
    </div>
  );
}

/** “incremental · tests census only”; where the dimensions' modes differ, each mode with its count. */
function modes(dimensions: CoverageNext['assumptions']['dimensions']): string {
  const read = dimensions.filter((d) => !d.censusOnly);
  const byMode = [...new Set(read.flatMap((d) => d.mode ?? []))].map((mode) => ({ mode, n: read.filter((d) => d.mode === mode).length }));
  const words = byMode.length === 1 ? modeText(byMode[0].mode) : byMode.map((m) => `${m.n} ${modeText(m.mode)}`).join(' · ');
  const census = dimensions.filter((d) => d.censusOnly).map((d) => d.dim);
  return [words, census.length > 0 && `${census.join(', ')} census only`].filter(Boolean).join(' · ');
}

/** The pane's fixed part: the way back, what the plan assumed and, when it was saved, its numbers. */
function PlanHead({ plan, props }: { plan: CoverageNext; props: Props }) {
  const { runId, runs, shards, back, compare, today } = props;
  const { totals, files, charge, overlap, newFiles, comparison, assumptions } = plan;
  const byId = new Map(runs.map((r) => [r.runId, r]));
  const run = byId.get(runId);
  const other = comparison && byId.get(comparison.runId);
  const read = assumptions.dimensions.filter((d) => !d.censusOnly).length;
  return (
    <section className="pane cv-pane" aria-label="Next run">
      <div className="cv-title">
        <a className="chip cv-chip" href={back.href}>
          {back.label}
        </a>
        <span className="cv-pt">Next run</span>
        <span className="sm muted">
          what a deep audit would read, planned when the run of {run ? runName(run.runDay, run.runId, run.imported, today) : runId} ended
        </span>
        <span className="cv-sp" />
        {compare && comparison && (
          <span className={`pill ${comparison.result === 'match' ? 'g' : 'a'}`}>
            {comparison.result === 'match' ? 'Matches' : 'Differs from'} the run of {other ? dayName(other.runDay, today) : comparison.runId}
            {comparison.result === 'differ' && comparison.differingFiles > 0 && ` · ${many(comparison.differingFiles, 'file')}`}
          </span>
        )}
      </div>
      {!totals && (
        <div className="rd-note a sm" role="alert">
          <span className="dot a" />
          <span>
            <b>There is no preview for this run.</b>{' '}
            {assumptions.reasons.length > 0 && `${previewReasonsText(assumptions.reasons, assumptions.previewStatus)} `}
            The next deep audit plans on its own when it starts.
          </span>
        </div>
      )}
      {totals &&
        assumptions.reasons.map((r) => (
          <div key={`${r.dim}|${r.code}`} className="rd-note a sm">
            <span className="dot a" />
            <span>
              {r.dim !== null && `No preview for ${r.dim}. `}
              {previewReasonText(r.code, assumptions.previewStatus)}
            </span>
          </div>
        ))}
      {totals && (
        <ul className="cv-tiles">
          <li className="k">
            <b>{count(sum(totals, PICKED))}</b>
            <span>picked</span>
          </li>
          {TOTALS.map((bucket) => (
            <li key={bucket} className={totals[bucket] === 0 ? 'z' : undefined}>
              <b>{count(totals[bucket])}</b>
              <span>{bucket}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="rd-kv">
        {files !== null && <Fact value={many(files, 'file')} label="to read, each counted once" />}
        {charge !== null && <Fact value={`${shards === null ? '' : `${many(shards, 'shard')} · `}${count(charge)} units`} label="charge" />}
        {overlap && <Fact value={`${count(overlap.seenLines)} lines`} label="already seen, may be read again" />}
        {overlap && <Fact value={many(overlap.multiShardFiles, 'file')} label="given to two shards" />}
        {newFiles !== null && <Fact value={many(newFiles, 'file')} label="with no earlier ledger entry" />}
        {totals && assumptions.dimensions.length > 0 && <Fact value={many(read, 'dimension')} label={modes(assumptions.dimensions)} />}
      </div>
      <p className="xs muted">
        {totals && 'The numbers in the tiles count a file once per dimension. '}
        Fixed when this run ended: later edits, merges and audits do not change it.
      </p>
    </section>
  );
}

/** What this run's ledger holds for the file: ledger credit, not observed reads. */
function ledger({ ledgerLines, lines, disposition }: Transition): string {
  if (disposition === null && !ledgerLines) return 'no entry';
  const held = ledgerLines === null || lines === null ? null : `${count(ledgerLines)} of ${count(lines)} lines`;
  return [held, disposition].filter(Boolean).join(' · ');
}

function TransitionTable({ items }: { items: Transition[] }) {
  return (
    <div className="cv-scroll" role="region" aria-label="Transitions table" tabIndex={0}>
      <table className="cv-table" aria-label="Transitions">
        <thead>
          <tr>
            <th>File</th>
            <th>Dimension</th>
            <th>Ledger after this run</th>
            <th>Next run</th>
            <th className="r">Shard</th>
            <th>Why</th>
          </tr>
        </thead>
        <tbody>
          {items.map((t) => (
            <tr key={`${t.fileKey}|${t.dim}`}>
              <td className="mono">{t.path}</td>
              <td>{t.dim}</td>
              <td>{ledger(t)}</td>
              <td>
                <b>{t.next ?? '–'}</b>
              </td>
              <td className="r">{t.shard ?? '–'}</td>
              <td className="muted">{planReasonText(t.reason)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The command that checks the saved preview without the board; its result shows in the terminal. */
function Check({ command }: { command: string }) {
  const { ref, failed, copy } = useCopy<HTMLElement>(command);
  return (
    <section className="pane cv-pane" aria-label="Check the preview">
      <div className="cv-title">
        <span className="cv-pt">Check it yourself</span>
        <span className="sm muted">
          Runs no agents. Set <code className="cv-code">AUDIT</code> to the installed audit skill directory.
        </span>
      </div>
      <div className="cv-cmd">
        <code ref={ref}>{command}</code>
        <button type="button" onClick={copy}>
          Copy
        </button>
      </div>
      {failed && (
        <p className="xs" role="status">
          Copy failed: the command is selected, press Ctrl+C.
        </p>
      )}
      <p className="xs muted">Exit 0: agrees. 1: differs. 2: stale or unavailable.</p>
    </section>
  );
}

/** Next run: the plan an audit saved when it ended. It is asked for only while this page is open. Keyed by the row and run, so nothing outlives them. */
export function NextPlan(props: Props) {
  const { rowId, runId, filter, onFilter, report, refresh } = props;
  const tab: Tab = filter.bucket ?? 'picked';
  const dim = filter.planDim;
  const answer = useCoverage('next', rowId, runId, { dim, bucket: tab }, { refresh });
  const { data, error } = answer;
  // The filters narrow only the list, so the plan's own part stays while a new one is on its way.
  const held = useRef<CoverageNext>();
  if (data && isReadable(data.status)) held.current = data;

  if (isUnavailable(error)) return <Notice alert title={error.message} onRetry={answer.retry} />;
  if (error instanceof ApiDownError) return <ApiDown error={error} onRetry={answer.retry} />;
  if (data && !isReadable(data.status)) return <RunNotice page="plan" answer={data} report={report} onRetry={answer.retry} />;
  const plan = data ?? held.current;
  if (!plan)
    return (
      error && (
        <p className="cv-state" role="alert">
          {error.message}
        </p>
      )
    );

  const { totals } = plan;
  const list = data?.transitions;
  const left = list ? list.total - list.items.length : 0;
  // The whole plan's counts: under a dimension they would read as that dimension's.
  const tabCount = (t: Tab) => (totals && dim === undefined ? (t === 'picked' ? sum(totals, PICKED) : totals[t]) : null);
  return (
    <>
      <PlanHead plan={plan} props={props} />
      {totals && (
        <section className="pane cv-pane" aria-label="Transitions">
          <div className="cv-title">
            <span className="cv-pt">File by file</span>
            <Segmented<Tab>
              label="Files of the next run"
              items={TABS.map(([key, label]) => ({ key, label, count: tabCount(key) ?? undefined }))}
              value={tab}
              onChange={(t) => onFilter({ bucket: t === 'picked' ? undefined : t })}
            />
            <span className="cv-sp" />
            <DimensionChip value={dim} dims={plan.assumptions.dimensions.filter((d) => !d.censusOnly).map((d) => d.dim)} onPick={(d) => onFilter({ planDim: d })} />
          </div>
          {list && list.items.length > 0 && <TransitionTable items={list.items} />}
          {list && list.items.length === 0 && <p className="sm muted">No files match.</p>}
          {error && (
            <p className="sm" role="alert">
              {error.message}
            </p>
          )}
          {list && list.items.length > 0 && (
            <div className="cv-foot sm muted">
              <ShowMore left={left} loading={answer.loadingMore} onMore={answer.loadMore} />
              <span>{left > 0 ? `${count(list.items.length)} of ${count(list.total)}` : `${count(list.total)} in the list`}</span>
            </div>
          )}
        </section>
      )}
      {plan.verificationCommand !== null && <Check command={plan.verificationCommand} />}
    </>
  );
}
