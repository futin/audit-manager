// Reads and validates a repo's `.tests-sync/plan.json`, and decides which tracked files are measured source. Zero dependencies: the glob matcher is
// hand-written because `path.matchesGlob` prints an ExperimentalWarning on the early Node 22 releases.

import { readRepoFile } from "../../audit/repo-file.mjs";
import { isTestSide } from "../../audit/test-paths.mjs";

const DEFAULT_THRESHOLD = { lines: 80, branches: 70 };

/** A plan that cannot be used; the message is the one-line reason. */
export class PlanError extends Error {
  constructor(message) {
    super(message);
    this.name = "PlanError";
  }
}

function isPercent(n) {
  return typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 100;
}

function stringList(value, field, { required = false } = {}) {
  if (value === undefined && !required) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || v === "")) throw new PlanError(`${field} must be an array of non-empty strings`);
  if (required && value.length === 0) throw new PlanError(`${field} must not be empty`);
  return value;
}

/** Reads `<gitRoot>/.tests-sync/plan.json`: `null` when absent, a Plan with defaults filled, or a PlanError naming the first bad field. */
export function readPlan(gitRoot) {
  let text;
  try {
    text = readRepoFile(gitRoot, ".tests-sync/plan.json");
  } catch (err) {
    throw new PlanError(err.message);
  }
  if (text === null) return null;
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new PlanError(`plan.json is not valid JSON: ${err.message.split("\n")[0]}`);
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new PlanError("plan.json must be a JSON object");
  if (raw.schema !== 1) throw new PlanError("schema must be 1");
  if (!Array.isArray(raw.suites) || raw.suites.length === 0) throw new PlanError("suites must be a non-empty array");

  const names = new Set();
  const suites = raw.suites.map((suite, i) => {
    if (suite === null || typeof suite !== "object" || typeof suite.name !== "string" || suite.name === "") {
      throw new PlanError(`suites[${i}]: name is required`);
    }
    if (names.has(suite.name)) throw new PlanError(`suite "${suite.name}": name is used twice`);
    names.add(suite.name);
    if (typeof suite.command !== "string" || suite.command.split("{lcov}").length !== 2) {
      throw new PlanError(`suite "${suite.name}": command must contain {lcov} exactly once`);
    }
    const out = { name: suite.name, command: suite.command };
    if (suite.tests !== undefined) out.tests = stringList(suite.tests, "tests", { required: true });
    if (suite.scoped !== undefined) {
      if (typeof suite.scoped !== "string" || suite.scoped.split("{files}").length !== 2) {
        throw new PlanError(`suite "${suite.name}": scoped must contain {files} exactly once`);
      }
      if (suite.scoped.includes("{lcov}")) throw new PlanError(`suite "${suite.name}": scoped must not contain {lcov}`);
      out.scoped = suite.scoped;
    }
    return out;
  });

  if (raw.setup !== undefined && typeof raw.setup !== "string") throw new PlanError("setup must be a string");
  if (raw.timeoutMinutes !== undefined && !(Number.isInteger(raw.timeoutMinutes) && raw.timeoutMinutes > 0)) {
    throw new PlanError("timeoutMinutes must be a positive integer");
  }
  const sources = stringList(raw.sources, "sources", { required: true });
  const exclude = stringList(raw.exclude, "exclude");
  const config = stringList(raw.config, "config");

  const given = raw.threshold ?? {};
  if (typeof given !== "object" || Array.isArray(given)) throw new PlanError("threshold must be an object");
  const threshold = { ...DEFAULT_THRESHOLD };
  for (const key of ["lines", "branches"]) {
    if (given[key] === undefined) continue;
    if (!isPercent(given[key])) throw new PlanError(`threshold.${key} must be a number from 0 to 100`);
    threshold[key] = given[key];
  }

  const plan = { schema: 1, suites, sources, exclude, config, threshold };
  if (raw.setup !== undefined) plan.setup = raw.setup;
  if (raw.timeoutMinutes !== undefined) plan.timeoutMinutes = raw.timeoutMinutes;
  return plan;
}

// Translates one glob to a RegExp over a POSIX relative path. `**` spans directories (and may span none), `*` and `?` stay inside one segment,
// `{a,b}` is an alternation (no nesting).
function globToRegExp(glob) {
  let re = "";
  let inBraces = false;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        const atSegmentStart = i === 0 || glob[i - 1] === "/";
        if (atSegmentStart && glob[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") re += "[^/]";
    else if (c === "{" && glob.indexOf("}", i) !== -1) {
      inBraces = true;
      re += "(?:";
    } else if (c === "}" && inBraces) {
      inBraces = false;
      re += ")";
    } else if (c === "," && inBraces) re += "|";
    else re += c.replace(/[.+^$()|[\]\\{}]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** True when the repo-relative POSIX `filePath` matches `glob` (`*`, `**`, `?`, `{a,b}`). */
export function matchGlob(filePath, glob) {
  return globToRegExp(glob).test(filePath);
}

/** True when `filePath` is one of the plan's `config` files. An entry is a glob, and an exact path is a glob that matches only itself. The one reading of
 * `config`: the stamp's inputs, the PR gate and the fix guard all go through it. */
export function isConfig(filePath, config = []) {
  return config.some((glob) => matchGlob(filePath, glob));
}

/** The tracked files the plan measures, sorted: matched by a `sources` glob, by no `exclude` glob, and not on the test side. */
export function inScopeSources(tracked, plan) {
  const include = plan.sources.map(globToRegExp);
  const skip = (plan.exclude ?? []).map(globToRegExp);
  return tracked
    .filter((f) => include.some((re) => re.test(f)) && !skip.some((re) => re.test(f)) && !isTestSide(f))
    .sort();
}
