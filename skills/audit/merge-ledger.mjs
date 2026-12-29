#!/usr/bin/env node
// Resolves the audit files of a merge between two machines' branches (spec D2 "two machines", parallel-runs spec 4.2), in one of two entry states:
// - a merge stopped on conflicts (MERGE_HEAD): the ledger and theirs' clashing report below; it prints that the merge is to be committed and this run again;
// - a merge commit (HEAD^2, nothing unmerged): the ledger again, the prior links that no longer open the run they named repaired where the two
//   sides show which run that was (`movedPriors`), and the newest record's `state` rebuilt with `asOf` = HEAD (reconcile-land.mjs).
// Anywhere else it exits 2. Both entry states refuse (exit 1, nothing written) on a scope mismatch or a run id carried by two records.
// - audits/coverage.json: a per-(file, dimension) merge of the two sides' ledgers (HEAD and MERGE_HEAD / HEAD^1 and HEAD^2), staged with `git add`;
// - an add/add conflict on audits/<date>-audit[-N].md/.json: ours keeps the name, theirs moves to the next free canonical <date>-audit-N (both files),
//   and theirs' run.json `reportPath` follows it. The legacy <date>-N-audit spelling is still read, and a number it holds counts as taken, but nothing
//   writes it any more;
// - a report both sides changed (in the merge base too, so one record and no name clash): when its .json conflicts and the two sides are the same run
//   (`sameRun`), ours is kept for each conflicted file of the pair, and the run on the merge commit rebuilds the newest record's state as above. Any other
//   both-changed report is a hand edit: exit 1, nothing written;
// - a report one side changed and the other deleted is left conflicted for the user.
// CLI: node merge-ledger.mjs <repo>   (run from a merge stopped on conflicts, or on a merge commit)
import fs from "node:fs";
import path from "node:path";

import { assertWritable, writeAuditsFile } from "./audits-write.mjs";
import { isMain } from "./cli.mjs";
import { serializeLedger } from "./ledger.mjs";
import { LEDGER_REL, Refusal, firstFreeNumber, git, mergeSides, readLedgerAt, reportPath, sameRun } from "./merge-rules.mjs";
import { rebuildState } from "./reconcile-land.mjs";
import { renderReport } from "./render-report.mjs";
import { parseReportName } from "./report-name.mjs";
import { validateRun } from "./run-schema.mjs";
import { siblingRecords } from "./runjson.mjs";
import { compareRunAge, validateState } from "./state.mjs";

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
/** A conflicted path's report name, or null: only a name directly in audits/ that the grammar accepts is a report. */
const reportOf = (rel) => (path.posix.dirname(rel) === "audits" ? parseReportName(path.posix.basename(rel)) : null);

/** A name clash: both sides added the path, so the merge base (stage 1) has none. With stage 1 it is one file that both sides changed. */
const isAddAdd = (stages) => stages.has(2) && stages.has(3) && !stages.has(1);
const isBothChanged = (stages) => stages.size === 3;

/**
 * The conflicted reports that both sides still hold, one group per report: a pair's .md and .json together. Keyed by spelling too: a legacy -2-audit pair
 * and a canonical -audit-2 pair are two reports, each moved to its own free number.
 * @returns {{ date: string, n: number, files: { rel: string, ext: string, stages: Set<number> }[] }[]}
 */
function conflictedReports(conflicts) {
  const groups = new Map();
  for (const [rel, stages] of conflicts) {
    const report = reportOf(rel);
    if (!report || !(isAddAdd(stages) || isBothChanged(stages))) continue;
    const key = `${report.date}#${report.n}#${report.spelling}`;
    if (!groups.has(key)) groups.set(key, { date: report.date, n: report.n, files: [] });
    groups.get(key).files.push({ rel, ext: report.ext, stages });
  }
  return [...groups.values()];
}

/** Whether ours and theirs of a conflicted record are the same run; false when a side is not JSON. */
function sidesAreSameRun(repo, rel) {
  try {
    return sameRun(JSON.parse(showStage(repo, 2, rel)), JSON.parse(showStage(repo, 3, rel)));
  } catch (err) {
    if (err instanceof SyntaxError) return false;
    throw err;
  }
}

/** Why a report both sides changed cannot be resolved by keeping ours, or null when it can. Nothing is written. */
function refuseBothChanged(repo, files) {
  const json = files.find((f) => f.ext === "json" && isBothChanged(f.stages));
  if (!json || !sidesAreSameRun(repo, json.rel)) {
    return `${(json ?? files.find((f) => isBothChanged(f.stages))).rel}: both sides changed this record — resolve it by hand`;
  }
  try {
    for (const { rel } of files) assertWritable(path.join(repo, rel));
  } catch (err) {
    return `${err.message} — resolve it by hand`;
  }
  return null;
}

const hasRef = (repo, ref) => {
  try {
    git(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { stdio: ["ignore", "pipe", "ignore"] });
    return true;
  } catch {
    return false;
  }
};

/** The report records directly in audits/ at `ref`, as `{ rel, run }`; a file that is not JSON or carries no run id is not a record. */
function recordsAt(repo, ref) {
  const out = [];
  for (const rel of git(repo, ["ls-tree", "-r", "--name-only", "-z", ref, "--", "audits"]).split("\0")) {
    if (reportOf(rel)?.ext !== "json") continue;
    try {
      const run = JSON.parse(git(repo, ["show", `${ref}:./${rel}`]));
      if (run !== null && typeof run === "object" && typeof run.runId === "string") out.push({ rel, run });
    } catch {
      // not JSON: not a record
    }
  }
  return out;
}

/**
 * The records a merge brings together, judged for run ids. Records are read from the two sides' commits (a stopped merge's tree may hold conflict
 * markers): every report `.json` directly in audits/ of either side and of the merge base, a name both sides hold being one record, except that
 * theirs' clashing records (`clashing`) count as moved to a name of their own. Only a record a side added since the merge base is checked, against
 * every other record. The same run id with a record that is the same run (`sameRun`) is one run under a moved name, not a duplicate: ours stays and
 * theirs' added copy is listed in `drop` (its rel on theirs -> the run it holds there, which says nothing about what the tree holds at that path now).
 * The same run id with any other record is a duplicate (`dup`). Files that are not JSON or carry no run id are not records.
 * @returns {{ dup: string|null, drop: Map<string, object> }}
 */
function judgeRunIds(repo, [oursRef, theirsRef], clashing) {
  let base = null;
  try {
    base = git(repo, ["merge-base", oursRef, theirsRef]).trim();
  } catch {
    // unrelated histories: everything is added
  }
  // Asked of git, not written down: the empty tree's id depends on the repo's object format.
  const from = base ?? git(repo, ["hash-object", "-t", "tree", "--stdin"], { input: "" }).trim();
  const jsonNames = (out) => out.split("\0").filter((rel) => rel && reportOf(rel)?.ext === "json");
  const entries = new Map(); // key -> { key, rel, side, id, run }
  const added = new Set();
  for (const [side, ref] of [["ours", oursRef], ["theirs", theirsRef], ["base", base]]) {
    if (ref === null) continue;
    const addedHere = new Set(side === "base" ? [] : jsonNames(git(repo, ["diff", "--name-only", "-z", "--relative", "--diff-filter=A", from, ref, "--", "audits"])));
    for (const { rel, run } of recordsAt(repo, ref)) {
      const key = side === "theirs" && clashing.has(rel) ? `theirs:${rel}` : rel;
      if (!entries.has(key)) entries.set(key, { key, rel, side, id: run.runId, run });
      if (addedHere.has(rel)) added.add(key);
    }
  }
  const dropped = new Set(); // keys
  for (const r of [...entries.values()].filter((x) => added.has(x.key))) {
    const same = [...entries.values()].filter((o) => o.key !== r.key && o.id === r.id && !dropped.has(o.key));
    if (same.some((o) => !sameRun(r.run, o.run))) return { dup: r.id, drop: new Map() };
    if (same.length > 0 && r.side === "theirs") dropped.add(r.key);
  }
  const drop = new Map([...dropped].map((key) => [entries.get(key).rel, entries.get(key).run]));
  return { dup: null, drop };
}

/** The record the index holds at `rel` (`stage` 0: a merged entry, 2: ours of a conflict, 3: theirs), or null: absent at that stage, or not JSON. */
function indexed(repo, stage, rel) {
  try {
    return JSON.parse(git(repo, ["show", `:${stage}:./${rel}`], { stdio: ["ignore", "pipe", "ignore"] }));
  } catch {
    return null;
  }
}

/**
 * The paths of `judged` (`judgeRunIds`' `drop`, read from the sides' commits) that may be dropped from the tree as it is now. An earlier run of this CLI, or
 * a hand resolution, may since have put another run on a copy's name or taken ours' copy away, so a path is dropped only while it still holds that copy (a
 * clashing path is still unmerged: nothing can have moved onto it) and the run stays under another name: a report in the index, ours of a clashing path or
 * of one both sides changed (each restored below), or a copy already kept here.
 */
function droppable(repo, judged, conflicts, clashing) {
  const copies = [...judged].filter(([rel, run]) => clashing.has(rel) || sameRun(indexed(repo, 0, rel), run));
  if (copies.length === 0) return new Set();
  const names = new Set(git(repo, ["ls-files", "-z", "--", "audits"]).split("\0").filter((rel) => reportOf(rel)?.ext === "json"));
  for (const [rel] of copies) if (!clashing.has(rel)) names.delete(rel);
  const oursKept = (rel) => clashing.has(rel) || (conflicts.has(rel) && isBothChanged(conflicts.get(rel)));
  const staying = [...names].map((rel) => indexed(repo, oursKept(rel) ? 2 : 0, rel));
  const drop = new Set();
  for (const [rel, run] of copies) {
    if (staying.some((held) => sameRun(held, run))) drop.add(rel);
    else staying.push(run);
  }
  return drop;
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

/** The records of the checked-out tree's audits/ as `{ file, run }`, leaving out the `skip` files: regular files only, each a JSON object with a run id. */
function treeRecords(repo, skip) {
  const dir = path.join(repo, "audits");
  const out = [];
  for (const file of fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []) {
    if (parseReportName(file)?.ext !== "json" || skip.has(`audits/${file}`) || !fs.lstatSync(path.join(dir, file)).isFile()) continue;
    try {
      const run = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
      if (typeof run?.runId === "string" && run.runId !== "") out.push({ file, run });
    } catch {
      // not JSON: not a record
    }
  }
  return out;
}

/** The report file name `run.priorReport` holds when it lies in the record's own audits/ folder, or null: another package's report is never followed. */
function ownPrior(run) {
  if (typeof run.priorReport !== "string") return null;
  const own = [".", "audits", ...(typeof run.reportPath === "string" ? [path.posix.dirname(run.reportPath)] : [])];
  const name = path.posix.basename(run.priorReport);
  return own.includes(path.posix.dirname(run.priorReport)) && parseReportName(name)?.ext === "md" ? name : null;
}

const jsonOf = (md) => md.replace(/\.md$/, ".json");

/**
 * The run id that `run.priorReport` named when it was written, as far as the two sides show it, or null. A file name means a run only on the side that wrote
 * it, so each side holding the record reads its own copy's name there. When they differ (one holds a link from before a rename or its repair), the side whose
 * copy has the name the merge commit holds wrote that link and is believed; the commit is asked, not the working tree, so a run of this CLI never goes by what
 * the run before it wrote. Two readings of one name are told apart by the runs themselves: a record is written on a branch that holds its prior, so a run
 * missing from a side that holds the record was not the prior. Still undecided, or a side that decides has no record under that name: null.
 */
function priorRunId(repo, bySide, { file, run }) {
  const copyOf = (records) => {
    const copies = records.filter((r) => r.run.runId === run.runId);
    return copies.find((r) => r.file === file) ?? copies[0];
  };
  let readings = bySide.filter(copyOf).map((records) => {
    const name = ownPrior(copyOf(records).run);
    return { records, name, id: name && records.find((r) => r.file === jsonOf(name))?.run.runId };
  });
  const holding = readings.map((r) => r.records);
  const ids = () => [...new Set(readings.map((r) => r.id))];
  if (ids().length > 1) {
    const committed = recordsAt(repo, "HEAD").find((r) => path.posix.basename(r.rel) === file && r.run.runId === run.runId);
    const wrote = committed ? readings.filter((r) => r.name === ownPrior(committed.run)) : [];
    if (wrote.length > 0) readings = wrote;
  }
  if (readings.some((r) => !r.id)) return null;
  const possible = ids().length > 1 ? ids().filter((id) => holding.every((records) => records.some((r) => r.run.runId === id))) : ids();
  return possible.length === 1 ? possible[0] : null;
}

/**
 * The prior links of a merge commit's tree that open another report than the run they named, where the two sides still show which run that was
 * (`priorRunId`): this merge moved that run's report or dropped its copy, or an earlier merge did and a side still reads the link as it was written. The run
 * is looked up in the merged tree (`skip`: the copies about to be dropped). Left alone: a prior in another folder, without a record on its side, or whose run
 * is not in the tree; a link the sides read as two runs with nothing to decide between them; and a link already broken on every side that holds its record, or
 * whose broken copy the merge kept over a repaired one, since it reads there as naming whatever run has that name now. Nothing is written; every path that
 * will be is checked for symlinks. Going by run id in one pass, not by renaming names, a second run finds nothing to change.
 * @returns {Map<string, { from: string, to: string, run: object }>} record file -> the two .md names and the record with its new `priorReport`
 */
function movedPriors(repo, sides, skip) {
  const bySide = sides.map((ref) => recordsAt(repo, ref).map(({ rel, run }) => ({ file: path.posix.basename(rel), run })));
  const tree = treeRecords(repo, skip);
  const moved = new Map();
  for (const { file, run } of tree) {
    const from = ownPrior(run);
    const priorId = from && priorRunId(repo, bySide, { file, run });
    const holders = priorId ? tree.filter((r) => r.run.runId === priorId).sort(compareRunAge) : [];
    if (holders.length === 0 || holders.some((r) => r.file === jsonOf(from))) continue;
    const to = holders.at(-1).file.replace(/\.json$/, ".md");
    moved.set(file, { from, to, run: { ...run, priorReport: run.priorReport.slice(0, -from.length) + to } });
    for (const p of [file, file.replace(/\.json$/, ".md")]) assertWritable(path.join(repo, "audits", p));
  }
  return moved;
}

/** Writes and stages one repaired prior link: the record, and in its report (when it has one) the link itself, the first in the file. */
function writePrior(repo, file, { from, to, run }) {
  const rels = [`audits/${file}`];
  writeAuditsFile(path.join(repo, rels[0]), `${JSON.stringify(run, null, 2)}\n`);
  const md = rels[0].replace(/\.json$/, ".md");
  if (fs.existsSync(path.join(repo, md))) {
    writeAuditsFile(path.join(repo, md), fs.readFileSync(path.join(repo, md), "utf8").replace(`[${from}](${from})`, `[${to}](${to})`));
    rels.push(md);
  }
  git(repo, ["add", "--", ...rels]);
}

/**
 * The newest record (by run id) of the checked-out tree, leaving out the `skip` files (theirs' copies about to be dropped), with its prior link repaired
 * (`priors`, from `movedPriors`), its `state` rebuilt against HEAD, validated and rendered. Nothing is written, so a refusal here leaves the tree as it
 * was. Returns null when there is no record.
 */
function prepareNewest(repo, skip, priors) {
  const records = siblingRecords(path.join(repo, "audits", "-")).filter((r) => !skip.has(`audits/${r.file}`));
  const newest = [...records].sort(compareRunAge).pop();
  if (!newest) return null;
  const run = { ...(priors.get(newest.file)?.run ?? newest.run) };
  run.state = rebuildState(repo, run, git(repo, ["rev-parse", "HEAD"]).trim(), { records });
  const errors = [...validateRun(run), ...validateState(run)];
  if (errors.length > 0) throw new Refusal(`audits/${newest.file}: ${errors.join("; ")}`);
  const rel = `audits/${newest.file}`;
  const md = rel.replace(/\.json$/, ".md");
  for (const p of [rel, md]) assertWritable(path.join(repo, p));
  return { file: newest.file, rel, md, json: `${JSON.stringify(run, null, 2)}\n`, mdText: renderReport(run) };
}

function main(argv) {
  if (argv.length !== 1) {
    process.stderr.write("usage: merge-ledger.mjs <repo>\n");
    return 2;
  }
  const repo = path.resolve(argv[0]);
  const conflicts = unmerged(repo);
  const stopped = hasRef(repo, "MERGE_HEAD");
  const commit = !stopped && hasRef(repo, "HEAD^2") && git(repo, ["ls-files", "-u", "-z"]) === "";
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
  const clashing = new Set([...conflicts].filter(([, stages]) => isAddAdd(stages)).map(([rel]) => rel));
  const { dup, drop: judged } = judgeRunIds(repo, sides, clashing);
  if (dup) {
    process.stderr.write(`duplicate run id ${dup} — resolve it by hand\n`);
    return 1;
  }
  const reports = conflictedReports(conflicts);
  const bothChanged = reports.filter(({ files }) => files.some((f) => isBothChanged(f.stages)));
  for (const { files } of bothChanged) {
    const refusal = refuseBothChanged(repo, files);
    if (refusal) {
      process.stderr.write(`${refusal}\n`);
      return 1;
    }
  }
  const drop = droppable(repo, judged, conflicts, clashing);
  let rebuilt = null;
  let priors = new Map();
  if (commit) {
    try {
      priors = movedPriors(repo, sides, drop);
      rebuilt = prepareNewest(repo, drop, priors);
    } catch (err) {
      process.stderr.write(`${err.message}\n`);
      return err instanceof Refusal ? 1 : 2;
    }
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

  // The same run under a second name (theirs' copy, `sameRun`): ours stays and theirs' copy is not written twice.
  for (const rel of drop) {
    if (clashing.has(rel)) continue; // restored to ours with its group below
    git(repo, ["rm", "-q", "-f", "--ignore-unmatch", "--", rel, rel.replace(/\.json$/, ".md")]);
    process.stdout.write(`dropped theirs' copy of a run already held: ${rel}\n`);
  }

  if (commit) {
    for (const [file, prior] of priors) {
      if (file !== rebuilt?.file) writePrior(repo, file, prior); // the newest record is written once, below
      process.stdout.write(`prior report of audits/${file}: ${prior.from} → ${prior.to}\n`);
    }
    if (rebuilt) {
      writeAuditsFile(path.join(repo, rebuilt.rel), rebuilt.json);
      writeAuditsFile(path.join(repo, rebuilt.md), rebuilt.mdText);
      git(repo, ["add", "--", rebuilt.rel, rebuilt.md]);
      process.stdout.write(`rebuilt state of audits/${rebuilt.file}\n`);
    }
    return 0;
  }

  const keepOurs = (files) => {
    for (const { rel } of files) {
      writeAuditsFile(path.join(repo, rel), showStage(repo, 2, rel));
      git(repo, ["add", "--", rel]);
    }
    return files.map((f) => f.rel).join(", ");
  };
  for (const { files } of bothChanged) process.stdout.write(`kept ours: ${keepOurs(files)} (one record, both sides rebuilt its state)\n`);

  // The rest are name clashes: the .md and .json of theirs move to the same free number. The groups move by date, then oldest run first (one without a
  // readable record before those with one). The order only keeps the names readable: every reader finds the newest run by run id, never by its number.
  const clashes = reports.filter((report) => !bothChanged.includes(report)).map((report) => {
    const json = report.files.find((f) => f.ext === "json");
    return { ...report, file: path.posix.basename(report.files[0].rel), run: json ? indexed(repo, 3, json.rel) : null };
  });
  for (const { date, files } of clashes.sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : compareRunAge(x, y)))) {
    if (files.some((f) => f.ext === "json" && drop.has(f.rel))) {
      process.stdout.write(`dropped theirs' copy of a run already held: ${keepOurs(files)}\n`);
      continue;
    }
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
