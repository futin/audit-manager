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

/** A repo whose branches `ours` and `theirs` both added audits/coverage.json and audits/2026-11-30-audit.{md,json}; `ours` is checked out mid-merge. */
function conflictedRepo({ theirsSchema = 1 } = {}) {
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
    "coverage.json": serializeLedger({ ...L({ "x.ts": { security: e({ v: xv, run: "RT" }) } }, { RT: row("2026-11-30") }), schema: theirsSchema }),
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
  assert.match(r.stdout, /audits\/2026-11-30-audit\.md → audits\/2026-11-30-2-audit\.md/);
  assert.match(r.stdout, /audits\/2026-11-30-audit\.json → audits\/2026-11-30-2-audit\.json/);
  const read = (name) => fs.readFileSync(path.join(dir, "audits", name), "utf8");
  assert.equal(read("2026-11-30-audit.md"), "# ours\n");
  assert.equal(read("2026-11-30-2-audit.md"), "# theirs\n");
  assert.equal(JSON.parse(read("2026-11-30-audit.json")).who, "ours");
  assert.deepEqual(JSON.parse(read("2026-11-30-2-audit.json")), { reportPath: "audits/2026-11-30-2-audit.md", who: "theirs" });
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
