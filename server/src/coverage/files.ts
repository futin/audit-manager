import type { CoverageFiles, CoverageFilters, FileRow as FileDto, FileSort, Signal, SignalCode } from '../../../shared/coverage';
import { bands, displayed, forecastDims, frame, listedBy, selectedShards, strip, unknownBands } from './metrics';
import { type Ingested, measure, type Reads, scopeOf, select } from './selection';
import {
  type EvidenceRows, expectedEvidence, fileKey, type FileRow, groupBy, isConfirmed, type SelectedFacts, signals, suppressedDims, versionKey,
} from './signals';
import { snapshotOf } from './snapshot';

/** The files list of audit-observability spec §6.4: one row per file version of the selection, with the summary's own selection and counts. */

export type FilesPageQuery = { offset: number; limit: number; q?: string; signal?: SignalCode; sort?: FileSort };

const SLICES = 40;
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export const pageOf = <T>(items: T[], { offset, limit }: { offset: number; limit: number }) => ({
  items: items.slice(offset, offset + limit), total: items.length, offset, limit,
});

/** The one shard shown for a file several shards were given: the filtered one when it is among them, else the lowest. */
export const shardShown = (shards: number[], wanted: number | undefined): number | null =>
  shards.length === 0 ? null : wanted !== undefined && shards.includes(wanted) ? wanted : Math.min(...shards);

/**
 * Where one run cannot show what was read: the shards with no complete trace by assigned file, the dimensions dispatched without a shard row or record,
 * and whether the run as a whole is in doubt. A file in any of these has unknown lines, not never-read ones (spec §6.4). A gap in a dimension that
 * decided on no file cannot be placed on any, so it puts the whole run in doubt.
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
  const decisions = rows.decisions.filter((d) => d.phase === 'actual' && dims.has(d.dim));
  if (new Set(decisions.map((d) => d.dim)).size < dims.size) whole = true;
  const decided = new Set(decisions.map((d) => d.file_id));
  return {
    shards: (fileId: number) => byFile.get(fileId) ?? [],
    has: (fileId: number) => whole || byFile.has(fileId) || decided.has(fileId),
  };
}

/** What a listed signal says of its file: the reason and, for a reassigned one, the scheduler's cause and charge. */
export type Named = Pick<FileDto, 'signalReason' | 'signalCause' | 'signalUnits'>;
/** `sha` is null for an unconfirmed version, which only a signal filter lists. */
export type Version = { key: string; reads: Reads; path: string; sha: string | null; file: FileRow; partial: boolean } & Named;

export const namedAs = (s: { code: string; reason: string; cause?: string | null; units?: number | null }): Named => ({
  signalReason: s.reason, ...(s.code === 'reassigned_unchanged' && { signalCause: s.cause ?? null, signalUnits: s.units ?? null }),
});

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
        out.set(id, (found = { key: fileKey(e, file.file_id), reads, path: file.path, sha: file.byte_sha256, file, partial: missingRuns }));
      }
      if (gaps.has(file.file_id)) found.partial = true;
    }
  }
  return [...out.values()];
}

/**
 * The files the signals of one code name, each once, so the list behind a count is never shorter than it. One the plain list leaves out (no confirmed
 * version, or outside the listed scope) keeps the reads set aside for it. An unconfirmed version is its own run's alone, so its key tells it apart.
 */
function namedBy(
  found: Signal[], listed: Version[], selection: ReturnType<typeof select>, ingested: Ingested[], filters: CoverageFilters, missingRuns: boolean
): Version[] {
  const byVersion = new Map(listed.map((v) => [versionKey(v.file), v]));
  const order = new Map(ingested.map((r, i) => [r.runId, i]));
  const names = new Map<string, { newest: Signal; first: Signal }>();
  for (const s of found) {
    if (s.fileKey === null) continue;
    const id = s.version === null ? s.fileKey : `${s.path}\0${s.version}`;
    const was = names.get(id);
    if (!was) names.set(id, { newest: s, first: s });
    else if (order.get(s.runId!)! > order.get(was.newest.runId!)!) was.newest = s;
  }

  const unlisted = (key: string): Version => {
    const [e, fileId] = key.split(':');
    const run = ingested.find((r) => r.evidence.run.e === e)!;
    const file = run.evidence.files.find((f) => f.file_id === Number(fileId))!;
    const sha = isConfirmed(file) ? file.byte_sha256 : null;
    const at = sha === null ? `${e} ${file.file_id}` : versionKey(file);
    const reads = selection.scope.get(at) ?? selection.uncertain.get(at) ?? selection.outside.get(at) ?? selection.older.get(at)
      ?? { path: file.path, lines: file.lines ?? 0, fragments: [], calls: new Set<string>(), runs: new Set<string>() };
    return { key, reads, path: file.path, sha, file, partial: missingRuns || gapsOf(run.evidence, filters).has(file.file_id) };
  };
  return [...names].map(([id, { newest, first }]) => ({ ...(byVersion.get(id) ?? unlisted(newest.fileKey!)), ...namedAs(first) }));
}

/** The anchor's plan, ledger credit and next plan, by path; only for the version the anchor itself holds. */
export function planOf(anchor: Ingested | null, { dim, shard: wanted }: CoverageFilters) {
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
  const shards = groupBy(rows.assignments, (a) => `${a.phase} ${a.dim} ${a.file_id}`);
  const suppressed = suppressedDims(rows);
  const { kept } = forecastDims(rows);
  for (const d of rows.decisions) {
    if (dim !== undefined && d.dim !== dim) continue;
    const shard = shardShown((shards.get(`${d.phase} ${d.dim} ${d.file_id}`) ?? []).map((a) => a.k), wanted);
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

type Counted = Version & { uniqueLines: number; coverage: number | null; calls: number; repeated: number; lines: number };

const SORTS: Record<FileSort, (a: Counted, b: Counted) => number> = {
  repeats: (a, b) => b.repeated - a.repeated,
  path: () => 0,
  lines: (a, b) => b.lines - a.lines,
  // Lowest first; an empty file has no coverage and goes last.
  coverage: (a, b) => (a.coverage ?? 2) - (b.coverage ?? 2),
  calls: (a, b) => b.calls - a.calls,
};

/**
 * One page of versions as the list shows them, searched, sorted and paged; current coverage lists its files through here too. A path is tagged by its
 * versions among `candidates` and `others`, so a filtered list still says which of them it shows.
 */
export function listOf(
  candidates: Version[], query: FilesPageQuery & { sort: FileSort }, plan: ReturnType<typeof planOf>, others: Version[] = []
) {
  const tagged = new Map<string, Set<string>>();
  for (const v of [...others, ...candidates]) if (v.sha !== null) tagged.set(v.path, (tagged.get(v.path) ?? new Set()).add(v.sha));

  const q = query.q?.toLowerCase();
  const rows: Counted[] = candidates
    .filter((v) => !q || v.path.toLowerCase().includes(q))
    .map((v) => {
      const m = measure(v.reads.fragments);
      const lines = v.reads.lines;
      return { ...v, lines, uniqueLines: m.U, repeated: m.T - m.U, coverage: lines === 0 ? null : m.U / lines, calls: v.reads.calls.size };
    })
    .sort((a, b) => SORTS[query.sort](a, b) || byText(a.path, b.path) || byText(a.sha ?? '', b.sha ?? '') || byText(a.key, b.key));

  const page = pageOf(rows, query);
  return {
    sort: query.sort, ...page,
    items: page.items.map((v): FileDto => {
      const list = bands(v.lines, v.reads.fragments.map((f) => ({ lo: f.lo, hi: f.hi, reader: '', run: f.run, confidence: f.confidence })));
      return {
        fileKey: v.key, path: v.path, version: v.sha, versionTag: v.sha !== null && (tagged.get(v.path)?.size ?? 0) > 1 ? v.sha.slice(0, 7) : null,
        lines: v.file.lines, evidence: v.sha === null ? 'uncertain' : v.partial ? 'partial' : 'complete',
        strip: strip(v.lines, v.partial ? unknownBands(list) : list, SLICES), uniqueLines: v.uniqueLines, coverage: v.coverage, calls: v.calls,
        repeated: v.repeated, runs: v.reads.runs.size, ...plan(v.sha === null ? '' : versionKey(v.file)),
        ...(v.signalReason === undefined ? {} : { signalReason: v.signalReason }),
        ...(v.signalCause === undefined ? {} : { signalCause: v.signalCause, signalUnits: v.signalUnits }),
      };
    }),
  };
}

export function filesPage(facts: SelectedFacts, filters: CoverageFilters, query: FilesPageQuery): CoverageFiles {
  const { ingested, anchor, comparable, missing, status, code } = frame(facts, filters);
  const selection = select(comparable ? ingested : [], anchor, filters);
  const listed = versions(selection.scope, ingested, filters, missing.length > 0);
  const found = query.signal && displayed(signals(facts), filters, anchor, listedBy(filters, anchor)).filter((s) => s.code === query.signal);
  const candidates = found ? namedBy(found, listed, selection, ingested, filters, missing.length > 0) : listed;
  const list = listOf(candidates, { ...query, sort: query.sort ?? 'repeats' }, planOf(anchor, filters), listed);
  return { status, code, snapshot: snapshotOf(facts.runs), ...list };
}
