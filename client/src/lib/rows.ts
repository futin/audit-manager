import { gradeIndex } from '../../../shared/derive';
import type { RowSummary } from '../../../shared/types';

export type OverviewSort = 'worst' | 'newest' | 'name';

const byName = (a: RowSummary, b: RowSummary) => a.name.localeCompare(b.name);

/** Worst grade first (F … A, then no grade); ties by open Critical, open Important, name. */
function worst(a: RowSummary, b: RowSummary): number {
  const ga = gradeIndex(a.latest?.overall.grade);
  const gb = gradeIndex(b.latest?.overall.grade);
  // gradeIndex is -1 for no grade, which sorts after A rather than before F.
  const ra = ga < 0 ? Infinity : ga;
  const rb = gb < 0 ? Infinity : gb;
  if (ra !== rb) return ra < rb ? -1 : 1;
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

/** The latest grade against the prior run's: `↑ D → C`, `↓ B → C`, `= B`, or `first record`. A null grade shows `–` and ranks below F. */
export function vsPrior(row: RowSummary): VsPrior {
  if (!row.hasPrior || !row.latest) return { text: 'first record', dir: 'first' };
  const now = row.latest.overall.grade;
  const prior = row.priorGrade;
  const show = (g: string | null) => g ?? '–';
  const delta = gradeIndex(now) - gradeIndex(prior);
  if (delta > 0) return { text: `↑ ${show(prior)} → ${show(now)}`, dir: 'up' };
  if (delta < 0) return { text: `↓ ${show(prior)} → ${show(now)}`, dir: 'down' };
  return { text: `= ${show(now)}`, dir: 'eq' };
}

/** What a board row says in place of a run: `folder not found — <path>`, or the registered text for a row with no run record. */
export function bareRowText(row: RowSummary): string {
  if (row.state === 'folder-not-found') return `folder not found — ${row.path}`;
  if (row.mdOnly > 0) return `registered · ${row.mdOnly} markdown-only report${row.mdOnly === 1 ? '' : 's'}, no run record — shows here after its next /audit`;
  return 'registered · no run record — shows here after its next /audit';
}

/** A repo's display name: `brick › apps/web` for a scoped entry, the bare name otherwise. */
export function scopedName(entry: { name: string; scope: string }): string {
  return entry.scope ? `${entry.name} › ${entry.scope}` : entry.name;
}
