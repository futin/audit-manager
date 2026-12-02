import { useEffect, useState } from 'react';
import { ERROR_CODES } from '../../../../shared/errors';
import type { Meta, RowSummary, RunDetail, RunListItem } from '../../../../shared/types';
import { DatePicker, type DatePickerChange, type DatePickerPreset } from '../../components/DatePicker';
import { ApiDownError, ApiError, getJson, isAbort } from '../../lib/api';
import { formatDay, formatDayFull, todayLocal } from '../../lib/dates';
import { bareRowText } from '../../lib/rows';
import { routeHref } from '../../lib/route';
import { Facts } from './Facts';
import { Findings } from './Findings';
import { RepoHeader } from './RepoHeader';
import { ReportCards } from './ReportCards';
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

const go = (runId: string, rowId: string) => {
  window.location.hash = routeHref({ view: 'run', rowId, runId });
};

function RunPicker({ detail, runs, rowId, today }: { detail: RunDetail; runs: RunListItem[]; rowId: string; today: string }) {
  const days = new Set(runs.map((r) => r.runDay));
  const byPreset: { id: string; label: string; run: RunListItem }[] = [];
  const latest = runs[runs.length - 1];
  const previous = runs[runs.length - 2];
  if (latest) byPreset.push({ id: 'latest', label: 'Latest run', run: latest });
  if (previous) byPreset.push({ id: 'previous', label: 'Previous run', run: previous });
  if (runs[0]) byPreset.push({ id: 'first', label: 'First run', run: runs[0] });
  const presets: DatePickerPreset[] = byPreset.map((p) => ({ id: p.id, label: p.label, hint: formatDay(p.run.runDay, today) }));

  const onChange = (change: DatePickerChange) => {
    if (change.kind === 'preset') {
      const hit = byPreset.find((p) => p.id === change.id);
      if (hit) go(hit.run.runId, rowId);
    } else if (change.kind === 'day') {
      // `runs` is oldest first, so the last match is the newest run of that day.
      const hit = [...runs].reverse().find((r) => r.runDay === change.day);
      if (hit) go(hit.runId, rowId);
    }
  };

  return (
    <DatePicker
      mode="single"
      value={detail.runDay}
      onChange={onChange}
      presets={presets}
      isSelectable={(day) => days.has(day)}
      label={[formatDayFull(detail.runDay), detail.run.tier, detail.run.commit ? detail.run.commit.slice(0, 7) : null].filter(Boolean).join(' · ')}
      today={today}
      activePresetId={byPreset.find((p) => p.run.runId === detail.run.runId)?.id}
    />
  );
}

/** One audited repo's page: header, facts, report cards, findings, and what the run did not cover (a collapsed section). */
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
      ([detail, runs]) => live && setState({ key, loaded: { detail, runs } }),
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
  const header = (line?: string, picker?: React.ReactNode, id?: string) => <RepoHeader row={row} runId={id} active="run" line={line} picker={picker} />;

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
  const line = [formatDay(detail.runDay, today), run.tier, run.commit ? run.commit.slice(0, 7) : null].filter(Boolean).join(' · ');
  return (
    <section className="rv" data-view="run">
      {header(line, <RunPicker detail={detail} runs={runs} rowId={rowId} today={today} />, run.runId)}
      <Facts detail={detail} rowId={rowId} today={today} />
      <ReportCards run={run} meta={meta} />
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
