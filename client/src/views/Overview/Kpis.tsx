import type { RowSummary } from '../../../../shared/types';
import { isStale } from '../../lib/dates';

const names = (rows: RowSummary[]) => rows.map((r) => r.name).join(' · ');

/** The four cards above the grid. Counts come from rows that have a latest run only. */
export function Kpis({ rows, staleDays, today }: { rows: RowSummary[]; staleDays: number; today: string }) {
  const audited = rows.filter((r) => r.latest);
  const noRecord = rows.filter((r) => r.state === 'no-run-record');
  const missing = rows.filter((r) => r.state === 'folder-not-found');
  const withCrit = audited.filter((r) => r.latest!.open.C > 0);
  const withImp = audited.filter((r) => r.latest!.open.I > 0);
  const crit = audited.reduce((n, r) => n + r.latest!.open.C, 0);
  const imp = audited.reduce((n, r) => n + r.latest!.open.I, 0);
  const stale = audited.filter((r) => isStale(r.latest!.runDay, staleDays, today)).length;

  const unaudited: string[] = [];
  if (noRecord.length) unaudited.push(`${names(noRecord)} ${noRecord.length === 1 ? 'has' : 'have'} no run record yet`);
  if (missing.length) unaudited.push(`${names(missing)} folder not found`);

  return (
    <div className="kpis">
      <div className="kpi">
        <div className="kpi-l">Repos audited</div>
        <div className="kpi-v">
          {audited.length}
          <span className="kpi-of"> / {rows.length}</span>
        </div>
        <div className="kpi-s">{unaudited.length ? unaudited.join(' · ') : 'all audited'}</div>
      </div>
      <div className="kpi">
        <div className="kpi-l">
          <span className="dot dot-red" />
          Open Critical
        </div>
        <div className={`kpi-v${crit > 0 ? ' red' : ''}`}>{crit}</div>
        <div className="kpi-s">{withCrit.length ? names(withCrit) : 'none open'}</div>
      </div>
      <div className="kpi">
        <div className="kpi-l">
          <span className="dot dot-amber" />
          Open Important
        </div>
        <div className="kpi-v">{imp}</div>
        <div className="kpi-s">{`across ${withImp.length} ${withImp.length === 1 ? 'repo' : 'repos'}`}</div>
      </div>
      <div className="kpi">
        <div className="kpi-l">Stale audits</div>
        <div className="kpi-v">{stale}</div>
        <div className="kpi-s">last run over {staleDays} days ago</div>
      </div>
    </div>
  );
}
