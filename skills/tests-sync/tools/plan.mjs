// Reads and validates a repo's `.tests-sync/plan.json`, and decides which tracked files are measured source. Zero dependencies: the glob matcher is
// hand-written because `path.matchesGlob` prints an ExperimentalWarning on the early Node 22 releases.

import { readRepoFile } from "../../audit/repo-file.mjs";
import { isTestSide } from "../../audit/test-paths.mjs";

const DEFAULT_THRESHOLD = { lines: 80, branches: 70 };
// The plan comes from the audited checkout, and matching costs glob length x path length for every tracked file, so its globs are held to a total length.
const MAX_GLOB_CHARS = 20_000;
// The matching budget of one glob set, in steps and not in time, so a gate answers the same everywhere: MAX_STEPS, or STEPS_PER_CHAR for every character of the
// paths asked so far when that is more. The first bounds a small repo (the worst globs reach it in seconds); the second lets an ordinary plan, some tens of
// live states per character, pass on a repo of any size, and still bounds the work per tracked file.
const MAX_STEPS = 70_000_000;
const STEPS_PER_CHAR = 100;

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
  checkGlobs([["sources", sources], ["exclude", exclude], ["config", config], ...suites.map((s) => [`suite "${s.name}": tests`, s.tests ?? []])]);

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

// Throws a PlanError when the globs of all `[field, globs]` lists are too long together, or naming the field of the first glob that does not compile.
function checkGlobs(fields) {
  const held = fields.reduce((sum, [, globs]) => globs.reduce((n, glob) => n + glob.length, sum), 0);
  if (held > MAX_GLOB_CHARS) throw new PlanError(`the globs hold ${held} characters, the limit is ${MAX_GLOB_CHARS}`);
  for (const [field, globs] of fields) {
    try {
      for (const glob of globs) compileGlob(glob);
    } catch (err) {
      throw new PlanError(`${field}: ${err.message}`);
    }
  }
}

const isAny = () => true;
const isNotSlash = (c) => c !== "/";
const isSlash = (c) => c === "/";

// `chars` is the length of the paths asked, `steps` what matching them took.
const newMeter = () => ({ steps: 0, chars: 0 });

function spend(meter, steps) {
  meter.steps += steps;
  if (meter.steps > MAX_STEPS && meter.steps > meter.chars * STEPS_PER_CHAR) throw new PlanError("the globs take too many steps to match");
}

// Compiles one glob into a predicate over a POSIX relative path. `**` spans directories (and may span none), `*` and `?` stay inside one segment,
// `{a,b}` is an alternation (no nesting: a PlanError).
//
// The glob becomes a list of states: `on` holds the moves that consume one character, `free` the moves that consume none. Matching walks the path once and
// keeps the set of states the glob can be in, so it never backtracks and costs at most glob length x path length. Every state in that set is one step, before
// the first character and after each one, added to `meter`, which the globs of one set share; past the budget the predicate throws a PlanError.
function compileGlob(glob, meter = newMeter()) {
  const states = [];
  const add = () => states.push({ on: [], free: [] }) - 1;
  let at = add();
  let group = null;
  const lastClose = glob.lastIndexOf("}");
  // Consumes one character that `accepts`.
  const one = (accepts) => {
    const next = add();
    states[at].on.push([accepts, next]);
    at = next;
  };
  // Consumes any run, empty included, of characters that `accepts`.
  const run = (accepts) => {
    const next = add();
    states[at].on.push([accepts, at]);
    states[at].free.push(next);
    at = next;
  };
  const openAlternative = () => {
    at = add();
    states[group.start].free.push(at);
  };
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        const atSegmentStart = i === 0 || glob[i - 1] === "/";
        if (atSegmentStart && glob[i + 2] === "/") {
          // Nothing, or anything that ends in a slash.
          const inside = add();
          const next = add();
          states[at].free.push(inside, next);
          states[inside].on.push([isAny, inside], [isSlash, next]);
          at = next;
          i += 2;
        } else {
          run(isAny);
          i += 1;
        }
      } else {
        run(isNotSlash);
      }
    } else if (c === "?") one(isNotSlash);
    else if (c === "{" && i < lastClose) {
      if (group) throw new PlanError("nested braces are not supported in a glob");
      group = { start: at, end: add() };
      openAlternative();
    } else if (c === "}" && group) {
      states[at].free.push(group.end);
      at = group.end;
      group = null;
    } else if (c === "," && group) {
      states[at].free.push(group.end);
      openAlternative();
    } else one((x) => x === c);
  }
  const accept = at;

  // The sets of states are lists, and `mark` holds the round in which a state last joined one: no allocation per character.
  const mark = new Float64Array(states.length);
  let round = 0;
  const join = (list, state) => {
    if (mark[state] === round) return;
    mark[state] = round;
    list.push(state);
  };
  // Adds to `list` every state a free move leads to, those added on the way included.
  const close = (list) => {
    for (let i = 0; i < list.length; i++) for (const next of states[list[i]].free) join(list, next);
    return list;
  };
  round += 1;
  const start = [];
  join(start, 0);
  close(start);
  let spare = [];
  let other = [];
  return (filePath) => {
    let reached = start;
    spend(meter, reached.length);
    for (let i = 0; i < filePath.length && reached.length > 0; i++) {
      const after = reached === spare ? other : spare;
      after.length = 0;
      round += 1;
      const c = filePath[i];
      // Indexed loops: this is the step the budget counts, and its cost decides how long the worst plan runs.
      for (let k = 0; k < reached.length; k++) {
        const moves = states[reached[k]].on;
        for (let m = 0; m < moves.length; m++) if (moves[m][0](c)) join(after, moves[m][1]);
      }
      reached = close(after);
      spend(meter, reached.length);
    }
    // The last round marked exactly the states of `reached`; only an empty path consumes nothing.
    return reached === start ? start.includes(accept) : mark[accept] === round;
  };
}

// One predicate for a list of globs, true when any matches; they count their steps on the one `meter`, and each path asked adds its length to it.
function compileSet(globs, meter) {
  const matchers = globs.map((glob) => compileGlob(glob, meter));
  return (filePath) => {
    meter.chars += filePath.length;
    for (let i = 0; i < matchers.length; i++) if (matchers[i](filePath)) return true;
    return false;
  };
}

// The compiled form of each `config` list, its step count included: callers ask one file at a time.
const configSets = new WeakMap();

/** True when the repo-relative POSIX `filePath` matches `glob` (`*`, `**`, `?`, `{a,b}`). */
export function matchGlob(filePath, glob) {
  return compileGlob(glob)(filePath);
}

/** True when `filePath` is one of the plan's `config` files. An entry is a glob, and an exact path is a glob that matches only itself. The one reading of
 * `config`: the stamp's inputs, the PR gate and the fix guard all go through it. */
export function isConfig(filePath, config = []) {
  let matches = configSets.get(config);
  if (!matches) {
    matches = compileSet(config, newMeter());
    configSets.set(config, matches);
  }
  return matches(filePath);
}

/** The tracked files the plan measures, sorted: matched by a `sources` glob, by no `exclude` glob, and not on the test side. */
export function inScopeSources(tracked, plan) {
  const meter = newMeter();
  const include = compileSet(plan.sources, meter);
  const skip = compileSet(plan.exclude ?? [], meter);
  return tracked.filter((f) => include(f) && !skip(f) && !isTestSide(f)).sort();
}
