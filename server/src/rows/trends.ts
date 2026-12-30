import { inputTokensOf, newParts, OPEN_STATUSES, openCounts } from '../../../shared/derive';
import type { Skill } from '../skill/skill';
import { RepoStateReader } from './repo-state';
import type { AgingItem, Finding, RunRecord, TrendColumn, TrendsResponse } from '../../../shared/types';

export type TrendRange = { last: number | 'all' } | { from: string; to: string };

const SEVERITY_RANK: Record<string, number> = { Critical: 0, Important: 1, Minor: 2 };

/** Pure: no clock and no I/O. `runs` are valid records in runId order; `mdOnly` and `unreadable` are passed through for the page's footnote. */
export function buildTrends(runs: RunRecord[], range: TrendRange, skill: Skill, mdOnly: number, unreadable: number): TrendsResponse {
  // Each column shows the repo state after its run (spec "The state after run k"), so a cell carries from any earlier run, in range or not.
  const reader = new RepoStateReader(runs, skill);
  const all = reader.records;
  let picked: RunRecord[];
  if ('last' in range) picked = range.last === 'all' ? all : all.slice(Math.max(0, all.length - range.last));
  else picked = all.filter((r) => r.runDay >= range.from && r.runDay <= range.to);

  const columns: TrendColumn[] = picked.map(({ runDay, run, regraded }) => {
    const state = reader.stateAfter(run.runId);
    const grades: TrendColumn['grades'] = {};
    for (const d of skill.DIMENSIONS) {
      const e = state?.dims[d];
      if (!e) grades[d] = { grade: null, score: null, carried: false };
      else if (e.status === 'not-applicable') grades[d] = { grade: null, score: null, carried: false, notApplicable: { reason: e.reason } };
      else grades[d] = { grade: e.grade, score: e.score, carried: e.runId !== run.runId };
    }
    const count = (status: string) => run.findings.filter((f) => f.status === status).length;
    return {
      runId: run.runId,
      runDay,
      tier: run.tier ?? null,
      overall: state?.overall.grade ?? null,
      overallScore: state?.overall.score ?? null,
      regraded: regraded !== undefined,
      added: count('new'),
      resolved: count('resolved'),
      addedParts: newParts(run.findings),
      grades,
      open: openCounts(run.findings),
      inputTokens: inputTokensOf(run),
      imported: run.imported !== undefined
    };
  });

  const newestRec = picked[picked.length - 1];
  let aging: AgingItem[] = [];
  if (newestRec) {
    const findings = newestRec.run.findings;
    aging = findings
      .map((f, order) => ({ f, order, firstSeen: f.firstSeen ?? newestRec.runDay }))
      .filter(({ f }) => OPEN_STATUSES.has(f.status))
      .sort((a, b) => cmp(a.firstSeen, b.firstSeen) || SEVERITY_RANK[a.f.severity] - SEVERITY_RANK[b.f.severity] || a.order - b.order)
      .slice(0, 10)
      .map(({ f, firstSeen }) => agingItem(f, newestRec.run.runId, firstSeen));
  }
  return { total: all.length, mdOnly, unreadable, columns, aging };
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function agingItem(f: Finding, runId: string, firstSeen: string): AgingItem {
  const item: AgingItem = { id: f.id, runId, severity: f.severity, dimensions: f.dimensions, status: f.status, firstSeen };
  if (f.reason !== undefined) item.reason = f.reason;
  if (f.claim !== undefined) item.claim = f.claim;
  if (f.file !== undefined) item.file = f.file;
  if (f.line !== undefined) item.line = f.line;
  if (f.evidence !== undefined) item.evidence = f.evidence;
  if (f.failureScenario !== undefined) item.failureScenario = f.failureScenario;
  if (f.verification !== undefined) item.verification = f.verification;
  if (f.fix !== undefined) item.fix = f.fix;
  if (f.cited !== undefined) item.cited = f.cited;
  if (f.key !== undefined) item.key = f.key;
  if (f.standsFor !== undefined) item.standsFor = f.standsFor;
  return item;
}
