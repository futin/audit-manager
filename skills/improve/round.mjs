// round.json: the headless round session's report, written as its last act. The contract is docs/subsystems/improve-json.md.
import fs from "node:fs";

export const SCHEMA = 1;
const STOPS = ["reached", "stalled", "needs-human"];
const SEVERITIES = ["Critical", "Important", "Minor"];
const OUTCOMES = ["addressed", "disputed", "skipped"];

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isText = (v) => typeof v === "string";
const isPr = (v) => v === null || (isObject(v) && isText(v.title) && isText(v.body));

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
    else {
      if (!isText(r.checks.command)) errors.push("checks.command must be a string");
      if (r.checks.result !== "pass" && r.checks.result !== "fail") errors.push("checks.result must be pass or fail");
      if (!isText(r.checks.tail)) errors.push("checks.tail must be a string");
    }
  }
  if (!isObject(r.prs) || !isPr(r.prs.audit) || !isPr(r.prs.fix)) errors.push("prs must be { audit, fix }, each { title, body } or null");

  // Consistency with the stop table: only judged once every finding is well formed.
  if (findingsOk && errors.length === 0) {
    const list = r.findings;
    if (list.some((f) => f.severity === "Critical") && r.stop !== "needs-human") errors.push("a Critical finding needs stop needs-human");
    else if (list.length > 0 && list.every((f) => f.outcome !== "addressed") && r.stop !== "needs-human") {
      errors.push("findings that are all disputed or skipped need stop needs-human");
    }
    if (r.stop === "reached" && list.some((f) => f.outcome === "addressed")) errors.push("stop reached is decided before any fix, so no finding is addressed");
  }
  return errors;
}

/** The round.json at `file`: `{ round }`, or `{ error }` (one line) when it is missing, unparseable or invalid. */
export function readRound(file) {
  let round;
  try {
    round = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    return { error: `${file}: ${String(e.message).split("\n")[0]}` };
  }
  const errors = validateRound(round);
  return errors.length ? { error: `${file}: ${errors[0]}` } : { round };
}
