import type {
  CoverageCurrent, CoverageFile, CoverageFiles, CoverageStatus, CurrentDimension, CurrentFilesQuery, CurrentSignal, CurrentSignals, CurrentTotals, MissingRun,
  RangeTooLarge,
} from '../../../shared/coverage';
import { ERROR_CODES } from '../../../shared/errors';
import { fileDetail, type FilePageQuery } from './file';
import { gapsOf, listOf, namedAs, planOf, type Version } from './files';
import { isComplete, previewOf } from './metrics';
import { addReads, eligibleReads, eligibleSlots, groupOf, type Ingested, measure, newReads, type Reads, scopeOf, touchedBy } from './selection';
import {
  expectedEvidence, type FileRow, fileKey, isConfirmed, MISSING_REASON, missingRun, readCounts, readsOf, reassignedUnchanged, type RunFacts,
  stuckSignals, suppressedDims, versionKey,
} from './signals';
import { snapshotOf } from './snapshot';

/**
 * The current coverage of audit-observability spec §5: the window's audits added up. `currentFiles` is what every current-coverage answer lists and
 * counts from, so a signal's total and the list it filters cannot disagree. Pure, like the per-run counting it shares its rules with.
 */

export type WindowFacts = {
  /** The window's distinct audits, oldest first, without those the row limit left out. */
  runs: RunFacts[];
  leftOut: number;
  /** The dimensions to list: those an auditor or a census reads for. */
  dims: string[];
  /** Set when not even the newest audit with evidence fits the row limit: nothing was read. */
  tooLarge?: RangeTooLarge;
};

export type CurrentFileSignal = { code: CurrentSignal; dim: string; reason: string; cause?: string | null; units?: number | null };

export type CurrentFile = {
  path: string;
  /** The record of the version the file counts at, from the newest audit that measured it, and the key that names it on the wire. */
  file: FileRow;
  fileKey: string;
  /** The dimensions listing the file. A census-only one lists none, though its files are the repo's. */
  dims: string[];
  /** Any auditor's reads of the version, and each listing dimension's own. `runs` holds the audits that read it. */
  reads: Reads;
  dimReads: Map<string, Reads>;
  /** A signal of a dimension that does not list the file still counts for the repo. */
  signals: CurrentFileSignal[];
};

export type CurrentDimensionPlan = { dim: string; runId: string | null; censusOnly: boolean };

/** A dimension covered by an audit: it decided on files there, or measured them by script. */
const covers = (run: Ingested, dim: string) =>
  run.evidence.decisions.some((d) => d.phase === 'actual' && d.dim === dim) || suppressedDims(run.evidence).has(dim);

/** Whether the file holds the signal, for the repo or for one dimension. */
export const signalled = (f: CurrentFile, code: CurrentSignal, dim?: string) =>
  f.signals.some((s) => s.code === code && (dim === undefined || s.dim === dim));
/** The repo's files, or those one dimension lists. */
export const listedFiles = (files: CurrentFile[], dim?: string) => (dim === undefined ? files : files.filter((f) => f.dims.includes(dim)));
export const readsFor = (f: CurrentFile, dim?: string): Reads => (dim === undefined ? f.reads : f.dimReads.get(dim)!);

export function currentFiles({ runs, dims }: WindowFacts): { files: CurrentFile[]; dimensions: CurrentDimensionPlan[] } {
  const ingested = runs.filter((r): r is Ingested => r.state === 'ingested');

  // A file counts at what the newest audit that measured it saw. One that only lists it, unmeasured, says nothing about its version.
  const counted = new Map<string, { run: Ingested; file: FileRow }>();
  for (const run of ingested) {
    for (const file of run.evidence.files) {
      if (file.version_state !== 'unmeasured') counted.set(file.path, { run, file });
    }
  }

  const files = new Map<string, CurrentFile>();
  const dimensions = dims.map((dim): CurrentDimensionPlan => {
    const newest = [...ingested].reverse().find((r) => covers(r, dim));
    if (!newest) return { dim, runId: null, censusOnly: false };
    const censusOnly = suppressedDims(newest.evidence).has(dim);
    for (const { path } of scopeOf(newest.evidence, dim)) {
      const at = counted.get(path);
      if (!at || !isConfirmed(at.file)) continue;
      let found = files.get(path);
      if (!found) {
        found = {
          path, file: at.file, fileKey: fileKey(at.run.evidence.run.e, at.file.file_id), dims: [], reads: newReads(at.file), dimReads: new Map(),
          signals: [],
        };
        files.set(path, found);
      }
      if (censusOnly) continue;
      found.dims.push(dim);
      found.dimReads.set(dim, newReads(at.file));
    }
    return { dim, runId: newest.runId, censusOnly };
  });

  /** The listed file, when `row` of some audit is the version it counts at. */
  const atCounted = (row: FileRow) => {
    const found = files.get(row.path);
    return found && isConfirmed(row) && row.byte_sha256 === found.file.byte_sha256 ? found : null;
  };
  // One per code and dimension, with the reason of the newest audit that gave it, and last in the list.
  const signal = (file: CurrentFile, code: CurrentSignal, dim: string, reason: string, more: Pick<CurrentFileSignal, 'cause' | 'units'> = {}) => {
    file.signals = [...file.signals.filter((s) => s.code !== code || s.dim !== dim), { code, dim, reason, ...more }];
  };

  for (const run of ingested) {
    const rows = run.evidence;
    const byId = new Map(rows.files.map((f) => [f.file_id, f]));
    const reads = readsOf(rows);
    const within = eligibleReads(rows);
    const counts = readCounts(rows);
    for (const agent of rows.agents) {
      const slots = eligibleSlots(agent, {});
      if (slots.length === 0) continue;
      const own = within(agent, {}, reads.get(agent.agent_id)!);
      const { spansByFile, touched } = touchedBy(own, 'observed');
      const id = `${rows.run.e} ${agent.agent_id}`;
      for (const fileId of touched) {
        const row = byId.get(fileId)!;
        const found = atCounted(row);
        if (!found) continue;
        const add = (into: Reads) =>
          addReads(into, id, groupOf(run.runId, agent), run.runId, row, spansByFile.get(fileId) ?? [], own.empty.get(fileId) ?? []);
        add(found.reads);
        for (const s of slots) {
          const forDim = s.dim === null || !counts(agent, s, fileId) ? undefined : found.dimReads.get(s.dim);
          if (forDim) add(forDim);
        }
      }
    }
    for (const unit of expectedEvidence(rows).units) {
      if (unit.trace === 'complete' || unit.trace === 'not_dispatched') continue;
      for (const row of unit.files) {
        const found = atCounted(row);
        if (found) signal(found, 'missing_evidence', unit.dim, MISSING_REASON[unit.trace]);
      }
    }
    for (const { decision, file } of reassignedUnchanged(rows)) {
      const found = atCounted(file);
      if (!found) continue;
      const more = { cause: decision.cause ?? null, units: decision.budget_units ?? null };
      signal(found, 'reassigned_unchanged', decision.dim, decision.initial_reason ?? 'unknown', more);
    }
  }

  // A streak is over the audits that covered the dimension and must reach its newest, the one its files come from. An audit without evidence may have
  // covered it, so it stays in the sequence: between two of those it breaks the streak, newer than all of them it changes nothing.
  // The dimension whose newest audit is newest comes last, so its reason is the one a repo row gives.
  const position = (runId: string | null) => runs.findIndex((r) => r.runId === runId);
  for (const { dim, runId } of [...dimensions].sort((a, b) => position(a.runId) - position(b.runId))) {
    const over = runs.filter((r) => r.state !== 'ingested' || covers(r, dim));
    for (const s of stuckSignals(over, dim)) {
      const found = files.get(s.path!);
      if (s.runIds!.at(-1) !== runId || !found || s.version !== found.file.byte_sha256) continue;
      signal(found, 'stuck', dim, s.reason);
    }
  }

  return { files: [...files.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)), dimensions };
}

function totalsOf(files: CurrentFile[], dim: string | undefined, lowerBound: boolean): CurrentTotals {
  let [lines, uniqueLines, filesTouched] = [0, 0, 0];
  for (const f of files) {
    const reads = readsFor(f, dim);
    lines += reads.lines;
    uniqueLines += measure(reads.fragments).U;
    if (reads.calls.size > 0) filesTouched += 1;
  }
  return { filesInScope: files.length, filesTouched, lines, uniqueLines, coverage: lines === 0 ? null : uniqueLines / lines, lowerBound };
}

const signalCounts = (files: CurrentFile[], dim?: string): CurrentSignals => {
  const count = (code: CurrentSignal) => files.filter((f) => signalled(f, code, dim)).length;
  return { missing_evidence: count('missing_evidence'), stuck: count('stuck'), reassigned_unchanged: count('reassigned_unchanged') };
};

/** Least read first, equal shares by name; then the dimensions no audit covered; then the script-measured ones. */
function leastReadFirst(a: CurrentDimension, b: CurrentDimension): number {
  const group = (d: CurrentDimension) => (d.censusOnly ? 2 : d.runId === null ? 1 : 0);
  // A covered dimension with no lines has nothing left to read.
  const share = (d: CurrentDimension) => d.coverage ?? 2;
  return group(a) - group(b) || share(a) - share(b) || (a.dim < b.dim ? -1 : a.dim > b.dim ? 1 : 0);
}

/** What every answer over the window says about it, whatever it lists. */
function frameOf({ runs, tooLarge }: WindowFacts) {
  const newestFirst = [...runs].reverse();
  const ingested = newestFirst.filter((r): r is Ingested => r.state === 'ingested');
  const missing = newestFirst.flatMap((r) => (r.state === 'ingested' ? [] : [missingRun(r)]));
  const rejected = missing.find((r) => r.state === 'rejected')?.code ?? null;
  const has = (state: MissingRun['state']) => missing.some((r) => r.state === state);
  const complete = ingested.length > 0 && isComplete(runs, {});
  const status: CoverageStatus = ingested.length
    ? complete ? 'ok' : 'partial'
    : tooLarge ? 'range-too-large' : has('pending') ? 'pending' : has('rejected') ? 'rejected' : has('removed') ? 'removed' : 'missing';
  const code = status === 'range-too-large' ? ERROR_CODES.rangeTooLarge : rejected;
  // ISO times in one format, so the greatest is the newest.
  const removedAt = status === 'removed' ? missing.flatMap((r) => r.removedAt ?? []).sort().at(-1) : undefined;
  return { ingested, missing, complete, status, code, removedAt };
}

export function summarizeCurrent(facts: WindowFacts): CoverageCurrent {
  const { runs, leftOut, tooLarge } = facts;
  const { ingested, missing, complete, status, code, removedAt } = frameOf(facts);
  const answer = {
    status, code, ...(removedAt && { removedAt }), snapshot: snapshotOf(runs), runs: { included: ingested.map((r) => r.runId), missing }, leftOut,
  };

  if (!ingested.length) {
    return { ...answer, newestRunId: null, totals: null, dimensions: [], signals: signalCounts([]), preview: null, ...(tooLarge && { tooLarge }) };
  }

  const { files, dimensions } = currentFiles(facts);
  const rows: CurrentDimension[] = dimensions.map(({ dim, runId, censusOnly }) => {
    const own = listedFiles(files, dim);
    // Nobody reads for a census-only dimension, so no lost evidence could raise its numbers.
    const lowerBound = !censusOnly && !isComplete(runs, { dim });
    return { dim, censusOnly, runId, ...totalsOf(own, dim, lowerBound), signals: signalCounts(own, dim) };
  });
  return {
    ...answer, newestRunId: ingested[0].runId,
    totals: totalsOf(files, undefined, !complete), dimensions: rows.sort(leastReadFirst), signals: signalCounts(files),
    preview: previewOf(ingested[0].evidence),
  };
}

/** The versions, by path and bytes, that a shard of some audit without a complete trace was given, or a dimension's gap may have held. */
function gappedVersions(ingested: Ingested[], dim: string | undefined): Set<string> {
  return new Set(
    ingested.flatMap(({ evidence }) => {
      const gaps = gapsOf(evidence, { dim });
      return scopeOf(evidence, dim).filter((f) => isConfirmed(f) && gaps.has(f.file_id)).map(versionKey);
    }),
  );
}

/**
 * The files the window's totals count, or one dimension's with its own auditors' reads; a signal keeps those the summary counts for it. The plan, credit
 * and next decision are the newest audit's, whose saved plan the page shows.
 */
export function currentFilesPage(facts: WindowFacts, query: CurrentFilesQuery & { offset?: number; limit?: number }): CoverageFiles {
  const { ingested, missing, status, code } = frameOf(facts);
  const { dim, signal } = query;
  const gapped = gappedVersions(ingested, dim);
  const listed = listedFiles(currentFiles(facts).files, dim)
    .filter((f) => !signal || signalled(f, signal, dim))
    .map((f): Version => ({
      key: f.fileKey, reads: readsFor(f, dim), path: f.path, sha: f.file.byte_sha256, file: f.file,
      partial: missing.length > 0 || gapped.has(versionKey(f.file)),
      ...(signal && namedAs(f.signals.filter((s) => s.code === signal && (dim === undefined || s.dim === dim)).at(-1)!)),
    }));
  const page = { ...query, offset: query.offset ?? 0, limit: query.limit ?? 100, sort: query.sort ?? 'coverage' };
  return { status, code, snapshot: snapshotOf(facts.runs), ...listOf(listed, page, planOf(ingested[0] ?? null, { dim })) };
}

/**
 * One version as every auditor of the window read it, whatever dimension the list is on: the per-run answer over all of its audits, under the window's
 * own status. Null when no audit of the window holds that key.
 */
export function currentFileDetail(facts: WindowFacts, query: FilePageQuery): CoverageFile | null {
  const found = fileDetail({ runs: facts.runs, loops: [], verificationCommand: null }, { versions: 'all' }, query);
  if (!found) return null;
  const { status, code } = frameOf(facts);
  return { ...found, status, code };
}
