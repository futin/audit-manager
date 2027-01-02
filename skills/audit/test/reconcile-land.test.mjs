import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { contentVersions, serializeLedger } from "../ledger.mjs";
import { Refusal, mergeLedgers, mergeSides, readLedgerAt } from "../merge-rules.mjs";
import { freeReportName, rebuildState, reconcileLand } from "../reconcile-land.mjs";
import { renderReport } from "../render-report.mjs";
import { foldState, stateOf } from "../state.mjs";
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

test("readLedgerAt, audited repo in a subfolder of the git repo: the committed ledger; null when the ref has none", () => {
  const ledger = L({ "x.ts": { bugs: e({}) } }, { R1: row });
  const top = repoWith({ "app/x.ts": "x\n", "app/audits/coverage.json": serializeLedger(ledger) });
  const dir = path.join(top, "app");
  assert.deepEqual(readLedgerAt(dir, "main"), ledger);
  git(top, "rm", "-q", "app/audits/coverage.json");
  git(top, "commit", "-q", "-m", "drop");
  assert.equal(readLedgerAt(dir, "HEAD"), null);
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

test("freeReportName: an unparsable record at the landing name on the default branch counts as taken", () => {
  const dir = landing({ [REC]: "<<<< not json" }, { "audits/2026-12-09-audit-L.json": record("RUN-L") });
  assert.equal(freeReportName(dir, REC, "RUN-L", "main"), "audits/2026-12-09-audit-2.json");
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

test("freeReportName: same name, same run id, a record that differs outside state and reportPath → Refusal \"duplicate run id\", nothing written", () => {
  const dir = repoWith({ [REC]: record("RUN-L", { dimension: "docs" }) });
  branchWith(dir, "landing", { [REC]: record("RUN-L", { dimension: "tests" }) });
  git(dir, "checkout", "-q", "landing");
  const before = git(dir, "status", "--porcelain=v1", "--ignored");
  assert.throws(() => freeReportName(dir, REC, "RUN-L", "main", "landing"), (err) => err instanceof Refusal && err.message === "duplicate run id RUN-L");
  assert.equal(git(dir, "status", "--porcelain=v1", "--ignored"), before);
});

test("freeReportName: same name, same run id, records differing only in state → not taken", () => {
  const dir = repoWith({ [REC]: record("RUN-L", { state: { basis: ["RUN-L"] } }) });
  branchWith(dir, "landing", { [REC]: record("RUN-L", { state: { basis: ["RUN-A", "RUN-L"] } }) });
  assert.equal(freeReportName(dir, REC, "RUN-L", "main", "landing"), REC);
});

test("freeReportName: same name, same run id, only reportPath differs → the same run, not taken", () => {
  const dir = repoWith({ [REC]: record("RUN-L", { reportPath: "audits/2026-12-09-audit.md" }) });
  branchWith(dir, "landing", { [REC]: record("RUN-L", { reportPath: "audits/2026-12-09-audit-2.md" }) });
  assert.equal(freeReportName(dir, REC, "RUN-L", "main", "landing"), REC);
});

test("freeReportName: same name, the default side carries the run id, the landing side is not JSON → Refusal \"duplicate run id\"", () => {
  const dir = repoWith({ [REC]: record("RUN-L") });
  branchWith(dir, "landing", { [REC]: "<<<< not json" });
  assert.throws(() => freeReportName(dir, REC, "RUN-L", "main", "landing"), (err) => err instanceof Refusal && err.message === "duplicate run id RUN-L");
});

test("an unknown ref throws instead of reading as an absent file (readLedgerAt, freeReportName default and landing ref)", () => {
  const dir = repoWith({ [REC]: record("RUN-D") });
  assert.throws(() => readLedgerAt(dir, "no-such-ref"), /unknown git ref no-such-ref/);
  assert.throws(() => freeReportName(dir, REC, "RUN-L", "no-such-ref"), /unknown git ref no-such-ref/);
  assert.throws(() => freeReportName(dir, REC, "RUN-L", "main", "no-such-ref"), /unknown git ref no-such-ref/);
});

// ---- rebuildState, reconcileLand, CLI ----

const SCRIPT = fileURLToPath(new URL("../reconcile-land.mjs", import.meta.url));
const cli = (dir, args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: dir, encoding: "utf8" });
const flags = (dir, rec, def = "main", land = "landing") => ["--repo", dir, "--record", rec, "--default", def, "--landing", land];
const status = (dir) => git(dir, "status", "--porcelain=v1");
const readJson = (dir, rel) => JSON.parse(fs.readFileSync(path.join(dir, rel), "utf8"));
const readText = (dir, rel) => fs.readFileSync(path.join(dir, rel), "utf8");
/** Every file of `audits/` with its text: a stopped merge's conflicted path keeps its status when only its working-tree bytes change. */
const auditsText = (dir) => Object.fromEntries(fs.readdirSync(path.join(dir, "audits")).sort().map((name) => [name, readText(dir, `audits/${name}`)]));
const sha = (dir, ref) => git(dir, "rev-parse", ref).trim();
const ID_D = "20261209T100000-aaaaaaa";
const ID_L = "20261209T100500-bbbbbbb";
const NAME_A = "audits/2026-12-09-audit.json";
const NAME_B = "audits/2026-12-09-audit-2.json";
const mdOf = (rel) => rel.replace(/\.json$/, ".md");

/** A schema-1 record of one measured dimension, no state block. */
function mkRun(runId, dim, { commit = null, score = 80, rel = NAME_A, extra = {} } = {}) {
  return {
    schema: 1, runId, repo: "r", scope: ".", commit, date: "2026-12-09", tier: "deep", serial: false,
    mode: { [dim]: { mode: "full" } }, dims: { run: [dim], skipped: [] }, priorReport: null, reportPath: mdOf(rel),
    overall: { grade: "B", bump: false, score },
    census: { loc: { source: 100, docs: 10, total: 110 } }, notCovered: [], unparsed: [],
    dimensions: { [dim]: { grade: "B", score, C: 0, I: 1, M: 2, buckets: { inScope: 3, readShare: null } } }, findings: [], cost: null, ...extra,
  };
}
const json = (run) => `${JSON.stringify(run, null, 2)}\n`;
const ledgerOf = (dim, run, rel, scope = ".") => serializeLedger(L({ [rel]: { [dim]: e({ run }) } }, { [run]: row }, scope));
const FILE_OF = { docs: "README.md", tests: "server/index.ts" };

/**
 * `main` carries `defaultFiles(base)` over a base commit, `landing` carries `landingFiles(base)`; the tree is `landing` with `main` merged in.
 * A merge that stops on conflicts stays stopped when `stop` is set. Returns the dir and the base sha (a real commit for a record's `commit`).
 */
function scenario({ defaultFiles, landingFiles, stop = false }) {
  const dir = repoWith();
  const base = sha(dir, "HEAD");
  branchWith(dir, "landing", landingFiles(base));
  for (const [rel, text] of Object.entries(defaultFiles(base))) put(dir, rel, text);
  commit(dir, "default side");
  git(dir, "checkout", "-q", "-b", "work", "landing"); // the merge lands on `work`, so `landing` stays the PR head the caller names
  try {
    git(dir, "merge", "--no-edit", "main");
  } catch (err) {
    if (!stop) throw err;
  }
  return { dir, base };
}

/** The `-audit[-N].json` records on the tree, as the reader sees them. */
const recordsOf = (dir) =>
  fs.readdirSync(path.join(dir, "audits")).filter((n) => /-audit(-\d+)?\.json$/.test(n)).map((n) => ({ file: n, run: readJson(dir, `audits/${n}`) }));
const noChanged = (dims) => Object.fromEntries(Object.entries(dims).map(([k, v]) => [k, { ...v, changedSince: null }]));

/** docs/tests run on main (`idD`, NAME_A) and on landing (`idL`, NAME_B), the ledgers add/add so the merge stops. */
function twoDims(defDim, landDim, idD, idL) {
  return scenario({
    stop: true,
    defaultFiles: (base) => ({
      [NAME_A]: json(mkRun(idD, defDim, { commit: base })), [mdOf(NAME_A)]: "# default report\n",
      "audits/coverage.json": ledgerOf(defDim, idD, FILE_OF[defDim]), "README.md": "changed on the default side\n",
    }),
    landingFiles: (base) => ({
      [NAME_B]: json(mkRun(idL, landDim, { commit: base, rel: NAME_B })), [mdOf(NAME_B)]: "# stale landing report\n",
      "audits/coverage.json": ledgerOf(landDim, idL, FILE_OF[landDim]),
    }),
  });
}

for (const [label, defDim, landDim, idD, idL] of [
  ["docs lands first, then tests reconciles", "docs", "tests", ID_D, ID_L],
  ["tests lands first, then docs reconciles (the landing run id is the older)", "tests", "docs", ID_L, ID_D],
]) {
  test(`reconcileLand: ${label}`, () => {
    const { dir } = twoDims(defDim, landDim, idD, idL);
    const idLanding = idL === idD ? null : idL;
    const defaultJson = git(dir, "show", `main:${NAME_A}`);
    const defaultMd = git(dir, "show", `main:${mdOf(NAME_A)}`);
    const tip = sha(dir, "main");
    const head = sha(dir, "HEAD");
    assert.deepEqual(reconcileLand({ repo: dir, recordRel: NAME_B, defaultRef: "main", landingRef: "landing" }), { record: NAME_B });
    assert.equal(sha(dir, "HEAD"), head, "no commit");
    const recs = recordsOf(dir);
    const mine = recs.find((r) => r.run.runId === idLanding).run;
    const folded = foldState(recs);
    assert.deepEqual(mine.state.overall, folded.overall);
    assert.deepEqual(noChanged(mine.state.dims), noChanged(folded.dims));
    assert.deepEqual(mine.state.basis, [idD, idLanding], "other ids first, the landing id last");
    assert.match(mine.state.asOf, /^[0-9a-f]{40}$/);
    assert.equal(mine.state.asOf, tip);
    // Both runs measured at `base`; the default side changed README.md since, which is in the docs census scope only.
    const changed = Object.fromEntries(Object.entries(mine.state.dims).map(([dim, e]) => [dim, e.changedSince]));
    assert.deepEqual(changed, { docs: 1, tests: 0 });
    assert.ok(stateOf(recs) === mine.state, "stateOf returns the stored block by identity whichever record is newest by run id");
    assert.equal(readText(dir, NAME_A), defaultJson, "the default side's record is byte-identical");
    assert.equal(readText(dir, mdOf(NAME_A)), defaultMd);
    assert.equal(readText(dir, mdOf(NAME_B)), renderReport(mine), "the landing report is re-rendered");
    assert.equal(git(dir, "ls-files", "-u", "--", "audits"), "", "nothing is left unmerged");
    assert.deepEqual(Object.keys(readJson(dir, "audits/coverage.json").runs).sort(), [idD, idLanding].sort());
  });
}

test("rebuildState: an injected census that throws leaves other dimensions' changedSince null and the landing run's own 0; the block is still written", () => {
  const { dir } = twoDims("docs", "tests", ID_D, ID_L);
  const boom = () => {
    throw new Error("census exploded");
  };
  const own = JSON.parse(git(dir, "show", `landing:${NAME_B}`));
  const mainTip = sha(dir, "main");
  const others = [{ file: "2026-12-09-audit.json", run: JSON.parse(git(dir, "show", `main:${NAME_A}`)) }];
  const state = rebuildState(dir, own, mainTip, { census: boom, records: others });
  assert.equal(state.dims.docs.changedSince, null);
  assert.equal(state.dims.tests.changedSince, 0);
  assert.equal(state.asOf, mainTip);
  reconcileLand({ repo: dir, recordRel: NAME_B, defaultRef: "main", landingRef: "landing" }, { census: boom });
  const written = readJson(dir, NAME_B).state;
  assert.equal(written.dims.docs.changedSince, null);
  assert.equal(written.dims.tests.changedSince, 0);
  assert.equal(written.asOf, mainTip);
});

test("reconcileLand: two machines measured docs — the higher run id's docs entry wins in state.dims.docs", () => {
  const hi = "20261209T120000-ccccccc";
  const { dir } = scenario({
    stop: true,
    defaultFiles: (base) => ({ [NAME_A]: json(mkRun(hi, "docs", { commit: base, score: 90 })), "audits/coverage.json": ledgerOf("docs", hi, "README.md") }),
    landingFiles: (base) => ({ [NAME_B]: json(mkRun(ID_D, "docs", { commit: base, score: 70, rel: NAME_B })), "audits/coverage.json": ledgerOf("docs", ID_D, "README.md") }),
  });
  reconcileLand({ repo: dir, recordRel: NAME_B, defaultRef: "main", landingRef: "landing" });
  const state = readJson(dir, NAME_B).state;
  assert.equal(state.dims.docs.runId, hi);
  assert.equal(state.dims.docs.score, 90);
  assert.deepEqual(state.basis, [hi, ID_D]);
});

test("reconcileLand: a clean textual merge of coverage.json is still replaced by mergeSides of both sides", () => {
  // The branches edit lines far apart, so git merges the ledger without a conflict, keeping runs that no entry refers to any more.
  const LATE = "RZZ-late";
  const runs = Object.fromEntries(["RA", "RF", "RM", "RP", "RZ"].map((id) => [id, row]));
  const mid = Object.fromEntries(["b", "c", "d", "e"].map((n, i) => [`${n}.ts`, { bugs: e({ run: ["RA", "RM", "RP", "RZ"][i] }) }]));
  const base = serializeLedger(L({ "README.md": { docs: e({ run: "RF" }) }, ...mid }, runs));
  const dir = repoWith({ "audits/coverage.json": base });
  const baseSha = sha(dir, "HEAD");
  const defLedger = L({ "README.md": { docs: e({ run: ID_D, tpl: "d" }) }, ...mid }, { [ID_D]: row, ...runs });
  const landLedger = L({ "README.md": { docs: e({ run: "RF" }) }, ...mid, "server/index.ts": { tests: e({ run: LATE }) } }, { ...runs, [LATE]: row });
  branchWith(dir, "landing", { [NAME_B]: json(mkRun(LATE, "tests", { commit: baseSha, rel: NAME_B })), "audits/coverage.json": serializeLedger(landLedger) });
  put(dir, NAME_A, json(mkRun(ID_D, "docs", { commit: baseSha })));
  put(dir, "audits/coverage.json", serializeLedger(defLedger));
  commit(dir, "default side");
  git(dir, "checkout", "-q", "-b", "work", "landing");
  git(dir, "merge", "-q", "--no-edit", "main");
  const textual = readText(dir, "audits/coverage.json");
  const expected = serializeLedger(mergeSides(dir, defLedger, landLedger));
  assert.notEqual(textual, expected, "fixture: the textual merge is not the valid merge");
  reconcileLand({ repo: dir, recordRel: NAME_B, defaultRef: "main", landingRef: "landing" });
  assert.equal(readText(dir, "audits/coverage.json"), expected);
});

test("reconcileLand: add/add clash on 2026-12-09-audit.* in a stopped merge — the default side's bytes stay, the landing run moves to -audit-2, nothing unmerged", () => {
  const { dir } = scenario({
    stop: true,
    defaultFiles: (base) => ({ [NAME_A]: json(mkRun(ID_D, "docs", { commit: base })), [mdOf(NAME_A)]: "# default report\n", "audits/coverage.json": ledgerOf("docs", ID_D, "README.md") }),
    landingFiles: (base) => ({ [NAME_A]: json(mkRun(ID_L, "tests", { commit: base })), [mdOf(NAME_A)]: "# landing report\n", "audits/coverage.json": ledgerOf("tests", ID_L, "server/index.ts") }),
  });
  assert.ok(git(dir, "ls-files", "-u", "--", "audits").length > 0, "fixture: the merge is stopped on conflicts");
  const defJson = git(dir, "show", `main:${NAME_A}`);
  const defMd = git(dir, "show", `main:${mdOf(NAME_A)}`);
  const out = reconcileLand({ repo: dir, recordRel: NAME_A, defaultRef: "main", landingRef: "landing" });
  assert.deepEqual(out, { record: NAME_B });
  assert.equal(readText(dir, NAME_A), defJson);
  assert.equal(readText(dir, mdOf(NAME_A)), defMd);
  const moved = readJson(dir, NAME_B);
  assert.equal(moved.runId, ID_L);
  assert.equal(moved.reportPath, mdOf(NAME_B));
  assert.equal(readText(dir, mdOf(NAME_B)), renderReport(moved));
  assert.equal(git(dir, "ls-files", "-u", "--", "audits"), "");
  const recs = recordsOf(dir);
  assert.ok(stateOf(recs) === recs.find((r) => r.run.runId === ID_L).run.state);
});

/**
 * A merge stopped on modify/delete: the base holds the record of `runId` at `rel` with its report, `main` deletes both, and `landing` changes both and
 * writes `landingFiles(base)` too.
 */
function deletedOnDefault(rel, runId, landingFiles = () => ({})) {
  const dir = repoWith({ [rel]: json(mkRun(runId, "docs", { rel })), [mdOf(rel)]: "# report\n" });
  const base = sha(dir, "HEAD");
  branchWith(dir, "landing", { [rel]: json(mkRun(runId, "docs", { rel, score: 70 })), [mdOf(rel)]: "# changed report\n", ...landingFiles(base) });
  git(dir, "rm", "-q", rel, mdOf(rel));
  commit(dir, "deleted");
  git(dir, "checkout", "-q", "-b", "work", "landing");
  assert.throws(() => git(dir, "merge", "--no-edit", "main"), "fixture: the merge stops");
  assert.deepEqual(unmergedOf(dir), [mdOf(rel), rel].sort(), "fixture: on both files");
  return dir;
}
const unmergedOf = (dir) => [...new Set(git(dir, "ls-files", "-u").split("\n").filter(Boolean).map((l) => l.split("\t")[1]))].sort();

test("reconcileLand: another run's record the default branch deleted and the landing branch changed stays deleted, in the tree, the index and the state", () => {
  const old = "audits/2026-12-08-audit.json";
  const dir = deletedOnDefault(old, "20261208T100000-ccccccc", (base) => ({ [NAME_A]: json(mkRun(ID_L, "tests", { commit: base })) }));
  assert.deepEqual(reconcileLand({ repo: dir, recordRel: NAME_A, defaultRef: "main", landingRef: "landing" }), { record: NAME_A });
  assert.deepEqual(unmergedOf(dir), []);
  assert.deepEqual(git(dir, "ls-files", "--", "audits").trim().split("\n"), [NAME_A, mdOf(NAME_A)].sort());
  assert.deepEqual(Object.keys(auditsText(dir)), [NAME_A, mdOf(NAME_A)].map((rel) => path.basename(rel)).sort());
  const { state } = readJson(dir, NAME_A);
  assert.deepEqual([state.basis, Object.keys(state.dims)], [[ID_L], ["tests"]]);
  assert.ok(stateOf(recordsOf(dir)).asOf, "the stored block covers every record on the tree");
});

test("reconcileLand: the landing run's own record, deleted on the default branch, is written and staged", () => {
  const dir = deletedOnDefault(NAME_A, ID_L);
  assert.deepEqual(reconcileLand({ repo: dir, recordRel: NAME_A, defaultRef: "main", landingRef: "landing" }), { record: NAME_A });
  assert.deepEqual(unmergedOf(dir), []);
  const mine = readJson(dir, NAME_A);
  assert.deepEqual([mine.overall.score, mine.state.basis], [70, [ID_L]]);
  assert.equal(readText(dir, mdOf(NAME_A)), renderReport(mine));
  assert.equal(git(dir, "show", `:${NAME_A}`), readText(dir, NAME_A));
  assert.equal(git(dir, "show", `:${mdOf(NAME_A)}`), readText(dir, mdOf(NAME_A)));
});

test("reconcileLand: renumbering keeps the landing run's evidenceId, so its evidence still resolves by identity", () => {
  const E = "0f8e2c1a-7b3d-4c5e-9a1b-2c3d4e5f6a7b";
  const { dir } = scenario({
    stop: true,
    defaultFiles: (base) => ({ [NAME_A]: json(mkRun(ID_D, "docs", { commit: base })), [mdOf(NAME_A)]: "# default report\n", "audits/coverage.json": ledgerOf("docs", ID_D, "README.md") }),
    landingFiles: (base) => ({
      [NAME_A]: json(mkRun(ID_L, "tests", { commit: base, extra: { evidenceId: E } })), [mdOf(NAME_A)]: "# landing report\n",
      "audits/coverage.json": ledgerOf("tests", ID_L, "server/index.ts"),
    }),
  });
  assert.deepEqual(reconcileLand({ repo: dir, recordRel: NAME_A, defaultRef: "main", landingRef: "landing" }), { record: NAME_B });
  const moved = readJson(dir, NAME_B);
  assert.equal(moved.evidenceId, E);
  assert.equal(readJson(dir, NAME_A).evidenceId, undefined);
  assert.equal(readText(dir, mdOf(NAME_B)), renderReport(moved));
});

test("reconcileLand: the same stopped merge with a scope mismatch refuses and leaves the tree byte-identical", () => {
  const { dir } = scenario({
    stop: true,
    defaultFiles: (base) => ({ [NAME_A]: json(mkRun(ID_D, "docs", { commit: base })), "audits/coverage.json": ledgerOf("docs", ID_D, "README.md", ".") }),
    landingFiles: (base) => ({ [NAME_A]: json(mkRun(ID_L, "tests", { commit: base })), "audits/coverage.json": ledgerOf("tests", ID_L, "server/index.ts", "src") }),
  });
  const before = status(dir);
  const files = auditsText(dir);
  const r = cli(dir, flags(dir, NAME_A));
  assert.equal(r.status, 1);
  assert.equal(r.stderr, "scope differs (. vs src)\n");
  assert.equal(r.stdout, "");
  assert.equal(status(dir), before);
  assert.deepEqual(auditsText(dir), files);
});

test("reconcileLand: the repair layout keeps the later run's entries, the name, and rebuilds a basis of every record with asOf at the tip", () => {
  const idT = "20261209T110000-ddddddd";
  const dir = repoWith();
  const baseSha = sha(dir, "HEAD");
  branchWith(dir, "landing", { [NAME_A]: json(mkRun(ID_D, "docs", { commit: baseSha })), "audits/coverage.json": ledgerOf("docs", ID_D, "README.md") });
  // the default branch squash-merged the docs PR, then a tests run landed on top of it
  git(dir, "checkout", "-q", "-b", "tip", "main");
  put(dir, NAME_A, json(mkRun(ID_D, "docs", { commit: baseSha })));
  put(dir, "audits/coverage.json", ledgerOf("docs", ID_D, "README.md"));
  commit(dir, "docs landed");
  put(dir, NAME_B, json(mkRun(idT, "tests", { commit: baseSha, rel: NAME_B })));
  put(dir, "audits/coverage.json", serializeLedger(L({ "README.md": { docs: e({ run: ID_D }) }, "server/index.ts": { tests: e({ run: idT }) } }, { [ID_D]: row, [idT]: row })));
  commit(dir, "tests landed");
  const out = reconcileLand({ repo: dir, recordRel: NAME_A, defaultRef: "tip", landingRef: "landing" });
  assert.deepEqual(out, { record: NAME_A });
  const ledger = readJson(dir, "audits/coverage.json");
  assert.ok(ledger.entries["server/index.ts"].tests, "the tests entry survives");
  const state = readJson(dir, NAME_A).state;
  assert.deepEqual(state.basis, [idT, ID_D].sort().reverse().filter((x) => x !== ID_D).concat(ID_D));
  assert.equal(state.asOf, sha(dir, "tip"));
  assert.ok(state.dims.tests && state.dims.docs);
});

test("CLI: success prints the final record path, stages the written files and commits nothing", () => {
  const { dir } = twoDims("docs", "tests", ID_D, ID_L);
  const head = sha(dir, "HEAD");
  const r = cli(dir, flags(dir, NAME_B));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "record audits/2026-12-09-audit-2.json\n");
  assert.equal(r.stderr, "");
  assert.equal(sha(dir, "HEAD"), head);
  const staged = git(dir, "diff", "--cached", "--name-only").split("\n").filter(Boolean);
  assert.ok(staged.includes(NAME_B) && staged.includes("audits/coverage.json"), staged.join(","));
});

test("CLI: a duplicate run id in another file → exit 1, one stderr line, nothing written", () => {
  const { dir } = scenario({
    defaultFiles: (base) => ({ [NAME_A]: json(mkRun(ID_D, "docs", { commit: base })) }),
    landingFiles: (base) => ({ [NAME_B]: json(mkRun(ID_D, "docs", { commit: base, rel: NAME_B })) }),
  });
  const before = status(dir);
  const r = cli(dir, flags(dir, NAME_B));
  assert.equal(r.status, 1);
  assert.equal(r.stderr, `duplicate run id ${ID_D}\n`);
  assert.equal(status(dir), before);
});

test("CLI: same name, same run id, a different dimension measured → exit 1 duplicate run id, nothing written", () => {
  const { dir } = scenario({
    stop: true,
    defaultFiles: (base) => ({ [NAME_A]: json(mkRun(ID_L, "docs", { commit: base })), "audits/coverage.json": ledgerOf("docs", ID_L, "README.md") }),
    landingFiles: (base) => ({ [NAME_A]: json(mkRun(ID_L, "tests", { commit: base })), "audits/coverage.json": ledgerOf("tests", ID_L, "server/index.ts") }),
  });
  const before = status(dir);
  const files = auditsText(dir);
  const r = cli(dir, flags(dir, NAME_A));
  assert.equal(r.status, 1);
  assert.equal(r.stderr, `duplicate run id ${ID_L}\n`);
  assert.equal(status(dir), before);
  assert.deepEqual(auditsText(dir), files, "the conflicted files read AA before and after a write too");
});

test("CLI: a landing record that fails validateRun → exit 1, one stderr line starting with the record path, nothing written", () => {
  const bad = { ...mkRun(ID_L, "tests", { rel: NAME_B }), findings: [{ id: "x" }] };
  const { dir } = scenario({ defaultFiles: () => ({ [NAME_A]: json(mkRun(ID_D, "docs")) }), landingFiles: () => ({ [NAME_B]: json(bad) }) });
  const before = status(dir);
  const r = cli(dir, flags(dir, NAME_B));
  assert.equal(r.status, 1);
  assert.equal(r.stderr.split("\n").length, 2, "one line");
  assert.ok(r.stderr.startsWith(`${NAME_B}: `), r.stderr);
  assert.equal(status(dir), before);
});

test("CLI: a parseable record that is not schema 1, or fails validateRun, is skipped, not counted as another record (it carries the landing run id yet no duplicate Refusal)", () => {
  const { dir } = scenario({
    defaultFiles: () => ({
      "audits/2026-12-07-audit.json": json({ ...mkRun(ID_L, "docs", { rel: "audits/2026-12-07-audit.json" }), schema: 2 }),
      "audits/2026-12-08-audit.json": json({ ...mkRun(ID_L, "docs", { rel: "audits/2026-12-08-audit.json" }), findings: [{ id: "x" }] }),
    }),
    landingFiles: (base) => ({ [NAME_B]: json(mkRun(ID_L, "tests", { commit: base, rel: NAME_B })) }),
  });
  assert.deepEqual(reconcileLand({ repo: dir, recordRel: NAME_B, defaultRef: "main", landingRef: "landing" }), { record: NAME_B });
  assert.deepEqual(readJson(dir, NAME_B).state.basis, [ID_L], "neither skipped record is in the basis");
});

test("reconcileLand: a parseable file that is no object, or a record with a broken state, is skipped like the board's reader skips it", () => {
  const { dir } = scenario({
    defaultFiles: () => ({
      "audits/2026-12-06-audit.json": json(mkRun(ID_D, "docs", { rel: "audits/2026-12-06-audit.json" })),
      "audits/2026-12-07-audit.json": "[]\n",
      "audits/2026-12-08-audit.json": json(mkRun(ID_L, "docs", { rel: "audits/2026-12-08-audit.json", extra: { state: { basis: ["nope"], overall: {}, dims: {} } } })),
    }),
    landingFiles: (base) => ({ [NAME_B]: json(mkRun(ID_L, "tests", { commit: base, rel: NAME_B })) }),
  });
  assert.deepEqual(reconcileLand({ repo: dir, recordRel: NAME_B, defaultRef: "main", landingRef: "landing" }), { record: NAME_B });
  assert.deepEqual(readJson(dir, NAME_B).state.basis, [ID_D, ID_L]);
});

test("reconcileLand: a landing record whose name the default side holds only as a .md moves, and nothing of it stays under the old name (rm + unstage)", () => {
  const { dir } = scenario({
    defaultFiles: () => ({ [mdOf(NAME_A)]: "# default report\n" }),
    landingFiles: (base) => ({ [NAME_A]: json(mkRun(ID_L, "tests", { commit: base })), "audits/coverage.json": ledgerOf("tests", ID_L, "server/index.ts") }),
  });
  assert.equal(git(dir, "ls-files", "--", NAME_A).trim(), NAME_A, "fixture: the merge put the landing .json under the taken name");
  assert.deepEqual(reconcileLand({ repo: dir, recordRel: NAME_A, defaultRef: "main", landingRef: "landing" }), { record: NAME_B });
  assert.equal(fs.existsSync(path.join(dir, NAME_A)), false, "the old-name .json is removed from the tree");
  assert.equal(git(dir, "ls-files", "--", NAME_A), "", "and from the index");
  assert.equal(readText(dir, mdOf(NAME_A)), "# default report\n", "the default side's .md is untouched");
  assert.equal(readJson(dir, NAME_B).runId, ID_L);
});

test("CLI: a record on the tree that does not parse is a Refusal naming it, never skipped", () => {
  const { dir } = scenario({
    defaultFiles: () => ({ [NAME_A]: "{nope\n" }),
    landingFiles: (base) => ({ [NAME_B]: json(mkRun(ID_L, "tests", { commit: base, rel: NAME_B })) }),
  });
  const before = status(dir);
  const r = cli(dir, flags(dir, NAME_B));
  assert.equal(r.status, 1);
  assert.ok(r.stderr.startsWith(NAME_A), r.stderr);
  assert.equal(status(dir), before);
});

test("CLI: a missing flag → exit 2 with the usage line; an unknown ref → exit 2, one stderr line", () => {
  const { dir } = twoDims("docs", "tests", ID_D, ID_L);
  const usage = "usage: reconcile-land.mjs --repo <dir> --record <audits/<name>.json> --default <ref> --landing <ref>\n";
  const r = cli(dir, ["--repo", dir, "--record", NAME_B, "--default", "main"]);
  assert.equal(r.status, 2);
  assert.equal(r.stderr, usage);
  assert.equal(cli(dir, [...flags(dir, NAME_B), "--bogus"]).status, 2);
  const bad = cli(dir, flags(dir, NAME_B, "main", "no-such-ref"));
  assert.equal(bad.status, 2);
  assert.equal(bad.stderr, "unknown git ref no-such-ref\n");
});

test("CLI: a --record that is not audits/<name>.json → exit 2 with the usage line, nothing written, even when the landing ref holds that path", () => {
  const nested = "audits/sub/2026-12-09-audit-2.json";
  const outside = "src/2026-12-09-audit-2.json";
  const { dir } = scenario({
    defaultFiles: (base) => ({ [NAME_A]: json(mkRun(ID_D, "docs", { commit: base })) }),
    landingFiles: (base) => Object.fromEntries([nested, outside].map((rel) => [rel, json(mkRun(ID_L, "tests", { commit: base, rel }))])),
  });
  const before = status(dir);
  for (const rec of [nested, outside, `./${NAME_B}`, path.join(dir, NAME_B), mdOf(NAME_B), "audits/.json/../../x.json"]) {
    const r = cli(dir, flags(dir, rec));
    assert.equal(r.status, 2, `${rec}: ${r.stderr}`);
    assert.match(r.stderr, /^usage: reconcile-land\.mjs /, rec);
    assert.equal(status(dir), before, rec);
  }
});

test("reconcileLand: a record path that is not on the landing ref → Refusal \"<rel> is not on <ref>\"", () => {
  const { dir } = scenario({
    defaultFiles: (base) => ({ [NAME_A]: json(mkRun(ID_D, "docs", { commit: base })) }),
    landingFiles: (base) => ({ [NAME_B]: json(mkRun(ID_L, "tests", { commit: base, rel: NAME_B })) }),
  });
  const missing = "audits/2026-12-09-audit-9.json";
  assert.throws(
    () => reconcileLand({ repo: dir, recordRel: missing, defaultRef: "main", landingRef: "landing" }),
    (err) => err instanceof Refusal && err.message === `${missing} is not on landing`,
  );
});

/** A clean merge (ledger and records on both sides) whose `link` path is then replaced by a symlink to an outside file; returns what must stay put. */
function linkedScenario(link) {
  const { dir, base } = scenario({
    defaultFiles: (b) => ({ [NAME_A]: json(mkRun(ID_D, "docs", { commit: b })), "audits/coverage.json": ledgerOf("docs", ID_D, "README.md") }),
    landingFiles: (b) => ({ [NAME_B]: json(mkRun(ID_L, "tests", { commit: b, rel: NAME_B })), [mdOf(NAME_B)]: "# landing\n" }),
  });
  assert.ok(base);
  const target = path.join(fs.mkdtempSync(path.join(path.dirname(dir), "link-target-")), "outside.txt");
  fs.writeFileSync(target, "outside\n");
  fs.rmSync(path.join(dir, link), { force: true });
  fs.symlinkSync(target, path.join(dir, link));
  const snapshot = () => ({
    status: status(dir), staged: git(dir, "diff", "--cached", "--name-only"), target: fs.readFileSync(target, "utf8"),
    record: readText(dir, NAME_B), ledger: fs.readFileSync(path.join(dir, "audits/coverage.json"), "utf8"),
  });
  return { dir, target, snapshot };
}

for (const link of ["audits/coverage.json", mdOf(NAME_B)]) {
  test(`reconcileLand: ${link} a symlink → Refusal before anything is written, the tree and the link target untouched`, () => {
    const { dir, target, snapshot } = linkedScenario(link);
    const before = snapshot();
    assert.throws(
      () => reconcileLand({ repo: dir, recordRel: NAME_B, defaultRef: "main", landingRef: "landing" }),
      (err) => err instanceof Refusal && err.message === `${link} is a symlink — refusing to write through it`,
    );
    assert.deepEqual(snapshot(), before, "no file written or staged");
    assert.ok(fs.lstatSync(path.join(dir, link)).isSymbolicLink());
    assert.equal(fs.readFileSync(target, "utf8"), "outside\n");
  });
}

test("reconcileLand: another record in audits/ that is a symlink is not folded in, though what it points at is a valid record", () => {
  const { dir } = scenario({
    defaultFiles: (base) => ({ [NAME_A]: json(mkRun(ID_D, "docs", { commit: base })) }),
    landingFiles: (base) => ({ [NAME_B]: json(mkRun(ID_L, "tests", { commit: base, rel: NAME_B })) }),
  });
  const linked = "audits/2026-12-08-audit.json";
  const target = path.join(fs.mkdtempSync(path.join(path.dirname(dir), "link-target-")), "outside.json");
  fs.writeFileSync(target, json(mkRun("20261208T100000-ccccccc", "bugs", { rel: linked })));
  fs.symlinkSync(target, path.join(dir, linked));
  reconcileLand({ repo: dir, recordRel: NAME_B, defaultRef: "main", landingRef: "landing" });
  const { state } = readJson(dir, NAME_B);
  assert.deepEqual(state.basis, [ID_D, ID_L]);
  assert.deepEqual(Object.keys(state.dims).sort(), ["docs", "tests"]);
});

test("CLI: a symlinked audits/ file in the write set → exit 1, one stderr line, nothing written", () => {
  const { dir, snapshot } = linkedScenario(mdOf(NAME_B));
  const before = snapshot();
  const r = cli(dir, flags(dir, NAME_B));
  assert.equal(r.status, 1);
  assert.equal(r.stderr, `${mdOf(NAME_B)} is a symlink — refusing to write through it\n`);
  assert.equal(r.stdout, "");
  assert.deepEqual(snapshot(), before);
});

test("rebuildState: an earlier record whose commit is a git option is not passed to git: changedSince null, the file untouched", () => {
  const dir = repoWith();
  const victim = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "reconcile-victim-")), "victim.txt");
  fs.writeFileSync(victim, "keep me\n");
  const records = [{ file: "2026-12-09-audit.json", run: mkRun(ID_D, "docs", { commit: `--output=${victim}` }) }];
  const census = () => ({ scope: { docs: { files: ["README.md"] } } });
  const state = rebuildState(dir, mkRun(ID_L, "tests", { rel: NAME_B }), sha(dir, "HEAD"), { census, records });
  assert.equal(fs.readFileSync(victim, "utf8"), "keep me\n");
  assert.equal(state.dims.docs.status, "measured");
  assert.equal(state.dims.docs.changedSince, null);
});
