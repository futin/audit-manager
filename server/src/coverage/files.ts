import type { CoverageFiles, CoverageFilters, FileRow as FileDto, FileSort, SignalCode } from '../../../shared/coverage';
import { bands, displayed, forecastDims, frame, listedBy, selectedShards, strip, unknownBands } from './metrics';
import { type Ingested, measure, type Reads, scopeOf, select } from './selection';
import {
  type EvidenceRows, expectedEvidence, fileKey, type FileRow, isConfirmed, type SelectedFacts, signals, suppressedDims, versionKey,
} from './signals';

/** The files list of audit-observability spec §6.4: one row per file version of the selection, with the summary's own selection and counts. */

export type FilesPageQuery = { offset: number; limit: number; q?: string; signal?: SignalCode; sort?: FileSort };

const SLICES = 40;
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export const pageOf = <T>(items: T[], { offset, limit }: { offset: number; limit: number }) => ({
  items: items.slice(offset, offset + limit), total: items.length, offset, limit,
});

/**
 * Where one run cannot show what was read: the shards with no complete trace by assigned file, the dimensions dispatched without a shard row or record,
 * and whether the run as a whole is in doubt. A file in any of these has unknown lines, not never-read ones (spec §6.4).
 */
export function gapsOf(rows: EvidenceRows, filters: CoverageFilters) {
  const sharded = new Set(rows.shards.filter((s) => s.phase === 'actual').map((s) => s.dim));
  const byFile = new Map<number, { dim: string; shard: number }[]>();
  const dims = new Set<string>();
  for (const unit of selectedShards(rows, filters)) {
    if (unit.trace === 'complete' || unit.trace === 'not_dispatched') continue;
    if (!sharded.has(unit.dim)) dims.add(unit.dim);
    for (const f of unit.files) byFile.set(f.file_id, [...(byFile.get(f.file_id) ?? []), { dim: unit.dim, shard: unit.k }]);
  }
  let whole = false;
  for (const gap of expectedEvidence(rows).gaps) {
    if (gap.dim === null) whole = true;
    else if (filters.dim === undefined || gap.dim === filters.dim) dims.add(gap.dim);
  }
  const decided = new Set(rows.decisions.filter((d) => d.phase === 'actual' && dims.has(d.dim)).map((d) => d.file_id));
  return {
    shards: (fileId: number) => byFile.get(fileId) ?? [],
    has: (fileId: number) => whole || byFile.has(fileId) || decided.has(fileId),
  };
}

type Version = { key: string; reads: Reads; path: string; sha: string; e: string; file: FileRow; partial: boolean };

/** Each version of the selection, keyed by the newest run that lists it. `partial`: a run of the range, or a shard assigned it, left no evidence. */
function versions(scope: Map<string, Reads>, ingested: Ingested[], filters: CoverageFilters, missingRuns: boolean): Version[] {
  const out = new Map<string, Version>();
  for (const run of [...ingested].reverse()) {
    const gaps = gapsOf(run.evidence, filters);
    for (const file of scopeOf(run.evidence, filters.dim)) {
      if (!isConfirmed(file)) continue;
      const id = versionKey(file);
      const reads = scope.get(id);
      if (!reads) continue;
      let found = out.get(id);
      if (!found) {
        const e = run.evidence.run.e;
        out.set(id, (found = { key: fileKey(e, file.file_id), reads, path: file.path, sha: file.byte_sha256!, e, file, partial: missingRuns }));
      }
      if (gaps.has(file.file_id)) found.partial = true;
    }
  }
  return [...out.values()];
}

/** The anchor's plan, ledger credit and next plan, by path; only for the version the anchor itself holds. */
function planOf(anchor: Ingested | null, dim: string | undefined) {
  const none = { plan: [], credit: [], next: [] } satisfies Pick<FileDto, 'plan' | 'credit' | 'next'>;
  if (!anchor) return () => none;
  const rows = anchor.evidence;
  const ids = new Map(rows.files.filter(isConfirmed).map((f) => [versionKey(f), f.file_id]));
  const out = new Map<number, { plan: FileDto['plan']; credit: FileDto['credit']; next: FileDto['next'] }>();
  const of = (id: number) => {
    let found = out.get(id);
    if (!found) out.set(id, (found = { plan: [], credit: [], next: [] }));
    return found;
  };
  const shardOfFile = new Map(rows.assignments.map((a) => [`${a.phase} ${a.dim} ${a.file_id}`, a.k]));
  const suppressed = suppressedDims(rows);
  const { kept } = forecastDims(rows);
  for (const d of rows.decisions) {
    if (dim !== undefined && d.dim !== dim) continue;
    const shard = shardOfFile.get(`${d.phase} ${d.dim} ${d.file_id}`) ?? null;
    const at = { dim: d.dim, bucket: d.bucket ?? null, reason: d.initial_reason ?? null, shard };
    if (d.phase === 'next') {
      if (kept(d.dim)) of(d.file_id).next.push(at);
      continue;
    }
    if (!suppressed.has(d.dim)) of(d.file_id).plan.push(at);
    // Ledger credit is not an auditor charge: a census-only dimension keeps what its ledger says.
    if (d.expected_disposition != null || d.ledger_lines != null) {
      of(d.file_id).credit.push({ dim: d.dim, disposition: d.expected_disposition ?? null, ledgerLines: d.ledger_lines ?? null });
    }
  }
  return (version: string) => out.get(ids.get(version) ?? -1) ?? none;
}

type Counted = Version & { uniqueLines: number; coverage: number | null; calls: number; repeated: number; lines: number; signalReason?: string };

const SORTS: Record<FileSort, (a: Counted, b: Counted) => number> = {
  repeats: (a, b) => b.repeated - a.repeated,
  path: () => 0,
  lines: (a, b) => b.lines - a.lines,
  // Lowest first; an empty file has no coverage and goes last.
  coverage: (a, b) => (a.coverage ?? 2) - (b.coverage ?? 2),
  calls: (a, b) => b.calls - a.calls,
};

export function filesPage(facts: SelectedFacts, filters: CoverageFilters, query: FilesPageQuery): CoverageFiles {
  const { ingested, anchor, comparable, missing, status, code } = frame(facts, filters);
  const selection = select(comparable ? ingested : [], anchor, filters);
  const listed = versions(selection.scope, ingested, filters, missing.length > 0);

  const reasons = new Map<string, string>();
  if (query.signal) {
    for (const s of displayed(signals(facts), filters, anchor, listedBy(filters, anchor))) {
      const id = `${s.path}\0${s.version}`;
      if (s.code === query.signal && !reasons.has(id)) reasons.set(id, s.reason);
    }
  }
  const tagged = new Map<string, number>();
  for (const v of listed) tagged.set(v.path, (tagged.get(v.path) ?? 0) + 1);

  const q = query.q?.toLowerCase();
  const sort = query.sort ?? 'repeats';
  const rows: Counted[] = listed
    .filter((v) => (!q || v.path.toLowerCase().includes(q)) && (!query.signal || reasons.has(versionKey(v.file))))
    .map((v) => {
      const m = measure(v.reads.fragments);
      const lines = v.reads.lines;
      return {
        ...v, lines, uniqueLines: m.U, repeated: m.T - m.U, coverage: lines === 0 ? null : m.U / lines, calls: v.reads.calls.size,
        signalReason: reasons.get(versionKey(v.file)),
      };
    })
    .sort((a, b) => SORTS[sort](a, b) || byText(a.path, b.path) || byText(a.sha, b.sha));

  const plan = planOf(anchor, filters.dim);
  const page = pageOf(rows, query);
  return {
    status, code, sort, ...page,
    items: page.items.map((v): FileDto => {
      const list = bands(v.lines, v.reads.fragments.map((f) => ({ lo: f.lo, hi: f.hi, reader: '', run: f.run, confidence: f.confidence })));
      return {
        fileKey: v.key, path: v.path, version: v.sha, versionTag: tagged.get(v.path)! > 1 ? v.sha.slice(0, 7) : null, lines: v.file.lines,
        evidence: v.partial ? 'partial' : 'complete', strip: strip(v.lines, v.partial ? unknownBands(list) : list, SLICES), uniqueLines: v.uniqueLines,
        coverage: v.coverage, calls: v.calls, repeated: v.repeated, runs: v.reads.runs.size, ...plan(versionKey(v.file)),
        ...(v.signalReason === undefined ? {} : { signalReason: v.signalReason }),
      };
    }),
  };
}
