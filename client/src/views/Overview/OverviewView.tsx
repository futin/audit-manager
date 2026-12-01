import { BOARD_SETTING_VALUES } from '../../../../shared/settings';
import type { Meta, RowSummary } from '../../../../shared/types';
import { formatDay, todayLocal } from '../../lib/dates';
import { SORT_LABELS, sortRows, type OverviewSort } from '../../lib/rows';
import { bandLegend, gradeClass } from '../../lib/grades';
import { GradeGrid } from './GradeGrid';
import { Kpis } from './Kpis';
import './Overview.css';

export type OverviewProps = {
  rows: RowSummary[];
  meta: Meta;
  staleDays: number;
  sort: OverviewSort;
  onSort: (sort: OverviewSort) => void;
  /** The browser's local day; a prop so a test can pin it. */
  today?: string;
};

export function OverviewView({ rows, meta, staleDays, sort, onSort, today = todayLocal() }: OverviewProps) {
  const audited = rows.filter((r) => r.latest);
  const newestDay = audited.reduce<string | null>((best, r) => (best === null || r.latest!.runDay > best ? r.latest!.runDay : best), null);
  const subtitle =
    `${rows.length} ${rows.length === 1 ? 'repo' : 'repos'} registered · ${audited.length} with a run record` +
    (newestDay ? ` · newest audit ${formatDay(newestDay, today)}` : '');
  const sorted = sortRows(rows, sort);

  return (
    <section className="overview" data-view="overview">
      <div className="ov-head">
        <div>
          <h1 className="ov-title">Overview</h1>
          <div className="sm muted">{subtitle}</div>
        </div>
        <div className="seg" role="group" aria-label="Sort">
          {BOARD_SETTING_VALUES.overviewSort.map((s) => (
            <button key={s} type="button" className={sort === s ? 'on' : undefined} aria-pressed={sort === s} onClick={() => onSort(s)}>
              {SORT_LABELS[s]}
            </button>
          ))}
        </div>
      </div>

      {rows.length === 0 ? (
        <p className="ov-empty">No repos yet. A repo appears here after its first /audit.</p>
      ) : (
        <>
          <Kpis rows={rows} staleDays={staleDays} today={today} />
          <section className="pane" aria-label="Grades by repo">
            <div className="pane-head">
              <h2 className="pane-title">Grades by repo</h2>
              <span className="sm muted">latest run of each · overall health score 0–100 · open counts are Critical · Important · Minor</span>
            </div>
            <GradeGrid rows={sorted} meta={meta} staleDays={staleDays} today={today} />
          </section>
          <div className="legend">
            {/* The legend's chips: the letter that stands for each score band, and the band's edge, from the served bands. */}
            {bandLegend(meta.bands).map(({ letter, label }) => (
              <span className="lg" key={letter}>
                <span className={`gr sm ${gradeClass(letter)}`}>{letter}</span>
                {label}
              </span>
            ))}
            <span className="lg"><span className="gr sm gN">–</span>dimension not run (skipped by recon)</span>
            <span className="lg-end">Row opens the repo's latest run</span>
          </div>
        </>
      )}
    </section>
  );
}
