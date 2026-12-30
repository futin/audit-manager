// tests-sync worklist: the ordered list of source files a fix pass (or an /improve tests round) works. Prints JSON; never writes. Zero dependencies.
// Two modes. Default: every `below`/`stale`/`unmeasured` file plus the paths an open `tests` finding of the newest audit record cites, ordered finding
// first, then churn, then lowest branch %. With `--findings`: the round's `tests-sync:<path>` keys, smallest gap to `covered` first.

import fs from "node:fs";
import path from "node:path";
import { parseCli } from "../../audit/cli.mjs";
import { OPEN_STATUSES } from "../../audit/run-schema.mjs";
import { listRunRecords } from "../../improve/records.mjs";
import { freshSnapshot, git as runGit, loadPlan, pct, snapshot } from "./tests-sync.mjs";

const DEFAULT_LIMIT = 5;
const CHURN_WINDOW = 500;
const KEY_PREFIX = "tests-sync:";
const STAMP_KEY = "tests-stamp";
const SHAPE = "{ schema: 1, commit, suites, files }";
export const WORKLIST_USAGE = "usage: tests-sync.mjs worklist [--numbers <file>] [--audit <record>] [--findings <file>] [--limit <n>] [<path>...]";

/** A worklist request that cannot be served; the message is the one-line usage error (exit 2). */
export class WorklistUsage extends Error {
  constructor(message) {
    super(message);
    this.name = "WorklistUsage";
  }
}

/** Lines or branches still to hit for a file to read `covered` at threshold `t` percent: 0 when nothing is executable. */
export function need(hit, found, t) {
  return found === 0 ? 0 : Math.max(0, Math.ceil((t * found) / 100) - hit);
}

/** `need` for lines plus `need` for branches of a row with `lines` and `branches` as `[hit, found]`. */
export function gapOf(row, threshold) {
  return need(row.lines[0], row.lines[1], threshold.lines) + need(row.branches[0], row.branches[1], threshold.branches);
}

const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

function readJson(file, label) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    throw new WorklistUsage(`${label}: no such file: ${file}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new WorklistUsage(`${label}: ${file} is not valid JSON`);
  }
}

// The per-file states: from the `measure --json` file when given, else from the committed stamp.
function statesOf(root, numbers) {
  if (numbers === undefined) return snapshot(root).files;
  readNumbersShape(numbers);
  const fresh = freshSnapshot(root, numbers);
  if (fresh.unusable) throw new WorklistUsage(`--numbers: ${fresh.unusable}`);
  return fresh.files;
}

// freshSnapshot reports every unusable file as "not the measure --json shape"; a bare array (the old, wrong shape) is named here too, in the same words.
function readNumbersShape(file) {
  const parsed = readJson(file, "--numbers");
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new WorklistUsage(`--numbers: not the measure --json shape (${SHAPE})`);
}

function findingsMode(root, files, opts) {
  const { numbers, findings, paths = [], audit, limit } = opts;
  if (numbers === undefined) throw new WorklistUsage("--findings needs --numbers");
  if (paths.length > 0) throw new WorklistUsage("--findings takes no paths");
  if (audit !== undefined) throw new WorklistUsage("--findings excludes --audit");
  const keys = readJson(findings, "--findings");
  if (!Array.isArray(keys) || keys.some((k) => typeof k !== "string")) throw new WorklistUsage(`--findings: ${findings} must be a JSON array of strings`);

  const byName = new Map(files.map((f) => [f.path, f]));
  const dropped = [];
  const picked = new Map();
  for (const key of keys) {
    const p = key.startsWith(KEY_PREFIX) ? key.slice(KEY_PREFIX.length) : null;
    if (p === null) dropped.push(`worklist: dropped "${key}": not a ${KEY_PREFIX} key`);
    else if (!byName.has(p)) dropped.push(`worklist: dropped "${key}": ${p} is not a plan source`);
    else picked.set(p, byName.get(p));
  }
  // Rank 0: a row with numbers that was loaded; 1: loaded:false (no known size); 2: no row in --numbers (`loaded` absent).
  const rank = (f) => (f.loaded === true ? 0 : f.loaded === false ? 1 : 2);
  const threshold = loadPlan(root).plan.threshold;
  const gap = (f) => (rank(f) === 0 ? gapOf(f, threshold) : 0);
  const sorted = [...picked.values()].sort((a, b) => rank(a) - rank(b) || gap(a) - gap(b) || byPath(a, b));
  return { entries: sorted.slice(0, limit).map((f) => ({ ...f, findings: [] })), dropped };
}

// Open `tests` findings of the newest (or the given) audit record: path -> finding ids, over `file` and every `cited[].path`. A `tests-stamp` finding gives
// its `cited` only: its `file` is the tests plan, which is no work for a fix pass.
function auditFindings(root, audit) {
  let run;
  if (audit !== undefined) run = readJson(audit, "--audit");
  else run = listRunRecords(path.join(root, "audits"))[0]?.run;
  const out = new Map();
  for (const f of Array.isArray(run?.findings) ? run.findings : []) {
    if (!Array.isArray(f.dimensions) || !f.dimensions.includes("tests") || !OPEN_STATUSES.has(f.status)) continue;
    const cited = [...(f.key === STAMP_KEY ? [] : [f.file]), ...(Array.isArray(f.cited) ? f.cited.map((c) => c?.path) : [])];
    for (const p of new Set(cited.filter((x) => typeof x === "string" && x !== ""))) {
      const clean = p.replace(/^\.\//, "");
      out.set(clean, [...(out.get(clean) ?? []), f.id]);
    }
  }
  return out;
}

// How many commits of the last CHURN_WINDOW touched each path.
function churnOf(root, run) {
  const out = run(root, ["log", "--name-only", "-z", "--pretty=format:", "-n", String(CHURN_WINDOW)]);
  const counts = new Map();
  for (const p of (out ?? "").split("\0")) if (p !== "") counts.set(p, (counts.get(p) ?? 0) + 1);
  return counts;
}

// Branch % as a sort key: no numbers sorts first (worst), an unloaded file is 0 %, nothing to branch on last among sources, finding-only after those.
function branchKey(e) {
  if (e.state === "finding-only") return 102;
  if (e.loaded === false) return 0;
  if (!e.branches) return -1;
  return pct(...e.branches) ?? 101;
}

function defaultMode(root, files, opts, run) {
  const { audit, paths = [], limit } = opts;
  const cited = auditFindings(root, audit);
  const known = new Set(files.map((f) => f.path));
  const entries = [
    ...files.filter((f) => f.state !== "covered" || cited.has(f.path)),
    ...[...cited.keys()].filter((p) => !known.has(p)).map((p) => ({ path: p, state: "finding-only" })),
  ].map((e) => ({ ...e, findings: cited.get(e.path) ?? [] }));

  const dropped = [];
  if (paths.length > 0) {
    const all = new Map([...files.map((f) => [f.path, { ...f, findings: cited.get(f.path) ?? [] }]), ...entries.map((e) => [e.path, e])]);
    const chosen = [];
    for (const p of paths) {
      if (all.has(p)) chosen.push(all.get(p));
      else dropped.push(`worklist: dropped "${p}": not a plan source`);
    }
    return { entries: chosen, dropped };
  }
  const churn = churnOf(root, run);
  const sorted = entries.sort(
    (a, b) =>
      (b.findings.length > 0) - (a.findings.length > 0) ||
      (a.state === "finding-only") - (b.state === "finding-only") ||
      (churn.get(b.path) ?? 0) - (churn.get(a.path) ?? 0) ||
      branchKey(a) - branchKey(b) ||
      byPath(a, b),
  );
  return { entries: sorted.slice(0, limit), dropped };
}

/**
 * The worklist for the repo at `repo`: `{ entries, dropped }`, `dropped` being stderr lines. Entry: `{ path, state, why?, lines?, branches?, uncovered?,
 * loaded?, findings }`. Throws WorklistUsage for a bad request (no plan, bad input file, `--findings` combined with what it excludes).
 */
export function buildWorklist(repo, opts = {}, { git: run = runGit } = {}) {
  const loaded = loadPlan(repo, { git: run });
  if (loaded.error) throw new WorklistUsage(loaded.error);
  const { root } = loaded;
  const limit = opts.limit ?? DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1) throw new WorklistUsage("--limit must be a positive integer");
  const files = statesOf(root, opts.numbers);
  const full = { ...opts, limit };
  return opts.findings !== undefined ? findingsMode(root, files, full) : defaultMode(root, files, full, run);
}

/** CLI body for `tests-sync.mjs worklist ...`: prints the entries as JSON, the dropped lines to stderr; resolves the exit code. */
export function worklistMain(argv, cwd = process.cwd()) {
  const parsed = parseCli(argv, {
    numbers: { type: "string" },
    audit: { type: "string" },
    findings: { type: "string" },
    limit: { type: "string" },
  });
  if (!parsed) {
    console.error(WORKLIST_USAGE);
    return 2;
  }
  const { values, positionals } = parsed;
  try {
    let limit;
    if (values.limit !== undefined) {
      if (!/^\d+$/.test(values.limit)) throw new WorklistUsage("--limit must be a positive integer");
      limit = Number(values.limit);
    }
    const { entries, dropped } = buildWorklist(cwd, { numbers: values.numbers, audit: values.audit, findings: values.findings, limit, paths: positionals });
    for (const line of dropped) console.error(line);
    console.log(JSON.stringify(entries, null, 2));
    return 0;
  } catch (err) {
    if (!(err instanceof WorklistUsage)) throw err;
    console.error(err.message);
    return 2;
  }
}
