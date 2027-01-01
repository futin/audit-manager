// The run.json schema's vocabulary and its validator — a leaf module (no imports at all), so the board can load validateRun without the transcript,
// ledger and census code runjson.mjs assembles a run with. The contract is docs/subsystems/run-json.md.

export const SCHEMA = 1;
export const SEVERITIES = ["Critical", "Important", "Minor"];
export const CARRIED_REASONS = ["dimension not run", "auditor at line cap"];
/** Where a new unkeyed finding's cited line comes from, against the last measure of its dimension. */
export const ORIGINS = ["introduced", "older"];

/** The `dims.skipped` reason of a dimension nobody asked this run to measure (as opposed to a census reason: nothing to audit). */
export const NOT_REQUESTED = "not requested";
/** True when a skip reason is `NOT_REQUESTED`, ignoring case and surrounding whitespace. */
export const isNotRequested = (reason) => typeof reason === "string" && reason.trim().toLowerCase() === NOT_REQUESTED;

/** What a `dims.skipped` reason starts with when the dimension applies but its check could not run this time; the cause follows. */
export const NOT_CHECKED_PREFIX = "not checked: ";
/** True when a skip reason says the check could not run: the dimension's last measurement still stands. */
export const isNotChecked = (reason) => typeof reason === "string" && reason.startsWith(NOT_CHECKED_PREFIX);

/**
 * Every finding status, in report order, and what it means for the three questions the skill asks of a status:
 *   open      still a defect after this run (the board's open counts, the priors reconcile routes);
 *   graded    counts against its dimensions' grades (a carried-not-run finding is open but its dimension did not run, so it is not graded);
 *   priorOpen a prior finding still open in this run — the report's *Still open* section.
 */
export const STATUS_CLASS = Object.freeze({
  new: Object.freeze({ open: true, graded: true, priorOpen: false }),
  "still-open": Object.freeze({ open: true, graded: true, priorOpen: true }),
  "carried-unchanged": Object.freeze({ open: true, graded: true, priorOpen: true }),
  "carried-deferred": Object.freeze({ open: true, graded: true, priorOpen: true }),
  "carried-not-run": Object.freeze({ open: true, graded: false, priorOpen: true }),
  resolved: Object.freeze({ open: false, graded: false, priorOpen: false }),
  refuted: Object.freeze({ open: false, graded: false, priorOpen: false }),
});

export const STATUSES = Object.freeze(Object.keys(STATUS_CLASS));
const statusesWhere = (key) => Object.freeze(new Set(STATUSES.filter((s) => STATUS_CLASS[s][key])));
export const OPEN_STATUSES = statusesWhere("open");
export const GRADED_STATUSES = statusesWhere("graded");
export const PRIOR_OPEN_STATUSES = statusesWhere("priorOpen");

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isCount = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;
/** True for a whole number of at least 1: what `standsFor` and `minorsWeighed` hold when they are there. */
export const isPositiveInt = (v) => Number.isInteger(v) && v >= 1;

/** `undefined` counts as absent throughout: runjson.mjs validates a run before it is serialised, which drops such a key. */
const isOptionalText = (v) => v === undefined || typeof v === "string";
const isNullableText = (v) => v === null || isOptionalText(v);
const isOptionalTextList = (v) => v === undefined || (Array.isArray(v) && v.every((s) => typeof s === "string"));

/**
 * `census` absent or null passes; otherwise it is an object whose `loc` is absent, null, or `{ total, source?, docs? }` with `total` a finite number ≥ 0 and
 * `source` / `docs` each absent, null or one. The board renders `loc.total` unguarded, so a record that breaks this is unreadable rather than a blank page.
 */
function censusErrors(census) {
  if (census === undefined || census === null) return [];
  if (!isObject(census)) return ["census must be an object or null"];
  const loc = census.loc;
  if (loc === undefined || loc === null) return [];
  if (!isObject(loc)) return ["census.loc must be an object or null"];
  const errors = [];
  if (!isCount(loc.total)) errors.push("census.loc.total must be a number of at least 0");
  for (const key of ["source", "docs"]) {
    if (loc[key] !== undefined && loc[key] !== null && !isCount(loc[key])) errors.push(`census.loc.${key} must be a number of at least 0 or null`);
  }
  return errors;
}

const OPTIONAL_USAGE_KEYS = ["toolCalls", "peakContext", "compacted"];
const USAGE_KEYS = ["inputTotal", "input", "cacheRead", "cacheCreation", "output", "messages"];

/**
 * Problems with `cost`, as sentences: absent or null is fine (imported records carry null); otherwise `agents` and every `auditors` / `skeptics` token
 * field must be a number of at least 0, so the board's `inputTokensOf` never reads a field that is not there. `orchestrator` is optional (older records and
 * runs without a parent session transcript lack it) and, when present, follows the same rule.
 * @param {unknown} cost
 * @returns {string[]}
 */
function costErrors(cost) {
  if (cost === undefined || cost === null) return [];
  if (!isObject(cost)) return ["cost must be an object or null"];
  const errors = [];
  if (!isCount(cost.agents)) errors.push("cost.agents must be a number of at least 0");
  for (const side of ["auditors", "skeptics", "orchestrator"]) {
    const usage = cost[side];
    if (side === "orchestrator" && usage === undefined) continue;
    if (!isObject(usage)) {
      errors.push(`cost.${side} must be an object of token counts`);
      continue;
    }
    for (const key of USAGE_KEYS) if (!isCount(usage[key])) errors.push(`cost.${side}.${key} must be a number of at least 0`);
    for (const key of OPTIONAL_USAGE_KEYS) if (usage[key] !== undefined && !isCount(usage[key])) errors.push(`cost.${side}.${key} must be a number of at least 0`);
  }
  if (cost.auditorAgent !== undefined && (typeof cost.auditorAgent !== "string" || cost.auditorAgent === "")) {
    errors.push("cost.auditorAgent must be a non-empty string");
  }
  return errors;
}

const FINDING_TEXTS = ["claim", "evidence", "failureScenario", "verification", "fix", "file", "key"];
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const isCitation = (c) => isObject(c) && typeof c.path === "string" && isOptionalText(c.v);

/** What is wrong with a finding's optional fields, as the end of a sentence each. The board renders them or calls string methods on them unguarded. */
function findingFieldErrors(f) {
  const errors = FINDING_TEXTS.filter((key) => !isOptionalText(f[key])).map((key) => `${key} must be a string`);
  if (f.firstSeen !== undefined && !(typeof f.firstSeen === "string" && DAY.test(f.firstSeen))) errors.push("firstSeen must be a YYYY-MM-DD date");
  if (f.line !== undefined && f.line !== null && !Number.isFinite(f.line)) errors.push("line must be a number or null");
  if (f.cited !== undefined && !(Array.isArray(f.cited) && f.cited.every(isCitation))) errors.push("cited must be an array of { path, v? }");
  if (Array.isArray(f.dimensions) && !f.dimensions.every((d) => typeof d === "string")) errors.push("dimensions must hold dimension names");
  return errors;
}

/** A run's evidence identity: the lowercase RFC 4122 UUID of state-owner.mjs / evidence-schema.mjs, copied here because this module imports nothing. */
const EVIDENCE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Problems with a run.json, as sentences; empty when it is valid. */
export function validateRun(run) {
  if (!run || typeof run !== "object") return ["run.json is not an object"];
  const errors = [];
  if (run.schema !== SCHEMA) errors.push(`schema must be ${SCHEMA}, got ${run.schema}`);
  if (typeof run.runId !== "string" || run.runId === "") errors.push("runId is missing");
  if (run.evidenceId !== undefined && (typeof run.evidenceId !== "string" || !EVIDENCE_ID.test(run.evidenceId))) errors.push("evidenceId must be a canonical lowercase UUID");
  if (typeof run.date !== "string") errors.push("date is missing");
  for (const key of ["commit", "tier"]) if (!isNullableText(run[key])) errors.push(`${key} must be a string or null`);
  for (const key of ["notCovered", "unparsed"]) if (!isOptionalTextList(run[key])) errors.push(`${key} must be an array of strings`);
  if (!run.dims || !Array.isArray(run.dims.run) || !Array.isArray(run.dims.skipped)) errors.push("dims.run and dims.skipped must be arrays");
  else {
    run.dims.run.forEach((d, i) => {
      if (typeof d !== "string") errors.push(`dims.run[${i}] must be a dimension name`);
    });
    run.dims.skipped.forEach((s, i) => {
      if (!isObject(s) || typeof s.dim !== "string" || typeof s.reason !== "string") errors.push(`dims.skipped[${i}] must be { dim, reason }`);
    });
  }
  if (!run.dimensions || typeof run.dimensions !== "object") errors.push("dimensions is missing");
  const isScore = (v) => Number.isInteger(v) && v >= 0 && v <= 100;
  for (const [dim, d] of Object.entries(run.dimensions && typeof run.dimensions === "object" ? run.dimensions : {})) {
    if (!isNullableText(d?.grade)) errors.push(`dimensions.${dim}.grade must be a string or null`);
    if (!isOptionalText(d?.summary)) errors.push(`dimensions.${dim}.summary must be a string`);
    if (d?.score !== undefined && !isScore(d.score)) errors.push(`dimensions.${dim}.score must be an integer from 0 to 100`);
    if (d?.minorsWeighed !== undefined && !isPositiveInt(d.minorsWeighed)) errors.push(`dimensions.${dim}.minorsWeighed must be a whole number of at least 1`);
  }
  if (run.overall !== undefined && run.overall !== null && !isObject(run.overall)) errors.push("overall must be an object or null");
  if (!isNullableText(run.overall?.grade)) errors.push("overall.grade must be a string or null");
  if (run.overall?.score !== undefined && run.overall.score !== null && !isScore(run.overall.score)) {
    errors.push("overall.score must be an integer from 0 to 100 or null");
  }
  if (run.overall?.heldBy !== undefined && typeof run.overall.heldBy !== "string") errors.push("overall.heldBy must be a dimension name");
  errors.push(...censusErrors(run.census));
  errors.push(...costErrors(run.cost));
  if (!Array.isArray(run.findings)) return [...errors, "findings must be an array"];
  run.findings.forEach((f, i) => {
    const at = `finding ${i + 1}${f && f.id ? ` (${f.id})` : ""}`;
    if (!f || typeof f.id !== "string" || f.id === "") errors.push(`${at}: id is missing`);
    if (!STATUSES.includes(f?.status)) errors.push(`${at}: status "${f?.status}" is not one of ${STATUSES.join(" | ")}`);
    if (!SEVERITIES.includes(f?.severity)) errors.push(`${at}: severity "${f?.severity}" is not one of ${SEVERITIES.join(" | ")}`);
    if (!Array.isArray(f?.dimensions) || f.dimensions.length === 0) errors.push(`${at}: dimensions must be a non-empty array`);
    if (f?.status === "carried-not-run" && !CARRIED_REASONS.includes(f.reason)) {
      errors.push(`${at}: a carried-not-run finding needs reason ${CARRIED_REASONS.join(" | ")}`);
    }
    if (f?.origin !== undefined) {
      if (!ORIGINS.includes(f.origin)) errors.push(`${at}: origin "${f.origin}" is not one of ${ORIGINS.join(" | ")}`);
      else if (f.status !== "new" || f.key !== undefined) errors.push(`${at}: origin is only for a new finding without a key`);
    }
    if (f?.standsFor !== undefined && !isPositiveInt(f.standsFor)) errors.push(`${at}: standsFor must be a whole number of at least 1`);
    if (f) errors.push(...findingFieldErrors(f).map((e) => `${at}: ${e}`));
  });
  return errors;
}
