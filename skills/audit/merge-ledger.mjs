#!/usr/bin/env node
// Resolves the audit files of a conflicted merge between two machines' branches (spec D2 "two machines"):
// - audits/coverage.json: a per-(file, dimension) merge of stages :2: (ours) and :3: (theirs), staged with `git add`;
// - an add/add conflict on audits/<date>-audit[-N].md/.json: ours keeps the name, theirs moves to the next free canonical <date>-audit-N (both files),
//   and theirs' run.json `reportPath` follows it. The legacy <date>-N-audit spelling is still read, and a number it holds counts as taken, but nothing
//   writes it any more.
// CLI: node merge-ledger.mjs <repo>   (run from a merge that stopped on conflicts)
import fs from "node:fs";
import path from "node:path";

import { assertWritable, writeAuditsFile } from "./audits-write.mjs";
import { isMain } from "./cli.mjs";
import { gitSafe } from "./git.mjs";
import { SCHEMA, contentVersions, serializeLedger } from "./ledger.mjs";
import { formatReportName, parseReportName } from "./report-name.mjs";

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

function main(argv) {
  if (argv.length !== 1) {
    process.stderr.write("usage: merge-ledger.mjs <repo>\n");
    return 2;
  }
  const repo = path.resolve(argv[0]);
  const conflicts = unmerged(repo);

  const ledgerRel = "audits/coverage.json";
  if (conflicts.get(ledgerRel)?.has(2) && conflicts.get(ledgerRel)?.has(3)) {
    let a;
    let b;
    try {
      a = JSON.parse(showStage(repo, 2, ledgerRel));
      b = JSON.parse(showStage(repo, 3, ledgerRel));
    } catch {
      process.stderr.write(`${ledgerRel}: a side is not valid JSON — resolve it by hand\n`);
      return 1;
    }
    let merged;
    try {
      const rels = [...new Set([...Object.keys(a.entries ?? {}), ...Object.keys(b.entries ?? {})])];
      merged = mergeLedgers(a, b, contentVersions(repo, rels, { git: true }));
    } catch (err) {
      process.stderr.write(`${ledgerRel}: ${err.message}\n`);
      return 1;
    }
    try {
      writeAuditsFile(path.join(repo, ledgerRel), serializeLedger(merged));
    } catch (err) {
      process.stderr.write(`${err.message} — resolve it by hand\n`);
      return 1;
    }
    git(repo, ["add", "--", ledgerRel]);
    process.stdout.write(`merged ${ledgerRel}\n`);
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
  // lstat, not existsSync: a dangling symlink in the folder holds its number too, so theirs is never moved onto a path that would be written through.
  const exists = (abs) => {
    try {
      fs.lstatSync(abs);
      return true;
    } catch {
      return false;
    }
  };
  const taken = (rel) => exists(path.join(repo, rel)) || git(repo, ["ls-files", "--", rel]).trim() !== "";
  for (const { date, files } of [...groups.values()].sort((x, y) => (x.date < y.date ? -1 : 1))) {
    let n = 2;
    const numberTaken = (k) => ["md", "json"].some((ext) => taken(reportPath(date, k, ext)) || taken(reportPath(date, k, ext, "legacy")));
    while (numberTaken(n)) n++;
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
  return 0;
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
