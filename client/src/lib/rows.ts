import type { BoardSettings, RowSummary } from '../../../shared/types';

export type OverviewSort = BoardSettings['overviewSort'];

/** The sort control's label for each sort; a `Record` so a new sort value fails to compile until it has one. Listed in `BOARD_SETTING_VALUES` order. */
export const SORT_LABELS: Record<OverviewSort, string> = { worst: 'Worst first', newest: 'Newest run', name: 'Name' };

const byName = (a: RowSummary, b: RowSummary) => a.name.localeCompare(b.name);

/** Lowest state overall score first, rows without a score last; ties by open Critical, open Important, name. */
function worst(a: RowSummary, b: RowSummary): number {
  const sa = a.repoState?.overall.score ?? Infinity;
  const sb = b.repoState?.overall.score ?? Infinity;
  if (sa !== sb) return sa < sb ? -1 : 1;
  return (b.latest?.open.C ?? 0) - (a.latest?.open.C ?? 0) || (b.latest?.open.I ?? 0) - (a.latest?.open.I ?? 0) || byName(a, b);
}

const newest = (a: RowSummary, b: RowSummary) => (b.latest?.runId ?? '').localeCompare(a.latest?.runId ?? '') || byName(a, b);

/** `ok` rows in the chosen order, then `no-run-record` rows, then `folder-not-found` rows, the last two by name. Returns a new array. */
export function sortRows(rows: RowSummary[], sort: OverviewSort): RowSummary[] {
  const okRows = rows.filter((r) => r.state === 'ok').sort(sort === 'worst' ? worst : sort === 'newest' ? newest : byName);
  const noRecord = rows.filter((r) => r.state === 'no-run-record').sort(byName);
  const missing = rows.filter((r) => r.state === 'folder-not-found').sort(byName);
  return [...okRows, ...noRecord, ...missing];
}

export type VsPrior = { text: string; dir: 'up' | 'down' | 'eq' | 'first' };

/**
 * The state's overall against the state after the record before the newest: `↑ D 52 → C 65`, `↓ B 76 → C 65`, `= B 82`, or `first record`. A side with
 * no score shows `–` and ranks below any score.
 */
export function vsPrior(row: RowSummary): VsPrior {
  const prior = row.repoState?.prior;
  if (!row.repoState || !prior) return { text: 'first record', dir: 'first' };
  const { grade, score } = row.repoState.overall;
  const show = (g: string | null, s: number | null) => (s === null ? '–' : `${g ?? ''} ${s}`.trim());
  const delta = (score ?? -1) - (prior.score ?? -1);
  if (delta > 0) return { text: `↑ ${show(prior.grade, prior.score)} → ${show(grade, score)}`, dir: 'up' };
  if (delta < 0) return { text: `↓ ${show(prior.grade, prior.score)} → ${show(grade, score)}`, dir: 'down' };
  return { text: `= ${show(grade, score)}`, dir: 'eq' };
}

/** What a board row says in place of a run: `folder not found — <path>`, or the registered text for a row with no run record. */
export function bareRowText(row: RowSummary): string {
  if (row.state === 'folder-not-found') return `folder not found — ${row.path}`;
  if (row.mdOnly > 0) return `registered · ${row.mdOnly} markdown-only report${row.mdOnly === 1 ? '' : 's'}, no run record — shows here after its next /audit`;
  return 'registered · no run record — shows here after its next /audit';
}
