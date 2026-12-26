import type { RowSummary } from '../../../../shared/types';
import { staleDims } from '../../lib/dates';

const names = (rows: RowSummary[]) => rows.map((r) => r.name).join(' · ');

/** The four cards above the grid. Open counts come from rows that have a newest record; the Stale dimensions card reads every row's `repoState`. */
export function Kpis({ rows, staleDays, today }: { rows: RowSummary[]; staleDays: number; today: string }) {
  const audited = rows.filter((r) => r.latest);
  const noRecord = rows.filter((r) => r.state === 'no-run-record');
  const unread = rows.filter((r) => r.state === 'unreadable');
  const missing = rows.filter((r) => r.state === 'folder-not-found');
  const withCrit = audited.filter((r) => r.latest!.open.C > 0);
  const withImp = audited.filter((r) => r.latest!.open.I > 0);
  const crit = audited.reduce((n, r) => n + r.latest!.open.C, 0);
  const imp = audited.reduce((n, r) => n + r.latest!.open.I, 0);
  // Stale after is per dimension: every measured dimension older than the setting, across all repos.
  const staleByRepo = rows.map((r) => (r.repoState ? staleDims(r.repoState.dims, staleDays, today).stale.length : 0));
  const stale = staleByRepo.reduce((n, k) => n + k, 0);
  const staleRepos = staleByRepo.filter((k) => k > 0).length;

  const unaudited: string[] = [];
  if (noRecord.length) unaudited.push(`${names(noRecord)} ${noRecord.length === 1 ? 'has' : 'have'} no run record yet`);
  if (unread.length) unaudited.push(`${names(unread)} could not be read`);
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
        <div className="kpi-l">Stale dimensions</div>
        <div className="kpi-v">{stale}</div>
        <div className="kpi-s">{`measured over ${staleDays} days ago · ${staleRepos} ${staleRepos === 1 ? 'repo' : 'repos'}`}</div>
      </div>
    </div>
  );
}
