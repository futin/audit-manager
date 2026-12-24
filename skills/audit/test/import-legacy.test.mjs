import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { validateRun } from "../run-schema.mjs";
import { cliEnv, makeLegacyRepo, makeTmpRepo } from "./helpers.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "..", "import-legacy.mjs");
const fx = (name) => fs.readFileSync(path.join(HERE, "fixture-legacy", name), "utf8");

/** A fresh realpath'd AM_HOME. */
const freshHome = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "legacy-home-")));

function run(args, home = freshHome(), env = {}) {
  // The timeout turns a chain walk that never ends into a failed exit code; a normal run takes well under a second.
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { env: cliEnv({ AM_HOME: home, ...env }), encoding: "utf8", timeout: 60_000 });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, home };
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const registryOf = (home) => readJson(path.join(home, "registry.json"));
const hasRegistry = (home) => fs.existsSync(path.join(home, "registry.json"));
const entries = (home) => registryOf(home).repos.map((e) => ({ path: e.path, scope: e.scope }));
const at = (repo, rel) => path.join(repo, rel);

/**
 * A short legacy report with one `bugs` card row whose M counts its rows. `minor` and `stillOpen` are `file:line` locations, each written as a
 * 5-field line under *Minor findings* / *Still open from last audit*; `extra` is appended verbatim; `card: false` leaves the report card out.
 */
function report(date, { prior = "first audit.", minor = [], stillOpen = [], extra = "", card = true } = {}) {
  const line = (loc) => [`Minor | bugs | ${loc} | claim at ${loc} | evidence`, ""];
  return [
    `# Audit — demo — ${date}`, "",
    "**Tier:** deep",
    "**Census topline:** 10 files, 100 LOC — ts 100",
    `**Prior report:** ${prior}`, "",
    ...(card ? ["## Report card", "", "| Dimension | Grade | C / I / M | Note |", "|---|---|---|---|",
      `| bugs | C | 0 / 0 / ${minor.length + stillOpen.length} | note |`, ""] : []),
    "**Overall: C.** No bump applies.", "",
    "## Minor findings", "", ...minor.flatMap(line),
    "## Still open from last audit", "", ...stillOpen.flatMap(line),
    extra,
  ].join("\n");
}

/** A hand-made (non-imported) record holding one `bugs` finding. */
function handRecord(date, { id, file, line, firstSeen }) {
  return `${JSON.stringify({
    schema: 1, runId: `${date.replaceAll("-", "")}T120000-abc1234`, repo: "/somewhere", scope: ".", date, findings: [{ id, severity: "Minor",
      dimensions: ["bugs"], file, line, claim: "hand-made", evidence: "", failureScenario: "", verification: "", status: "new", firstSeen,
      cited: [{ path: file }] }],
  }, null, 2)}\n`;
}

const TWO_FIXTURES = () => makeLegacyRepo({
  "audits/2026-08-27-audit.md": fx("bullets-heading.md"),
  "audits/2026-10-31-audit.md": fx("dot-paragraph.md"),
});

// ---- Dry run ----

test("dry run: names both .json targets, writes no record and no registry, exit 0", () => {
  const repo = TWO_FIXTURES();
  const r = run(["--repo", repo]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr, "");
  assert.match(r.stdout, /audits\/2026-08-27-audit\.json/);
  assert.match(r.stdout, /audits\/2026-10-31-audit\.json/);
  assert.deepEqual(fs.readdirSync(at(repo, "audits")).sort(), ["2026-08-27-audit.md", "2026-10-31-audit.md"]);
  assert.equal(hasRegistry(r.home), false);
});

test("dry run: a garbled Important line shows `unparsed 1` on the report's line, with an indented warning beneath it", () => {
  const repo = makeLegacyRepo({
    "audits/2026-10-01-audit.md": report("2026-10-01", { minor: ["x.ts:10"],
      extra: "## Important findings\n\nImportant | bugs | not a location | claim | evidence\n" }),
    "audits/2026-10-08-audit.md": report("2026-10-08", { minor: ["x.ts:50"] }),
  });
  const r = run(["--repo", repo]);
  assert.equal(r.code, 0, r.stderr);
  const lines = r.stdout.split("\n");
  const first = lines.findIndex((l) => l.includes("2026-10-01-audit.json"));
  assert.match(lines[first], /unparsed 1\b/);
  assert.match(lines[first + 1], /^\s+\S.*1 unparsed line/);
  const second = lines.findIndex((l) => l.includes("2026-10-08-audit.json"));
  assert.match(lines[second], /unparsed 0\b/);
});

test("a name with a number in both positions is not a report: only the canonical one is listed and converted", () => {
  const repo = makeLegacyRepo({
    "audits/2026-11-30-audit.md": report("2026-11-30", { minor: ["x.ts:10"] }),
    "audits/2026-11-30-2-audit-3.md": report("2026-11-30", { minor: ["x.ts:20"] }),
  });
  const r = run(["--repo", repo, "--write", "--no-register"]);
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /2026-11-30-2-audit-3/);
  assert.deepEqual(fs.readdirSync(at(repo, "audits")).sort(), ["2026-11-30-2-audit-3.md", "2026-11-30-audit.json", "2026-11-30-audit.md"]);
});

// ---- --write ----

test("--write: each record passes validateRun, the second chains to the first, and the repo is registered once with scope .", () => {
  const repo = TWO_FIXTURES();
  const r = run(["--repo", repo, "--write"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr, "");
  const first = readJson(at(repo, "audits/2026-08-27-audit.json"));
  const second = readJson(at(repo, "audits/2026-10-31-audit.json"));
  assert.deepEqual(validateRun(first), []);
  assert.deepEqual(validateRun(second), []);
  assert.equal(first.priorReport, null);
  assert.equal(second.priorReport, "audits/2026-08-27-audit.md");
  assert.deepEqual(entries(r.home), [{ path: repo, scope: "." }]);
});

test("--write on a linked worktree: records land in the worktree, but the registry entry and each record's repo are the main checkout", () => {
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "ignore" });
  const main = fs.realpathSync(makeTmpRepo({ git: true }).dir);
  const wt = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "legacy-wt-"))), "wt");
  git(main, "worktree", "add", "-q", wt, "-b", "side");
  fs.mkdirSync(at(wt, "audits"));
  fs.writeFileSync(at(wt, "audits/2026-08-27-audit.md"), fx("bullets-heading.md"));
  const r = run(["--repo", wt, "--write"]);
  assert.equal(r.code, 0, r.stderr);
  const record = readJson(at(wt, "audits/2026-08-27-audit.json"));
  assert.equal(record.repo, main);
  assert.equal(fs.existsSync(at(main, "audits/2026-08-27-audit.json")), false);
  assert.deepEqual(entries(r.home), [{ path: main, scope: "." }]);
});

test("--write --no-register: the records are written and nothing is registered", () => {
  const repo = TWO_FIXTURES();
  const r = run(["--repo", repo, "--write", "--no-register"]);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(fs.existsSync(at(repo, "audits/2026-08-27-audit.json")));
  assert.ok(fs.existsSync(at(repo, "audits/2026-10-31-audit.json")));
  assert.equal(hasRegistry(r.home), false);
});

// ---- Existing .json ----

test("an existing non-imported .json is skipped, left byte-identical, and its finding's id carries into the next report", () => {
  const repo = makeLegacyRepo({
    "audits/2026-10-01-audit.md": report("2026-10-01", { minor: ["x.ts:10"] }),
    "audits/2026-10-01-audit.json": handRecord("2026-10-01", { id: "F-hand-1", file: "x.ts", line: 10, firstSeen: "2026-09-20" }),
    "audits/2026-10-08-audit.md": report("2026-10-08", { stillOpen: ["x.ts:11"] }),
  });
  const before = fs.readFileSync(at(repo, "audits/2026-10-01-audit.json"));
  const r = run(["--repo", repo, "--write"]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(fs.readFileSync(at(repo, "audits/2026-10-01-audit.json")), before);
  assert.match(r.stdout, /skip — 2026-10-01-audit\.json exists/);
  const [row] = readJson(at(repo, "audits/2026-10-08-audit.json")).findings;
  assert.equal(row.status, "still-open");
  assert.equal(row.id, "F-hand-1");
  assert.equal(row.firstSeen, "2026-09-20");
});

test("an interrupted run, re-run, gives the ids of one uninterrupted run (line-range aids recovered) and leaves the first .json alone", () => {
  // x.ts:10-30 and x.ts:200 share file and dimension, so tier 3 cannot match x.ts:25: only the 10-30 range aid can.
  const first = report("2026-10-01", { minor: ["x.ts:10-30", "x.ts:200"] });
  const second = report("2026-10-08", { stillOpen: ["x.ts:25"] });
  const repo = makeLegacyRepo({ "audits/2026-10-01-audit.md": first });
  const home = freshHome();
  assert.equal(run(["--repo", repo, "--write"], home).code, 0);
  const firstJson = at(repo, "audits/2026-10-01-audit.json");
  const before = fs.readFileSync(firstJson);
  const rangeId = readJson(firstJson).findings[0].id;
  assert.equal(rangeId, "F-20261001T000000-nogit-1");

  fs.writeFileSync(at(repo, "audits/2026-10-08-audit.md"), second);
  const r = run(["--repo", repo, "--write"], home);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(fs.readFileSync(firstJson), before);
  const [row] = readJson(at(repo, "audits/2026-10-08-audit.json")).findings;
  assert.equal(row.id, rangeId);

  const once = makeLegacyRepo({ "audits/2026-10-01-audit.md": first, "audits/2026-10-08-audit.md": second });
  assert.equal(run(["--repo", once, "--write"]).code, 0);
  const ids = (repoDir) => readJson(at(repoDir, "audits/2026-10-08-audit.json")).findings.map((f) => [f.id, f.firstSeen, f.status]);
  assert.deepEqual(ids(repo), ids(once));
});

test("an imported .json whose .md lost its card warns that its aids were not recovered, and the successor is still written, exit 0", () => {
  const repo = makeLegacyRepo({ "audits/2026-10-01-audit.md": report("2026-10-01", { minor: ["x.ts:10-30", "x.ts:200"] }) });
  const home = freshHome();
  assert.equal(run(["--repo", repo, "--write"], home).code, 0);
  fs.writeFileSync(at(repo, "audits/2026-10-01-audit.md"), report("2026-10-01", { minor: ["x.ts:10-30", "x.ts:200"], card: false }));
  fs.writeFileSync(at(repo, "audits/2026-10-08-audit.md"), report("2026-10-08", { minor: ["y.ts:1"] }));
  const r = run(["--repo", repo, "--write"], home);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /aids not recovered from audits\/2026-10-01-audit\.md: no report card/);
  assert.ok(fs.existsSync(at(repo, "audits/2026-10-08-audit.json")));
});

// ---- Failure stops the chain ----

test("a report with no report card stops its chain: the earlier one is written, it and the later one are not, exit 1", () => {
  const repo = makeLegacyRepo({
    "audits/2026-10-01-audit.md": report("2026-10-01", { minor: ["x.ts:1"] }),
    "audits/2026-10-08-audit.md": report("2026-10-08", { card: false }),
    "audits/2026-10-15-audit.md": report("2026-10-15"),
  });
  const r = run(["--repo", repo, "--write"]);
  assert.equal(r.code, 1);
  assert.ok(fs.existsSync(at(repo, "audits/2026-10-01-audit.json")));
  assert.equal(fs.existsSync(at(repo, "audits/2026-10-08-audit.json")), false);
  assert.equal(fs.existsSync(at(repo, "audits/2026-10-15-audit.json")), false);
  assert.ok(r.stderr.includes(at(repo, "audits/2026-10-08-audit.md")), r.stderr);
  assert.match(r.stderr, /no report card/);
  // A chain that wrote a root report before it stopped still registers the repo, so the board shows what did convert.
  assert.deepEqual(entries(r.home), [{ path: repo, scope: "." }]);
});

test("with two --repos, a failure in the first does not stop the second", () => {
  const bad = makeLegacyRepo({ "audits/2026-10-01-audit.md": report("2026-10-01", { card: false }) });
  const good = makeLegacyRepo({ "audits/2026-10-01-audit.md": report("2026-10-01", { minor: ["x.ts:1"] }) });
  const r = run(["--repo", bad, "--repo", good, "--write"]);
  assert.equal(r.code, 1);
  assert.ok(fs.existsSync(at(good, "audits/2026-10-01-audit.json")));
  assert.deepEqual(entries(r.home), [{ path: good, scope: "." }]);
});

test("the 101st report on one day fails: more than 100 reports on <date>", () => {
  const files = {};
  for (let n = 1; n <= 101; n++) files[`audits/2026-10-01${n === 1 ? "" : `-${n}`}-audit.md`] = report("2026-10-01");
  const repo = makeLegacyRepo(files);
  const r = run(["--repo", repo]);
  assert.equal(r.code, 1);
  assert.ok(r.stderr.includes(at(repo, "audits/2026-10-01-101-audit.md")), r.stderr);
  assert.match(r.stderr, /more than 100 reports on 2026-10-01/);
});

// ---- A prior outside <repo>/audits/ ----

const SCOPED = "pkg/audits/2026-09-03-audit.md";
const SCOPED_LINK = `[${SCOPED}](../${SCOPED})`;

test("an out-of-folder prior is converted with its scope, chains ids into the root report, and only the root is registered", () => {
  const repo = makeLegacyRepo({
    [SCOPED]: report("2026-09-03", { minor: ["pkg/x.ts:10"] }),
    "audits/2026-10-01-audit.md": report("2026-10-01", { prior: SCOPED_LINK, stillOpen: ["pkg/x.ts:10"] }),
  });
  const r = run(["--repo", repo, "--write"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr, "");
  const scoped = readJson(at(repo, "pkg/audits/2026-09-03-audit.json"));
  assert.deepEqual(validateRun(scoped), []);
  assert.equal(scoped.scope, "pkg");
  assert.equal(scoped.repo, at(repo, "pkg"));
  assert.equal(scoped.reportPath, "audits/2026-09-03-audit.md");
  assert.equal(scoped.priorReport, null);
  const root = readJson(at(repo, "audits/2026-10-01-audit.json"));
  assert.equal(root.scope, ".");
  assert.equal(root.repo, repo);
  assert.equal(root.priorReport, SCOPED);
  assert.equal(root.findings[0].id, scoped.findings[0].id);
  assert.equal(root.findings[0].firstSeen, "2026-09-03");
  assert.deepEqual(entries(r.home), [{ path: repo, scope: "." }]);
});

test("a prior link to a missing file warns `prior … not found` and the chain starts at the root", () => {
  const repo = makeLegacyRepo({ "audits/2026-10-01-audit.md": report("2026-10-01", { prior: SCOPED_LINK, stillOpen: ["pkg/x.ts:10"] }) });
  const r = run(["--repo", repo, "--write"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /prior pkg\/audits\/2026-09-03-audit\.md not found/);
  const root = readJson(at(repo, "audits/2026-10-01-audit.json"));
  assert.equal(root.priorReport, null);
  assert.equal(root.findings[0].id, "F-20261001T000000-nogit-1");
});

test("a prior link to a file that is not a report in an audits/ folder warns `… — ignored` and the chain starts at the root", () => {
  for (const rel of ["pkg/audits/notes.md", "pkg/reports/2026-09-03-audit.md"]) {
    const repo = makeLegacyRepo({
      [rel]: report("2026-09-03", { minor: ["pkg/x.ts:1"] }),
      "audits/2026-10-01-audit.md": report("2026-10-01", { prior: `[${rel}](../${rel})`, stillOpen: ["pkg/x.ts:10"] }),
    });
    const r = run(["--repo", repo, "--write"]);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.stderr.includes(`prior ${rel} is not a <date>-audit[-N].md (or legacy <date>-N-audit.md) in an audits/ folder — ignored`), r.stderr);
    const root = readJson(at(repo, "audits/2026-10-01-audit.json"));
    assert.equal(root.priorReport, null, rel);
    assert.equal(root.findings[0].id, "F-20261001T000000-nogit-1", rel);
    assert.equal(fs.existsSync(at(repo, rel.replace(/\.md$/, ".json"))), false, rel);
  }
});

test("a bare Prior report path with no link resolves relative to --repo", () => {
  const repo = makeLegacyRepo({
    [SCOPED]: report("2026-09-03", { minor: ["pkg/x.ts:10"] }),
    "audits/2026-10-01-audit.md": report("2026-10-01", { prior: SCOPED, stillOpen: ["pkg/x.ts:10"] }),
  });
  const r = run(["--repo", repo, "--write"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr, "");
  const scoped = readJson(at(repo, "pkg/audits/2026-09-03-audit.json"));
  const root = readJson(at(repo, "audits/2026-10-01-audit.json"));
  assert.equal(root.priorReport, SCOPED);
  assert.equal(root.findings[0].id, scoped.findings[0].id);
});

test("a prior link resolving outside --repo is not found, even when the file exists", () => {
  const tmp = makeLegacyRepo({
    "elsewhere/audits/2026-09-03-audit.md": report("2026-09-03", { minor: ["x.ts:1"] }),
    "inner/audits/2026-10-01-audit.md": report("2026-10-01", { prior: "[x](../../elsewhere/audits/2026-09-03-audit.md)" }),
  });
  const r = run(["--repo", at(tmp, "inner"), "--write"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /prior \.\.\/elsewhere\/audits\/2026-09-03-audit\.md not found/);
  assert.equal(fs.existsSync(at(tmp, "elsewhere/audits/2026-09-03-audit.json")), false);
  assert.equal(readJson(at(tmp, "inner/audits/2026-10-01-audit.json")).priorReport, null);
});

test("a scoped prior's own prior is followed: both scoped records are written and one finding keeps its id across both hops", () => {
  const repo = makeLegacyRepo({
    "pkg/audits/2026-08-01-audit.md": report("2026-08-01", { minor: ["pkg/x.ts:10"] }),
    [SCOPED]: report("2026-09-03", { prior: "pkg/audits/2026-08-01-audit.md", stillOpen: ["pkg/x.ts:11"] }),
    "audits/2026-10-01-audit.md": report("2026-10-01", { prior: SCOPED_LINK, stillOpen: ["pkg/x.ts:12"] }),
  });
  const r = run(["--repo", repo, "--write"]);
  assert.equal(r.code, 0, r.stderr);
  const earliest = readJson(at(repo, "pkg/audits/2026-08-01-audit.json"));
  const later = readJson(at(repo, "pkg/audits/2026-09-03-audit.json"));
  const root = readJson(at(repo, "audits/2026-10-01-audit.json"));
  assert.equal(earliest.scope, "pkg");
  assert.equal(later.scope, "pkg");
  assert.equal(earliest.priorReport, null);
  assert.equal(later.priorReport, "audits/2026-08-01-audit.md");
  assert.equal(root.priorReport, SCOPED);
  const id = "F-20260801T000000-nogit-1";
  assert.equal(earliest.findings[0].id, id);
  for (const rec of [later, root]) {
    assert.equal(rec.findings[0].id, id);
    assert.equal(rec.findings[0].firstSeen, "2026-08-01");
  }
});

test("two scoped reports naming each other as prior end the walk: each is converted once, the older one with no prior", () => {
  const early = "pkg/audits/2026-08-01-audit.md";
  const repo = makeLegacyRepo({
    [early]: report("2026-08-01", { prior: SCOPED, minor: ["pkg/x.ts:10"] }),
    [SCOPED]: report("2026-09-03", { prior: early, stillOpen: ["pkg/x.ts:11"] }),
    "audits/2026-10-01-audit.md": report("2026-10-01", { prior: SCOPED_LINK, stillOpen: ["pkg/x.ts:12"] }),
  });
  const r = run(["--repo", repo, "--write"]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual([...r.stdout.matchAll(/→ (\w+) (\S+)/g)].map((m) => m.slice(1)), [
    ["wrote", "pkg/audits/2026-08-01-audit.json"], ["wrote", "pkg/audits/2026-09-03-audit.json"], ["wrote", "audits/2026-10-01-audit.json"],
  ]);
  assert.equal(readJson(at(repo, "pkg/audits/2026-08-01-audit.json")).priorReport, null);
});

test("a scoped report whose prior is back in <repo>/audits/ starts the chain: a root report is never converted as a scoped one", () => {
  const repo = makeLegacyRepo({
    [SCOPED]: report("2026-09-03", { prior: "audits/2026-10-08-audit.md", minor: ["pkg/x.ts:10"] }),
    "audits/2026-10-01-audit.md": report("2026-10-01", { prior: SCOPED_LINK, stillOpen: ["pkg/x.ts:10"] }),
    "audits/2026-10-08-audit.md": report("2026-10-08", { prior: "audits/2026-10-01-audit.md", stillOpen: ["pkg/x.ts:10"] }),
  });
  const r = run(["--repo", repo, "--write"]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual([...r.stdout.matchAll(/→ (\w+) (\S+)/g)].map((m) => m.slice(1)), [
    ["wrote", "pkg/audits/2026-09-03-audit.json"], ["wrote", "audits/2026-10-01-audit.json"], ["wrote", "audits/2026-10-08-audit.json"],
  ]);
  assert.equal(readJson(at(repo, "pkg/audits/2026-09-03-audit.json")).priorReport, null);
});

test("a scoped prior whose .json exists is skipped, loaded as the predecessor, and left byte-identical", () => {
  const json = SCOPED.replace(/\.md$/, ".json");
  const repo = makeLegacyRepo({
    [SCOPED]: report("2026-09-03", { minor: ["pkg/x.ts:10"] }),
    [json]: handRecord("2026-09-03", { id: "F-scoped-hand", file: "pkg/x.ts", line: 10, firstSeen: "2026-09-01" }),
    "audits/2026-10-01-audit.md": report("2026-10-01", { prior: SCOPED_LINK, stillOpen: ["pkg/x.ts:10"] }),
  });
  const before = fs.readFileSync(at(repo, json));
  const r = run(["--repo", repo, "--write"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /skip — 2026-09-03-audit\.json exists/);
  assert.deepEqual(fs.readFileSync(at(repo, json)), before);
  const root = readJson(at(repo, "audits/2026-10-01-audit.json"));
  assert.equal(root.priorReport, SCOPED);
  assert.equal(root.findings[0].id, "F-scoped-hand");
  assert.equal(root.findings[0].firstSeen, "2026-09-01");
});

// ---- Edge cases ----

test("a missing --repo path exits 1 and the error names it", () => {
  const missing = path.join(fs.realpathSync(os.tmpdir()), "legacy-no-such-repo-xyz");
  const r = run(["--repo", missing]);
  assert.equal(r.code, 1);
  assert.ok(r.stderr.includes(missing), r.stderr);
});

test("a repo with no audits/ prints `no legacy reports`, exits 0, and is registered under --write", () => {
  const repo = makeLegacyRepo({ "README.md": "# x\n" });
  const dry = run(["--repo", repo]);
  assert.equal(dry.code, 0);
  assert.match(dry.stdout, /no legacy reports/);
  assert.equal(hasRegistry(dry.home), false);
  const r = run(["--repo", repo, "--write"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /no legacy reports/);
  assert.deepEqual(entries(r.home), [{ path: repo, scope: "." }]);
});

test("a chain stopped on its first report is not registered", () => {
  const repo = makeLegacyRepo({ "audits/2026-10-01-audit.md": report("2026-10-01", { card: false }) });
  const r = run(["--repo", repo, "--write"]);
  assert.equal(r.code, 1);
  assert.equal(hasRegistry(r.home), false);
});

test("an unreadable registry.json gives one warning line; the records are written and the exit code is 0", () => {
  const repo = TWO_FIXTURES();
  const home = freshHome();
  fs.writeFileSync(path.join(home, "registry.json"), "{");
  const r = run(["--repo", repo, "--write"], home);
  assert.equal(r.code, 0);
  assert.equal(r.stderr.trimEnd().split("\n").length, 1, r.stderr);
  assert.match(r.stderr, /registry\.json/);
  assert.ok(fs.existsSync(at(repo, "audits/2026-08-27-audit.json")));
  assert.ok(fs.existsSync(at(repo, "audits/2026-10-31-audit.json")));
  assert.equal(fs.readFileSync(path.join(home, "registry.json"), "utf8"), "{");
});

test("a registry lock another writer holds gives one warning line; the records are written, the registry is unchanged and the exit code is 0", () => {
  const repo = TWO_FIXTURES();
  const home = freshHome();
  fs.writeFileSync(path.join(home, "registry.json"), JSON.stringify({ schema: 1, repos: [] }));
  fs.writeFileSync(path.join(home, "registry.json.lock"), "1 now other\n");
  const r = run(["--repo", repo, "--write"], home, { AM_REGISTRY_LOCK_WAIT_MS: "50" });
  assert.equal(r.code, 0);
  assert.equal(r.stderr, `import-legacy.mjs: registry.json is locked by another writer — ${repo} not registered\n`);
  assert.ok(fs.existsSync(at(repo, "audits/2026-10-31-audit.json")));
  assert.deepEqual(registryOf(home).repos, []);
});

test("an unreadable existing .json predecessor fails its successor and stops the chain, exit 1", () => {
  const repo = makeLegacyRepo({
    "audits/2026-10-01-audit.md": report("2026-10-01", { minor: ["x.ts:1"] }),
    "audits/2026-10-01-audit.json": "{",
    "audits/2026-10-08-audit.md": report("2026-10-08"),
    "audits/2026-10-15-audit.md": report("2026-10-15"),
  });
  const r = run(["--repo", repo, "--write"]);
  assert.equal(r.code, 1);
  assert.ok(r.stderr.includes(at(repo, "audits/2026-10-01-audit.json")), r.stderr);
  assert.ok(r.stderr.includes(at(repo, "audits/2026-10-08-audit.md")), r.stderr);
  assert.equal(fs.readFileSync(at(repo, "audits/2026-10-01-audit.json"), "utf8"), "{");
  assert.equal(fs.existsSync(at(repo, "audits/2026-10-08-audit.json")), false);
  assert.equal(fs.existsSync(at(repo, "audits/2026-10-15-audit.json")), false);
});

test("an existing .json that parses but is not a run record fails its successor by name and stops the chain, exit 1", () => {
  for (const body of ["{}", "null", '{"findings":{}}']) {
    const repo = makeLegacyRepo({
      "audits/2026-10-01-audit.md": report("2026-10-01", { minor: ["x.ts:1"] }),
      "audits/2026-10-01-audit.json": body,
      "audits/2026-10-08-audit.md": report("2026-10-08"),
    });
    const r = run(["--repo", repo, "--write"]);
    assert.equal(r.code, 1, body);
    assert.ok(r.stderr.includes(`its predecessor ${at(repo, "audits/2026-10-01-audit.json")} could not be read — not a run record`), `${body}: ${r.stderr}`);
    assert.equal(fs.existsSync(at(repo, "audits/2026-10-08-audit.json")), false, body);
  }
});

test("usage errors exit 2: no --repo, an unknown flag", () => {
  const none = run(["--write"]);
  assert.equal(none.code, 2);
  assert.match(none.stderr, /usage/);
  const repo = makeLegacyRepo({ "README.md": "# x\n" });
  const unknown = run(["--repo", repo, "--force"]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /usage/);
  assert.equal(hasRegistry(unknown.home), false);
});

test("every report already has a .json: all skipped, nothing rewritten, registered under --write, exit 0", () => {
  const repo = makeLegacyRepo({
    "audits/2026-10-01-audit.md": report("2026-10-01", { minor: ["x.ts:10"] }),
    "audits/2026-10-01-audit.json": handRecord("2026-10-01", { id: "F-a", file: "x.ts", line: 10, firstSeen: "2026-10-01" }),
    "audits/2026-10-08-audit.md": report("2026-10-08", { stillOpen: ["x.ts:10"] }),
    "audits/2026-10-08-audit.json": handRecord("2026-10-08", { id: "F-a", file: "x.ts", line: 10, firstSeen: "2026-10-01" }),
  });
  const before = ["2026-10-01", "2026-10-08"].map((d) => fs.readFileSync(at(repo, `audits/${d}-audit.json`)));
  const r = run(["--repo", repo, "--write"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal((r.stdout.match(/skip — /g) ?? []).length, 2);
  assert.deepEqual(["2026-10-01", "2026-10-08"].map((d) => fs.readFileSync(at(repo, `audits/${d}-audit.json`))), before);
  assert.deepEqual(entries(r.home), [{ path: repo, scope: "." }]);
});

test("a scoped prior and the oldest root report on the same day get distinct runIds and no finding id repeats", () => {
  const sameDay = "../pkg/audits/2026-11-06-audit.md";
  const repo = makeLegacyRepo({
    "pkg/audits/2026-11-06-audit.md": report("2026-11-06", { minor: ["pkg/x.ts:10"] }),
    "audits/2026-11-06-audit.md": report("2026-11-06", { prior: `[p](${sameDay})`, stillOpen: ["pkg/x.ts:10"], minor: ["y.ts:5"] }),
  });
  const r = run(["--repo", repo, "--write"]);
  assert.equal(r.code, 0, r.stderr);
  const scoped = readJson(at(repo, "pkg/audits/2026-11-06-audit.json"));
  const root = readJson(at(repo, "audits/2026-11-06-audit.json"));
  assert.equal(scoped.runId, "20261106T000000-nogit");
  assert.equal(root.runId, "20261106T000001-nogit");
  for (const rec of [scoped, root]) {
    const found = rec.findings.map((f) => f.id);
    assert.equal(new Set(found).size, found.length, found.join());
  }
});

test("--write with a committed audits symlink to a folder outside the repo writes no record there, exit 1 naming the link (#120)", () => {
  const outside = makeLegacyRepo({ "2026-08-27-audit.md": fx("bullets-heading.md") });
  const repo = makeLegacyRepo({ "x.ts": "x\n" });
  fs.symlinkSync(outside, at(repo, "audits"));
  const r = run(["--repo", repo, "--write", "--no-register"]);
  assert.equal(r.code, 1);
  assert.match(r.stdout + r.stderr, /audits is a symlink — refusing to write through it/);
  assert.deepEqual(fs.readdirSync(outside), ["2026-08-27-audit.md"]);
});
