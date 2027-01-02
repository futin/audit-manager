// The repo state: every dimension's latest measurement plus one overall, carried in each run.json as `state`. Pure functions over parsed records; the
// git-derived `changedSince` is filled in by runjson.mjs, and the readers `stateOf` and `stateAfter` live here too.
// Imports stay within grade, dimensions, report-name and run-schema.

import { DIMENSIONS } from "./dimensions.mjs";
import { gradeDimension, overallOf } from "./grade.mjs";
import { parseReportName } from "./report-name.mjs";
import { SCHEMA, isNotChecked, isNotRequested, isPositiveInt, validateRun } from "./run-schema.mjs";

/**
 * @typedef {{ status: "measured", depth: "audit", score: number, grade: string, C: number, I: number, M: number, minorsWeighed?: number, runId: string,
 *   commit: string|null, tier: string|null, inScope: number|null, readShare: number|null, changedSince: number|null }} MeasuredEntry
 * @typedef {{ status: "not-applicable", reason: string, runId: string }} NotApplicableEntry
 * @typedef {MeasuredEntry | NotApplicableEntry} Entry
 * @typedef {{ basis: string[], overall: { grade: string|null, score: number|null, heldBy: string|null }, dims: Record<string, Entry> }} State
 */

const isNum = (v) => typeof v === "number";
/** A recorded count: a whole number, zero or more. Anything else counts as not recorded. */
const isCount = (v) => Number.isInteger(v) && v >= 0;
const hasKey = (o, k) => o !== undefined && o !== null && Object.prototype.hasOwnProperty.call(o, k);

/**
 * The denominator of a dimension's Minor term: source LOC above 0, the same for every dimension (docs included, so trimming docs never raises the
 * penalty); for an imported record only, total LOC; otherwise none. `dim` is kept for the signature.
 */
function denominator(run, dim) {
  const loc = run.census?.loc;
  if (!loc) return undefined;
  if (isNum(loc.source) && loc.source > 0) return loc.source;
  if (run.imported && isNum(loc.total) && loc.total > 0) return loc.total;
  return undefined;
}

/**
 * Scores a record the skill never scored, in memory, with grade.mjs. A record that carries scores (`overall.score` and a `score` on every ran dimension,
 * null allowed) is returned as is (same object); anything else is regraded whole, and `regraded.printed` keeps the letter the record itself printed.
 * Pure: the input is never mutated.
 * @returns {{ run: object, regraded?: { printed: string|null } }}
 */
export function regradeRun(run) {
  const recorded = hasKey(run.overall, "score") && run.dims.run.every((d) => hasKey(run.dimensions[d], "score"));
  if (recorded) return { run };

  const dimensions = { ...run.dimensions };
  const entries = [];
  for (const dim of DIMENSIONS) {
    if (!run.dims.run.includes(dim)) continue;
    const d = run.dimensions[dim];
    if (!d || !isCount(d.C) || !isCount(d.I) || !isCount(d.M)) {
      const { note: _note, ...rest } = d ?? {};
      dimensions[dim] = { ...rest, grade: null, score: null };
      continue;
    }
    const { score, grade } = gradeDimension({ C: d.C, I: d.I, M: d.minorsWeighed ?? d.M, loc: denominator(run, dim) });
    const { note: _note, ...rest } = d;
    dimensions[dim] = { ...rest, score, grade };
    entries.push([dim, score]);
  }
  const { overallScore, overall, heldBy } = overallOf(entries);
  return {
    run: { ...run, dimensions, overall: { grade: overall, bump: false, score: overallScore, ...(heldBy ? { heldBy } : {}) } },
    regraded: { printed: run.overall?.grade ?? null },
  };
}

/** @returns {State["overall"]} the overall over every measured entry, in DIMENSIONS order. */
function overallOfDims(dims) {
  const entries = DIMENSIONS.filter((d) => dims[d]?.status === "measured").map((d) => [d, dims[d].score]);
  const { overallScore, overall, heldBy } = overallOf(entries);
  return { grade: overall ?? null, score: overallScore ?? null, heldBy: heldBy ?? null };
}

/**
 * Folds one (already regraded) run into the previous state: spec "How a run updates the state". Pure. `changedSince` is 0 for a dimension this run measured and
 * the previous entry's value for the rest; runjson.mjs overwrites those with git's answer.
 * @param {State|null} previous
 * @param {object} run
 * @returns {State}
 */
export function applyRun(previous, run) {
  const dims = { ...(previous?.dims ?? {}) };
  for (const dim of DIMENSIONS) {
    const d = run.dimensions?.[dim];
    if (run.dims.run.includes(dim) && isNum(d?.score)) {
      dims[dim] = {
        status: "measured", depth: "audit", score: d.score, grade: d.grade, C: d.C, I: d.I, M: d.M,
        ...(d.minorsWeighed !== undefined ? { minorsWeighed: d.minorsWeighed } : {}), runId: run.runId, commit: run.commit ?? null,
        tier: run.tier ?? null, inScope: d.buckets?.inScope ?? null, readShare: d.buckets?.readShare ?? null, changedSince: 0,
      };
    }
  }
  if (!run.imported) {
    for (const { dim, reason } of run.dims.skipped) {
      if (!DIMENSIONS.includes(dim) || isNotRequested(reason) || isNotChecked(reason)) continue;
      dims[dim] = { status: "not-applicable", reason, runId: run.runId };
    }
  }
  return { basis: [...(previous?.basis ?? []), run.runId], overall: overallOfDims(dims), dims };
}

/** True when every applicable dimension of `state` (a DIMENSIONS member not a not-applicable entry, never-requested ones included) was scored by `run`. */
export function measuredAll(state, run) {
  const { run: graded } = regradeRun(run);
  return DIMENSIONS.every((dim) => state.dims[dim]?.status === "not-applicable" || (graded.dims.run.includes(dim) && isNum(graded.dimensions?.[dim]?.score)));
}

/** Two report files by name, the older first: date, then n (numeric); a name that does not parse is older than one that does. */
function compareReportFiles(a, b) {
  const base = (f) => parseReportName(String(f).split("/").pop());
  const pa = base(a);
  const pb = base(b);
  if (!pa || !pb) return (pa ? 1 : 0) - (pb ? 1 : 0);
  if (pa.date !== pb.date) return pa.date < pb.date ? -1 : 1;
  return pa.n - pb.n;
}

/**
 * The one rule for which of two run records is the newer (a sort comparator, oldest first): the higher run id. A run id is a UTC time that never changes,
 * while a report's number only says in which order files got a free name, so a merge of two machines' audits can give an older run the higher one. A record
 * without a run id is older than every record with one; the file name (`compareReportFiles`) decides between equal ids, and between two without.
 * @param {{ file: string, run: object|null }} a
 * @param {{ file: string, run: object|null }} b
 */
export function compareRunAge(a, b) {
  const idOf = ({ run }) => (typeof run?.runId === "string" ? run.runId : "");
  const ia = idOf(a);
  const ib = idOf(b);
  if (ia !== ib) return ia < ib ? -1 : 1;
  return compareReportFiles(a.file, b.file);
}

/**
 * The records a reader folds: one per run id (duplicates keep the newer file), ordered by run id, both by `compareRunAge`. Returns the same record
 * objects, so a caller holding richer records (the board's, with `runDay`) gets them back.
 * @template {{ file: string, run: object }} R
 * @param {R[]} records
 * @returns {R[]}
 */
export function distinctRecords(records) {
  const byId = new Map();
  for (const rec of records) {
    const held = byId.get(rec.run.runId);
    byId.set(rec.run.runId, held && compareRunAge(held, rec) >= 0 ? held : rec);
  }
  return [...byId.values()].sort(compareRunAge);
}

/**
 * The stored block a reader trusts (spec 4.3): among the distinct records, the newest by run id whose `state.basis` is exactly the set of run ids present
 * (same length, every id contained). A reconciled record need not be the newest by run id, so any record qualifies. Null when none does.
 * @param {Array<{ file: string, run: object }>} records
 * @returns {State|null}
 */
export function storedState(records) {
  const ordered = distinctRecords(records);
  for (let i = ordered.length - 1; i >= 0; i--) {
    const basis = ordered[i].run.state?.basis;
    if (!Array.isArray(basis) || basis.length !== ordered.length) continue;
    const ids = new Set(basis);
    if (ordered.every((r) => ids.has(r.run.runId))) return ordered[i].run.state;
  }
  return null;
}

/**
 * The full fold: every distinct record (run-id order) regraded and applied from nothing. `changedSince` is left as `applyRun` writes it; callers decide
 * whether it can be trusted (a fold cannot run git). Null for no records.
 * @param {Array<{ file: string, run: object }>} records
 * @returns {State|null}
 */
export function foldState(records) {
  let state = null;
  for (const { run } of distinctRecords(records)) state = applyRun(state, regradeRun(run).run);
  return state;
}

/**
 * The state a reader uses: spec 4.3. Duplicate run ids keep the newest file; records are ordered by run id (`distinctRecords`). The state is the stored
 * block of the newest record whose basis is exactly the set of run ids present (`storedState`); otherwise `foldState`, with `changedSince` null for every
 * dimension the newest record did not measure (a fold cannot run git).
 * @param {Array<{ file: string, run: object }>} records
 * @returns {State|null}
 */
export function stateOf(records) {
  const stored = storedState(records);
  if (stored) return stored;
  const ordered = distinctRecords(records);
  if (ordered.length === 0) return null;
  const newest = ordered[ordered.length - 1].run;
  const state = foldState(ordered);
  for (const e of Object.values(state.dims)) if (e.status === "measured" && e.runId !== newest.runId) e.changedSince = null;
  return state;
}

/** The state after run `runId`: `stateOf` the records up to and including it, in run-id order. */
export function stateAfter(records, runId) {
  return stateOf(records.filter((r) => r.run.runId <= runId));
}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const nullableNum = (v) => v === null || isNum(v);
const nullableStr = (v) => v === null || typeof v === "string";

/**
 * Problems with `run.state` as sentences; empty when the block is absent or valid.
 * Keys outside DIMENSIONS are not allowed here (applyRun never writes them).
 */
export function validateState(run) {
  const state = run?.state;
  if (state === undefined) return [];
  if (!isObject(state)) return ["state must be an object"];
  const errors = [];
  if (!Array.isArray(state.basis) || state.basis.length === 0 || !state.basis.every((b) => typeof b === "string")) {
    errors.push("state.basis must be a non-empty array of run ids");
  }
  else if (state.basis[state.basis.length - 1] !== run.runId) errors.push("state.basis must end with the record's own runId");
  if (state.asOf !== undefined && !(typeof state.asOf === "string" && /^[0-9a-f]{40}$/.test(state.asOf))) {
    errors.push("state.asOf must be a 40-character commit sha");
  }
  const o = state.overall;
  if (!isObject(o) || !nullableStr(o.grade) || !nullableNum(o.score) || !nullableStr(o.heldBy)) {
    errors.push("state.overall must be { grade, score, heldBy }, each a value or null");
  }
  if (!isObject(state.dims)) return [...errors, "state.dims must be an object"];
  for (const [dim, e] of Object.entries(state.dims)) {
    const at = `state.dims.${dim}`;
    if (!DIMENSIONS.includes(dim)) {
      errors.push(`${at}: not a known dimension`);
      continue;
    }
    if (!isObject(e)) {
      errors.push(`${at} must be an object`);
      continue;
    }
    if (e.status === "measured") {
      if (!Number.isInteger(e.score) || e.score < 0 || e.score > 100) errors.push(`${at}.score must be an integer from 0 to 100`);
      if (typeof e.grade !== "string") errors.push(`${at}.grade must be a letter`);
      for (const k of ["C", "I", "M"]) if (!isCount(e[k])) errors.push(`${at}.${k} must be a whole number of at least 0`);
      if (e.minorsWeighed !== undefined && !isPositiveInt(e.minorsWeighed)) errors.push(`${at}.minorsWeighed must be a whole number of at least 1`);
      if (typeof e.runId !== "string") errors.push(`${at}.runId must be a run id`);
      if (e.depth !== "audit") errors.push(`${at}.depth must be "audit"`);
      for (const k of ["commit", "tier"]) if (!nullableStr(e[k])) errors.push(`${at}.${k} must be a string or null`);
      for (const k of ["inScope", "readShare", "changedSince"]) if (!nullableNum(e[k])) errors.push(`${at}.${k} must be a number or null`);
    } else if (e.status === "not-applicable") {
      if (typeof e.reason !== "string" || e.reason === "") errors.push(`${at}.reason must be a non-empty string`);
      if (typeof e.runId !== "string") errors.push(`${at}.runId must be a run id`);
    } else errors.push(`${at}.status must be "measured" or "not-applicable"`);
  }
  return errors;
}

/**
 * Whether a parsed value is a run record, the one answer for the board's reader and for the scripts that fold the other records of `audits/`: the cause in
 * the words the board shows when it is none, else what `regradeRun` returns. The full list of what is wrong with a record about to be written is not asked
 * here: that is `validateRun` and `validateState` themselves.
 *
 * It never throws for a parsed JSON value: on the board that would fail `GET /api/rows` for every repo. Quoting a value in a cause can throw, here and in the
 * validators (an object with a `toString` key has no text form), so they run inside the `try` too. A record past both validators can still make the skill
 * throw, so it is regraded and folded once here, and the throw lands in the cause instead of escaping later from a fold over every record.
 * @param {unknown} value
 * @returns {{ cause: string } | { run: object, regraded?: { printed: string|null } }}
 */
export function readRecord(value) {
  if (!isObject(value)) return { cause: "run.json is not an object" };
  try {
    if (value.schema !== SCHEMA) return { cause: `schema ${String(value.schema)} — board knows ${SCHEMA}` };
    let errors = validateRun(value);
    if (errors.length === 0) errors = validateState(value);
    if (errors.length > 0) return { cause: errors[0] + (errors.length > 1 ? ` (+${errors.length - 1} more)` : "") };
    const graded = regradeRun(value);
    applyRun(null, graded.run);
    return graded;
  } catch (e) {
    return { cause: `could not read the record — ${e instanceof Error ? e.message : String(e)}` };
  }
}
