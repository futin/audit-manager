import type { BoardSettings, Meta } from '../../../../shared/types';
import type { useBoardSettings } from '../../hooks/useBoardSettings';
import { RANGE_PRESETS } from '../../lib/range';
import type { OverviewSort } from '../../lib/rows';

const STALE_DAYS: BoardSettings['staleDays'][] = [7, 14, 30, 60];
const SORTS: { id: OverviewSort; label: string }[] = [
  { id: 'worst', label: 'Worst first' },
  { id: 'newest', label: 'Newest run' },
  { id: 'name', label: 'Name' }
];

/** Server-side board settings. The controls read `settings` (the last saved value), so a failed save leaves them where they were. */
export function BoardPane({ board, meta }: { board: ReturnType<typeof useBoardSettings>; meta: Meta }) {
  const { settings, save, error } = board;
  return (
    <section className="pane" aria-label="Board">
      <div className="st-head">
        <span className="tile">
          <svg className="i" viewBox="0 0 16 16" aria-hidden="true">
            <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" />
            <rect x="9" y="2.5" width="4.5" height="4.5" rx="1" />
            <rect x="2.5" y="9" width="4.5" height="4.5" rx="1" />
            <rect x="9" y="9" width="4.5" height="4.5" rx="1" />
          </svg>
        </span>
        <span className="st-title">Board</span>
        <span className="st-grow" />
        <span className="xs muted mono">settings.json</span>
      </div>
      {settings ? (
        <>
          <div className="st-row st-first">
            <div className="st-grow">
              <label className="st-lt" htmlFor="st-stale">
                Stale after
              </label>
              <div className="xs muted">
                older latest run gets the <span className="pill a">stale</span> tag
              </div>
            </div>
            <select id="st-stale" className="st-select" value={String(settings.staleDays)} onChange={(e) => void save({ staleDays: Number(e.target.value) as BoardSettings['staleDays'] })}>
              {STALE_DAYS.map((d) => (
                <option key={d} value={String(d)}>
                  {d} days
                </option>
              ))}
            </select>
          </div>
          <div className="st-row">
            <div className="st-grow">
              <div className="st-lt">Overview sort</div>
              <div className="xs muted">order of repos when Overview opens</div>
            </div>
            <div className="seg" role="group" aria-label="Overview sort">
              {SORTS.map((s) => (
                <button key={s.id} type="button" className={s.id === settings.overviewSort ? 'on' : undefined} aria-pressed={s.id === settings.overviewSort} onClick={() => void save({ overviewSort: s.id })}>
                  {s.label}
                </button>
              ))}
            </div>
          </div>
          <div className="st-row">
            <div className="st-grow">
              <label className="st-lt" htmlFor="st-range">
                Trends range
              </label>
              <div className="xs muted">default runs shown on Trends</div>
            </div>
            <select id="st-range" className="st-select" value={settings.trendsRange} onChange={(e) => void save({ trendsRange: e.target.value as BoardSettings['trendsRange'] })}>
              {RANGE_PRESETS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
          </div>
        </>
      ) : (
        <p className="xs muted">Loading…</p>
      )}
      <div className="st-row">
        <div className="st-grow">
          <div className="st-lt">Projects folder</div>
          <div className="xs muted">
            mounted read-only · change in <span className="mono">.env</span>, then restart
          </div>
        </div>
        <span className="mono st-path">{meta.projectsRoot}</span>
      </div>
      {error && (
        <p className="st-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
