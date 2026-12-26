import type { BoardSettings, RowSummary } from '../../../shared/types';
import { staleDims } from './dates';

export type OverviewSort = BoardSettings['overviewSort'];

/** The sort control's label for each sort; a `Record` so a new sort value fails to compile until it has one. Listed in `BOARD_SETTING_VALUES` order. */
export const SORT_LABELS: Record<OverviewSort, string> = { worst: 'Worst first', newest: 'Newest measurement', name: 'Name' };

const byName = (a: RowSummary, b: RowSummary) => a.name.localeCompare(b.name);

/** Lowest state overall score first, rows without a score last; ties by open Critical, open Important, name. */
function worst(a: RowSummary, b: RowSummary): number {
  const sa = a.repoState?.overall.score ?? Infinity;
  const sb = b.repoState?.overall.score ?? Infinity;
  if (sa !== sb) return sa < sb ? -1 : 1;
  return (b.latest?.open.C ?? 0) - (a.latest?.open.C ?? 0) || (b.latest?.open.I ?? 0) - (a.latest?.open.I ?? 0) || byName(a, b);
}

const newest = (a: RowSummary, b: RowSummary) => (b.latest?.runId ?? '').localeCompare(a.latest?.runId ?? '') || byName(a, b);

/** `ok` rows in the chosen order, then `no-run-record` and `unreadable` rows, then `folder-not-found` rows, the last two groups by name. Returns a new list. */
export function sortRows(rows: RowSummary[], sort: OverviewSort): RowSummary[] {
  const okRows = rows.filter((r) => r.state === 'ok').sort(sort === 'worst' ? worst : sort === 'newest' ? newest : byName);
  const noRecord = rows.filter((r) => r.state === 'no-run-record' || r.state === 'unreadable').sort(byName);
  const missing = rows.filter((r) => r.state === 'folder-not-found').sort(byName);
  return [...okRows, ...noRecord, ...missing];
}

export type VsPrior = { text: string; dir: 'up' | 'down' | 'eq' };

/**
 * The state's overall against the state after the record before the newest, by the state's `delta`: `↑ D 52 → C 65`, `↓ B 76 → C 65` or `= B 82`.
 * Null — the column shows nothing — when `delta` is null: a repo with one record, or a side with no score.
 */
export function vsPrior(row: RowSummary): VsPrior | null {
  const rs = row.repoState;
  if (!rs || !rs.prior || rs.delta === null) return null;
  const now = `${rs.overall.grade ?? ''} ${rs.overall.score}`.trim();
  const before = `${rs.prior.grade ?? ''} ${rs.prior.score}`.trim();
  if (rs.delta > 0) return { text: `↑ ${before} → ${now}`, dir: 'up' };
  if (rs.delta < 0) return { text: `↓ ${before} → ${now}`, dir: 'down' };
  return { text: `= ${now}`, dir: 'eq' };
}

/** The row pill: `N stale`, or `all stale` when every measured dimension is; null when none is. */
export function staleLabel(row: RowSummary, staleDays: number, today: string): string | null {
  if (!row.repoState) return null;
  const { stale, measured } = staleDims(row.repoState.dims, staleDays, today);
  if (stale.length === 0) return null;
  return stale.length === measured ? 'all stale' : `${stale.length} stale`;
}

/**
 * What a board row says in place of a run: `folder not found — <path>`, what could not be read and why, or the registered text for a row with no run record.
 */
export function bareRowText(row: RowSummary): string {
  if (row.state === 'folder-not-found') return `folder not found — ${row.path}`;
  if (row.state === 'unreadable') {
    const first = row.unreadable[0];
    return first ? `registered · ${first.file}: ${first.cause}` : 'registered · its run records could not be read';
  }
  if (row.mdOnly > 0) return `registered · ${row.mdOnly} markdown-only report${row.mdOnly === 1 ? '' : 's'}, no run record — shows here after its next /audit`;
  return 'registered · no run record — shows here after its next /audit';
}
