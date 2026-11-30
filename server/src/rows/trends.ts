import { openCounts } from '../../../shared/derive';
import type { AgingItem, Finding, RunRecord, TrendColumn, TrendsResponse } from '../../../shared/types';

export type TrendRange = { last: number | 'all' } | { from: string; to: string };

const OPEN = new Set(['new', 'still-open', 'carried-unchanged', 'carried-not-run']);
const SEVERITY_RANK: Record<string, number> = { Critical: 0, Important: 1, Minor: 2 };

/** Pure: no clock and no I/O. `runs` are valid records in runId order; `mdOnly` and `unreadable` are passed through for the page's footnote. */
export function buildTrends(runs: RunRecord[], range: TrendRange, dims: readonly string[], mdOnly: number, unreadable: number): TrendsResponse {
  let picked: RunRecord[];
  if ('last' in range) picked = range.last === 'all' ? runs : runs.slice(Math.max(0, runs.length - range.last));
  else picked = runs.filter((r) => r.runDay >= range.from && r.runDay <= range.to);

  // The most recent non-carried grade per dimension, among the columns already built (so a carry never reaches outside the range).
  const lastReal = new Map<string, string | null>();
  const columns: TrendColumn[] = picked.map(({ runDay, run }) => {
    const ran = new Set(run.dims?.run ?? []);
    const grades: TrendColumn['grades'] = {};
    for (const d of dims) {
      if (ran.has(d)) {
        const grade = run.dimensions?.[d]?.grade ?? null;
        lastReal.set(d, grade);
        grades[d] = { grade, carried: false };
      } else if (lastReal.has(d)) {
        grades[d] = { grade: lastReal.get(d) ?? null, carried: true };
      } else {
        grades[d] = { grade: null, carried: false };
      }
    }
    return { runId: run.runId, runDay, tier: run.tier ?? null, overall: run.overall?.grade ?? null, grades, open: openCounts(run.findings) };
  });

  const newestRec = picked[picked.length - 1];
  let newest: TrendsResponse['newest'] = null;
  let aging: AgingItem[] = [];
  if (newestRec) {
    const findings = newestRec.run.findings;
    newest = { new: 0, resolved: 0, refuted: 0 };
    for (const f of findings) if (f.status === 'new' || f.status === 'resolved' || f.status === 'refuted') newest[f.status] += 1;
    aging = findings
      .map((f, order) => ({ f, order, firstSeen: f.firstSeen ?? newestRec.runDay }))
      .filter(({ f }) => OPEN.has(f.status))
      .sort((a, b) => cmp(a.firstSeen, b.firstSeen) || SEVERITY_RANK[a.f.severity] - SEVERITY_RANK[b.f.severity] || a.order - b.order)
      .slice(0, 10)
      .map(({ f, firstSeen }) => agingItem(f, newestRec.run.runId, firstSeen));
  }
  return { total: runs.length, mdOnly, unreadable, columns, newest, aging };
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function agingItem(f: Finding, runId: string, firstSeen: string): AgingItem {
  const item: AgingItem = { id: f.id, runId, severity: f.severity, dimensions: f.dimensions, status: f.status, firstSeen };
  if (f.reason !== undefined) item.reason = f.reason;
  if (f.claim !== undefined) item.claim = f.claim;
  if (f.file !== undefined) item.file = f.file;
  if (f.line !== undefined) item.line = f.line;
  return item;
}
