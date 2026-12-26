import type { DimCell, Meta, RowSummary } from '../../../../shared/types';
import { gradeClass } from '../../lib/grades';
import { formatDay, isStale } from '../../lib/dates';
import { routeHref } from '../../lib/route';
import { opensRow } from '../../lib/rowOpens';
import { bareRowText, staleLabel, vsPrior } from '../../lib/rows';
import { ageOf, ageText } from '../State/age';

const SHORT: Record<string, string> = { architecture: 'arch', dependencies: 'deps' };

function Grade({ grade, big }: { grade: string | null | undefined; big?: boolean }) {
  return <span className={`gr${big ? ' big' : ''} ${gradeClass(grade)}`}>{grade ?? '–'}</span>;
}

/** `21 days ago`, `1 day ago`, `today`: the State view's age words. */
function ago(runDay: string, today: string): string {
  const days = ageOf(runDay, today);
  return days === 0 ? 'today' : `${ageText(days)} ago`;
}

/** One dimension's cell: its latest measurement's letter, ringed when stale; the title names the date, depth and files changed since. */
function DimGrade({ dim, cell, staleDays, today }: { dim: string; cell: DimCell | null | undefined; staleDays: number; today: string }) {
  if (!cell) return <span className="gr gN" title={`${dim} · never measured`}>–</span>;
  if (cell.status === 'not-applicable') return <span className="gr gN" title={`${dim} · not measured — ${cell.reason}`}>–</span>;
  const stale = isStale(cell.runDay, staleDays, today);
  const changed = cell.changedSince === null ? '– files' : cell.changedSince === 1 ? '1 file' : `${cell.changedSince} files`;
  const when = `measured ${formatDay(cell.runDay, today)}, ${ago(cell.runDay, today)}`;
  const title = `${dim} · ${cell.grade} ${cell.score} · ${cell.depth} · ${when} · ${changed} changed since${stale ? ' · stale' : ''}`;
  return (
    <span className={`gr ${gradeClass(cell.grade)}${stale ? ' g-stale' : ''}`} title={title}>
      {cell.grade}
    </span>
  );
}

function Unreadable({ row }: { row: RowSummary }) {
  if (row.unreadable.length === 0) return null;
  return (
    <span className="pill" title={row.unreadable.map((u) => `${u.file}: ${u.cause}`).join('\n')}>
      {row.unreadable.length} unreadable
    </span>
  );
}

// The registry names a scoped entry `brick › apps/web` already, so the name is shown as it is.
const display = (row: RowSummary) => row.name;

function open(id: string) {
  window.location.hash = routeHref({ view: 'state', rowId: id });
}

function AuditedRow({ row, dims, staleDays, today }: { row: RowSummary; dims: string[]; staleDays: number; today: string }) {
  const latest = row.latest!;
  const state = row.repoState!;
  const delta = vsPrior(row);
  const stale = staleLabel(row, staleDays, today);
  const last = state.lastMeasured;
  return (
    <div
      className="g-row g-open"
      role="row"
      tabIndex={0}
      aria-label={display(row)}
      onClick={(e) => opensRow(e) && open(row.id)}
      onKeyDown={(e) => opensRow(e) && open(row.id)}
    >
      <div className="c g-name" role="cell">
        <a href={routeHref({ view: 'state', rowId: row.id })}>{display(row)}</a>
        {stale && <span className="pill a">{stale}</span>}
        <Unreadable row={row} />
      </div>
      <div className="c" role="cell">
        <Grade grade={state.overall.grade} big />
        {state.overall.score !== null && <span className="g-score">{state.overall.score}</span>}
      </div>
      {dims.map((d) => (
        <div className="c" role="cell" key={d}>
          <DimGrade dim={d} cell={state.dims[d]} staleDays={staleDays} today={today} />
        </div>
      ))}
      <div className="c mono" role="cell">
        {/* One flex item: as loose text nodes the flex container trims the spaces beside the first span. */}
        <span>
          <span className={latest.open.C > 0 ? 'crit' : undefined}>{latest.open.C}</span>
          {' · '}
          {latest.open.I}
          {' · '}
          {latest.open.M}
        </span>
      </div>
      <div className="c sm" role="cell">
        <span>
          {formatDay(last.runDay, today)}
          <br />
          <span className="muted xs">{[...(last.modeLabel === '–' ? [] : [last.modeLabel]), ...(last.dims ? [last.dims.join(', ')] : [])].join(' · ')}</span>
        </span>
      </div>
      <div className="c sm" role="cell">
        {delta && <span className={delta.dir}>{delta.text}</span>}
      </div>
    </div>
  );
}

function BareRow({ row }: { row: RowSummary }) {
  const text = bareRowText(row);
  return (
    <div className="g-bare" role="row" aria-label={display(row)}>
      <span className="g-bare-name" role="cell">
        {display(row)}
      </span>
      <span className="sm muted" role="cell">
        {text}
      </span>
      <Unreadable row={row} />
    </div>
  );
}

/** "Current state by repo": one line per board row, in the order given, each drawn from the repo's state. */
export function GradeGrid({ rows, meta, staleDays, today }: { rows: RowSummary[]; meta: Meta; staleDays: number; today: string }) {
  const dims = meta.dimensions;
  // Every column takes a share of the spare width, Repo's capped at 300px: with Repo the only flexible track, a full-screen board pushed the grades
  // and the dates to the far right edge, a screen's width away from the name they belong to.
  const cols = `minmax(170px,300px) minmax(84px,1.2fr) repeat(${dims.length},minmax(46px,1fr)) minmax(104px,1.4fr) minmax(118px,1.6fr) minmax(118px,1.6fr)`;
  return (
    <div className="scroll">
      <div className="grid" role="table" aria-label="Current grade per dimension" style={{ ['--cols' as string]: cols }}>
        <div className="g-row g-head" role="row">
          <div className="h" role="columnheader">Repo</div>
          <div className="h" role="columnheader">Overall</div>
          {dims.map((d) => (
            <div className="h" role="columnheader" key={d} title={d}>
              {SHORT[d] ?? d}
            </div>
          ))}
          <div className="h" role="columnheader">Open C · I · M</div>
          <div className="h" role="columnheader">Last measured</div>
          <div className="h" role="columnheader">vs prior state</div>
        </div>
        {rows.map((r) => (r.state === 'ok' && r.latest && r.repoState ? <AuditedRow key={r.id} row={r} dims={dims} staleDays={staleDays} today={today} /> : <BareRow key={r.id} row={r} />))}
      </div>
    </div>
  );
}
