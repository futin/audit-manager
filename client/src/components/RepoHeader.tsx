import type { ReactNode } from 'react';
import type { RowSummary } from '../../../shared/types';
import { routeHref, useOverviewHref } from '../lib/route';

type Props = {
  row: Pick<RowSummary, 'id' | 'name' | 'path' | 'scope'>;
  /** The run the Run link opens; absent means the repo's latest. */
  runId?: string;
  active: 'state' | 'run' | 'trends' | 'coverage';
  /** Under the path: the range summary on Trends; none on State or Run (Run's picker chip carries the run's day, time, tier and commit). */
  line?: ReactNode;
  /** Run's ‹ › and run picker, or Trends' range picker. */
  picker?: ReactNode;
};

/** Crumb, name, `path · scope`, a line slot, a picker slot and the State / Run / Trends / Coverage segment; every repo view shares it. */
export function RepoHeader({ row, runId, active, line, picker }: Props) {
  const overviewHref = useOverviewHref();
  return (
    <header className="rv-head">
      <nav className="rv-crumb sm muted" aria-label="Breadcrumb">
        <a href={overviewHref}>Overview</a> / <span className="rv-crumb-here">{row.name}</span>
      </nav>
      <div className="rv-headrow">
        <div className="rv-who">
          <h1 className="rv-name">{row.name}</h1>
          <div className="mono muted rv-path">
            {row.path} · scope {row.scope || '.'}
          </div>
          {line !== undefined && <div className="sm muted rv-line">{line}</div>}
        </div>
        {picker}
        <nav className="seg" aria-label="Repo views">
          <a className={active === 'state' ? 'on' : undefined} href={routeHref({ view: 'state', rowId: row.id })}>
            State
          </a>
          <a className={active === 'run' ? 'on' : undefined} href={routeHref({ view: 'run', rowId: row.id, ...(runId === undefined ? {} : { runId }) })}>
            Run
          </a>
          <a className={active === 'trends' ? 'on' : undefined} href={routeHref({ view: 'trends', rowId: row.id })}>
            Trends
          </a>
          <a className={active === 'coverage' ? 'on' : undefined} href={routeHref({ view: 'coverage', rowId: row.id })}>
            Coverage
          </a>
        </nav>
      </div>
    </header>
  );
}
