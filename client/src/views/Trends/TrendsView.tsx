import type { Meta, RowSummary, RunListItem, TrendsResponse } from '../../../../shared/types';
import { DatePicker, formatRange, type DatePickerChange } from '../../components/DatePicker';
import { useRowLoad } from '../../hooks/useRowLoad';
import { getJson } from '../../lib/api';
import { formatDay, last30, todayLocal } from '../../lib/dates';
import { bareRowText } from '../../lib/rows';
import { RANGE_PRESETS, rangeQuery, type RangePresetId } from '../../lib/range';
import { routeHref, type RangeValue } from '../../lib/route';
import { LoadError } from '../../components/LoadError';
import { RepoHeader } from '../../components/RepoHeader';
import { DimensionsTable } from './DimensionsTable';
import { LongestOpen } from './LongestOpen';
import { OpenBars } from './OpenBars';
import { TrendTiles } from './TrendTiles';
import './Trends.css';

export type TrendsViewProps = {
  rows: RowSummary[];
  meta: Meta;
  rowId: string;
  /** The route's range; absent means the Board setting. */
  range?: RangeValue;
  /** The Board setting `trendsRange`. */
  defaultRange: RangePresetId;
  /** The browser's local day; a prop so a test can pin it. */
  today?: string;
};

type Loaded = { trends: TrendsResponse; runs: RunListItem[] };

const go = (rowId: string, range: RangeValue) => {
  window.location.hash = routeHref({ view: 'trends', rowId, range });
};

function subtitle(t: TrendsResponse): string {
  let text = `${t.columns.length} of ${t.total} run records shown`;
  if (t.mdOnly > 0) text += ` · ${t.mdOnly} older audits are markdown-only and can't be charted`;
  if (t.unreadable > 0) text += ` · ${t.unreadable} unreadable`;
  return text;
}

/** The chip text once the runs are known: `12 Nov – 29 Nov · 5 runs`, as the mock draws it; until then the preset's name or the custom range. */
function chipLabel(columns: TrendsResponse['columns'] | undefined, fallback: string, today: string): string {
  if (!columns || columns.length === 0) return fallback;
  const first = formatDay(columns[0].runDay, today);
  const last = formatDay(columns[columns.length - 1].runDay, today);
  const n = columns.length;
  return `${first === last ? first : `${first} – ${last}`} · ${n} ${n === 1 ? 'run' : 'runs'}`;
}

/** `runs` is left out while they load and after a failed load: the days are then unknown, not empty, so any range up to today can be applied. */
function RangePicker({ range, runs, rowId, today, columns }: { range: RangeValue; runs?: RunListItem[]; rowId: string; today: string; columns?: TrendsResponse['columns'] }) {
  const days = runs && new Set(runs.map((r) => r.runDay));
  const perDay = new Map<string, number>();
  for (const r of runs ?? []) perDay.set(r.runDay, (perDay.get(r.runDay) ?? 0) + 1);
  const custom = 'from' in range;
  const preset = custom ? undefined : RANGE_PRESETS.find((p) => p.id === range.preset);
  const onChange = (change: DatePickerChange) => {
    if (change.kind === 'preset') go(rowId, { preset: change.id as RangePresetId });
    else if (change.kind === 'range') go(rowId, { from: change.from, to: change.to });
  };
  return (
    <DatePicker
      mode="range"
      value={custom ? range : preset?.id === 'last30d' ? last30(today) : null}
      onChange={onChange}
      presets={RANGE_PRESETS}
      selectableDays={days}
      marks={(day) => perDay.get(day) ?? 0}
      max={today}
      label={chipLabel(columns, custom ? formatRange(range.from, range.to) : (preset?.label ?? ''), today)}
      today={today}
      activePresetId={preset?.id}
    />
  );
}

/** One audited repo's Trends page: grades across runs, open findings per run, and the longest-open findings. */
export function TrendsView({ rows, meta, rowId, range, defaultRange, today = todayLocal() }: TrendsViewProps) {
  const row = rows.find((r) => r.id === rowId);
  const effective: RangeValue = range ?? { preset: defaultRange };
  const query = rangeQuery(effective, today);
  const key = `${rowId}|${query}`;
  // Changes when the row's run set does: a new run moves the latest id, a removed older run the count. A refetch trigger only, never part of `key`, so the
  // old table stays on screen until the new answer arrives.
  const runSet = `${row?.latest?.runId}|${row?.runCount}`;
  const current = useRowLoad<Loaded>(key, row?.state === 'ok', runSet, async (signal) => {
    const base = `/api/rows/${encodeURIComponent(rowId)}`;
    const [trends, runs] = await Promise.all([
      getJson<TrendsResponse>(`${base}/trends?${query}`, { signal }),
      getJson<RunListItem[]>(`${base}/runs`, { signal })
    ]);
    return { trends, runs };
  });

  if (!row) return <p className="tr-state">No such repo.</p>;
  if (row.state !== 'ok') {
    return (
      <section className="tr" data-view="trends">
        <RepoHeader row={row} active="trends" />
        <p className="tr-state muted">{bareRowText(row)}</p>
      </section>
    );
  }

  const header = (line?: string, runs?: RunListItem[], columns?: TrendsResponse['columns']) => (
    <RepoHeader row={row} active="trends" line={line} picker={<RangePicker range={effective} runs={runs} rowId={rowId} today={today} columns={columns} />} />
  );

  if (current && 'error' in current) {
    return (
      <section className="tr" data-view="trends">
        {header()}
        <LoadError error={current.error} onRetry={current.retry} />
      </section>
    );
  }
  if (!current) {
    return (
      <section className="tr" data-view="trends">
        {header()}
      </section>
    );
  }

  const { trends, runs } = current.loaded;
  const latest = trends.columns[trends.columns.length - 1];
  return (
    <section className="tr" data-view="trends">
      {header(subtitle(trends), runs, trends.columns)}
      {current.stale && <LoadError inline error={current.stale.error} onRetry={current.stale.retry} />}
      {trends.columns.length === 0 ? (
        <p className="tr-state muted">No runs in this range.</p>
      ) : (
        <>
          <TrendTiles columns={trends.columns} aging={trends.aging} agingAsOf={trends.agingAsOf} rowId={rowId} today={today} dims={meta.dimensions} />
          <DimensionsTable columns={trends.columns} dims={meta.dimensions} bands={meta.bands} today={today} />
          <OpenBars columns={trends.columns} today={today} />
          <LongestOpen
            items={trends.aging}
            asOf={trends.agingAsOf}
            rowId={rowId}
            latestRunId={latest.runId}
            openNow={latest.open.C + latest.open.I + latest.open.M}
            today={today}
          />
        </>
      )}
    </section>
  );
}
