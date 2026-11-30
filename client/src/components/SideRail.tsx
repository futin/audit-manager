import { VersionChip } from 'ui-kit';
import type { Meta, RowSummary } from '../../../shared/types';
import { routeHref, type Route } from '../lib/route';

const GRADE_CLASS: Record<string, string> = { A: 'gG', B: 'gG', C: 'gC', D: 'gD', F: 'gF' };

function GradeLetter({ grade }: { grade: string | null | undefined }) {
  return <span className={`gr sm ${(grade && GRADE_CLASS[grade]) || 'gN'}`}>{grade ?? '–'}</span>;
}

const noop = () => {};

/** The shell's left rail. `rows` arrive in the Overview's current sort order, so the rail follows it. */
export function SideRail({ rows, meta, route }: { rows: RowSummary[]; meta: Meta | null; route: Route }) {
  const activeRow = route.view === 'run' || route.view === 'trends' ? route.rowId : null;
  return (
    <nav className="rail" aria-label="Main">
      <div className="rail-brand">
        <span className="tile tile-brand">
          <svg className="i" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 2.5 13 4.5v3.6c0 2.9-2.1 4.8-5 5.4-2.9-.6-5-2.5-5-5.4V4.5z" />
            <path d="m5.8 8 1.6 1.6L10.4 6.6" />
          </svg>
        </span>
        <div className="rail-brand-text">
          <span className="rail-name">audit manager</span>
          <span className="rail-kicker">this machine</span>
        </div>
      </div>
      <div className="rail-group">
        <a className={`rail-link${route.view === 'overview' ? ' on' : ''}`} href={routeHref({ view: 'overview' })}>
          <span className="tile tile-on">
            <svg className="i" viewBox="0 0 16 16" aria-hidden="true">
              <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" />
              <rect x="9" y="2.5" width="4.5" height="4.5" rx="1" />
              <rect x="2.5" y="9" width="4.5" height="4.5" rx="1" />
              <rect x="9" y="9" width="4.5" height="4.5" rx="1" />
            </svg>
          </span>
          <span className="rail-label">Overview</span>
          <span className="pill">{rows.length}</span>
        </a>
      </div>
      {rows.length > 0 && (
        <div className="rail-sub">
          {rows.map((r) => (
            <a key={r.id} className={`rail-sublink${activeRow === r.id ? ' on' : ''}`} href={routeHref({ view: 'run', rowId: r.id })}>
              <GradeLetter grade={r.latest?.overall.grade} />
              <span className="rail-sublabel">{r.name}</span>
              {r.latest && r.latest.open.C > 0 && <span className="pill r">{r.latest.open.C} Crit</span>}
            </a>
          ))}
        </div>
      )}
      <div className="rail-rule" />
      <a className={`rail-link${route.view === 'settings' ? ' on' : ''}`} href={routeHref({ view: 'settings' })}>
        <span className="tile">
          <svg className="i" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M3 5h6M12 5h1M3 11h1M7 11h6" />
            <circle cx="10.5" cy="5" r="1.5" />
            <circle cx="5.5" cy="11" r="1.5" />
          </svg>
        </span>
        <span className="rail-label">Settings</span>
      </a>
      <div className="rail-foot">
        {meta && <span className="dot g" aria-hidden="true" />}
        {meta && <VersionChip label={`v${meta.version}`} dot={false} onClick={noop} />}
        {meta && <span className="rail-registry">registry · {meta.registryCount} repos</span>}
      </div>
    </nav>
  );
}
