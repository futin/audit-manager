import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import "./tmp-cleanup.mjs";
import { serializeLedger } from "../ledger.mjs";
import { renderReport } from "../render-report.mjs";
import { mergeLedgers } from "../merge-rules.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MERGE_CLI = path.join(__dirname, "..", "merge-ledger.mjs");

const e = (over) => ({ v: "v1", tier: "deep", date: "2026-11-01", run: "R1", tpl: "t", kind: "read", ...over });
const L = (entries, runs, lastFull = null) => ({ schema: 1, scope: ".", lastFull, runs, entries });
const row = (date) => ({ date, commit: "c", dirty: false });

test("mergeLedgers: an entry matching the merged tree beats a deeper one that does not", () => {
  const a = L({ "x.ts": { bugs: e({ v: "old", tier: "deep", run: "RA" }) } }, { RA: row("2026-11-02") });
  const b = L({ "x.ts": { bugs: e({ v: "new", tier: "quick", run: "RB" }) } }, { RB: row("2026-11-01") });
  const m = mergeLedgers(a, b, new Map([["x.ts", "new"]]));
  assert.equal(m.entries["x.ts"].bugs.run, "RB");
  assert.equal(mergeLedgers(b, a, new Map([["x.ts", "new"]])).entries["x.ts"].bugs.run, "RB");
});

test("mergeLedgers: both match → deeper tier; same tier → later runs-table date, then larger run id", () => {
  const cur = new Map([["x.ts", "v1"]]);
  const quick = L({ "x.ts": { bugs: e({ tier: "quick", run: "RQ" }) } }, { RQ: row("2026-11-05") });
  const deep = L({ "x.ts": { bugs: e({ tier: "deep", run: "RD" }) } }, { RD: row("2026-11-01") });
  assert.equal(mergeLedgers(quick, deep, cur).entries["x.ts"].bugs.run, "RD");
  const early = L({ "x.ts": { bugs: e({ run: "R9" }) } }, { R9: row("2026-11-01") });
  const late = L({ "x.ts": { bugs: e({ run: "R1" }) } }, { R1: row("2026-11-03") });
  assert.equal(mergeLedgers(early, late, cur).entries["x.ts"].bugs.run, "R1");
  assert.equal(mergeLedgers(late, early, cur).entries["x.ts"].bugs.run, "R1");
  const small = L({ "x.ts": { bugs: e({ run: "20261101T000000-aaa" }) } }, { "20261101T000000-aaa": row("2026-11-01") });
  const big = L({ "x.ts": { bugs: e({ run: "20261101T090000-bbb" }) } }, { "20261101T090000-bbb": row("2026-11-01") });
  assert.equal(mergeLedgers(small, big, cur).entries["x.ts"].bugs.run, "20261101T090000-bbb");
  assert.equal(mergeLedgers(big, small, cur).entries["x.ts"].bugs.run, "20261101T090000-bbb");
});

test("mergeLedgers: header — later lastFull, runs union, disjoint entries kept, schema mismatch throws", () => {
  const a = L({ "a.ts": { bugs: e({ run: "RA" }) } }, { RA: row("2026-11-01") }, "2026-11-01");
  const b = L({ "b.ts": { docs: e({ run: "RB" }) } }, { RB: row("2026-11-02") }, "2026-11-20");
  const m = mergeLedgers(a, b, new Map());
  assert.equal(m.lastFull, "2026-11-20");
  assert.equal(mergeLedgers(b, a, new Map()).lastFull, "2026-11-20", "the later date wins from the first side too");
  assert.equal(mergeLedgers(b, { ...a, lastFull: null }, new Map()).lastFull, "2026-11-20");
  assert.deepEqual(Object.keys(m.runs).sort(), ["RA", "RB"]);
  assert.deepEqual(Object.keys(m.entries).sort(), ["a.ts", "b.ts"]);
  assert.throws(() => mergeLedgers(a, { ...b, schema: 2 }, new Map()), /unknown schema version 2/);
});

test("mergeLedgers: a run that no entry refers to is dropped from the merged runs table, from either side", () => {
  const a = L({ "a.ts": { bugs: e({ run: "RA" }) } }, { RA: row("2026-11-01"), RSTALE_A: row("2026-11-01") });
  const b = L({ "b.ts": { docs: e({ run: "RB" }) } }, { RB: row("2026-11-02"), RSTALE_B: row("2026-11-02") });
  const m = mergeLedgers(a, b, new Map());
  assert.deepEqual(Object.keys(m.runs).sort(), ["RA", "RB"]);
  // a run whose entry lost the pick is unreferenced too
  const x = L({ "x.ts": { bugs: e({ run: "RLOSE", tier: "quick" }) } }, { RLOSE: row("2026-11-01") });
  const y = L({ "x.ts": { bugs: e({ run: "RWIN", tier: "deep" }) } }, { RWIN: row("2026-11-01") });
  assert.deepEqual(Object.keys(mergeLedgers(x, y, new Map([["x.ts", "v1"]])).runs), ["RWIN"]);
});

function git(dir, ...args) {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}
/** Write each file under audits/; a null text deletes it. */
function writeAudits(dir, files) {
  fs.mkdirSync(path.join(dir, "audits"), { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    const abs = path.join(dir, "audits", name);
    if (text === null) fs.rmSync(abs);
    else fs.writeFileSync(abs, text);
  }
}

/**
 * A repo whose branches `ours` and `theirs` both added audits/coverage.json and audits/2026-11-30-audit.{md,json}; `ours` is checked out mid-merge.
 * `theirsLedgerText` replaces theirs' coverage.json text verbatim.
 */
function conflictedRepo({ theirsSchema = 1, theirsLedgerText } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-merge-")));
  git(dir, "init", "-q", "-b", "ours");
  fs.writeFileSync(path.join(dir, "x.ts"), "x\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  const xv = git(dir, "hash-object", "x.ts").trim();
  git(dir, "branch", "theirs");
  writeAudits(dir, {
    "coverage.json": serializeLedger(L({ "x.ts": { bugs: e({ v: xv, run: "RO" }) } }, { RO: row("2026-11-30") }, "2026-11-30")),
    "2026-11-30-audit.md": "# ours\n",
    "2026-11-30-audit.json": JSON.stringify({ reportPath: "audits/2026-11-30-audit.md", who: "ours" }),
  });
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "ours audit");
  git(dir, "checkout", "-q", "theirs");
  writeAudits(dir, {
    "coverage.json":
      theirsLedgerText ?? serializeLedger({ ...L({ "x.ts": { security: e({ v: xv, run: "RT" }) } }, { RT: row("2026-11-30") }), schema: theirsSchema }),
    "2026-11-30-audit.md": "# theirs\n",
    "2026-11-30-audit.json": JSON.stringify({ reportPath: "audits/2026-11-30-audit.md", who: "theirs" }),
  });
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "theirs audit");
  git(dir, "checkout", "-q", "ours");
  spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "merge", "theirs"], { cwd: dir, encoding: "utf8" });
  return dir;
}

test("CLI: merges coverage.json, keeps ours at the report name, moves theirs to the next free -N", () => {
  const dir = conflictedRepo();
  const r = spawnSync(process.execPath, [MERGE_CLI, dir], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /audits\/2026-11-30-audit\.md → audits\/2026-11-30-audit-2\.md/);
  assert.match(r.stdout, /audits\/2026-11-30-audit\.json → audits\/2026-11-30-audit-2\.json/);
  const read = (name) => fs.readFileSync(path.join(dir, "audits", name), "utf8");
  assert.equal(read("2026-11-30-audit.md"), "# ours\n");
  assert.equal(read("2026-11-30-audit-2.md"), "# theirs\n");
  assert.equal(JSON.parse(read("2026-11-30-audit.json")).who, "ours");
  assert.deepEqual(JSON.parse(read("2026-11-30-audit-2.json")), { reportPath: "audits/2026-11-30-audit-2.md", who: "theirs" });
  assert.equal(fs.existsSync(path.join(dir, "audits", "2026-11-30-2-audit.md")), false);
  const ledger = JSON.parse(read("coverage.json"));
  assert.deepEqual(Object.keys(ledger.entries["x.ts"]).sort(), ["bugs", "security"]);
  assert.equal(ledger.lastFull, "2026-11-30");
  assert.equal(git(dir, "diff", "--name-only", "--diff-filter=U").trim(), "");
});

test("CLI: a schema mismatch exits 1 naming the version", () => {
  const dir = conflictedRepo({ theirsSchema: 2 });
  const r = spawnSync(process.execPath, [MERGE_CLI, dir], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unknown schema version 2/);
});

test("CLI: a side of coverage.json that is not valid JSON exits 1 asking for a hand resolution, and leaves the conflict as it was", () => {
  const dir = conflictedRepo({ theirsLedgerText: "{not json\n" });
  const ledgerPath = path.join(dir, "audits", "coverage.json");
  const before = fs.readFileSync(ledgerPath, "utf8");
  assert.match(before, /^<<<<<<< /m, "fixture must leave conflict markers in coverage.json");
  const r = spawnSync(process.execPath, [MERGE_CLI, dir], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /audits\/coverage\.json: a side is not valid JSON — resolve it by hand/);
  assert.equal(fs.readFileSync(ledgerPath, "utf8"), before);
  assert.match(git(dir, "diff", "--name-only", "--diff-filter=U"), /^audits\/coverage\.json$/m);
});

/**
 * A repo mid-merge: `base` holds `baseFiles` under audits/, then branches `ours` and `theirs` each add, per name in `names`, one report pair
 * `<name>.md`/`<name>.json` (reportPath pointing at the .md, `who` naming the side); `ours` is checked out with the merge stopped on the add/add conflict.
 */
function addAddRepo(baseFiles, ...names) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-merge-")));
  git(dir, "init", "-q", "-b", "ours");
  fs.writeFileSync(path.join(dir, "x.ts"), "x\n");
  writeAudits(dir, baseFiles);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  git(dir, "branch", "theirs");
  for (const who of ["ours", "theirs"]) {
    git(dir, "checkout", "-q", who);
    for (const name of names) {
      writeAudits(dir, { [`${name}.md`]: `# ${who} ${name}\n`, [`${name}.json`]: JSON.stringify({ reportPath: `audits/${name}.md`, who }) });
    }
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", `${who} audit`);
  }
  git(dir, "checkout", "-q", "ours");
  spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "merge", "theirs"], { cwd: dir, encoding: "utf8" });
  assert.notEqual(git(dir, "diff", "--name-only", "--diff-filter=U").trim(), "", "fixture must stop on a conflict");
  return dir;
}
const plainPair = { "2026-11-30-audit.md": "# shared\n", "2026-11-30-audit.json": JSON.stringify({ reportPath: "audits/2026-11-30-audit.md" }) };

test("CLI: an add/add on the canonical <date>-audit-N name moves theirs to the next free -audit-N", () => {
  const dir = addAddRepo(plainPair, "2026-11-30-audit-2");
  const r = spawnSync(process.execPath, [MERGE_CLI, dir], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /audits\/2026-11-30-audit-2\.md → audits\/2026-11-30-audit-3\.md/);
  assert.match(r.stdout, /audits\/2026-11-30-audit-2\.json → audits\/2026-11-30-audit-3\.json/);
  const read = (name) => fs.readFileSync(path.join(dir, "audits", name), "utf8");
  assert.equal(read("2026-11-30-audit-2.md"), "# ours 2026-11-30-audit-2\n");
  assert.equal(JSON.parse(read("2026-11-30-audit-2.json")).who, "ours");
  assert.equal(read("2026-11-30-audit-3.md"), "# theirs 2026-11-30-audit-2\n");
  assert.deepEqual(JSON.parse(read("2026-11-30-audit-3.json")), { reportPath: "audits/2026-11-30-audit-3.md", who: "theirs" });
  assert.equal(git(dir, "diff", "--name-only", "--diff-filter=U").trim(), "");
});

test("CLI: a number held by the legacy <date>-N-audit spelling is not reused", () => {
  const dir = addAddRepo({ "2026-11-30-2-audit.md": "# legacy\n" }, "2026-11-30-audit");
  const r = spawnSync(process.execPath, [MERGE_CLI, dir], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /audits\/2026-11-30-audit\.md → audits\/2026-11-30-audit-3\.md/);
  assert.equal(fs.readFileSync(path.join(dir, "audits", "2026-11-30-audit-3.md"), "utf8"), "# theirs 2026-11-30-audit\n");
  assert.equal(fs.readFileSync(path.join(dir, "audits", "2026-11-30-2-audit.md"), "utf8"), "# legacy\n");
  assert.equal(fs.existsSync(path.join(dir, "audits", "2026-11-30-audit-2.md")), false);
  assert.equal(git(dir, "diff", "--name-only", "--diff-filter=U").trim(), "");
});

test("CLI: an add/add on the legacy <date>-N-audit name still resolves, to the next free canonical name", () => {
  const dir = addAddRepo(plainPair, "2026-11-30-2-audit");
  const r = spawnSync(process.execPath, [MERGE_CLI, dir], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /audits\/2026-11-30-2-audit\.md → audits\/2026-11-30-audit-3\.md/);
  assert.match(r.stdout, /audits\/2026-11-30-2-audit\.json → audits\/2026-11-30-audit-3\.json/);
  const read = (name) => fs.readFileSync(path.join(dir, "audits", name), "utf8");
  assert.equal(read("2026-11-30-2-audit.md"), "# ours 2026-11-30-2-audit\n");
  assert.deepEqual(JSON.parse(read("2026-11-30-audit-3.json")), { reportPath: "audits/2026-11-30-audit-3.md", who: "theirs" });
  assert.equal(git(dir, "diff", "--name-only", "--diff-filter=U").trim(), "");
});

test("CLI: a name carrying a number in both positions is left for a hand resolution", () => {
  const dir = addAddRepo({}, "2026-11-30-2-audit-3");
  const r = spawnSync(process.execPath, [MERGE_CLI, dir], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "");
  assert.match(git(dir, "diff", "--name-only", "--diff-filter=U"), /audits\/2026-11-30-2-audit-3\.md/);
});

test("CLI: a legacy -2-audit and a canonical -audit-2 conflict on the same day move to two different free numbers", () => {
  const dir = addAddRepo(plainPair, "2026-11-30-2-audit", "2026-11-30-audit-2");
  const r = spawnSync(process.execPath, [MERGE_CLI, dir], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const read = (name) => fs.readFileSync(path.join(dir, "audits", name), "utf8");
  const moved = [read("2026-11-30-audit-3.md"), read("2026-11-30-audit-4.md")].sort();
  assert.deepEqual(moved, ["# theirs 2026-11-30-2-audit\n", "# theirs 2026-11-30-audit-2\n"]);
  for (const n of [3, 4]) assert.equal(JSON.parse(read(`2026-11-30-audit-${n}.json`)).reportPath, `audits/2026-11-30-audit-${n}.md`);
  assert.equal(git(dir, "diff", "--name-only", "--diff-filter=U").trim(), "");
});

test("CLI: several clashing reports of one day keep their order: theirs' newest run gets the highest number (#441)", () => {
  const dir = addAddRepo({}, "2026-11-30-audit", "2026-11-30-audit-2", "2026-11-30-audit-10");
  const r = spawnSync(process.execPath, [MERGE_CLI, dir], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const read = (name) => fs.readFileSync(path.join(dir, "audits", name), "utf8");
  assert.deepEqual(
    [3, 4, 5].map((n) => read(`2026-11-30-audit-${n}.md`)),
    ["# theirs 2026-11-30-audit\n", "# theirs 2026-11-30-audit-2\n", "# theirs 2026-11-30-audit-10\n"],
  );
  assert.equal(git(dir, "diff", "--name-only", "--diff-filter=U").trim(), "");
});

test("CLI: a report committed as a symlink on both sides is never written through — exit 1, the outside file unchanged, conflict left (#120)", () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-merge-")));
  const outside = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-merge-out-"))), "outside.txt");
  fs.writeFileSync(outside, "keep\n");
  git(dir, "init", "-q", "-b", "ours");
  fs.writeFileSync(path.join(dir, "x.ts"), "x\n");
  writeAudits(dir, plainPair);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  git(dir, "branch", "theirs");
  writeAudits(dir, { "2026-11-30-audit-2.md": "# ours\n" });
  fs.symlinkSync(outside, path.join(dir, "audits", "2026-11-30-audit-2.json"));
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "ours audit");
  git(dir, "checkout", "-q", "theirs");
  // Theirs is a link too: a file against a link is a type clash git resolves itself (it renames theirs), so only link against link stops on a 2/3 conflict.
  writeAudits(dir, { "2026-11-30-audit-2.md": "# theirs\n" });
  fs.symlinkSync(`${outside}.theirs`, path.join(dir, "audits", "2026-11-30-audit-2.json"));
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "theirs audit");
  git(dir, "checkout", "-q", "ours");
  spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "merge", "theirs"], { cwd: dir, encoding: "utf8" });
  assert.match(git(dir, "diff", "--name-only", "--diff-filter=U"), /audits\/2026-11-30-audit-2\.json/, "fixture must stop on the conflict");

  const r = spawnSync(process.execPath, [MERGE_CLI, dir], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /audits\/2026-11-30-audit-2\.json is a symlink/);
  assert.equal(fs.readFileSync(outside, "utf8"), "keep\n");
  assert.match(git(dir, "diff", "--name-only", "--diff-filter=U"), /audits\/2026-11-30-audit-2\.json/);
  assert.equal(fs.existsSync(path.join(dir, "audits", "2026-11-30-audit-3.md")), false, "nothing of the group is written before the refusal");
});

test("CLI: an untracked dangling symlink at the next number counts as taken, so theirs moves past it and nothing is created at its target (#120)", () => {
  const dir = addAddRepo(plainPair, "2026-11-30-audit-2");
  const target = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-merge-out-"))), "never.md");
  fs.symlinkSync(target, path.join(dir, "audits", "2026-11-30-audit-3.md"));
  const r = spawnSync(process.execPath, [MERGE_CLI, dir], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /audits\/2026-11-30-audit-2\.md → audits\/2026-11-30-audit-4\.md/);
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.readFileSync(path.join(dir, "audits", "2026-11-30-audit-4.md"), "utf8"), "# theirs 2026-11-30-audit-2\n");
});

// ---- two entry states: a merge stopped on conflicts, a merge commit (parallel-runs spec 4.2) ----

const ID_A = "20261209T100000-aaaaaaa";
const ID_B = "20261209T100500-bbbbbbb";
const MSG_COMMIT = "commit the merge, then run merge-ledger.mjs again to rebuild the state";
const MSG_NOT_A_MERGE = "merge-ledger.mjs: run it in a merge stopped on conflicts or on a merge commit";
const json = (run) => `${JSON.stringify(run, null, 2)}\n`;

/** A schema-1 record of one measured dimension, no state block. */
function mkRun(runId, dim, rel, commit) {
  return {
    schema: 1, runId, repo: "r", scope: ".", commit, date: "2026-12-09", tier: "deep", serial: false,
    mode: { [dim]: { mode: "full" } }, dims: { run: [dim], skipped: [] }, priorReport: null, reportPath: rel.replace(/\.json$/, ".md"),
    overall: { grade: "B", bump: false, score: 80 },
    census: { loc: { source: 100, docs: 10, total: 110 } }, notCovered: [], unparsed: [],
    dimensions: { [dim]: { grade: "B", score: 80, C: 0, I: 1, M: 2, buckets: { inScope: 3, readShare: null } } }, findings: [], cost: null,
  };
}
const ledgerOf = (dim, id, scope = ".") => serializeLedger({ ...L({ "x.ts": { [dim]: e({ run: id }) } }, { [id]: row("2026-12-09") }), scope });

/**
 * Branch `main` (checked out) and `other`, each adding one record (`main`: docs, `other`: tests) under `mainName` / `otherName`, with the given ledgers;
 * `other` is merged into `main` and stays stopped. `ids` are their run ids. With `sub`, the audited repo is that subfolder of the git repo, and the
 * returned dir is the subfolder. With `unrelated`, `other` starts from a root commit of its own, so the two branches have no merge base.
 */
function twoMachines({ mainName = "2026-12-09-audit", otherName = "2026-12-09-audit-2", ids = [ID_A, ID_B], mainLedger, otherLedger, sub = null, unrelated = false } = {}) {
  const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-merge-")));
  const dir = sub ? path.join(top, sub) : top;
  fs.mkdirSync(dir, { recursive: true });
  git(top, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "x.ts"), "x\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  const base = git(dir, "rev-parse", "HEAD").trim();
  git(dir, "branch", "other");
  const add = (dim, id, name, ledger) => {
    const files = { [`${name}.json`]: json(mkRun(id, dim, `audits/${name}.json`, base)), [`${name}.md`]: `# ${id}\n` };
    if (ledger !== null) files["coverage.json"] = ledger;
    writeAudits(dir, files);
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", `${dim} audit`);
  };
  add("docs", ids[0], mainName, mainLedger === undefined ? ledgerOf("docs", ids[0]) : mainLedger);
  git(dir, "checkout", "-q", "other");
  if (unrelated) {
    git(dir, "checkout", "-q", "--orphan", "other-root");
    git(dir, "commit", "-q", "-m", "another base");
    git(dir, "branch", "-M", "other");
  }
  add("tests", ids[1], otherName, otherLedger === undefined ? null : otherLedger);
  git(dir, "checkout", "-q", "main");
  spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "merge", "--no-commit", "--no-ff", ...(unrelated ? ["--allow-unrelated-histories"] : []), "other"], { cwd: dir, encoding: "utf8" });
  return dir;
}
const run = (dir) => spawnSync(process.execPath, [MERGE_CLI, dir], { encoding: "utf8" });
const readJson = (dir, rel) => JSON.parse(fs.readFileSync(path.join(dir, rel), "utf8"));

test("CLI: a stopped merge with both ledgers and the reports conflicting merges the ledger, moves theirs and ends asking for the commit", () => {
  const dir = twoMachines({ otherName: "2026-12-09-audit", otherLedger: ledgerOf("tests", ID_B) });
  assert.match(git(dir, "ls-files", "-u", "--", "audits/2026-12-09-audit.json"), /\S/, "fixture: the reports conflict");
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.trimEnd().endsWith(MSG_COMMIT), r.stdout);
  assert.deepEqual(Object.keys(readJson(dir, "audits/coverage.json").entries["x.ts"]).sort(), ["docs", "tests"]);
  assert.equal(git(dir, "ls-files", "-u").trim(), "");
  assert.equal(readJson(dir, "audits/2026-12-09-audit.json").state, undefined, "no record's state is rebuilt in a stopped merge");
  assert.equal(readJson(dir, "audits/2026-12-09-audit-2.json").state, undefined);
  assert.equal(readJson(dir, "audits/2026-12-09-audit-2.json").runId, ID_B, "theirs moved to the next free name");
});

test("CLI: a stopped merge where git merged coverage.json by itself (only theirs has one) still gets the ledger rebuilt", () => {
  const dir = twoMachines({ otherName: "2026-12-09-audit", mainLedger: null, otherLedger: ledgerOf("tests", ID_B) });
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.trimEnd().endsWith(MSG_COMMIT), r.stdout);
  assert.deepEqual(Object.keys(readJson(dir, "audits/coverage.json").entries["x.ts"]), ["tests"]);
  assert.equal(readJson(dir, "audits/2026-12-09-audit-2.json").runId, ID_B);
});

test("CLI: a merge commit rebuilds the newest record's state with asOf = HEAD, basis ending in its own id; staged, no new commit", () => {
  const dir = twoMachines({ otherLedger: ledgerOf("tests", ID_B) });
  assert.equal(run(dir).status, 0);
  git(dir, "commit", "-q", "-m", "merge");
  const head = git(dir, "rev-parse", "HEAD").trim();
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(git(dir, "rev-parse", "HEAD").trim(), head, "no new commit");
  const newest = readJson(dir, "audits/2026-12-09-audit-2.json");
  assert.equal(newest.runId, ID_B);
  assert.equal(newest.state.asOf, head);
  assert.match(newest.state.asOf, /^[0-9a-f]{40}$/);
  assert.deepEqual(newest.state.basis, [ID_A, ID_B]);
  assert.deepEqual(Object.keys(newest.state.dims).sort(), ["docs", "tests"].sort());
  assert.equal(readJson(dir, "audits/2026-12-09-audit.json").state, undefined, "only the newest record is rewritten");
  assert.equal(fs.readFileSync(path.join(dir, "audits/2026-12-09-audit-2.md"), "utf8"), renderReport(newest), "its report is re-rendered");
  assert.match(git(dir, "diff", "--cached", "--name-only"), /audits\/2026-12-09-audit-2\.json/);
  assert.equal(git(dir, "diff", "--name-only").trim(), "", "everything it wrote is staged");
});

test("CLI: outside a merge it exits 2 saying where to run it, and writes nothing", () => {
  const dir = twoMachines({ otherLedger: ledgerOf("tests", ID_B) });
  git(dir, "merge", "--abort");
  const r = run(dir);
  assert.equal(r.status, 2);
  assert.equal(r.stderr, `${MSG_NOT_A_MERGE}\n`);
  assert.equal(git(dir, "status", "--porcelain").trim(), "");
});

test("CLI: a scope mismatch exits 1 naming both scopes, nothing written", () => {
  const dir = twoMachines({ otherLedger: ledgerOf("tests", ID_B, "src") });
  const before = git(dir, "status", "--porcelain");
  const r = run(dir);
  assert.equal(r.status, 1);
  assert.equal(r.stderr, "audits/coverage.json: scope differs (. vs src) — resolve it by hand\n");
  assert.equal(git(dir, "status", "--porcelain"), before);
  assert.match(git(dir, "ls-files", "-u", "--", "audits/coverage.json"), /\S/, "the ledger is still conflicted");
});

test("CLI: a run id carried by two records exits 1, nothing written, theirs' report not moved", () => {
  const dir = twoMachines({ otherName: "2026-12-09-audit", ids: [ID_A, ID_A], otherLedger: ledgerOf("tests", ID_A) });
  const before = git(dir, "status", "--porcelain");
  const r = run(dir);
  assert.equal(r.status, 1);
  assert.equal(r.stderr, `duplicate run id ${ID_A} — resolve it by hand\n`);
  assert.equal(git(dir, "status", "--porcelain"), before);
  assert.equal(fs.existsSync(path.join(dir, "audits", "2026-12-09-audit-2.json")), false);
});

test("CLI: a duplicate run id on a merge commit exits 1 and leaves the tree alone", () => {
  const dir = twoMachines({ otherName: "2026-12-09-audit-3", ids: [ID_A, ID_A], otherLedger: ledgerOf("tests", ID_A) });
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "merge");
  const r = run(dir);
  assert.equal(r.status, 1);
  assert.equal(r.stderr, `duplicate run id ${ID_A} — resolve it by hand\n`);
  assert.equal(git(dir, "status", "--porcelain").trim(), "");
});

/** Both sides' entries and runs are in the merged ledger of `dir`. */
const keepsBothSides = (dir) => {
  const ledger = readJson(dir, "audits/coverage.json");
  assert.deepEqual(Object.keys(ledger.entries["x.ts"]).sort(), ["docs", "tests"]);
  assert.deepEqual(Object.keys(ledger.runs).sort(), [ID_A, ID_B].sort());
};

test("unrelated histories: a stopped merge keeps both sides' entries and runs", () => {
  const dir = twoMachines({ unrelated: true, otherLedger: ledgerOf("tests", ID_B) });
  assert.equal(spawnSync("git", ["merge-base", "main", "other"], { cwd: dir }).status, 1, "fixture");
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  keepsBothSides(dir);
});

test("unrelated histories: a merge commit keeps both sides' entries and runs", () => {
  const dir = twoMachines({ unrelated: true, otherLedger: ledgerOf("tests", ID_B) });
  git(dir, "checkout", "-q", "--ours", "audits/coverage.json");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "merge");
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  keepsBothSides(dir);
});

test("unrelated histories: a run id both sides carry with different content exits 1, nothing written", () => {
  const dir = twoMachines({ unrelated: true, ids: [ID_A, ID_A], otherLedger: ledgerOf("tests", ID_A) });
  const before = [git(dir, "status", "--porcelain"), git(dir, "ls-files", "-s"), fs.readFileSync(path.join(dir, "audits", "coverage.json"), "utf8")];
  const r = run(dir);
  assert.equal(r.status, 1);
  assert.equal(r.stderr, `duplicate run id ${ID_A} — resolve it by hand\n`);
  assert.deepEqual([git(dir, "status", "--porcelain"), git(dir, "ls-files", "-s"), fs.readFileSync(path.join(dir, "audits", "coverage.json"), "utf8")], before);
});

test("CLI, audited repo in a subfolder: a run id carried by two records on a stopped merge exits 1, nothing written", () => {
  const dir = twoMachines({ sub: "app", otherName: "2026-12-09-audit", ids: [ID_A, ID_A], otherLedger: ledgerOf("tests", ID_A) });
  const before = git(dir, "status", "--porcelain");
  const r = run(dir);
  assert.equal(r.status, 1, r.stdout);
  assert.equal(r.stderr, `duplicate run id ${ID_A} — resolve it by hand\n`);
  assert.equal(git(dir, "status", "--porcelain"), before);
});

test("CLI, audited repo in a subfolder: a duplicate run id on a merge commit exits 1 and leaves the tree alone", () => {
  const dir = twoMachines({ sub: "app", otherName: "2026-12-09-audit-3", ids: [ID_A, ID_A], otherLedger: ledgerOf("tests", ID_A) });
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "merge");
  const r = run(dir);
  assert.equal(r.status, 1, r.stdout);
  assert.equal(r.stderr, `duplicate run id ${ID_A} — resolve it by hand\n`);
  assert.equal(git(dir, "status", "--porcelain").trim(), "");
});

test("CLI, audited repo in a subfolder: a stopped merge with distinct run ids and a ledger on both sides merges coverage.json", () => {
  const dir = twoMachines({ sub: "app", otherName: "2026-12-09-audit", otherLedger: ledgerOf("tests", ID_B) });
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^merged audits\/coverage\.json$/m);
  assert.deepEqual(Object.keys(readJson(dir, "audits/coverage.json").entries["x.ts"]).sort(), ["docs", "tests"]);
  assert.equal(git(dir, "ls-files", "-u").trim(), "");
});

/**
 * `main` and `other` branch from a base holding `baseFiles`; each then writes its `files` (relative to audits/); `other` is merged into `main`, uncommitted.
 * `after` holds a function per commit (`base`, `main`, `other`), called with the repo once that commit's files are written.
 */
function addedRecords(baseFiles, mainFiles, otherFiles, after = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audit-merge-")));
  git(dir, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "x.ts"), "x\n");
  writeAudits(dir, baseFiles);
  after.base?.(dir);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  git(dir, "branch", "other");
  for (const [who, files] of [["main", mainFiles], ["other", otherFiles]]) {
    git(dir, "checkout", "-q", who);
    writeAudits(dir, files);
    after[who]?.(dir);
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", who);
  }
  git(dir, "checkout", "-q", "main");
  spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "merge", "--no-commit", "--no-ff", "other"], { cwd: dir, encoding: "utf8" });
  return dir;
}

test("CLI: the same run under two names (identical outside state and reportPath) is no duplicate: ours stays, theirs' copy is dropped", () => {
  const a = "audits/2026-12-09-audit.json";
  const b = "audits/2026-12-09-audit-2.json";
  const dir = addedRecords(
    {},
    { "2026-12-09-audit.json": json(mkRun(ID_B, "tests", a, null)), "2026-12-09-audit.md": "# ours\n" },
    { "2026-12-09-audit-2.json": json(mkRun(ID_B, "tests", b, null)), "2026-12-09-audit-2.md": "# theirs\n" },
  );
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /dropped theirs' copy of a run already held: audits\/2026-12-09-audit-2\.json/);
  assert.equal(fs.existsSync(path.join(dir, "audits", "2026-12-09-audit-2.json")), false);
  assert.equal(fs.existsSync(path.join(dir, "audits", "2026-12-09-audit-2.md")), false);
  assert.equal(readJson(dir, a).runId, ID_B);
  assert.equal(git(dir, "ls-files", "--", "audits/2026-12-09-audit-2.json").trim(), "", "removed from the index too");
});

test("CLI: a side adds a record whose run id an existing record already carries, with other content: exit 1, nothing written", () => {
  const a = "audits/2026-12-09-audit.json";
  const dir = addedRecords(
    { "2026-12-09-audit.json": json(mkRun(ID_A, "docs", a, null)) },
    { "2026-12-09-notes.txt": "n\n" },
    { "2026-12-09-audit-3.json": json(mkRun(ID_A, "tests", "audits/2026-12-09-audit-3.json", null)) },
  );
  const before = git(dir, "status", "--porcelain");
  const r = run(dir);
  assert.equal(r.status, 1);
  assert.equal(r.stderr, `duplicate run id ${ID_A} — resolve it by hand\n`);
  assert.equal(git(dir, "status", "--porcelain"), before);
});

test("CLI: a record both sides already hold (not added by this merge) is not a duplicate of its own name", () => {
  const a = "audits/2026-12-09-audit.json";
  const dir = addedRecords({ "2026-12-09-audit.json": json(mkRun(ID_A, "docs", a, null)) }, { "a.txt": "a\n" }, { "b.txt": "b\n" });
  const before = fs.readFileSync(path.join(dir, a), "utf8");
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(dir, a), "utf8"), before, "the shared record is unchanged");
  assert.equal(readJson(dir, a).runId, ID_A);
  assert.equal(fs.existsSync(path.join(dir, "audits", "2026-12-09-audit-2.json")), false);
  assert.equal(fs.existsSync(path.join(dir, "audits", "2026-12-09-audit-2.md")), false);
  assert.doesNotMatch(r.stdout, /renamed theirs|dropped theirs/);
});

test("CLI: an add/add on one name where theirs is the same run (identical outside state and reportPath) restores ours for the whole group, no -audit-2", () => {
  const a = "audits/2026-12-09-audit.json";
  const dir = addedRecords(
    {},
    { "2026-12-09-audit.json": json(mkRun(ID_B, "tests", a, null)), "2026-12-09-audit.md": "# ours\n" },
    { "2026-12-09-audit.json": json({ ...mkRun(ID_B, "tests", a, null), reportPath: "audits/elsewhere.md" }), "2026-12-09-audit.md": "# theirs\n" },
  );
  assert.match(git(dir, "ls-files", "-u", "--", a), /\S/, "fixture: the record conflicts");
  assert.match(git(dir, "ls-files", "-u", "--", "audits/2026-12-09-audit.md"), /\S/, "fixture: the report conflicts");
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /dropped theirs' copy of a run already held: audits\/2026-12-09-audit\.json, audits\/2026-12-09-audit\.md|dropped theirs' copy of a run already held: audits\/2026-12-09-audit\.md, audits\/2026-12-09-audit\.json/);
  assert.doesNotMatch(r.stdout, /renamed theirs/);
  assert.equal(readJson(dir, a).reportPath, "audits/2026-12-09-audit.md", "ours restored");
  assert.equal(fs.readFileSync(path.join(dir, "audits", "2026-12-09-audit.md"), "utf8"), "# ours\n");
  assert.equal(fs.existsSync(path.join(dir, "audits", "2026-12-09-audit-2.json")), false);
  assert.equal(fs.existsSync(path.join(dir, "audits", "2026-12-09-audit-2.md")), false);
  assert.equal(git(dir, "ls-files", "-u").trim(), "", "nothing left conflicted");
});

/** A merge of `other` (adding one record `name`, built by `mutate` from a valid one) into `main`, committed; the CLI is then pointed at the merge commit. */
function mergeCommitWith(name, mutate, after = () => {}) {
  const rel = `audits/${name}.json`;
  const dir = addedRecords({}, { "a.txt": "a\n" }, { [`${name}.json`]: json(mutate(mkRun(ID_B, "tests", rel, null))), [`${name}.md`]: "# theirs\n" });
  after(dir);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "merge");
  return dir;
}

test("CLI: on a merge commit, a rebuilt record that fails validation exits 1 with its file and the errors, and writes nothing", () => {
  // A dimension's `buckets` pass validateRun unchecked (the record is read) but the rebuilt state's `inScope` must be a number or null.
  const badBuckets = (rec) => ({ ...rec, dimensions: { ...rec.dimensions, tests: { ...rec.dimensions.tests, buckets: { inScope: "3" } } } });
  const dir = mergeCommitWith("2026-12-09-audit-2", badBuckets);
  const r = run(dir);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^audits\/2026-12-09-audit-2\.json: .*state\.dims\.tests\.inScope must be a number or null\n$/);
  assert.equal(r.stdout, "");
  assert.equal(git(dir, "status", "--porcelain").trim(), "");
});

test("CLI: on a merge commit, a failure that is not a Refusal (the report is a committed symlink) exits 2 and writes nothing", () => {
  const dir = mergeCommitWith("2026-12-09-audit-2", (rec) => rec, (d) => {
    const md = path.join(d, "audits", "2026-12-09-audit-2.md");
    fs.rmSync(md);
    fs.symlinkSync(path.join(d, "..", "outside-target.md"), md);
  });
  const r = run(dir);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /audits\/2026-12-09-audit-2\.md is a symlink — refusing to write through it\n$/);
  assert.equal(r.stdout, "");
  assert.equal(readJson(dir, "audits/2026-12-09-audit-2.json").state, undefined, "no record rewritten");
  assert.equal(git(dir, "status", "--porcelain").trim(), "");
});

// ---- a record both sides changed (stages 1, 2 and 3) is one record, never a name clash (#294) ----

const SHARED = "2026-12-09-audit";
const SHARED_JSON = `audits/${SHARED}.json`;
const SHARED_MD = `audits/${SHARED}.md`;
/** The smallest state `validateState` accepts, so the record still counts as one when the next run looks for the newest. */
const asOf = (hex) => ({ state: { basis: [ID_A], asOf: hex.repeat(40), overall: { grade: "B", score: 80, heldBy: null }, dims: {} } });
/** The files of one report pair in audits/: the ID_A record with `over` on top, and `# <who>` as its report. */
const sharedPair = (who, over = {}, name = SHARED) => ({
  [`${name}.json`]: json({ ...mkRun(ID_A, "docs", `audits/${name}.json`, null), ...over }),
  [`${name}.md`]: `# ${who}\n`,
});
/** The stages of an unmerged path, as "1 2 3"; "" when it is merged. */
const stagesOf = (dir, rel) => git(dir, "ls-files", "-u", "--", rel).split("\n").filter(Boolean).map((l) => l.split("\t")[0].split(" ")[2]).join(" ");
/** Everything a run of the CLI could change: the index with its unmerged stages, git's status, and the bytes of every file in audits/. */
const snapshot = (dir) => ({
  status: git(dir, "status", "--porcelain"),
  index: git(dir, "ls-files", "-s"),
  files: Object.fromEntries(fs.readdirSync(path.join(dir, "audits")).sort().map((f) => {
    const abs = path.join(dir, "audits", f);
    return [f, fs.lstatSync(abs).isSymbolicLink() ? `-> ${fs.readlinkSync(abs)}` : fs.readFileSync(abs, "utf8")];
  })),
});
const byHand = (rel) => `${rel}: both sides changed this record — resolve it by hand\n`;
/** The CLI exits 1 with `stderr` and leaves the index and the files exactly as they were. */
function assertRefused(dir, stderr) {
  const before = snapshot(dir);
  const r = run(dir);
  assert.equal(r.status, 1, r.stdout);
  assert.equal(r.stderr, stderr);
  assert.equal(r.stdout, "");
  assert.deepEqual(snapshot(dir), before, "nothing written");
}

test("CLI: a shared record whose state both sides rebuilt stays one record: ours is kept for both files, and the next run rebuilds its state", () => {
  const dir = addedRecords(sharedPair("base", asOf("a")), sharedPair("ours", asOf("b")), sharedPair("theirs", asOf("c")));
  assert.equal(stagesOf(dir, SHARED_JSON), "1 2 3", "fixture: both sides modified the record");
  assert.equal(stagesOf(dir, SHARED_MD), "1 2 3", "fixture: and its report");
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `kept ours: ${SHARED_JSON}, ${SHARED_MD} (one record, both sides rebuilt its state)\n${MSG_COMMIT}\n`);
  assert.deepEqual(fs.readdirSync(path.join(dir, "audits")).sort(), [`${SHARED}.json`, `${SHARED}.md`]);
  assert.equal(readJson(dir, SHARED_JSON).state.asOf, "b".repeat(40));
  assert.equal(fs.readFileSync(path.join(dir, SHARED_MD), "utf8"), "# ours\n");
  assert.equal(git(dir, "ls-files", "-u").trim(), "");

  git(dir, "commit", "-q", "-m", "merge");
  const head = git(dir, "rev-parse", "HEAD").trim();
  const again = run(dir);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(readJson(dir, SHARED_JSON).state.asOf, head);
  assert.equal(fs.readFileSync(path.join(dir, SHARED_MD), "utf8"), renderReport(readJson(dir, SHARED_JSON)));
  assert.deepEqual(fs.readdirSync(path.join(dir, "audits")).sort(), [`${SHARED}.json`, `${SHARED}.md`]);
});

test("CLI: a shared record whose .json alone conflicts keeps ours for it and leaves the merged report as git merged it", () => {
  const dir = addedRecords(sharedPair("same", asOf("a")), sharedPair("same", asOf("b")), sharedPair("same", asOf("c")));
  assert.equal(stagesOf(dir, SHARED_MD), "", "fixture: the report is not conflicted");
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `kept ours: ${SHARED_JSON} (one record, both sides rebuilt its state)\n${MSG_COMMIT}\n`);
  assert.equal(readJson(dir, SHARED_JSON).state.asOf, "b".repeat(40));
  assert.equal(fs.readFileSync(path.join(dir, SHARED_MD), "utf8"), "# same\n");
});

test("CLI: a shared record both sides changed outside state exits 1, nothing written — the conflicted ledger included", () => {
  const dir = addedRecords(
    sharedPair("base"),
    { ...sharedPair("ours", { notCovered: ["ours"] }), "coverage.json": ledgerOf("docs", ID_A) },
    { ...sharedPair("theirs", { notCovered: ["theirs"] }), "coverage.json": ledgerOf("tests", ID_B) },
  );
  assert.equal(stagesOf(dir, "audits/coverage.json"), "2 3", "fixture: a ledger the tool would merge");
  assertRefused(dir, byHand(SHARED_JSON));
});

test("CLI: a shared record with a side that is not JSON exits 1, nothing written", () => {
  assertRefused(addedRecords(sharedPair("base"), sharedPair("ours", asOf("b")), { ...sharedPair("theirs"), [`${SHARED}.json`]: "{not json\n" }), byHand(SHARED_JSON));
});

test("CLI: a shared record whose .md alone conflicts exits 1 naming the report, no stray -audit-2.md", () => {
  const dir = addedRecords(sharedPair("base"), sharedPair("ours"), sharedPair("theirs"));
  assert.equal(stagesOf(dir, SHARED_JSON), "", "fixture: the record is not conflicted");
  assertRefused(dir, byHand(SHARED_MD));
});

test("CLI: a report both sides changed beside a record both sides added is not a name clash either: exit 1 naming the report", () => {
  const dir = addedRecords({ [`${SHARED}.md`]: "# base\n" }, sharedPair("ours"), sharedPair("theirs", { runId: ID_B }));
  assert.equal(stagesOf(dir, SHARED_JSON), "2 3");
  assert.equal(stagesOf(dir, SHARED_MD), "1 2 3");
  assertRefused(dir, byHand(SHARED_MD));
});

test("CLI: a shared record whose report is a committed symlink on both sides exits 1 before the record or the ledger is written", () => {
  const link = (who) => (dir) => {
    fs.rmSync(path.join(dir, SHARED_MD));
    fs.symlinkSync(path.join(dir, `${who}.outside`), path.join(dir, SHARED_MD));
  };
  const dir = addedRecords(
    sharedPair("base", asOf("a")),
    { ...sharedPair("ours", asOf("b")), "coverage.json": ledgerOf("docs", ID_A) },
    { ...sharedPair("theirs", asOf("c")), "coverage.json": ledgerOf("tests", ID_B) },
    { base: link("base"), main: link("ours"), other: link("theirs") },
  );
  assert.equal(stagesOf(dir, SHARED_JSON), "1 2 3");
  assert.equal(stagesOf(dir, SHARED_MD), "1 2 3");
  assertRefused(dir, `${SHARED_MD} is a symlink — refusing to write through it — resolve it by hand\n`);
});

/** Guard: whatever stages a report path is left with, the CLI never leaves one run in two records. */
for (const { stages, what, sides, status } of [
  { stages: "2 3", what: "two runs under one name", sides: [{}, sharedPair("ours"), sharedPair("theirs", { runId: ID_B })], status: 0 },
  { stages: "2 3", what: "one run added on both sides", sides: [{}, sharedPair("ours", asOf("b")), sharedPair("theirs", asOf("c"))], status: 0 },
  { stages: "1 2 3", what: "the same run", sides: [sharedPair("base", asOf("a")), sharedPair("ours", asOf("b")), sharedPair("theirs", asOf("c"))], status: 0 },
  { stages: "1 2 3", what: "other content", sides: [sharedPair("base"), sharedPair("ours", { notCovered: ["o"] }), sharedPair("theirs", { notCovered: ["t"] })], status: 1 },
  { stages: "1 2", what: "theirs deleted it", sides: [sharedPair("base", asOf("a")), sharedPair("ours", asOf("b")), { [`${SHARED}.json`]: null, [`${SHARED}.md`]: null }], status: 0 },
  { stages: "1 3", what: "ours deleted it", sides: [sharedPair("base", asOf("a")), { [`${SHARED}.json`]: null, [`${SHARED}.md`]: null }, sharedPair("theirs", asOf("c"))], status: 0 },
]) {
  test(`CLI, guard: a report with stages ${stages} (${what}) never ends as two records of one run`, () => {
    const dir = addedRecords(...sides);
    assert.equal(stagesOf(dir, SHARED_JSON), stages, "fixture");
    const r = run(dir);
    assert.equal(r.status, status, r.stderr);
    const ids = fs.readdirSync(path.join(dir, "audits")).filter((f) => f.endsWith(".json")).flatMap((f) => {
      try {
        return [readJson(dir, `audits/${f}`).runId];
      } catch {
        return []; // conflict markers: a path left for the user
      }
    });
    assert.deepEqual(ids, [...new Set(ids)]);
    if (stages === "1 2" || stages === "1 3") {
      assert.equal(stagesOf(dir, SHARED_JSON), stages, "left for the user");
      assert.equal(r.stdout, "", "no commit line");
    }
  });
}

// ---- a second run judges theirs' copy by the run the path holds now, not by its name (#293) ----

const DROPPED = /dropped theirs' copy/;
const NAME_1 = "2026-12-09-audit";
const NAME_2 = "2026-12-09-audit-2";
const NAME_3 = "2026-12-09-audit-3";
const RUN_S = { id: ID_A, dim: "docs" };
const RUN_T = { id: ID_B, dim: "tests" }; // the newest run
const pair = (name, { id, dim }) => ({ [`${name}.json`]: json(mkRun(id, dim, `audits/${name}.json`, null)), [`${name}.md`]: `# ${id}\n` });

/** Ours holds run S as `audit`; theirs holds run T under that same name and S as `audit-2`. The merge is stopped on the `audit` pair. */
const sharedUnderTwoNames = () => addedRecords({}, pair(NAME_1, RUN_S), { ...pair(NAME_1, RUN_T), ...pair(NAME_2, RUN_S) });

/** S as `audit` and T as `audit-2`, each with its own report, on the tree and in the index. */
function assertBothRunsHeld(dir) {
  const tracked = git(dir, "ls-files", "--", "audits").trim().split("\n");
  assert.deepEqual(tracked, [NAME_2, NAME_1].flatMap((n) => [`audits/${n}.json`, `audits/${n}.md`]).sort());
  assert.equal(readJson(dir, `audits/${NAME_1}.json`).runId, ID_A);
  assert.equal(readJson(dir, `audits/${NAME_2}.json`).runId, ID_B);
  assert.equal(fs.readFileSync(path.join(dir, "audits", `${NAME_1}.md`), "utf8"), `# ${ID_A}\n`);
  assert.ok(fs.existsSync(path.join(dir, "audits", `${NAME_2}.md`)));
}

test("CLI: the run on the merge commit keeps theirs' report that the first run moved onto the name of theirs' dropped copy", () => {
  const dir = sharedUnderTwoNames();
  const first = run(dir);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, DROPPED, "fixture: the first run drops theirs' copy of S");
  assert.match(first.stdout, /audits\/2026-12-09-audit\.json → audits\/2026-12-09-audit-2\.json/, "fixture: and moves T onto its name");
  git(dir, "commit", "-q", "-m", "merge");
  const second = run(dir);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stderr, "");
  assertBothRunsHeld(dir);
  assert.doesNotMatch(second.stdout, DROPPED);
  assert.match(second.stdout, /^rebuilt state of audits\/2026-12-09-audit-2\.json$/m);
  assert.deepEqual(readJson(dir, `audits/${NAME_2}.json`).state.basis, [ID_A, ID_B], "the rebuilt state is T's");
});

test("CLI: a second run on the still-stopped merge keeps theirs' report that the first run moved onto the name of theirs' dropped copy", () => {
  const dir = sharedUnderTwoNames();
  assert.equal(run(dir).status, 0);
  const second = run(dir);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stderr, "");
  assertBothRunsHeld(dir);
  assert.equal(fs.readFileSync(path.join(dir, "audits", `${NAME_2}.md`), "utf8"), `# ${ID_B}\n`);
  assert.doesNotMatch(second.stdout, DROPPED);
});

test("CLI: a merge committed without the first run drops theirs' copy that is still there, and only that one", () => {
  // Theirs holds S under two names. The merge is resolved by hand: ours stays, T goes onto one copy's name, the other copy is left.
  const dir = addedRecords({}, pair(NAME_1, RUN_S), { ...pair(NAME_1, RUN_T), ...pair(NAME_2, RUN_S), ...pair(NAME_3, RUN_S) });
  writeAudits(dir, { ...pair(NAME_1, RUN_S), ...pair(NAME_2, RUN_T) });
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "merge");
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.split("\n").filter((line) => DROPPED.test(line)), [`dropped theirs' copy of a run already held: audits/${NAME_3}.json`]);
  assertBothRunsHeld(dir);
});

/** Resolves theirs' version of the `name` pair by hand and stages it. */
function takeTheirs(dir, name) {
  const files = [`audits/${name}.json`, `audits/${name}.md`];
  git(dir, "checkout", "--theirs", "--", ...files);
  git(dir, "add", "--", ...files);
}

for (const committed of [false, true]) {
  test(`CLI: a clash resolved by hand to theirs leaves theirs' copy as the only one of the shared run, so it is kept (${committed ? "merge commit" : "stopped merge"})`, () => {
    const dir = sharedUnderTwoNames();
    takeTheirs(dir, NAME_1);
    if (committed) git(dir, "commit", "-q", "-m", "merge");
    const r = run(dir);
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, DROPPED);
    assert.equal(readJson(dir, `audits/${NAME_1}.json`).runId, ID_B);
    assert.equal(readJson(dir, `audits/${NAME_2}.json`).runId, ID_A);
    assert.equal(fs.readFileSync(path.join(dir, "audits", `${NAME_2}.md`), "utf8"), `# ${ID_A}\n`);
    if (committed) assert.deepEqual(readJson(dir, `audits/${NAME_1}.json`).state.basis, [ID_A, ID_B], "the rebuilt state still counts the shared run");
  });
}

test("CLI: theirs' clashing copy moves to a free name, not dropped, when ours' copy was resolved away by hand", () => {
  const other = { id: "20261209T095500-ccccccc", dim: "bugs" };
  const dir = addedRecords({}, { ...pair(NAME_1, RUN_T), ...pair(NAME_3, RUN_S) }, { ...pair(NAME_1, RUN_S), ...pair(NAME_3, other) });
  takeTheirs(dir, NAME_3);
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, DROPPED);
  assert.deepEqual([NAME_1, NAME_2, NAME_3].map((n) => readJson(dir, `audits/${n}.json`).runId), [ID_B, ID_A, other.id]);
});

test("CLI: of two copies of a shared run that ours no longer holds, one is kept", () => {
  const dir = addedRecords({}, pair(NAME_1, RUN_S), { ...pair(NAME_1, RUN_T), ...pair(NAME_2, RUN_S), ...pair(NAME_3, RUN_S) });
  takeTheirs(dir, NAME_1);
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readJson(dir, `audits/${NAME_2}.json`).runId, ID_A);
  assert.equal(git(dir, "ls-files", "--", `audits/${NAME_3}.json`, `audits/${NAME_3}.md`).trim(), "");
});

test("CLI: a shared record both sides rebuilt, with a second copy of its run added by theirs: ours stays, the copy is dropped", () => {
  const copy = `${SHARED}-2`;
  const dir = addedRecords(sharedPair("base", asOf("a")), sharedPair("ours", asOf("b")), { ...sharedPair("theirs", asOf("c")), ...sharedPair("copy", asOf("c"), copy) });
  assert.equal(stagesOf(dir, SHARED_JSON), "1 2 3", "fixture");
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readdirSync(path.join(dir, "audits")).sort(), [`${SHARED}.json`, `${SHARED}.md`]);
  assert.equal(readJson(dir, SHARED_JSON).state.asOf, "b".repeat(40));
});

// ---- prior links follow the run they named (#446) ----

const AT = (hhmm, day = "09") => `202612${day}T${hhmm}00Z-abcdef0`;
/** One report pair in audits/: `name` holding the run of `id`, its report rendered from the record, so its prior link is the real one. */
function report(name, id, over = {}) {
  const rec = { ...mkRun(id, "docs", `audits/${name}.json`, null), date: name.slice(0, 10), notCovered: [`run ${id}`], ...over };
  return { [`${name}.json`]: json(rec), [`${name}.md`]: renderReport(rec) };
}
/** Run on the stopped merge, commit the merge, run again on the merge commit; the second run's result. */
function runTwice(dir) {
  const first = run(dir);
  assert.equal(first.status, 0, first.stderr);
  git(dir, "commit", "-q", "-m", "merge");
  return run(dir);
}
/** The record `name` names `prior`, and its report links that file's name and no other report. */
function assertPrior(dir, name, prior) {
  const base = path.posix.basename(prior);
  assert.equal(readJson(dir, `audits/${name}.json`).priorReport, prior, `${name}.json`);
  const links = fs.readFileSync(path.join(dir, "audits", `${name}.md`), "utf8").match(/\[[^\]]*-audit[^\]]*\.md\]\([^)]*\)/g);
  assert.deepEqual(links, [`[${base}](${base})`], `${name}.md`);
}
const NEXT_DAY = "2026-12-10-audit";

test("CLI: a later record's prior link follows the report the merge moved", () => {
  const dir = addedRecords({}, report(NAME_1, AT("1500")), {
    ...report(NAME_1, AT("0800")), ...report(NEXT_DAY, AT("0900", "10"), { priorReport: `audits/${NAME_1}.md` }),
  });
  const r = runTwice(dir);
  assert.equal(r.status, 0, r.stderr);
  assertPrior(dir, NEXT_DAY, `audits/${NAME_2}.md`);
  assert.match(r.stdout, /^prior report of audits\/2026-12-10-audit\.json: 2026-12-09-audit\.md → 2026-12-09-audit-2\.md$/m);
  assert.equal(git(dir, "diff", "--name-only").trim(), "", "everything written is staged");
});

test("CLI: a prior link broken by a rename of an earlier merge is repaired on the next merge commit, and a second run there changes nothing", () => {
  const dir = addedRecords(
    {},
    { ...report(NAME_1, AT("0900")), ...report(NAME_2, AT("1500"), { priorReport: `audits/${NAME_1}.md` }) },
    { ...report(NAME_1, AT("0800")), ...report(NAME_2, AT("1000"), { priorReport: `audits/${NAME_1}.md` }) },
  );
  assert.equal(runTwice(dir).status, 0);
  git(dir, "commit", "-q", "-m", "rebuilt");
  git(dir, "checkout", "-q", "other");
  writeAudits(dir, {
    ...report(NEXT_DAY, AT("0900", "10"), { priorReport: `audits/${NAME_2}.md` }),
    // Not the newest: its report is not rendered again, so the link in it is edited in place.
    [`${NEXT_DAY}-2.json`]: json({ ...mkRun(AT("1100", "10"), "docs", `audits/${NEXT_DAY}-2.json`, null), date: "2026-12-10" }),
    [`${NEXT_DAY}-2.md`]: "# later\n",
  });
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "next day");
  git(dir, "checkout", "-q", "main");
  git(dir, "merge", "-q", "--no-edit", "other");
  assert.equal(readJson(dir, `audits/${NAME_2}.json`).runId, AT("1500"), "fixture: the name the link holds is ours' 15:00 run here");
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  assertPrior(dir, NEXT_DAY, "audits/2026-12-09-audit-4.md");
  const { files } = snapshot(dir);
  const again = run(dir);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(snapshot(dir).files, files);
  assert.doesNotMatch(again.stdout, /prior report of/);
});

test("CLI: a moved prior keeps its folder part, an absolute path of the machine that wrote it included", () => {
  const dir = addedRecords({}, report(NAME_1, AT("1500")), {
    ...report(NAME_1, AT("0800")),
    ...report(NEXT_DAY, AT("0900", "10"), { priorReport: `/x/repo/audits/${NAME_1}.md`, reportPath: `/x/repo/audits/${NEXT_DAY}.md` }),
  });
  assert.equal(runTwice(dir).status, 0);
  assertPrior(dir, NEXT_DAY, `/x/repo/audits/${NAME_2}.md`);
});

test("CLI: a prior in another package's audits/, or one whose report has no record, stays as it is", () => {
  const other = `apps/web/audits/${NAME_1}.md`;
  const dir = addedRecords({}, { ...report(NAME_1, AT("1500")), "2026-12-08-audit.md": "# ours\n" }, {
    ...report(NAME_1, AT("0800")), "2026-12-08-audit.md": "# theirs, no record\n",
    ...report(NEXT_DAY, AT("0900", "10"), { priorReport: other }), ...report(`${NEXT_DAY}-2`, AT("1000", "10"), { priorReport: "audits/2026-12-08-audit.md" }),
  });
  const r = runTwice(dir);
  assert.equal(r.status, 0, r.stderr);
  assertPrior(dir, NEXT_DAY, other);
  assertPrior(dir, `${NEXT_DAY}-2`, "audits/2026-12-08-audit.md");
  assert.doesNotMatch(r.stdout, /prior report of/);
});

test("CLI: clashing reports of one day move in run-id order, whatever their numbers", () => {
  const dir = addedRecords(
    {},
    { ...report(NAME_1, AT("0900")), ...report(NAME_2, AT("1000")) },
    { ...report(NAME_1, AT("1600")), ...report(NAME_2, AT("0800")) },
  );
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readJson(dir, "audits/2026-12-09-audit-3.json").runId, AT("0800"));
  assert.equal(readJson(dir, "audits/2026-12-09-audit-4.json").runId, AT("1600"));
});

test("CLI: one run under two names whose copies differ only in priorReport is one run: theirs' copy is dropped, and a link to it follows", () => {
  const dir = addedRecords({}, report(NAME_1, AT("1000"), { priorReport: "audits/2026-12-08-audit.md" }), {
    ...report(NAME_2, AT("1000"), { priorReport: "audits/2026-12-08-audit-2.md" }),
    ...report(NEXT_DAY, AT("0900", "10"), { priorReport: `audits/${NAME_2}.md` }),
  });
  const r = runTwice(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(path.join(dir, "audits", `${NAME_2}.json`)), false);
  assertPrior(dir, NEXT_DAY, `audits/${NAME_1}.md`);
});

test("CLI: a record whose prior link must change and whose report is a committed symlink exits 2 and writes nothing", () => {
  const dir = addedRecords(
    {},
    report(NAME_1, AT("1200")),
    { ...report(NAME_1, AT("0800")), ...report(NAME_2, AT("1000"), { priorReport: `audits/${NAME_1}.md` }) },
    {
      other: (d) => {
        const md = path.join(d, "audits", `${NAME_2}.md`);
        fs.rmSync(md);
        fs.symlinkSync(path.join(d, "..", "outside-target.md"), md);
      },
    },
  );
  assert.equal(run(dir).status, 0);
  git(dir, "commit", "-q", "-m", "merge");
  const before = snapshot(dir);
  const r = run(dir);
  assert.equal(r.status, 2, r.stdout);
  assert.match(r.stderr, /audits\/2026-12-09-audit-2\.md is a symlink — refusing to write through it\n$/);
  assert.equal(r.stdout, "");
  assert.deepEqual(snapshot(dir), before);
});

const NAME_4 = "2026-12-09-audit-4";
const commitAll = (dir, message) => {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", message);
};
/** Two machines' reports of one day, merged on `main` with the CLI run on the stopped merge only: theirs' 10:00 run is now -audit-4 and its link is stale. */
function unrepairedMerge() {
  const dir = addedRecords(
    {},
    { ...report(NAME_1, AT("0900")), ...report(NAME_2, AT("1500"), { priorReport: `audits/${NAME_1}.md` }) },
    { ...report(NAME_1, AT("0800")), ...report(NAME_2, AT("1000"), { priorReport: `audits/${NAME_1}.md` }) },
  );
  assert.equal(run(dir).status, 0);
  git(dir, "commit", "-q", "-m", "merge");
  assertPrior(dir, NAME_4, `audits/${NAME_1}.md`);
  return dir;
}
/** Merges `from` into `into`, which git does without a conflict, and leaves `into` checked out on the merge commit. */
function cleanMerge(dir, into, from) {
  git(dir, "checkout", "-q", into);
  git(dir, "merge", "-q", "--no-ff", "--no-edit", from);
}
/** Runs the CLI again on the same merge commit: no file changes and no prior link is reported. */
function assertSettled(dir) {
  const { files } = snapshot(dir);
  const again = run(dir);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(snapshot(dir).files, files);
  assert.doesNotMatch(again.stdout, /prior report of/);
}

for (const [where, into, from] of [["HEAD^2, the stale one on HEAD^1", "machine-b", "main"], ["HEAD^1, the stale one on HEAD^2", "main", "machine-b"]]) {
  test(`CLI: a prior link already repaired on ${where}, is kept as git merged it`, () => {
    const dir = unrepairedMerge();
    git(dir, "branch", "machine-b");
    assert.equal(run(dir).status, 0);
    commitAll(dir, "repaired");
    assertPrior(dir, NAME_4, `audits/${NAME_3}.md`);
    git(dir, "checkout", "-q", "machine-b");
    writeAudits(dir, report(NEXT_DAY, AT("0900", "10"), { priorReport: `audits/${NAME_2}.md` }));
    commitAll(dir, "next day");
    cleanMerge(dir, into, from);
    assertPrior(dir, NAME_4, `audits/${NAME_3}.md`);
    const r = run(dir);
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /prior report of/);
    assertPrior(dir, NAME_4, `audits/${NAME_3}.md`);
    assertPrior(dir, NEXT_DAY, `audits/${NAME_2}.md`);
    assertSettled(dir);
  });
}

for (const [where, into, from] of [["HEAD^1", "other", "main"], ["HEAD^2", "main", "other"]]) {
  test(`CLI: one name for two runs: the side that lacks the other's run says which was meant, here ${where}`, () => {
    const dir = unrepairedMerge();
    git(dir, "checkout", "-q", "other"); // never saw the 09:00 run: its -audit is the 08:00 one
    writeAudits(dir, report(NEXT_DAY, AT("0900", "10"), { priorReport: `audits/${NAME_2}.md` }));
    commitAll(dir, "next day");
    cleanMerge(dir, into, from);
    const r = run(dir);
    assert.equal(r.status, 0, r.stderr);
    assertPrior(dir, NAME_4, `audits/${NAME_3}.md`);
    assertPrior(dir, NEXT_DAY, `audits/${NAME_4}.md`);
    assertSettled(dir);
  });
}

test("CLI: one name for two runs, each unknown to the other side: nothing decides, so the link stays as it is", () => {
  const dir = addedRecords(report(NEXT_DAY, AT("0900", "10"), { priorReport: `audits/${NAME_1}.md` }), report(NAME_1, AT("1000")), report(NAME_1, AT("0800")));
  const r = runTwice(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /prior report of/);
  assertPrior(dir, NEXT_DAY, `audits/${NAME_1}.md`);
});

test("CLI: a second run goes by the name the merge commit holds, not the one the first run wrote", () => {
  const link = (name) => report(NEXT_DAY, AT("0900", "10"), { priorReport: `audits/${name}.md` });
  const dir = addedRecords(link(NAME_4), { ...report(NAME_1, AT("0800")), ...link(NAME_1) }, { ...report(NAME_2, AT("1000")), ...link(NAME_2) });
  assert.equal(run(dir).status, 0); // keeps ours: the link names -audit, the 08:00 run
  writeAudits(dir, { ...report(NAME_1, AT("1000")), ...report(NAME_2, AT("0800")) }); // the two reports swapped by hand
  commitAll(dir, "merge");
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  assertPrior(dir, NEXT_DAY, `audits/${NAME_2}.md`); // a name theirs' copy holds too, for its 10:00 run
  assertSettled(dir);
});

const linkedTo = (name) => report(NEXT_DAY, AT("0900", "10"), { priorReport: `audits/${name}.md` });
const removeReport = (dir, name) => ["json", "md"].forEach((ext) => fs.rmSync(path.join(dir, "audits", `${name}.${ext}`)));
/** Commits the prepared merge and runs the CLI on the merge commit: the later record then names `prior`, and a second run changes nothing. */
function assertLinkAfterRun(dir, prior) {
  commitAll(dir, "merge");
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  assertPrior(dir, NEXT_DAY, `audits/${prior}.md`);
  assertSettled(dir);
}

for (const [where, renamer] of [["HEAD^2", "other"], ["HEAD^1", "main"]]) {
  test(`CLI: a report renamed on ${where} without its link: the side that still has it under the old name says which run was meant`, () => {
    const files = { main: {}, other: {}, [renamer]: report(NAME_2, AT("0800")) };
    const dir = addedRecords({ ...report(NAME_1, AT("0800")), ...linkedTo(NAME_1) }, files.main, files.other, {
      main: (d) => fs.writeFileSync(path.join(d, "main.ts"), "m\n"),
      other: (d) => fs.writeFileSync(path.join(d, "other.ts"), "o\n"),
      [renamer]: (d) => removeReport(d, NAME_1),
    });
    assert.equal(fs.existsSync(path.join(dir, "audits", `${NAME_1}.md`)), false, "fixture: the old name is gone from the merged tree");
    assertLinkAfterRun(dir, NAME_2);
  });
}

test("CLI: a run read on one side and missing from the other, whose link has the same name, is not taken for the prior", () => {
  const dir = addedRecords({ ...report(NAME_1, AT("0800")), ...linkedTo(NAME_1) }, {}, {}, {
    main: (d) => fs.writeFileSync(path.join(d, "main.ts"), "m\n"),
    other: (d) => removeReport(d, NAME_1),
  });
  writeAudits(dir, report(NAME_2, AT("0800"))); // put back by hand under another name
  assertLinkAfterRun(dir, NAME_1);
});

test("CLI: the name the merge commit holds has no record on its side: it stays, whatever the other side's other name reads as", () => {
  const theirs = { "2026-12-08-audit.md": "# no record\n", ...linkedTo("2026-12-08-audit") };
  const dir = addedRecords({ ...report(NAME_1, AT("0800")), ...linkedTo(NAME_1) }, {}, theirs, {
    main: (d) => fs.writeFileSync(path.join(d, "main.ts"), "m\n"),
  });
  assertLinkAfterRun(dir, "2026-12-08-audit");
});

test("CLI: the name the merge commit holds is read on its side, whatever the other side's other name lacks", () => {
  const dir = addedRecords(linkedTo(NAME_4), { ...report(NAME_1, AT("0800")), ...linkedTo(NAME_1) }, {}, {
    other: (d) => fs.writeFileSync(path.join(d, "other.ts"), "o\n"),
  });
  removeReport(dir, NAME_1);
  writeAudits(dir, report(NAME_2, AT("0800"))); // renamed by hand in the merge
  assertLinkAfterRun(dir, NAME_2);
});
