// tests-sync fix-pass tools: scoped runs of new test files (`run-tests`), per-file coverage gain between two `measure --json` files (`gain`) and the
// test-only edit guard (`guard`). Zero dependencies.

import fs from "node:fs";
import path from "node:path";
import { parseCli } from "../../audit/cli.mjs";
import { isTestSide } from "../../audit/test-paths.mjs";
import { DEFAULT_TIMEOUT_MINUTES, failureOf, git as runGit, loadPlan, makeTempDir, removeTempDir, runSuiteShell, shellQuote } from "./tests-sync.mjs";
import { isConfig, matchGlob } from "./plan.mjs";

export { shellQuote };

const SNAPSHOT_PATH = ".tests-sync/snapshot.json";
const PLAN_PATH = ".tests-sync/plan.json";
const RUN_TESTS_USAGE = "usage: tests-sync.mjs run-tests <file>...";
const GAIN_USAGE = "usage: tests-sync.mjs gain --baseline <file> --fresh <file> <path>...";
const GUARD_USAGE = "usage: tests-sync.mjs guard [--base <ref>] [--round]";

/** A fix-pass request that cannot be served; the message is the one-line usage error (exit 2). */
export class FixUsage extends Error {
  constructor(message) {
    super(message);
    this.name = "FixUsage";
  }
}

// The suite runs that cover `testFiles`: a suite whose `tests` matches runs its `scoped` command over the matching files, or its full `command` when it has
// none; a suite without `tests` runs its full command. A file no suite runs is `dropped` as `no suite runs <path>`. A full command's `{lcov}` is a path in a
// fresh temp dir outside the repo; `dirs` lists those, for runTests to remove.
function planRuns(plan, testFiles) {
  const runs = [];
  const dirs = [];
  const dropped = [];
  const fullCommand = (suite) => {
    const dir = makeTempDir("tests-sync-run-");
    dirs.push(dir);
    return suite.command.split("{lcov}").join(shellQuote(path.join(dir, "lcov.info")));
  };
  const ran = new Set();
  for (const suite of plan.suites) {
    if (suite.tests === undefined) {
      runs.push({ suite: suite.name, command: fullCommand(suite) });
      for (const f of testFiles) ran.add(f);
      continue;
    }
    const mine = testFiles.filter((f) => suite.tests.some((g) => matchGlob(f, g)));
    if (mine.length === 0) continue;
    for (const f of mine) ran.add(f);
    if (suite.scoped === undefined) runs.push({ suite: suite.name, command: fullCommand(suite) });
    else runs.push({ suite: suite.name, command: suite.scoped.split("{files}").join(mine.map(shellQuote).join(" ")) });
  }
  for (const f of testFiles) if (!ran.has(f)) dropped.push(`no suite runs ${f}`);
  return { runs, dirs, dropped };
}

/**
 * Runs the suites that cover `testFiles` in `root`, one after the other. `exitCode` is 1 when any run is red or any file was dropped, else 0.
 * `timeoutMs` overrides the plan's `timeoutMinutes` bound on each run (a test seam).
 */
export async function runTests(root, plan, testFiles, { timeoutMs } = {}) {
  const limitMs = timeoutMs ?? (plan.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES) * 60_000;
  const { runs, dirs, dropped } = planRuns(plan, testFiles);
  const results = [];
  try {
    for (const r of runs) {
      const res = await runSuiteShell(r.command, root, limitMs);
      if (res.status === 0 && !res.timedOut) results.push({ suite: r.suite, ok: true });
      else results.push({ suite: r.suite, ok: false, reason: failureOf(res, limitMs) });
    }
  } finally {
    for (const d of dirs) removeTempDir(d);
  }
  return { exitCode: results.every((r) => r.ok) && dropped.length === 0 ? 0 : 1, runs: results, dropped };
}

const rowsOf = (cov) => (Array.isArray(cov) ? cov : Array.isArray(cov?.files) ? cov.files : []);
const direction = (before, after) => (after > before ? "up" : after < before ? "down" : "same");

// Two rows may hold the branch sets of two instrumenters (`fileBranches` takes the suites with the best ratio at each measure), and V8 and Jest count the same
// file's branches differently, so a lower hit count alone is no loss. The ratios are compared crosswise: `pct` is floored and would hide a small rise.
function branchDirection([hitWas, foundWas], [hitNow, foundNow]) {
  const moves = [direction(hitWas, hitNow), direction(hitWas * (foundNow || 1), hitNow * (foundWas || 1))];
  return ["up", "down"].find((d) => moves.includes(d)) ?? "same";
}

/**
 * How `path`'s coverage moved from `baseline` to `fresh` (each a `measure --json` object or its `files` array): `lines` and `branches` are `up`, `same` or
 * `down`, `gained` when either is `up`. Lines go by the hit count of `[hit, found]`, a union over every suite. Branches are `up` when the hit count or the
 * ratio rose, else `down` when either fell, because the two rows may hold the branch sets of two instrumenters. A path with no row in `baseline` starts from
 * 0 hits. `{ absent: true }` when `fresh` has no numbers for the path.
 */
export function coverageGain(baseline, fresh, p) {
  const now = rowsOf(fresh).find((r) => r?.path === p);
  if (!now || !Array.isArray(now.lines) || !Array.isArray(now.branches)) return { absent: true };
  const was = rowsOf(baseline).find((r) => r?.path === p);
  const pair = (row, key) => (Array.isArray(row?.[key]) ? row[key] : [0, 0]);
  const lines = direction(pair(was, "lines")[0], now.lines[0]);
  const branches = branchDirection(pair(was, "branches"), now.branches);
  return { lines, branches, gained: lines === "up" || branches === "up" };
}

// `config` globs from the plan as `base` has it: the fallback when the working-tree plan cannot load. `[]` when the base's plan is unreadable too.
function baseConfig(run, top, base) {
  try {
    const config = JSON.parse(run(top, ["show", `${base}:${PLAN_PATH}`]) ?? "").config;
    return Array.isArray(config) ? config.filter((g) => typeof g === "string") : [];
  } catch {
    return [];
  }
}

const nulSplit = (out) => (out ?? "").split("\0").filter((s) => s !== "");

/**
 * Checks the working tree against `base` (default `HEAD`): every path changed (both sides of a rename) or untracked, and which of them a fix pass may not
 * touch. Allowed: `isTestSide` paths, plus `.tests-sync/snapshot.json` unless `round`. Refused always: `.tests-sync/plan.json` and any `config` path, even
 * a test-side one. When the plan cannot load (corrupt or deleted) the diff still runs: `config` comes from `base`'s plan when readable, and the plan
 * file itself is refused. Throws FixUsage when git cannot diff against `base` (or there is no repository).
 */
export function guard(root, { base = "HEAD", round = false } = {}, { git: run = runGit } = {}) {
  const loaded = loadPlan(root, { git: run });
  const top = loaded.error ? run(root, ["rev-parse", "--show-toplevel"]) : loaded.root;
  if (!top) throw new FixUsage(loaded.error);
  const changed = run(top, ["diff", "--name-only", "--no-renames", "-z", base]);
  if (changed === null) throw new FixUsage(`cannot diff against ${base}`);
  const untracked = run(top, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (untracked === null) throw new FixUsage("cannot list untracked files");
  const config = loaded.error ? baseConfig(run, top, base) : loaded.plan.config;
  const refuses = (p) => {
    if (p === PLAN_PATH || isConfig(p, config)) return true;
    if (p === SNAPSHOT_PATH) return round;
    return !isTestSide(p);
  };
  const refused = [...new Set([...nulSplit(changed), ...nulSplit(untracked)])].filter(refuses).sort();
  return { ok: refused.length === 0, refused };
}

/** CLI body for `tests-sync.mjs run-tests <file>...`: runs the covering suites; exit 0 all green, 1 red or a dropped file, 2 usage. */
export async function runTestsMain(argv, cwd = process.cwd()) {
  const parsed = parseCli(argv, {});
  if (!parsed || parsed.positionals.length === 0) {
    console.error(RUN_TESTS_USAGE);
    return 2;
  }
  const loaded = loadPlan(cwd);
  if (loaded.error) {
    console.error(loaded.error);
    return 2;
  }
  const r = await runTests(loaded.root, loaded.plan, parsed.positionals);
  for (const run of r.runs) console.error(`run-tests: ${run.suite}: ${run.ok ? "ok" : `FAILED (${run.reason})`}`);
  for (const line of r.dropped) console.error(`run-tests: ${line}`);
  return r.exitCode;
}

function readCoverage(file, label) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw new FixUsage(`${label}: ${file} is missing or not valid JSON`);
  }
  if (parsed === null || typeof parsed !== "object" || !Array.isArray(parsed.files)) {
    throw new FixUsage(`${label}: ${file} is not the measure --json shape ({ schema: 1, commit, suites, files })`);
  }
  return parsed;
}

/** CLI body for `tests-sync.mjs gain --baseline <f> --fresh <f> <path>...`: prints `{ [path]: coverageGain }` as JSON; exit 0, 2 on usage or unusable files. */
export function gainMain(argv) {
  const parsed = parseCli(argv, { baseline: { type: "string" }, fresh: { type: "string" } });
  if (!parsed || parsed.values.baseline === undefined || parsed.values.fresh === undefined || parsed.positionals.length === 0) {
    console.error(GAIN_USAGE);
    return 2;
  }
  try {
    const baseline = readCoverage(parsed.values.baseline, "--baseline");
    const fresh = readCoverage(parsed.values.fresh, "--fresh");
    console.log(JSON.stringify(Object.fromEntries(parsed.positionals.map((p) => [p, coverageGain(baseline, fresh, p)])), null, 2));
    return 0;
  } catch (err) {
    if (!(err instanceof FixUsage)) throw err;
    console.error(err.message);
    return 2;
  }
}

/** CLI body for `tests-sync.mjs guard [--base <ref>] [--round]`: prints each refused path; exit 1 when any, 0 when none, 2 on usage. */
export function guardMain(argv, cwd = process.cwd()) {
  const parsed = parseCli(argv, { base: { type: "string" }, round: { type: "boolean" } });
  if (!parsed || parsed.positionals.length > 0) {
    console.error(GUARD_USAGE);
    return 2;
  }
  try {
    const r = guard(cwd, { base: parsed.values.base, round: Boolean(parsed.values.round) });
    for (const p of r.refused) console.log(p);
    return r.ok ? 0 : 1;
  } catch (err) {
    if (!(err instanceof FixUsage)) throw err;
    console.error(err.message);
    return 2;
  }
}
