import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { serializeLedger } from "../ledger.mjs";
import { mergeLedgers } from "../merge-ledger.mjs";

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
  assert.equal(mergeLedgers(b, { ...a, lastFull: null }, new Map()).lastFull, "2026-11-20");
  assert.deepEqual(Object.keys(m.runs).sort(), ["RA", "RB"]);
  assert.deepEqual(Object.keys(m.entries).sort(), ["a.ts", "b.ts"]);
  assert.throws(() => mergeLedgers(a, { ...b, schema: 2 }, new Map()), /unknown schema version 2/);
});

function git(dir, ...args) {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}
function writeAudits(dir, files) {
  fs.mkdirSync(path.join(dir, "audits"), { recursive: true });
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, "audits", name), text);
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
