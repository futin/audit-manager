import { type CoverageNext, PLAN_BUCKETS, type PlanBucket, type PlanBucketFilter, type Transition } from '../../../shared/coverage';
import { pageOf, shardShown } from './files';
import { forecastDims, frame, previewOf } from './metrics';
import {
  acceptedSlots, type DecisionRow, type EvidenceRows, fileKey, groupBy, isConfirmed, isPicked, lengthOf, merged, readCounts, readsOf, type SelectedFacts,
} from './signals';
import { snapshotOf } from './snapshot';

/** The next run of audit-observability spec §6.6: the anchor's saved plan, and whether a later run of the same inputs planned it that way. */

export type NextPageQuery = { offset: number; limit: number; dim?: string; shard?: number; bucket?: PlanBucketFilter };
/** A later run whose own plan was made from the inputs the anchor's preview was made from. */
export type LaterRun = { runId: string; evidence: EvidenceRows };

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const at = (d: { dim: string; file_id: number }) => `${d.dim}\0${d.file_id}`;

/** One phase's plan in comparable form, by path: each dimension's mode and reason, and each file's bucket, reason, charge and place in the shards. */
export function planShape(rows: EvidenceRows, phase: 'actual' | 'next', dims: Set<string>) {
  const path = new Map(rows.files.map((f) => [f.file_id, f.path]));
  const wanted = <T extends { phase: string; dim: string }>(list: T[]) => list.filter((r) => r.phase === phase && dims.has(r.dim));
  const slots = groupBy(wanted(rows.assignments), at);
  const of = (dim: string, fileId: number) => `${dim}\0${path.get(fileId)}`;
  const files = new Map<string, string>();
  const place = (dim: string, fileId: number) =>
    (slots.get(`${dim}\0${fileId}`) ?? []).map((a) => `${a.k}:${a.position}`).sort(byText);
  for (const d of wanted(rows.decisions)) {
    files.set(of(d.dim, d.file_id), JSON.stringify([
      d.initial_reason ?? null, d.cause ?? null, d.baseline_state ?? null, d.grep_hit ?? null, d.bucket ?? null, d.budget_units ?? null,
      place(d.dim, d.file_id),
    ]));
  }
  const dimensions = new Map(wanted(rows.dimensions).map((d) => [d.dim, JSON.stringify([d.mode ?? null, d.reason ?? null, d.census_only ?? null])]));
  return { dimensions, files };
}

type Shape = ReturnType<typeof planShape>;

/** Whether two plans differ at all, and in how many files; a path that differs in two dimensions is one file. */
export function differingFiles(a: Shape, b: Shape): { differs: boolean; files: number } {
  const unequal = (x: Map<string, string>, y: Map<string, string>) => [...new Set([...x.keys(), ...y.keys()])].filter((k) => x.get(k) !== y.get(k));
  const files = unequal(a.files, b.files);
  return {
    differs: files.length > 0 || unequal(a.dimensions, b.dimensions).length > 0,
    files: new Set(files.map((k) => k.slice(k.indexOf('\0') + 1))).size,
  };
}

/** Lines of the files the next plan picks again that this run's auditors of that dimension were observed to read, each line of a file once. */
function seenLines(rows: EvidenceRows, picked: DecisionRow[]): number {
  const files = new Map(rows.files.map((f) => [f.file_id, f]));
  const reads = readsOf(rows);
  const again = new Set(rows.assignments.filter((a) => a.phase === 'actual').map(at));
  const dims = groupBy(picked.filter((d) => again.has(at(d))), (d) => d.file_id);
  const counts = readCounts(rows);
  const spans = groupBy(
    rows.agents
      .filter((a) => a.role === 'auditor')
      .flatMap((a) => acceptedSlots(a).flatMap((own) =>
        reads.get(a.agent_id)!.spans.filter((s) => s.confidence === 'observed' && counts(a, own, s.file_id)).map((s) => ({ ...s, dim: own.dim })),
      )),
    (s) => s.file_id,
  );
  return [...dims].reduce((n, [fileId, decisions]) => {
    const file = files.get(fileId)!;
    if (!isConfirmed(file)) return n;
    const wanted = new Set<string | null>(decisions.map((d) => d.dim));
    const found = (spans.get(fileId) ?? []).filter((s) => wanted.has(s.dim)).map((s) => ({ lo: s.lo, hi: Math.min(s.hi, file.lines!) }));
    return n + lengthOf(merged(found.filter((s) => s.lo <= s.hi)));
  }, 0);
}

function forecast(rows: EvidenceRows, later: LaterRun | null, query: NextPageQuery) {
  const preview = previewOf(rows);
  const { kept } = forecastDims(rows);
  const next = preview.totals ? rows.decisions.filter((d) => d.phase === 'next' && kept(d.dim)) : [];
  const picked = next.filter(isPicked);
  const slots = groupBy(rows.assignments.filter((a) => a.phase === 'next' && kept(a.dim)), at);
  const files = new Map(rows.files.map((f) => [f.file_id, f]));
  const actual = new Map(rows.decisions.filter((d) => d.phase === 'actual').map((d) => [at(d), d]));

  const transitions: Transition[] = next
    .filter((d) => query.dim === undefined || d.dim === query.dim)
    .filter((d) => query.bucket === undefined || (query.bucket === 'picked' ? isPicked(d) : d.bucket === query.bucket))
    .filter((d) => query.shard === undefined || slots.get(at(d))?.some((a) => a.k === query.shard))
    .map((d) => {
      const file = files.get(d.file_id)!;
      const was = actual.get(at(d));
      return {
        fileKey: fileKey(rows.run.e, d.file_id), path: file.path, dim: d.dim, current: was?.bucket ?? null, next: d.bucket ?? null,
        ledgerLines: was?.ledger_lines ?? null, lines: file.lines, disposition: was?.resulting_kind ?? null,
        shard: shardShown((slots.get(at(d)) ?? []).map((a) => a.k), query.shard),
        reason: d.initial_reason ?? null, cause: d.cause ?? null,
      };
    })
    .sort((a, b) => byText(a.path, b.path) || byText(a.dim, b.dim));

  let comparison: CoverageNext['comparison'] = null;
  if (preview.totals && later) {
    // Raw buckets and shards, census-only dimensions included: only a dimension the preview has no rows for is left out.
    const dims = new Set(rows.dimensions.filter((d) => d.phase === 'next').map((d) => d.dim));
    const found = differingFiles(planShape(rows, 'next', dims), planShape(later.evidence, 'actual', dims));
    comparison = { runId: later.runId, result: found.differs ? 'differ' : 'match', differingFiles: found.files };
  }

  return {
    totals: preview.totals && (Object.fromEntries(PLAN_BUCKETS.map((b) => [b, preview.totals![b]])) as Record<PlanBucket, number>),
    charge: preview.totals && picked.reduce((n, d) => n + (d.budget_units ?? 0), 0),
    overlap: preview.totals && {
      seenLines: seenLines(rows, picked),
      multiShardFiles: new Set([...slots.values()].filter((l) => new Set(l.map((a) => a.k)).size > 1).map((l) => l[0].file_id)).size,
    },
    files: preview.files,
    newFiles: preview.totals && new Set(picked.filter((d) => !d.prior_kind).map((d) => d.file_id)).size,
    comparison,
    transitions: pageOf(transitions, query),
  };
}

export function nextPage(facts: SelectedFacts, later: LaterRun | null, query: NextPageQuery): CoverageNext {
  const { anchor, status, code, removedAt } = frame(facts, {});
  const rows = anchor?.evidence;
  const assumptions: CoverageNext['assumptions'] = {
    previewStatus: rows?.run.preview_status ?? null,
    reasons: rows ? previewOf(rows).reasons : [],
    dimensions: (rows?.dimensions ?? [])
      .filter((d) => d.phase === 'next')
      .map((d) => ({ dim: d.dim, mode: d.mode ?? null, reason: d.reason ?? null, censusOnly: d.census_only ?? null })),
  };
  const found = rows
    ? forecast(rows, later, query)
    : { totals: null, charge: null, overlap: null, files: null, newFiles: null, comparison: null, transitions: pageOf<Transition>([], query) };
  return {
    status, code, ...(removedAt && { removedAt }), snapshot: snapshotOf(facts.runs), assumptions, ...found, verificationCommand: facts.verificationCommand,
  };
}
