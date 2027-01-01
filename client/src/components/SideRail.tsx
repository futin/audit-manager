import { useEffect, useState } from 'react';
import { VersionChip } from 'ui-kit';
import { useNarrow } from '../hooks/useNarrow';
import { gradeClass } from '../lib/grades';
import type { Meta, RowSummary } from '../../../shared/types';
import { routeHref, useOverviewHref, type Route } from '../lib/route';

function GradeLetter({ grade }: { grade: string | null | undefined }) {
  return <span className={`gr sm ${gradeClass(grade)}`}>{grade ?? '–'}</span>;
}

/** The version chip's data: ui-kit's `chipLabel` label, the unseen-release dot, and what a click does. `null` while no tag can be placed. */
export type RailReleases = { label: string; dot: boolean; onOpen: () => void } | null;

/**
 * The phone bar's hide-on-scroll: away on a downward scroll, back on the first upward one, and in place while the menu hanging off it is open. Moves of 4 px
 * or less count for nothing: iOS reports sub-pixel ones while the top of a page bounces, and the bar would flicker.
 */
function useBarHidden(narrow: boolean, menuOpen: boolean): boolean {
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    setHidden(false);
    if (!narrow || menuOpen) return;
    let last = window.scrollY;
    const onScroll = () => {
      const y = window.scrollY;
      if (y > last + 4) setHidden(true);
      else if (y < last - 4) setHidden(false);
      last = y;
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, [narrow, menuOpen]);
  return hidden;
}

/**
 * The shell's left rail. `rows` arrive in the Overview's current sort order, so the rail follows it. The version chip is ui-kit's and comes from the
 * shell's `useWhatsNew` (git tags via `/api/releases`), never from `/api/meta`; with no tag, or a failed read, there is no chip and the rest of the foot
 * stays as it is.
 *
 * On a phone it is backlog-manager's top bar instead: the brand and a ☰ button, with the links and the foot in a menu that drops out of it. Anything chosen
 * there closes it.
 */
export function SideRail({ rows, meta, route, releases = null }: { rows: RowSummary[]; meta: Meta | null; route: Route; releases?: RailReleases }) {
  const activeRow = 'rowId' in route ? route.rowId : null;
  const overviewHref = useOverviewHref();
  const narrow = useNarrow();
  const [menuOpen, setMenuOpen] = useState(false);
  const closeMenu = () => setMenuOpen(false);
  const hidden = useBarHidden(narrow, menuOpen);
  const brand = (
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
  );
  return (
    <nav className="rail" aria-label="Main" data-hidden={hidden ? 'true' : undefined}>
      {narrow ? (
        <div className="rail-bar">
          {brand}
          <button type="button" className="rail-menu" aria-label="Menu" aria-expanded={menuOpen} onClick={() => setMenuOpen((open) => !open)}>
            ☰
          </button>
        </div>
      ) : (
        brand
      )}
      {(!narrow || menuOpen) && (
        <>
          <div className="rail-group">
            <a className={`rail-link${route.view === 'overview' ? ' on' : ''}`} href={overviewHref} onClick={closeMenu}>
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
                <a key={r.id} className={`rail-sublink${activeRow === r.id ? ' on' : ''}`} href={routeHref({ view: 'state', rowId: r.id })} onClick={closeMenu}>
                  <GradeLetter grade={r.repoState?.overall.grade} />
                  <span className="rail-sublabel">{r.name}</span>
                  {r.latest && r.latest.open.C > 0 && <span className="pill r">{r.latest.open.C} Crit</span>}
                </a>
              ))}
            </div>
          )}
          <div className="rail-rule" />
          <a className={`rail-link${route.view === 'settings' ? ' on' : ''}`} href={routeHref({ view: 'settings' })} onClick={closeMenu}>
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
            {releases && (
              <VersionChip
                label={releases.label}
                dot={releases.dot}
                narrow={narrow}
                onClick={() => {
                  releases.onOpen();
                  closeMenu();
                }}
              />
            )}
            {meta && <span className="rail-registry">registry · {meta.registryCount === null ? 'not readable' : `${meta.registryCount} repos`}</span>}
          </div>
        </>
      )}
    </nav>
  );
}
