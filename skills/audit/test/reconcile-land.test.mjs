import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { contentVersions, serializeLedger } from "../ledger.mjs";
import { mergeLedgers } from "../merge-ledger.mjs";
import { Refusal, duplicateRunId, freeReportName, mergeSides, readLedgerAt } from "../reconcile-land.mjs";
import { makeTmpRepo } from "./helpers.mjs";

const git = (dir, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf8" });
const e = (over) => ({ v: "v1", tier: "deep", date: "2026-12-09", run: "R1", tpl: "t", kind: "read", ...over });
const L = (entries, runs, scope = ".") => ({ schema: 1, scope, lastFull: null, runs, entries });
const row = { date: "2026-12-09", commit: "c", dirty: false };
const put = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};
const record = (runId, extra = {}) => `${JSON.stringify({ runId, reportPath: "audits/x.md", ...extra }, null, 2)}\n`;
const commit = (dir, msg) => {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "--allow-empty", "-m", msg);
};

/** A repo on `main` with one commit; `files` are added to the commit on `main`. Returns the dir. */
function repoWith(files = {}) {
  const { dir } = makeTmpRepo({ git: true });
  git(dir, "branch", "-M", "main");
  for (const [rel, text] of Object.entries(files)) put(dir, rel, text);
  commit(dir, "base");
  return dir;
}
/** Branch `name` off `main`, write `files`, commit, return to main. */
function branchWith(dir, name, files) {
  git(dir, "checkout", "-q", "-b", name, "main");
  for (const [rel, text] of Object.entries(files)) put(dir, rel, text);
  commit(dir, name);
  git(dir, "checkout", "-q", "main");
}

test("readLedgerAt: the ledger at a ref; null when the ref has none; a Refusal when it is not JSON", () => {
  const ledger = L({ "x.ts": { bugs: e({}) } }, { R1: row });
  const dir = repoWith({ "audits/coverage.json": serializeLedger(ledger) });
  assert.deepEqual(readLedgerAt(dir, "main"), ledger);
  branchWith(dir, "bare", {});
  git(dir, "rm", "-q", "--cached", "audits/coverage.json");
  git(dir, "commit", "-q", "--allow-empty", "-m", "drop");
  assert.equal(readLedgerAt(dir, "HEAD"), null);
  put(dir, "audits/coverage.json", "{nope\n");
  commit(dir, "bad");
  assert.throws(() => readLedgerAt(dir, "HEAD"), (err) => err instanceof Refusal && err.message === "audits/coverage.json at HEAD is not valid JSON");
});

test("mergeSides: equals mergeLedgers of both sides with the default side first", () => {
  const dir = repoWith({ "x.ts": "x\n", "y.ts": "y\n" });
  const def = L({ "x.ts": { docs: e({ run: "RD", tpl: "from-default" }) } }, { RD: row });
  const landing = L({ "x.ts": { docs: e({ run: "RD", tpl: "from-landing" }), tests: e({ run: "RL" }) }, "y.ts": { tests: e({ run: "RL" }) } }, { RD: row, RL: row });
  const versions = contentVersions(dir, ["x.ts", "y.ts"], { git: true });
  assert.deepEqual(mergeSides(dir, def, landing), mergeLedgers(def, landing, versions));
  assert.equal(mergeSides(dir, def, landing).entries["x.ts"].docs.tpl, "from-default", "a full tie goes to the default side");
});

test("mergeSides: a side that is null returns the other as is; both null return null", () => {
  const dir = repoWith();
  const ledger = L({}, {});
  assert.equal(mergeSides(dir, null, ledger), ledger);
  assert.equal(mergeSides(dir, ledger, null), ledger);
  assert.equal(mergeSides(dir, null, null), null);
});

test("mergeSides: differing scope throws a Refusal \"scope differs (. vs src)\"", () => {
  const dir = repoWith();
  assert.throws(() => mergeSides(dir, L({}, {}, "."), L({}, {}, "src")), (err) => err instanceof Refusal && err.message === "scope differs (. vs src)");
});

/** `main` carries `defaultFiles`; the checked-out tree is the landing branch's files merged over them (a plain tree merge). */
function landing(defaultFiles, landingFiles) {
  const dir = repoWith();
  branchWith(dir, "landing", landingFiles);
  for (const [rel, text] of Object.entries(defaultFiles)) put(dir, rel, text);
  commit(dir, "default side");
  git(dir, "checkout", "-q", "landing");
  git(dir, "merge", "-q", "--no-edit", "main");
  return dir;
}
const REC = "audits/2026-12-09-audit.json";

test("freeReportName: the landing name held on the default branch by another run id → the next canonical number", () => {
  const dir = landing(
    { [REC]: record("RUN-D"), "audits/2026-12-09-audit.md": "# d\n" },
    { "audits/2026-12-09-audit-L.json": record("RUN-L") },
  );
  // the landing run's file is named -audit-L in the fixture only so the merge is clean; the clash is judged against the name it asks for
  assert.equal(freeReportName(dir, REC, "RUN-L", "main"), "audits/2026-12-09-audit-2.json");
});

test("freeReportName: no clash when the default side wrote another date; the landing file on the tree is not a clash", () => {
  const dir = landing({ "audits/2026-12-08-audit.json": record("RUN-D") }, { [REC]: record("RUN-L") });
  assert.equal(freeReportName(dir, REC, "RUN-L", "main"), REC);
});

test("freeReportName: the landing file already at the default tip with the landing run id (the repair) → unchanged", () => {
  const dir = repoWith({ [REC]: record("RUN-L") });
  assert.equal(freeReportName(dir, REC, "RUN-L", "main", "main"), REC);
  assert.equal(freeReportName(dir, REC, "RUN-L", "main"), REC);
});

test("freeReportName: a .md held on the default branch without a .json of the landing run id is taken", () => {
  const dir = landing({ "audits/2026-12-09-audit.md": "# d\n" }, { [REC]: record("RUN-L") });
  assert.equal(freeReportName(dir, REC, "RUN-L", "main"), "audits/2026-12-09-audit-2.json");
});

test("freeReportName: a legacy 2026-12-09-2-audit.json holds number 2, so the move lands on -audit-3", () => {
  const dir = landing(
    { [REC]: record("RUN-D"), "audits/2026-12-09-2-audit.json": record("RUN-X") },
    { "audits/2026-12-09-audit-L.json": record("RUN-L") },
  );
  assert.equal(freeReportName(dir, REC, "RUN-L", "main"), "audits/2026-12-09-audit-3.json");
});

test("freeReportName: a number held on the checked-out tree only is taken too", () => {
  const dir = landing(
    { [REC]: record("RUN-D") },
    { "audits/2026-12-09-audit-2.json": record("RUN-X"), "audits/2026-12-09-audit-2.md": "# x\n" },
  );
  assert.equal(freeReportName(dir, REC, "RUN-L", "main"), "audits/2026-12-09-audit-3.json");
});

test("freeReportName: same name, same run id, a record that differs outside state → Refusal \"duplicate run id\", nothing written", () => {
  const dir = repoWith({ [REC]: record("RUN-L", { dimension: "docs" }) });
  branchWith(dir, "landing", { [REC]: record("RUN-L", { dimension: "tests" }) });
  git(dir, "checkout", "-q", "landing");
  const before = git(dir, "status", "--porcelain=v1", "--ignored");
  assert.throws(() => freeReportName(dir, REC, "RUN-L", "main", "landing"), (err) => err instanceof Refusal && err.message === "duplicate run id RUN-L");
  assert.equal(git(dir, "status", "--porcelain=v1", "--ignored"), before);
});

test("freeReportName: same name, same run id, records identical outside state → not taken", () => {
  const dir = repoWith({ [REC]: record("RUN-L", { state: { basis: ["RUN-L"] } }) });
  branchWith(dir, "landing", { [REC]: record("RUN-L", { state: { basis: ["RUN-A", "RUN-L"] } }) });
  assert.equal(freeReportName(dir, REC, "RUN-L", "main", "landing"), REC);
});

test("duplicateRunId: the same runId in another file → that id; the same file or an unused id → null", () => {
  const dir = repoWith({ "audits/2026-12-09-audit.json": record("RUN-A"), "audits/2026-12-09-audit-2.json": record("RUN-B"), "audits/coverage.json": "{}\n" });
  assert.equal(duplicateRunId(dir, "RUN-A", "audits/2026-12-09-audit-2.json"), "RUN-A");
  assert.equal(duplicateRunId(dir, "RUN-A", "audits/2026-12-09-audit.json"), null);
  assert.equal(duplicateRunId(dir, "RUN-Z", "audits/2026-12-09-audit.json"), null);
});

test("an unknown ref throws instead of reading as an absent file (readLedgerAt, freeReportName default and landing ref)", () => {
  const dir = repoWith({ [REC]: record("RUN-D") });
  assert.throws(() => readLedgerAt(dir, "no-such-ref"), /unknown git ref no-such-ref/);
  assert.throws(() => freeReportName(dir, REC, "RUN-L", "no-such-ref"), /unknown git ref no-such-ref/);
  assert.throws(() => freeReportName(dir, REC, "RUN-L", "main", "no-such-ref"), /unknown git ref no-such-ref/);
});
