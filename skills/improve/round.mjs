// round.json: the headless round session's report, written as its last act; ci-fix-r<n>.json: the CI-fix session's. The contract is
// docs/subsystems/improve-json.md. As a CLI it is the sessions' own check before they end: `node round.mjs --round <file>`, `--ci-fix <file>` or
// `--resolve <file>`.
import fs from "node:fs";
import { isMain, parseCli } from "../audit/cli.mjs";

export const SCHEMA = 1;
const STOPS = ["reached", "stalled", "needs-human"];
const SEVERITIES = ["Critical", "Important", "Minor"];
const OUTCOMES = ["addressed", "disputed", "skipped"];

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isText = (v) => typeof v === "string";
export const isPr = (v) => v === null || (isObject(v) && isText(v.title) && isText(v.body));

/** Problems with a `checks` object `{ command, result, tail }`. */
function checksErrors(c) {
  const errors = [];
  if (!isText(c.command)) errors.push("checks.command must be a string");
  if (c.result !== "pass" && c.result !== "fail") errors.push("checks.result must be pass or fail");
  if (!isText(c.tail)) errors.push("checks.tail must be a string");
  return errors;
}

/** Problems with a round.json, as sentences; empty when it is valid. */
export function validateRound(r) {
  if (!isObject(r)) return ["round.json is not an object"];
  const errors = [];
  if (r.schema !== SCHEMA) errors.push(`schema must be ${SCHEMA}, got ${r.schema}`);
  if (!Number.isInteger(r.round) || r.round < 1) errors.push("round must be an integer of at least 1");
  if (!isText(r.run) || r.run === "") errors.push("run must be a record file name");
  if (typeof r.reused !== "boolean") errors.push("reused must be a boolean");
  if (r.stop !== null && !STOPS.includes(r.stop)) errors.push(`stop must be null or one of ${STOPS.join(", ")}`);

  let findingsOk = Array.isArray(r.findings);
  if (!findingsOk) errors.push("findings must be an array");
  else {
    r.findings.forEach((f, i) => {
      if (!isObject(f)) return (findingsOk = false), errors.push(`findings[${i}] must be an object`);
      if (!isText(f.id) || f.id === "") findingsOk = false, errors.push(`findings[${i}].id is missing`);
      if (!SEVERITIES.includes(f.severity)) findingsOk = false, errors.push(`findings[${i}].severity must be one of ${SEVERITIES.join(", ")}`);
      if (!OUTCOMES.includes(f.outcome)) findingsOk = false, errors.push(`findings[${i}].outcome must be one of ${OUTCOMES.join(", ")}`);
    });
  }
  if (!Array.isArray(r.choices) || !r.choices.every(isText)) errors.push("choices must be an array of strings");
  if (r.checks !== null) {
    if (!isObject(r.checks)) errors.push("checks must be an object or null");
    else errors.push(...checksErrors(r.checks));
  }
  if (!isObject(r.prs) || !isPr(r.prs.audit) || !isPr(r.prs.fix)) errors.push("prs must be { audit, fix }, each { title, body } or null");

  // Consistency with the stop table: only judged once every finding is well formed.
  if (findingsOk && errors.length === 0) {
    const list = r.findings;
    const fixedCritical = list.find((f) => f.severity === "Critical" && f.outcome !== "skipped");
    if (fixedCritical) errors.push(`Critical ${fixedCritical.id} is never fixed unattended: its outcome must be skipped, got ${fixedCritical.outcome}`);
    if (list.some((f) => f.severity === "Critical") && r.stop !== "needs-human") errors.push("a Critical finding needs stop needs-human");
    else if (list.length > 0 && list.every((f) => f.outcome !== "addressed") && r.stop !== "needs-human") {
      errors.push("findings that are all disputed or skipped need stop needs-human");
    }
    if (r.stop === "reached" && list.some((f) => f.outcome === "addressed")) errors.push("stop reached is decided before any fix, so no finding is addressed");
  }
  return errors;
}

/** Problems with a ci-fix-r<n>.json, as sentences; empty when it is valid. `checks` is never null: the CI-fix session always runs them. */
export function validateCiFix(r) {
  if (!isObject(r)) return ["ci-fix report is not an object"];
  const errors = [];
  if (r.schema !== SCHEMA) errors.push(`schema must be ${SCHEMA}, got ${r.schema}`);
  if (!Number.isInteger(r.round) || r.round < 1) errors.push("round must be an integer of at least 1");
  if (!isObject(r.checks)) errors.push("checks must be an object");
  else errors.push(...checksErrors(r.checks));
  if (!isText(r.note)) errors.push("note must be a string");
  return errors;
}

/**
 * Problems with a resolve-r<n>.json, as sentences; empty when it is valid. The resolve session writes it after merging the base into a fix PR whose code
 * conflicts with another loop's merged fixes; `checks` is never null, since the session always runs them.
 */
export function validateResolve(r) {
  if (!isObject(r)) return ["resolve report is not an object"];
  const errors = [];
  if (r.schema !== SCHEMA) errors.push(`schema must be ${SCHEMA}, got ${r.schema}`);
  if (!Number.isInteger(r.round) || r.round < 1) errors.push("round must be an integer of at least 1");
  if (!isObject(r.checks)) errors.push("checks must be an object");
  else errors.push(...checksErrors(r.checks));
  if (!isText(r.note)) errors.push("note must be a string");
  return errors;
}

/**
 * Problems with a measure.json, as sentences; empty when it is valid: `{ schema, run?, dims?, prs: { audit: { title, body } } }`. The Measure session writes it
 * after its audit; `prs.audit` is checked as round.json's `prs` is, and is never null.
 */
export function validateMeasure(m) {
  if (!isObject(m)) return ["measure.json is not an object"];
  const errors = [];
  if (m.schema !== SCHEMA) errors.push(`schema must be ${SCHEMA}, got ${m.schema}`);
  if (m.run !== undefined && (!isText(m.run) || m.run === "")) errors.push("run must be a record file name");
  if (m.dims !== undefined && (!Array.isArray(m.dims) || m.dims.length === 0 || !m.dims.every(isText))) errors.push("dims must be a non-empty array of strings");
  if (!isObject(m.prs) || m.prs.audit === null || !isPr(m.prs.audit)) errors.push("prs must be { audit: { title, body } }");
  return errors;
}

/** The JSON at `file` checked by `validate`: `{ [key]: value }`, or `{ error }` (one line) when it is missing, unparseable or invalid. */
function readChecked(file, validate, key) {
  let value;
  try {
    value = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    return { error: `${file}: ${String(e.message).split("\n")[0]}` };
  }
  const errors = validate(value);
  return errors.length ? { error: `${file}: ${errors[0]}` } : { [key]: value };
}

/** The round.json at `file`: `{ round }`, or `{ error }` (one line) when it is missing, unparseable or invalid. */
export const readRound = (file) => readChecked(file, validateRound, "round");

/** The measure.json at `file`: `{ measure }`, or `{ error }` (one line) when it is missing, unparseable or invalid. */
export const readMeasure = (file) => readChecked(file, validateMeasure, "measure");

/** The ci-fix-r<n>.json at `file`: `{ ciFix }`, or `{ error }` (one line) when it is missing, unparseable or invalid. */
export const readCiFix = (file) => readChecked(file, validateCiFix, "ciFix");

/** The resolve-r<n>.json at `file`: `{ resolve }`, or `{ error }` (one line) when it is missing, unparseable or invalid. */
export const readResolve = (file) => readChecked(file, validateResolve, "resolve");

if (isMain(import.meta.url)) {
  const parsed = parseCli(process.argv.slice(2), { round: { type: "string" }, "ci-fix": { type: "string" }, resolve: { type: "string" } });
  const v = parsed?.values;
  if (!v || parsed.positionals.length || [v.round, v["ci-fix"], v.resolve].filter(Boolean).length !== 1) {
    console.error("usage: round.mjs (--round <round-<n>.json> | --ci-fix <ci-fix-r<n>.json> | --resolve <resolve-r<n>.json>)");
    process.exit(2);
  }
  const read = v.round ? readRound(v.round) : v["ci-fix"] ? readCiFix(v["ci-fix"]) : readResolve(v.resolve);
  console.log(read.error ?? "ok");
  process.exit(read.error ? 1 : 0);
}
