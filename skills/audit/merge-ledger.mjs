#!/usr/bin/env node
// Resolves the audit files of a merge between two machines' branches (spec D2 "two machines", parallel-runs spec 4.2), in one of two entry states:
// - a merge stopped on conflicts (MERGE_HEAD): the ledger and theirs' clashing report below; it prints that the merge is to be committed and this run again;
// - a merge commit (HEAD^2, nothing unmerged): the ledger again, and the newest record's `state` rebuilt with `asOf` = HEAD (reconcile-land.mjs).
// Anywhere else it exits 2. Both entry states refuse (exit 1, nothing written) on a scope mismatch or a run id carried by two records.
// - audits/coverage.json: a per-(file, dimension) merge of the two sides' ledgers (HEAD and MERGE_HEAD / HEAD^1 and HEAD^2), staged with `git add`;
// - an add/add conflict on audits/<date>-audit[-N].md/.json: ours keeps the name, theirs moves to the next free canonical <date>-audit-N (both files),
//   and theirs' run.json `reportPath` follows it. The legacy <date>-N-audit spelling is still read, and a number it holds counts as taken, but nothing
//   writes it any more.
// CLI: node merge-ledger.mjs <repo>   (run from a merge stopped on conflicts, or on a merge commit)
import path from "node:path";

import { assertWritable, writeAuditsFile } from "./audits-write.mjs";
import { isMain } from "./cli.mjs";
import { gitSafe } from "./git.mjs";
import { SCHEMA, serializeLedger } from "./ledger.mjs";
import { Refusal, firstFreeNumber, mergeSides, readLedgerAt, rebuildState } from "./reconcile-land.mjs";
import { renderReport } from "./render-report.mjs";
import { formatReportName, parseReportName } from "./report-name.mjs";
import { validateRun } from "./run-schema.mjs";
import { siblingRecords } from "./runjson.mjs";
import { validateState } from "./state.mjs";

const TIER_RANK = { quick: 0, deep: 1 };

/** Which of two entries for one (file, dimension) survives: matches the merged tree, then deeper tier, then later run date, then larger run id. */
function pick(x, xRuns, y, yRuns, current) {
  const score = (entry, runs) => [entry.v === current ? 1 : 0, TIER_RANK[entry.tier] ?? -1, runs?.[entry.run]?.date ?? "", entry.run];
  const sx = score(x, xRuns);
  const sy = score(y, yRuns);
  for (let i = 0; i < sx.length; i++) {
    if (sx[i] > sy[i]) return x;
    if (sx[i] < sy[i]) return y;
  }
  return x;
}

/** One ledger from two: entries merged per (file, dimension) with `pick`, runs unioned (unreferenced ones dropped), the later `lastFull`. */
export function mergeLedgers(a, b, currentVersions) {
  for (const l of [a, b]) if (l.schema !== SCHEMA) throw new Error(`unknown schema version ${l.schema}`);
  const entries = {};
  for (const rel of new Set([...Object.keys(a.entries ?? {}), ...Object.keys(b.entries ?? {})])) {
    const ea = a.entries?.[rel] ?? {};
    const eb = b.entries?.[rel] ?? {};
    entries[rel] = {};
    for (const dim of new Set([...Object.keys(ea), ...Object.keys(eb)])) {
      if (!eb[dim]) entries[rel][dim] = ea[dim];
      else if (!ea[dim]) entries[rel][dim] = eb[dim];
      else entries[rel][dim] = pick(ea[dim], a.runs, eb[dim], b.runs, currentVersions.get(rel));
    }
  }
  const allRuns = { ...(b.runs ?? {}), ...(a.runs ?? {}) };
  const referenced = new Set(Object.values(entries).flatMap((byDim) => Object.values(byDim).map((e) => e.run)));
  const runs = Object.fromEntries(Object.entries(allRuns).filter(([id]) => referenced.has(id)));
  const lastFull = [a.lastFull, b.lastFull].filter(Boolean).sort().pop() ?? null;
  return { schema: SCHEMA, scope: a.scope, lastFull, runs, entries };
}

const LEDGER_REL = "audits/coverage.json";
const git = (repo, args, opts = {}) => gitSafe(repo, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, ...opts });

/** Unmerged paths (relative to `repo`) → the set of stages present. */
function unmerged(repo) {
  const out = new Map();
  for (const rec of git(repo, ["ls-files", "-u", "-z", "--", "audits"]).split("\0").filter(Boolean)) {
    const [meta, rel] = rec.split("\t");
    const stage = Number(meta.split(" ")[2]);
    if (!out.has(rel)) out.set(rel, new Set());
    out.get(rel).add(stage);
  }
  return out;
}

const showStage = (repo, stage, rel) => git(repo, ["show", `:${stage}:./${rel}`]);
/** `audits/<name>` of report `n` of `date` (report-name.mjs is the grammar). */
const reportPath = (date, n, ext, spelling) => path.posix.join("audits", formatReportName({ date, n, ext, spelling }));
/** A conflicted path's report name, or null: only a name directly in audits/ that the grammar accepts is a report. */
const reportOf = (rel) => (path.posix.dirname(rel) === "audits" ? parseReportName(path.posix.basename(rel)) : null);

const hasRef = (repo, ref) => {
  try {
    git(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { stdio: ["ignore", "pipe", "ignore"] });
    return true;
  } catch {
    return false;
  }
};

/**
 * Every run id carried by two records, or null. Records are read from the two sides' commits (a stopped merge's tree may hold conflict markers):
 * every report `.json` directly in audits/ of either tree, keyed by its planned name, so theirs' clashing records (`clashing`) count as moved to
 * a name of their own. A name both sides hold is one record. Files that are not JSON or carry no run id are not records.
 */
function duplicateAcross(repo, [oursRef, theirsRef], clashing) {
  const names = new Map();
  for (const [side, ref] of [["ours", oursRef], ["theirs", theirsRef]]) {
    for (const rel of git(repo, ["ls-tree", "-r", "--name-only", ref, "--", "audits"]).split("\n").filter(Boolean)) {
      if (reportOf(rel)?.ext !== "json") continue;
      let id;
      try {
        id = JSON.parse(git(repo, ["show", `${ref}:${rel}`])).runId;
      } catch {
        continue;
      }
      if (typeof id !== "string") continue;
      const key = side === "theirs" && clashing.has(rel) ? `theirs:${rel}` : rel;
      if (!names.has(id)) names.set(id, new Set());
      names.get(id).add(key);
    }
  }
  return [...names].find(([, keys]) => keys.size > 1)?.[0] ?? null;
}

/** The ledger of the two sides, merged; a message for the caller to print and exit 1 on, or `{ merged }` (null when neither side has one). */
function mergedLedger(repo, [oursRef, theirsRef]) {
  try {
    return { merged: mergeSides(repo, readLedgerAt(repo, oursRef), readLedgerAt(repo, theirsRef)) };
  } catch (err) {
    if (!(err instanceof Refusal)) return { error: `${LEDGER_REL}: ${err.message}` };
    if (/not valid JSON/.test(err.message)) return { error: `${LEDGER_REL}: a side is not valid JSON — resolve it by hand` };
    return { error: `${LEDGER_REL}: ${err.message} — resolve it by hand` };
  }
}

/** The newest record (by run id) of the checked-out tree gets its `state` rebuilt against HEAD and is re-rendered; staged. Returns its file, or null. */
function rebuildNewest(repo) {
  const newest = siblingRecords(path.join(repo, "audits", "-")).sort((x, y) => (x.run.runId < y.run.runId ? -1 : 1)).pop();
  if (!newest) return null;
  const run = { ...newest.run };
  run.state = rebuildState(repo, run, git(repo, ["rev-parse", "HEAD"]).trim());
  const errors = [...validateRun(run), ...validateState(run)];
  if (errors.length > 0) throw new Refusal(`audits/${newest.file}: ${errors.join("; ")}`);
  const rel = `audits/${newest.file}`;
  const md = rel.replace(/\.json$/, ".md");
  for (const p of [rel, md]) assertWritable(path.join(repo, p));
  writeAuditsFile(path.join(repo, rel), `${JSON.stringify(run, null, 2)}\n`);
  writeAuditsFile(path.join(repo, md), renderReport(run));
  git(repo, ["add", "--", rel, md]);
  return newest.file;
}

function main(argv) {
  if (argv.length !== 1) {
    process.stderr.write("usage: merge-ledger.mjs <repo>\n");
    return 2;
  }
  const repo = path.resolve(argv[0]);
  const conflicts = unmerged(repo);
  const stopped = hasRef(repo, "MERGE_HEAD");
  const commit = !stopped && hasRef(repo, "HEAD^2") && git(repo, ["ls-files", "-u"]).trim() === "";
  if (!stopped && !commit) {
    process.stderr.write("merge-ledger.mjs: run it in a merge stopped on conflicts or on a merge commit\n");
    return 2;
  }
  const sides = stopped ? ["HEAD", "MERGE_HEAD"] : ["HEAD^1", "HEAD^2"];

  // Everything that can refuse runs before anything is written.
  const ledger = mergedLedger(repo, sides);
  if (ledger.error) {
    process.stderr.write(`${ledger.error}\n`);
    return 1;
  }
  const clashing = new Set([...conflicts].filter(([, stages]) => stages.has(2) && stages.has(3)).map(([rel]) => rel));
  const dup = duplicateAcross(repo, sides, clashing);
  if (dup) {
    process.stderr.write(`duplicate run id ${dup} — resolve it by hand\n`);
    return 1;
  }
  if (ledger.merged) {
    try {
      writeAuditsFile(path.join(repo, LEDGER_REL), serializeLedger(ledger.merged));
    } catch (err) {
      process.stderr.write(`${err.message} — resolve it by hand\n`);
      return 1;
    }
    git(repo, ["add", "--", LEDGER_REL]);
    process.stdout.write(`merged ${LEDGER_REL}\n`);
  }

  if (commit) {
    try {
      const file = rebuildNewest(repo);
      if (file) process.stdout.write(`rebuilt state of audits/${file}\n`);
    } catch (err) {
      process.stderr.write(`${err.message}\n`);
      return err instanceof Refusal ? 1 : 2;
    }
    return 0;
  }

  // Group add/add report conflicts by (date, N) so the .md and .json of theirs move to the same free number.
  const groups = new Map();
  for (const [rel, stages] of conflicts) {
    const report = reportOf(rel);
    if (!report || !stages.has(2) || !stages.has(3)) continue;
    // Keyed by spelling too: a legacy -2-audit pair and a canonical -audit-2 pair are two reports, each moved to its own free number.
    const key = `${report.date}#${report.n}#${report.spelling}`;
    if (!groups.has(key)) groups.set(key, { date: report.date, files: [] });
    groups.get(key).files.push({ rel, ext: report.ext });
  }
  for (const { date, files } of [...groups.values()].sort((x, y) => (x.date < y.date ? -1 : 1))) {
    const n = firstFreeNumber(repo, date);
    const newMd = reportPath(date, n, "md");
    // Every path of the group is checked before any is written, so a refusal leaves the whole group conflicted rather than half resolved.
    try {
      for (const { rel, ext } of files) for (const p of [rel, reportPath(date, n, ext)]) assertWritable(path.join(repo, p));
    } catch (err) {
      process.stderr.write(`${err.message} — resolve it by hand\n`);
      return 1;
    }
    for (const { rel, ext } of files.sort((x, y) => (x.ext === "md" ? -1 : y.ext === "md" ? 1 : 0))) {
      const target = reportPath(date, n, ext);
      let theirs = showStage(repo, 3, rel);
      if (ext === "json") {
        try {
          const run = JSON.parse(theirs);
          if (typeof run.reportPath === "string") run.reportPath = path.posix.join(path.posix.dirname(run.reportPath), path.posix.basename(newMd));
          theirs = `${JSON.stringify(run, null, 2)}\n`;
        } catch {
          // not JSON: moved as is
        }
      }
      writeAuditsFile(path.join(repo, rel), showStage(repo, 2, rel));
      writeAuditsFile(path.join(repo, target), theirs);
      git(repo, ["add", "--", rel, target]);
      process.stdout.write(`renamed theirs: ${rel} → ${target}\n`);
    }
  }
  if (unmerged(repo).size === 0) process.stdout.write("commit the merge, then run merge-ledger.mjs again to rebuild the state\n");
  return 0;
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
