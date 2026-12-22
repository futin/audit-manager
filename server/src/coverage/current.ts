import type {
  CoverageCurrent, CurrentDimension, CurrentSignal, CurrentSignals, CurrentTotals, MissingRun, RangeTooLarge,
} from '../../../shared/coverage';
import { ERROR_CODES } from '../../../shared/errors';
import { isComplete, previewOf } from './metrics';
import { addReads, eligible, type Ingested, measure, newReads, type Reads, scopeOf, touchedBy } from './selection';
import {
  expectedEvidence, type FileRow, fileKey, isConfirmed, MISSING_REASON, readsOf, reassignedUnchanged, type RunFacts, stuckSignals, suppressedDims,
} from './signals';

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

export type CurrentFileSignal = { code: CurrentSignal; dim: string; reason: string };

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
  const signal = (file: CurrentFile, code: CurrentSignal, dim: string, reason: string) => {
    if (!signalled(file, code, dim)) file.signals.push({ code, dim, reason });
  };

  for (const run of ingested) {
    const rows = run.evidence;
    const byId = new Map(rows.files.map((f) => [f.file_id, f]));
    const reads = readsOf(rows);
    for (const agent of rows.agents) {
      if (!eligible(agent, {})) continue;
      const own = reads.get(agent.agent_id)!;
      const { spansByFile, touched } = touchedBy(own, 'observed');
      const id = `${rows.run.e} ${agent.agent_id}`;
      for (const fileId of touched) {
        const row = byId.get(fileId)!;
        const found = atCounted(row);
        if (!found) continue;
        const add = (into: Reads) =>
          addReads(into, id, `${run.runId} ${agent.dim} ${agent.role}`, run.runId, row, spansByFile.get(fileId) ?? [], own.empty.get(fileId) ?? []);
        add(found.reads);
        const forDim = agent.dim === null ? undefined : found.dimReads.get(agent.dim);
        if (forDim) add(forDim);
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
      if (found) signal(found, 'reassigned_unchanged', decision.dim, decision.initial_reason ?? 'unknown');
    }
  }

  // A streak is over the audits that covered the dimension and must reach its newest, the one its files come from. An audit without evidence may have
  // covered it, so it stays in the sequence: between two of those it breaks the streak, newer than all of them it changes nothing.
  for (const { dim, runId } of dimensions) {
    const over = runs.filter((r) => r.state !== 'ingested' || covers(r, dim));
    for (const s of stuckSignals(over)) {
      const found = files.get(s.path!);
      if (s.dim !== dim || s.runIds!.at(-1) !== runId || !found || s.version !== found.file.byte_sha256) continue;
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

export function summarizeCurrent(facts: WindowFacts): CoverageCurrent {
  const { runs, leftOut, tooLarge } = facts;
  const newestFirst = [...runs].reverse();
  const ingested = newestFirst.filter((r): r is Ingested => r.state === 'ingested');
  const missing: MissingRun[] = newestFirst.flatMap((r) =>
    r.state === 'ingested' ? [] : [{ runId: r.runId, round: null, file: null, state: r.state, code: r.state === 'rejected' ? r.code : null }],
  );
  const rejected = missing.find((r) => r.state === 'rejected')?.code ?? null;
  const answer = { runs: { included: ingested.map((r) => r.runId), missing }, leftOut };

  if (!ingested.length) {
    const states = new Set(missing.map((r) => r.state));
    const status = tooLarge ? 'range-too-large' : states.has('pending') ? 'pending' : states.has('rejected') ? 'rejected' : 'missing';
    return {
      ...answer, status, code: tooLarge ? ERROR_CODES.rangeTooLarge : rejected, newestRunId: null, totals: null, dimensions: [],
      signals: signalCounts([]), preview: null, ...(tooLarge && { tooLarge }),
    };
  }

  const { files, dimensions } = currentFiles(facts);
  const rows: CurrentDimension[] = dimensions.map(({ dim, runId, censusOnly }) => {
    const own = listedFiles(files, dim);
    // Nobody reads for a census-only dimension, so no lost evidence could raise its numbers.
    const lowerBound = !censusOnly && !isComplete(runs, { dim });
    return { dim, censusOnly, runId, ...totalsOf(own, dim, lowerBound), signals: signalCounts(own, dim) };
  });
  const complete = isComplete(runs, {});
  return {
    ...answer, status: complete ? 'ok' : 'partial', code: rejected, newestRunId: ingested[0].runId,
    totals: totalsOf(files, undefined, !complete), dimensions: rows.sort(leastReadFirst), signals: signalCounts(files),
    preview: previewOf(ingested[0].evidence),
  };
}
