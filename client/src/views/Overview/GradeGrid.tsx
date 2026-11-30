import type { Meta, RowSummary } from '../../../../shared/types';
import { tierMode } from '../../../../shared/derive';
import { formatDay, isStale } from '../../lib/dates';
import { routeHref } from '../../lib/route';
import { vsPrior } from '../../lib/rows';

const GRADE_CLASS: Record<string, string> = { A: 'gG', B: 'gG', C: 'gC', D: 'gD', F: 'gF' };
const SHORT: Record<string, string> = { architecture: 'arch' };

function Grade({ grade, big }: { grade: string | null | undefined; big?: boolean }) {
  return <span className={`gr${big ? ' big' : ''} ${(grade && GRADE_CLASS[grade]) || 'gN'}`}>{grade ?? '–'}</span>;
}

function Unreadable({ row }: { row: RowSummary }) {
  if (row.unreadable.length === 0) return null;
  return (
    <span className="pill" title={row.unreadable.map((u) => `${u.file}: ${u.cause}`).join('\n')}>
      {row.unreadable.length} unreadable
    </span>
  );
}

const display = (row: RowSummary) => (row.scope ? `${row.name} › ${row.scope}` : row.name);

function open(id: string) {
  window.location.hash = routeHref({ view: 'run', rowId: id });
}

function AuditedRow({ row, dims, staleDays, today }: { row: RowSummary; dims: string[]; staleDays: number; today: string }) {
  const latest = row.latest!;
  const delta = vsPrior(row);
  return (
    <div
      className="g-row g-open"
      role="row"
      tabIndex={0}
      aria-label={display(row)}
      onClick={() => open(row.id)}
      onKeyDown={(e) => e.key === 'Enter' && open(row.id)}
    >
      <div className="c g-name" role="cell">
        <a href={routeHref({ view: 'run', rowId: row.id })}>{display(row)}</a>
        {isStale(latest.runDay, staleDays, today) && <span className="pill a">stale</span>}
        <Unreadable row={row} />
      </div>
      <div className="c" role="cell">
        <Grade grade={latest.overall.grade} big />
      </div>
      {dims.map((d) => (
        <div className="c" role="cell" key={d}>
          <Grade grade={latest.grades[d]} />
        </div>
      ))}
      <div className="c mono" role="cell">
        <span className={latest.open.C > 0 ? 'crit' : undefined}>{latest.open.C}</span>
        {' · '}
        {latest.open.I}
        {' · '}
        {latest.open.M}
      </div>
      <div className="c sm" role="cell">
        <span>
          {formatDay(latest.runDay, today)}
          <br />
          <span className="muted xs">{tierMode(latest.mode)}</span>
        </span>
      </div>
      <div className="c sm" role="cell">
        <span className={delta.dir}>{delta.text}</span>
      </div>
    </div>
  );
}

function BareRow({ row }: { row: RowSummary }) {
  const text =
    row.state === 'folder-not-found'
      ? `folder not found — ${row.path}`
      : row.mdOnly > 0
        ? `registered · ${row.mdOnly} markdown-only report${row.mdOnly === 1 ? '' : 's'}, no run record — shows here after its next /audit`
        : 'registered · no run record — shows here after its next /audit';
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

/** "Grades by repo": one line per board row, in the order given. */
export function GradeGrid({ rows, meta, staleDays, today }: { rows: RowSummary[]; meta: Meta; staleDays: number; today: string }) {
  const dims = meta.dimensions;
  const cols = `minmax(210px,1.6fr) 64px repeat(${dims.length},52px) 120px 118px 92px`;
  return (
    <div className="scroll">
      <div className="grid" role="table" aria-label="Latest grade per dimension" style={{ ['--cols' as string]: cols }}>
        <div className="g-row g-head" role="row">
          <div className="h" role="columnheader">Repo</div>
          <div className="h" role="columnheader">Overall</div>
          {dims.map((d) => (
            <div className="h" role="columnheader" key={d} title={d}>
              {SHORT[d] ?? d}
            </div>
          ))}
          <div className="h" role="columnheader">Open C · I · M</div>
          <div className="h" role="columnheader">Last run</div>
          <div className="h" role="columnheader">vs prior</div>
        </div>
        {rows.map((r) => (r.state === 'ok' && r.latest ? <AuditedRow key={r.id} row={r} dims={dims} staleDays={staleDays} today={today} /> : <BareRow key={r.id} row={r} />))}
      </div>
    </div>
  );
}
