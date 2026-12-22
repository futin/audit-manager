// Reconcile for a landing run's audit files on a branch that has just merged the default branch (docs/subsystems/run-json.md, "Reconcile"):
// the ledger merge of the two sides, the landing run's report name when the default branch already holds it, and the duplicate-run-id check.
// A refusal is a `Refusal` (the caller exits 1), as opposed to a bug. Messages are bare: each caller adds its own prefix and suffix.
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { assertWritable, writeAuditsFile } from "./audits-write.mjs";
import { isMain, parseCli } from "./cli.mjs";
import { runCensus } from "./census.mjs";
import { gitSafe } from "./git.mjs";
import { contentVersions, serializeLedger } from "./ledger.mjs";
import { mergeLedgers } from "./merge-ledger.mjs";
import { formatReportName, parseReportName } from "./report-name.mjs";
import { renderReport } from "./render-report.mjs";
import { validateRun } from "./run-schema.mjs";
import { changedSinceOf, siblingRecords } from "./runjson.mjs";
import { foldState, validateState } from "./state.mjs";

/** A condition the caller reports and exits 1 on (scope mismatch, bad JSON, duplicate run id), not a bug. */
export class Refusal extends Error {}

const LEDGER_REL = "audits/coverage.json";
const git = (repo, args, opts = {}) => gitSafe(repo, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, ...opts });

/** Throws a plain Error (a caller bug, not a Refusal) unless `ref` names a commit: an unknown ref must never read as "the file is absent". */
function assertRef(repo, ref) {
  try {
    git(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    throw new Error(`unknown git ref ${ref}`);
  }
}

/** The text of `rel` at git ref `ref`, or null when the ref has no such file; an unknown `ref` throws. */
function showAt(repo, ref, rel) {
  assertRef(repo, ref);
  try {
    return git(repo, ["show", `${ref}:./${rel}`], { stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
}

/** `audits/coverage.json` at `ref`; null when the ref has none (a first Measure's base); a Refusal when it is not valid JSON. */
export function readLedgerAt(repo, ref) {
  const text = showAt(repo, ref, LEDGER_REL);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new Refusal(`${LEDGER_REL} at ${ref} is not valid JSON`);
  }
}

/** One ledger from the default branch's side (first: it supplies `scope` and wins a full tie) and the landing branch's; a null side yields the other. */
export function mergeSides(repo, defaultLedger, landingLedger) {
  if (!defaultLedger) return landingLedger ?? null;
  if (!landingLedger) return defaultLedger;
  if (defaultLedger.scope !== landingLedger.scope) throw new Refusal(`scope differs (${defaultLedger.scope} vs ${landingLedger.scope})`);
  const rels = [...new Set([...Object.keys(defaultLedger.entries ?? {}), ...Object.keys(landingLedger.entries ?? {})])];
  return mergeLedgers(defaultLedger, landingLedger, contentVersions(repo, rels, { git: true }));
}

/** `audits/<name>` of report `n` of `date` (report-name.mjs is the grammar). */
const reportPath = (date, n, ext, spelling) => path.posix.join("audits", formatReportName({ date, n, ext, spelling }));

// lstat, not existsSync: a dangling symlink in the folder holds its number too, so a report is never moved onto a path that would be written through.
function onDisk(abs) {
  try {
    fs.lstatSync(abs);
    return true;
  } catch {
    return false;
  }
}

/** Whether `rel` is held on the checked-out tree or in the index, or (given `defaultRef`) at that ref. */
function held(repo, rel, defaultRef) {
  return onDisk(path.join(repo, rel)) || git(repo, ["ls-files", "--", rel]).trim() !== "" || (defaultRef != null && showAt(repo, defaultRef, rel) !== null);
}

/** The first number from 2 of `date` that is free: no .md or .json of it, in either spelling, on the tree, in the index or (given) at `defaultRef`. */
export function firstFreeNumber(repo, date, defaultRef) {
  const taken = (k) => ["md", "json"].some((ext) => held(repo, reportPath(date, k, ext), defaultRef) || held(repo, reportPath(date, k, ext, "legacy"), defaultRef));
  let n = 2;
  while (taken(n)) n++;
  return n;
}

const outsideState = (text) => {
  try {
    const { state: _state, ...rest } = JSON.parse(text);
    return rest;
  } catch {
    return text;
  }
};

/**
 * The landing record's path (`recordRel`, `audits/<name>.json`) once its name is free on `defaultRef`; `recordRel` itself when it is. Taken means
 * `defaultRef` holds a .json of that name with another run id, or a .md of that name without a .json of `runId`. A .json of that name carrying `runId`
 * is the repair (not taken) when it equals `landingRef:<recordRel>` outside `state`, or when no `landingRef` is given; when it differs it is a
 * duplicate run id, which is a Refusal and never an overwrite. A taken name moves to the next free `<date>-audit-N`. Nothing is written.
 */
export function freeReportName(repo, recordRel, runId, defaultRef, landingRef) {
  assertRef(repo, defaultRef);
  if (landingRef != null) assertRef(repo, landingRef);
  const report = parseReportName(path.posix.basename(recordRel));
  if (!report) return recordRel;
  const dir = path.posix.dirname(recordRel);
  const bare = path.posix.basename(recordRel).replace(/\.(md|json)$/, "");
  const jsonRel = `${dir}/${bare}.json`;
  const mdRel = `${dir}/${bare}.md`;
  const onDefault = showAt(repo, defaultRef, jsonRel);
  let taken;
  if (onDefault !== null) {
    let id = null;
    try {
      id = JSON.parse(onDefault).runId;
    } catch {
      // unreadable: another run's file as far as the name goes
    }
    if (id !== runId) taken = true;
    else {
      const mine = landingRef == null ? null : showAt(repo, landingRef, jsonRel);
      if (mine !== null && !isDeepStrictEqual(outsideState(mine), outsideState(onDefault))) throw new Refusal(`duplicate run id ${runId}`);
      taken = false;
    }
  } else taken = showAt(repo, defaultRef, mdRel) !== null;
  if (!taken) return recordRel;
  return path.posix.join(dir, formatReportName({ date: report.date, n: firstFreeNumber(repo, report.date, defaultRef), ext: report.ext }));
}

/** `runId` when an `audits/*.json` record on the checked-out tree other than `recordRel` carries it, else null. */
export function duplicateRunId(repo, runId, recordRel) {
  const own = path.posix.normalize(recordRel);
  const dir = path.join(repo, "audits");
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  for (const name of names) {
    if (!name.endsWith(".json") || `audits/${name}` === own) continue;
    try {
      if (JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")).runId === runId) return runId;
    } catch {
      // not a record (the ledger, a damaged file): it carries no run id
    }
  }
  return null;
}

/**
 * The landing record's state block, rebuilt (spec 4.2 step 3): the full fold of every other valid record in `audits/` plus `record` as it now stands.
 * `basis` is the other run ids in run-id order, then `record.runId`; `asOf` is `asOf`; `changedSince` of every measured dimension is git's count of its
 * census scope files that differ between that dimension's commit and `asOf`. If `census` throws, every `changedSince` is null except the dimensions
 * `record` measured (0). `records` replaces the other records read from the tree's `audits/` (reconcileLand passes them in memory); `census` is a test seam.
 * @returns {object} the State
 */
export function rebuildState(repo, record, asOf, { census = runCensus, records } = {}) {
  const others = (records ?? siblingRecords(path.join(repo, "audits", "-"))).filter((r) => r.run.runId !== record.runId);
  const folded = foldState([...others, { file: `${record.runId}.json`, run: record }]);
  const basis = [...folded.basis.filter((id) => id !== record.runId), record.runId];
  let scope = null;
  try {
    scope = census(repo, { trusted: false }).scope ?? {};
  } catch {
    // the lists cannot be known: every dimension but the landing run's own stays null
  }
  const dims = {};
  for (const [dim, entry] of Object.entries(folded.dims)) {
    if (entry.status !== "measured") dims[dim] = entry;
    else if (scope === null) dims[dim] = { ...entry, changedSince: entry.runId === record.runId ? 0 : null };
    else dims[dim] = { ...entry, changedSince: changedSinceOf(repo, entry.commit, asOf, scope[dim]?.files ?? null) };
  }
  return { basis, asOf, overall: folded.overall, dims };
}

/** Parsed JSON of `text` for the file `rel`, or a Refusal naming it. */
function parseOrRefuse(text, rel) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Refusal(`${rel} is not valid JSON`);
  }
}

/** The unmerged paths under `audits/` of the checked-out tree. */
function unmergedPaths(repo) {
  const out = new Set();
  for (const rec of git(repo, ["ls-files", "-u", "-z", "--", "audits"]).split("\0").filter(Boolean)) out.add(rec.split("\t")[1]);
  return out;
}

const isReportJson = (name) => parseReportName(name)?.ext === "json";

/**
 * Reconcile on the checked-out tree, which already holds the default side (a merge of it, stopped on conflicts or not, or the repair branch): spec 4.2
 * steps 1-4. Checks everything first (reading conflicted `audits/` paths from `defaultRef` in memory, the landing record from `landingRef`), then
 * writes and stages: conflicted `audits/` paths restored to the default side, the merged ledger, the landing record under its final name with the
 * rebuilt state, and its re-rendered report. A record the default branch holds is never edited or removed. Commits nothing.
 * Throws `Refusal` (scope differs, duplicate run id, an invalid or unreadable record, a path it may not write through) before writing anything.
 * @param {{ repo: string, recordRel: string, defaultRef: string, landingRef: string }} args
 * @param {{ census?: Function }} [seams]
 * @returns {{ record: string }} the landing record's final `audits/` path
 */
export function reconcileLand({ repo, recordRel, defaultRef, landingRef }, { census } = {}) {
  assertRef(repo, defaultRef);
  assertRef(repo, landingRef);
  const ledger = mergeSides(repo, readLedgerAt(repo, defaultRef), readLedgerAt(repo, landingRef));

  const landingText = showAt(repo, landingRef, recordRel);
  if (landingText === null) throw new Refusal(`${recordRel} is not on ${landingRef}`);
  const landing = parseOrRefuse(landingText, recordRel);
  const invalid = validateRun(landing);
  if (invalid.length > 0) throw new Refusal(`${recordRel}: ${invalid.join("; ")}`);

  const finalRel = freeReportName(repo, recordRel, landing.runId, defaultRef, landingRef);
  const moved = finalRel !== recordRel;
  const unmerged = unmergedPaths(repo);
  // What the other records are, in memory: a conflicted path or the landing run's old name is the default side's; the rest is the tree.
  const defaultSide = (rel) => (unmerged.has(rel) || (moved && rel === recordRel) ? showAt(repo, defaultRef, rel) : undefined);
  const others = [];
  let names = [];
  try {
    names = fs.readdirSync(path.join(repo, "audits")).sort();
  } catch {
    // no audits/ folder yet
  }
  for (const name of names) {
    const rel = `audits/${name}`;
    if (!isReportJson(name) || rel === finalRel) continue;
    const held = defaultSide(rel);
    if (held === null) continue; // the default side does not hold it (the landing run's own old name): it is not another record
    let text = held;
    if (text === undefined) {
      if (!fs.lstatSync(path.join(repo, rel)).isFile()) continue;
      text = fs.readFileSync(path.join(repo, rel), "utf8");
    }
    const run = parseOrRefuse(text, rel);
    if (run === null || typeof run !== "object" || Array.isArray(run) || run.schema !== 1) continue;
    if (validateRun(run).length > 0 || validateState(run).length > 0) continue;
    if (run.runId === landing.runId) throw new Refusal(`duplicate run id ${landing.runId}`);
    others.push({ file: name, run });
  }

  const finalMd = path.posix.join(path.posix.dirname(finalRel), path.posix.basename(finalRel).replace(/\.json$/, ".md"));
  const run = { ...landing };
  if (moved && typeof run.reportPath === "string") run.reportPath = path.posix.join(path.posix.dirname(run.reportPath), path.posix.basename(finalMd));
  const asOf = git(repo, ["rev-parse", `${defaultRef}^{commit}`]).trim();
  run.state = rebuildState(repo, run, asOf, { census, records: others });
  const errors = [...validateRun(run), ...validateState(run)];
  if (errors.length > 0) throw new Refusal(`${recordRel}: ${errors.join("; ")}`);
  const recordText = `${JSON.stringify(run, null, 2)}\n`;
  const mdText = renderReport(run);

  // Everything the write phase touches is checked for symlinks first, so a refusal leaves the tree as it was.
  const restores = [...unmerged].filter((rel) => rel !== LEDGER_REL).map((rel) => ({ rel, text: showAt(repo, defaultRef, rel) ?? showAt(repo, landingRef, rel) }));
  const oldNames = moved ? [recordRel, recordRel.replace(/\.json$/, ".md")] : [];
  const restoredOld = oldNames.filter((rel) => !restores.some((r) => r.rel === rel)).map((rel) => ({ rel, text: showAt(repo, defaultRef, rel) }));
  const writes = [
    ...restores.filter((r) => r.text !== null), ...restoredOld.filter((r) => r.text !== null),
    ...(ledger ? [{ rel: LEDGER_REL, text: serializeLedger(ledger) }] : []), { rel: finalRel, text: recordText }, { rel: finalMd, text: mdText },
  ];
  try {
    for (const { rel } of writes) assertWritable(path.join(repo, rel));
  } catch (err) {
    throw new Refusal(err.message);
  }

  for (const { rel, text } of writes) writeAuditsFile(path.join(repo, rel), text);
  // The landing run's old name is another run's on the default side, or absent there: then nothing of the landing run may stay under it.
  for (const { rel, text } of restoredOld.filter((r) => r.text === null)) {
    fs.rmSync(path.join(repo, rel), { force: true });
    git(repo, ["rm", "-q", "--cached", "--ignore-unmatch", "--", rel]);
  }
  git(repo, ["add", "--", ...writes.map((w) => w.rel)]);
  return { record: finalRel };
}

const USAGE = "usage: reconcile-land.mjs --repo <dir> --record <audits/<name>.json> --default <ref> --landing <ref>\n";

/** The CLI: 0 done, 1 a Refusal (one stderr line, nothing written), 2 usage or a caller error (an unknown ref); any other Error is a bug and is not 1. */
export function main(argv) {
  const args = parseCli(argv, { repo: { type: "string" }, record: { type: "string" }, default: { type: "string" }, landing: { type: "string" } });
  const v = args?.values;
  if (!args || args.positionals.length > 0 || !v.repo || !v.record || !v.default || !v.landing || !/^audits\/[^/]+\.json$/.test(v.record)) {
    process.stderr.write(USAGE);
    return 2;
  }
  try {
    const { record } = reconcileLand({ repo: path.resolve(v.repo), recordRel: v.record, defaultRef: v.default, landingRef: v.landing });
    process.stdout.write(`record ${record}\n`);
    return 0;
  } catch (err) {
    process.stderr.write(`${String(err?.message ?? err).split("\n")[0]}\n`);
    return err instanceof Refusal ? 1 : 2;
  }
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
