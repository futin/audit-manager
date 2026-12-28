// The round's deterministic step-2 decision: reached / stalled / failed from the newest run record, plus the open findings to fix. With `--reusable`
// it is the session's first call: it names a record step 1 can reuse instead of auditing. Built-ins and ../audit/ only.
import fs from "node:fs";
import path from "node:path";
import { isMain, parseCli } from "../audit/cli.mjs";
import { isScriptDim } from "../audit/dimensions.mjs";
import { gitSafe, isCommitId } from "../audit/git.mjs";
import { letterOf } from "../audit/grade.mjs";
import { GRADED_STATUSES } from "../audit/run-schema.mjs";
import { DEFAULT_READ_PCT, dimReadShare, isProvisional } from "./read-share.mjs";
import { compareRecords, dimScore, listRunRecords } from "./records.mjs";

const USAGE = "usage: decide.mjs --repo <dir> --dim <dimension> (--reusable | --target <n> [--read-pct <1-100>] [--prev <run file>] [--final] [--reused])";

const auditsOf = (repoDir) => path.join(repoDir, "audits");

// With parallel loops this reuses less often: other loops' merges change the tree outside `audits/`.
/**
 * The newest record's file name when it is a deep run that measured `dim`, its commit is an ancestor of HEAD and nothing inside `repoDir` outside its
 * `audits/` changed since, committed or not (tracked edits and untracked files count; paths outside a scoped `repoDir` do not); else null. Never for a
 * script dimension: its answer changes with the package registry while the repo stays the same.
 */
export function reusableRecord({ repoDir, dim }) {
  if (isScriptDim(dim)) return null;
  const [newest] = listRunRecords(auditsOf(repoDir));
  if (!newest) return null;
  const { run } = newest;
  // The commit comes from a record in the checkout: only a commit id reaches git.
  if (run.tier !== "deep" || dimScore(run, dim) === null || !isCommitId(run.commit)) return null;
  try {
    gitSafe(repoDir, ["merge-base", "--is-ancestor", run.commit, "HEAD"], { stdio: "ignore" });
    return changedSince(repoDir, run.commit).every((file) => file.startsWith("audits/")) ? newest.file : null;
  } catch {
    return null;
  }
}

const GIT_READ = { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] };

/**
 * Paths changed between `commit` and the working tree, scoped to `repoDir` and relative to it — the census's differ (`makeGitDiffer`, audit/scope-plan.mjs),
 * restated here because improve may import only its allowed ../audit/ modules: `--relative` so a scoped repo's paths start at `repoDir`, no `..HEAD` so
 * tracked edits count, `--no-renames` so a rename's old side counts too, and untracked files from `ls-files` (which `-C` already scopes). Throws on git
 * failure.
 */
function changedSince(repoDir, commit) {
  const split = (out) => out.split("\0").filter(Boolean);
  // --ignore-submodules=dirty: a submodule's own work tree is never the audit's (see SUBMODULES_DIRTY in audit/scope-plan.mjs).
  const tracked = split(gitSafe(repoDir, ["diff", "--name-only", "-z", "--no-renames", "--relative", "--ignore-submodules=dirty", "--end-of-options", commit, "--"], GIT_READ));
  const untracked = split(gitSafe(repoDir, ["ls-files", "--others", "--exclude-standard", "-z"], GIT_READ));
  return [...tracked, ...untracked];
}

const openOf = (run, dim) =>
  (Array.isArray(run.findings) ? run.findings : [])
    .filter((f) => Array.isArray(f.dimensions) && f.dimensions.includes(dim) && GRADED_STATUSES.has(f.status))
    .map((f) => ({ id: f.id, severity: f.severity, file: f.file, line: f.line, claim: f.claim, ...(f.key ? { key: f.key } : {}) }));

/** The step-2 verdict over the repo's newest record; `stop` is null to continue. */
export function decide({ repoDir, dim, target, readPct = DEFAULT_READ_PCT, prevRunFile, final = false, reused = false }) {
  const records = listRunRecords(auditsOf(repoDir));
  const newest = records[0];
  if (!newest) return { run: null, reused, score: null, grade: null, stop: "failed", reason: "no run record", open: [] };
  const score = dimScore(newest.run, dim);
  const out = { run: newest.file, reused, score, grade: score === null ? null : letterOf(score) };
  if (score === null) return { ...out, stop: "failed", reason: `no score for ${dim}`, open: [] };
  if (score >= target) {
    const readShare = dimReadShare(newest.run, dim);
    return isProvisional(readShare, readPct) ? { ...out, stop: "provisional", readShare, open: [] } : { ...out, stop: "reached", open: [] };
  }
  let stop = null;
  if (prevRunFile && !final) {
    const prev = listRunRecords(auditsOf(repoDir)).find((r) => r.file === path.basename(prevRunFile)) ?? readRecord(repoDir, prevRunFile);
    if (prev) {
      const prevScore = dimScore(prev.run, dim);
      const resolvedNone = compareRecords(prev.run, newest.run, dim).resolved.length === 0;
      if (resolvedNone && (prevScore === null || score <= prevScore)) stop = "stalled";
    }
  }
  return { ...out, stop, open: openOf(newest.run, dim) };
}

function readRecord(repoDir, file) {
  try {
    return { run: JSON.parse(fs.readFileSync(path.resolve(auditsOf(repoDir), file), "utf8")) };
  } catch {
    return null;
  }
}

if (isMain(import.meta.url)) {
  const options = {
    repo: { type: "string" },
    dim: { type: "string" },
    target: { type: "string" },
    "read-pct": { type: "string" },
    prev: { type: "string" },
    final: { type: "boolean" },
    reused: { type: "boolean" },
    reusable: { type: "boolean" },
  };
  const parsed = parseCli(process.argv.slice(2), options);
  const v = parsed?.values;
  // A blank --target is refused, not read as 0: Number("") is 0, and a target of 0 would call every score reached.
  const target = Number(v?.target);
  // --read-pct is a strict integer 1-100; a blank is refused (Number("") is 0, which would call every score firm).
  const readPct = v?.["read-pct"] === undefined ? DEFAULT_READ_PCT : Number(v["read-pct"]);
  const readPctOk = Number.isInteger(readPct) && readPct >= 1 && readPct <= 100 && v?.["read-pct"]?.trim() !== "";
  const ok = v && (v["read-pct"] === undefined || readPctOk) && !parsed.positionals.length && v.repo && v.dim && (v.reusable || (v.target !== undefined && v.target.trim() !== "" && Number.isFinite(target)));
  if (!ok) {
    console.error(USAGE);
    process.exit(2);
  }
  if (v.reusable) console.log(JSON.stringify({ run: reusableRecord({ repoDir: v.repo, dim: v.dim }) }));
  else console.log(JSON.stringify(decide({ repoDir: v.repo, dim: v.dim, target, readPct, prevRunFile: v.prev, final: Boolean(v.final), reused: Boolean(v.reused) })));
}
