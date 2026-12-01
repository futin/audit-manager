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

  // The most recent non-carried cell per dimension, among the columns already built (so a carry never reaches outside the range).
  const lastReal = new Map<string, { grade: string | null; score: number | null }>();
  const columns: TrendColumn[] = picked.map(({ runDay, run, regraded }) => {
    const ran = new Set(run.dims?.run ?? []);
    const grades: TrendColumn['grades'] = {};
    for (const d of dims) {
      const real = lastReal.get(d);
      if (ran.has(d)) {
        const cell = { grade: run.dimensions?.[d]?.grade ?? null, score: run.dimensions?.[d]?.score ?? null };
        lastReal.set(d, cell);
        grades[d] = { ...cell, carried: false };
      } else if (real) {
        grades[d] = { ...real, carried: true };
      } else {
        grades[d] = { grade: null, score: null, carried: false };
      }
    }
    const count = (status: string) => run.findings.filter((f) => f.status === status).length;
    return {
      runId: run.runId,
      runDay,
      tier: run.tier ?? null,
      overall: run.overall?.grade ?? null,
      overallScore: run.overall?.score ?? null,
      regraded: regraded !== undefined,
      added: count('new'),
      resolved: count('resolved'),
      grades,
      open: openCounts(run.findings)
    };
  });

  const newestRec = picked[picked.length - 1];
  let aging: AgingItem[] = [];
  if (newestRec) {
    const findings = newestRec.run.findings;
    aging = findings
      .map((f, order) => ({ f, order, firstSeen: f.firstSeen ?? newestRec.runDay }))
      .filter(({ f }) => OPEN.has(f.status))
      .sort((a, b) => cmp(a.firstSeen, b.firstSeen) || SEVERITY_RANK[a.f.severity] - SEVERITY_RANK[b.f.severity] || a.order - b.order)
      .slice(0, 10)
      .map(({ f, firstSeen }) => agingItem(f, newestRec.run.runId, firstSeen));
  }
  return { total: runs.length, mdOnly, unreadable, columns, aging };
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
