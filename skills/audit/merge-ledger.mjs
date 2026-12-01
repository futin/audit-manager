#!/usr/bin/env node
// Resolves the audit files of a conflicted merge between two machines' branches (spec D2 "two machines"):
// - audits/coverage.json: a per-(file, dimension) merge of stages :2: (ours) and :3: (theirs), staged with `git add`;
// - an add/add conflict on audits/<date>-audit[-N].md/.json: ours keeps the name, theirs moves to the next free canonical <date>-audit-N (both files),
//   and theirs' run.json `reportPath` follows it. The legacy <date>-N-audit spelling is still read, and a number it holds counts as taken, but nothing
//   writes it any more.
// CLI: node merge-ledger.mjs <repo>   (run from a merge that stopped on conflicts)
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { SCHEMA, contentVersions, serializeLedger } from "./ledger.mjs";

const TIER_RANK = { quick: 0, deep: 1 };
// <date>-audit[-N] (canonical, what the skill writes) or the legacy <date>-N-audit; a name with a number in both positions is rejected by main().
const REPORT_RE = /^audits\/(\d{4}-\d{2}-\d{2})(?:-(\d+))?-audit(?:-(\d+))?\.(md|json)$/;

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

const git = (cwd, args, opts = {}) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, ...opts });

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
const reportName = (date, n, ext) => `audits/${date}-audit${n > 1 ? `-${n}` : ""}.${ext}`;
const legacyReportName = (date, n, ext) => `audits/${date}-${n}-audit.${ext}`;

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
    fs.writeFileSync(path.join(repo, ledgerRel), serializeLedger(merged));
    git(repo, ["add", "--", ledgerRel]);
    process.stdout.write(`merged ${ledgerRel}\n`);
  }

  // Group add/add report conflicts by (date, N) so the .md and .json of theirs move to the same free number.
  const groups = new Map();
  for (const [rel, stages] of conflicts) {
    const m = REPORT_RE.exec(rel);
    if (!m || (m[2] && m[3]) || !stages.has(2) || !stages.has(3)) continue;
    // Keyed by spelling too: a legacy -2-audit pair and a canonical -audit-2 pair are two reports, each moved to its own free number.
    const key = `${m[1]}#${Number(m[2] ?? m[3] ?? 1)}#${m[2] ? "legacy" : "canonical"}`;
    if (!groups.has(key)) groups.set(key, { date: m[1], files: [] });
    groups.get(key).files.push({ rel, ext: m[4] });
  }
  const taken = (rel) => fs.existsSync(path.join(repo, rel)) || git(repo, ["ls-files", "--", rel]).trim() !== "";
  for (const { date, files } of [...groups.values()].sort((x, y) => (x.date < y.date ? -1 : 1))) {
    let n = 2;
    const numberTaken = (k) => ["md", "json"].some((ext) => taken(reportName(date, k, ext)) || taken(legacyReportName(date, k, ext)));
    while (numberTaken(n)) n++;
    const newMd = reportName(date, n, "md");
    for (const { rel, ext } of files.sort((x, y) => (x.ext === "md" ? -1 : y.ext === "md" ? 1 : 0))) {
      const target = reportName(date, n, ext);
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
      fs.writeFileSync(path.join(repo, rel), showStage(repo, 2, rel));
      fs.writeFileSync(path.join(repo, target), theirs);
      git(repo, ["add", "--", rel, target]);
      process.stdout.write(`renamed theirs: ${rel} → ${target}\n`);
    }
  }
  return 0;
}

function resolvedArgv1() {
  try {
    return fs.realpathSync(process.argv[1]);
  } catch {
    return path.resolve(process.argv[1]);
  }
}

if (process.argv[1] && resolvedArgv1() === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
