import { BOARD_SETTING_VALUES } from '../../../../shared/settings';
import type { BoardSettings, Meta } from '../../../../shared/types';
import type { useBoardSettings } from '../../hooks/useBoardSettings';
import { RANGE_PRESETS } from '../../lib/range';
import { SORT_LABELS } from '../../lib/rows';

/** Server-side board settings. The controls read `settings` (the last loaded or saved value), so a failed save leaves them where they were. */
export function BoardPane({ board, meta }: { board: ReturnType<typeof useBoardSettings>; meta: Meta }) {
  const { settings, source, save, error } = board;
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
        <span className="xs muted mono">database</span>
      </div>
      {settings ? (
        <>
          <div className="st-row st-first">
            <div className="st-grow">
              <label className="st-lt" htmlFor="st-stale">
                Stale after
              </label>
              <div className="xs muted">
                a dimension measured longer ago gets the <span className="pill a">stale</span> tag
              </div>
            </div>
            <select id="st-stale" className="st-select" value={String(settings.staleDays)} onChange={(e) => void save({ staleDays: Number(e.target.value) as BoardSettings['staleDays'] })}>
              {BOARD_SETTING_VALUES.staleDays.map((d) => (
                <option key={d} value={String(d)}>
                  {d} days
                </option>
              ))}
            </select>
          </div>
          <div className="st-row">
            <div className="st-grow">
              <label className="st-lt" htmlFor="st-firm">
                Score is firm at
              </label>
              <div className="xs muted">
                a dimension with fewer files read shows its score <span className="pill a">provisional</span>, and an Improve loop cannot end reached
              </div>
            </div>
            <select id="st-firm" className="st-select" value={String(settings.firmReadPct)} onChange={(e) => void save({ firmReadPct: Number(e.target.value) as BoardSettings['firmReadPct'] })}>
              {BOARD_SETTING_VALUES.firmReadPct.map((p) => (
                <option key={p} value={String(p)}>
                  {p}% read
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
              {BOARD_SETTING_VALUES.overviewSort.map((s) => (
                <button key={s} type="button" className={s === settings.overviewSort ? 'on' : undefined} aria-pressed={s === settings.overviewSort} onClick={() => void save({ overviewSort: s })}>
                  {SORT_LABELS[s]}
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
      {source === 'defaults' && (
        <p className="xs muted" role="status">
          Showing defaults — settings have not loaded from the database.
        </p>
      )}
      {error && (
        <p className="st-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
