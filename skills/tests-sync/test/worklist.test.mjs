import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { STATUSES } from "../../audit/run-schema.mjs";
import { main, need } from "../tools/tests-sync.mjs";
import { WorklistUsage, buildWorklist, gapOf } from "../tools/worklist.mjs";
import { commitAll, git, makeRepo } from "./helpers.mjs";

const scratch = [];
after(() => {
  for (const d of scratch) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tests-sync-w-")));
  scratch.push(d);
  return d;
};
const T = { lines: 80, branches: 70 };
const PLAN = JSON.stringify({ schema: 1, suites: [{ name: "unit", command: "true {lcov}" }], sources: ["*.mjs"], exclude: ["bin/**"] });
const row = (p, lines = [0, 10], branches = [0, 10], loaded = true) => ({ path: p, loaded, lines, branches, uncovered: "" });
const sourcesOf = (names) => Object.fromEntries(names.map((n) => [n, "x\n"]));

// A repo with the plan, the given files (plus anything in `extra`), and the audits/ records; returns it and a writer for a numbers file at HEAD.
function fixture(names, extra = {}) {
  const repo = makeRepo({ ".tests-sync/plan.json": PLAN, ...sourcesOf(names), ...extra });
  const numbers = (rows, over = {}) => {
    const file = path.join(tmp(), "numbers.json");
    fs.writeFileSync(file, JSON.stringify({ schema: 1, commit: git(repo, "rev-parse", "HEAD"), suites: [{ name: "unit", ok: true }], files: rows, ...over }));
    return file;
  };
  return { repo, numbers };
}
const tmpFile = (content) => {
  const file = path.join(tmp(), "in.json");
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  return file;
};
const record = (findings) => JSON.stringify({ schema: 1, findings });
const finding = (id, file, cited = [], over = {}) => ({ id, severity: "medium", dimensions: ["tests"], file, line: 1, status: "new", cited: cited.map((p) => ({ path: p })), ...over });
const paths = (r) => r.entries.map((e) => e.path);
const usage = (fn) => assert.throws(fn, WorklistUsage);

test("need and gap match the spec example", () => {
  assert.equal(need(70, 100, 80), 10);
  assert.equal(need(10, 20, 70), 4);
  assert.equal(gapOf({ lines: [70, 100], branches: [10, 20] }, T), 14);
  assert.equal(need(0, 0, 80), 0);
  assert.equal(need(95, 100, 80), 0);
});

test("need under a fractional threshold: exact, and not thrown off by the rounding of the product", () => {
  assert.equal(need(809, 1000, 80.5), 0);
  assert.equal(need(804, 1000, 80.5), 1);
  assert.equal(need(7, 10000, 0.07), 0); // 0.07 * 10000 / 100 is 7.000000000000001
});

test("--findings orders by smallest gap, loaded:false after, no-row last", () => {
  const f = fixture(["a.mjs", "b.mjs", "c.mjs", "d.mjs", "e.mjs"]);
  const numbers = f.numbers([
    row("a.mjs", [70, 100], [10, 20]),
    row("b.mjs", [79, 100], [14, 20]),
    row("c.mjs", [0, 0], [0, 0], false),
    row("e.mjs", [50, 100], [0, 0]),
  ]);
  const findings = tmpFile(["a", "b", "c", "d", "e"].map((x) => `tests-sync:${x}.mjs`));
  const r = buildWorklist(f.repo, { numbers, findings });
  assert.deepEqual(paths(r), ["b.mjs", "a.mjs", "e.mjs", "c.mjs", "d.mjs"]);
  assert.equal(r.entries[4].state, "unmeasured");
  assert.deepEqual(r.dropped, []);
  assert.deepEqual(paths(buildWorklist(f.repo, { numbers, findings, limit: 2 })), ["b.mjs", "a.mjs"]);
});

test("--findings edges", () => {
  const f = fixture(["a.mjs", "README.md"], { "bin/x.mjs": "x\n" });
  const numbers = f.numbers([row("a.mjs")]);
  const list = tmpFile(["tests-sync:a.mjs"]);
  usage(() => buildWorklist(f.repo, { findings: list }));
  usage(() => buildWorklist(f.repo, { numbers, findings: list, paths: ["a.mjs"] }));
  usage(() => buildWorklist(f.repo, { numbers, findings: list, audit: list }));
  usage(() => buildWorklist(f.repo, { numbers, findings: tmpFile({ a: 1 }) }));
  assert.deepEqual(buildWorklist(f.repo, { numbers, findings: tmpFile([]) }), { entries: [], dropped: [] });
  const r = buildWorklist(f.repo, { numbers, findings: tmpFile(["docs-sync:x.md", "tests-sync:README.md", "tests-sync:bin/x.mjs", "tests-sync:a.mjs"]) });
  assert.deepEqual(paths(r), ["a.mjs"]);
  assert.equal(r.dropped.length, 3);
  for (const [i, key] of ["docs-sync:x.md", "tests-sync:README.md", "tests-sync:bin/x.mjs"].entries()) assert.ok(r.dropped[i].includes(key), r.dropped[i]);
});

test("--numbers bare array is a usage error naming the shape", () => {
  const f = fixture(["a.mjs"]);
  assert.throws(() => buildWorklist(f.repo, { numbers: tmpFile([]) }), (e) => e instanceof WorklistUsage && e.message.includes("{ schema: 1, commit, suites, files }"));
});

test("default order: finding first, then churn, then branch %, then path", () => {
  const f = fixture(["w.mjs", "x.mjs", "z.mjs"], {
    "test/y.test.mjs": "t\n",
    "audits/2026-12-01-audit.json": record([finding("F1", "z.mjs", ["test/y.test.mjs"]), finding("F2", "w.mjs", [], { dimensions: ["docs"] })]),
  });
  for (const n of [2, 3]) {
    fs.writeFileSync(path.join(f.repo, "x.mjs"), `x${n}\n`);
    commitAll(f.repo, `x${n}`);
  }
  const r = buildWorklist(f.repo, {});
  assert.deepEqual(paths(r), ["z.mjs", "test/y.test.mjs", "x.mjs", "w.mjs"]);
  assert.equal(r.entries[1].state, "finding-only");
  assert.deepEqual(r.entries[0].findings, ["F1"]);
  assert.deepEqual(r.entries[2].findings, []);
  assert.deepEqual(paths(buildWorklist(f.repo, { limit: 2 })), ["z.mjs", "test/y.test.mjs"]);
  assert.deepEqual(paths(buildWorklist(f.repo, { paths: ["w.mjs", "x.mjs"] })), ["w.mjs", "x.mjs"]);
});

test("default order counts the commits of a path that git would quote", () => {
  const f = fixture(["src/café.mjs", "src/plain.mjs"], { ".tests-sync/plan.json": PLAN.replace("*.mjs", "src/*.mjs") });
  for (const n of [2, 3]) {
    fs.writeFileSync(path.join(f.repo, "src/café.mjs"), `x${n}\n`);
    commitAll(f.repo, `x${n}`);
  }
  assert.deepEqual(paths(buildWorklist(f.repo, {})), ["src/café.mjs", "src/plain.mjs"]);
});

test("default order without an audit record, by branch % then path", () => {
  const f = fixture(["p.mjs", "q.mjs", "r.mjs", "k.mjs"]);
  const numbers = f.numbers([
    row("r.mjs", [0, 10], [2, 10]),
    row("p.mjs", [0, 10], [5, 10]),
    row("q.mjs", [0, 10], [5, 10]),
    row("k.mjs", [10, 10], [10, 10]),
  ]);
  assert.deepEqual(paths(buildWorklist(f.repo, { numbers })), ["r.mjs", "p.mjs", "q.mjs"]);
});

test("default order at equal churn: no numbers, then never loaded as 0 %, then by branch %, then no branches at all", () => {
  // Path order is the reverse of the expected one, so no tie can pass for a rule.
  const f = fixture(["a.mjs", "b.mjs", "c.mjs", "d.mjs", "e.mjs"]);
  const numbers = f.numbers([
    row("a.mjs", [5, 10], [0, 0]),
    row("b.mjs", [5, 10], [10, 10]),
    row("c.mjs", [0, 10], [1, 10]),
    row("d.mjs", [0, 0], [0, 0], false),
  ]);
  assert.deepEqual(paths(buildWorklist(f.repo, { numbers })), ["e.mjs", "d.mjs", "c.mjs", "b.mjs", "a.mjs"]);
});

test("without --limit or paths the list is cut to 5", () => {
  const f = fixture(["a.mjs", "b.mjs", "c.mjs", "d.mjs", "e.mjs", "f.mjs", "g.mjs"]);
  assert.deepEqual(paths(buildWorklist(f.repo, {})), ["a.mjs", "b.mjs", "c.mjs", "d.mjs", "e.mjs"]);
});

test("stale files are listed", () => {
  const f = fixture(["s.mjs"]);
  const stampFile = path.join(f.repo, ".tests-sync/snapshot.json");
  const blob = git(f.repo, "rev-parse", "HEAD:s.mjs");
  fs.writeFileSync(
    stampFile,
    JSON.stringify({
      schema: 1,
      measured: "x",
      plan: git(f.repo, "rev-parse", "HEAD:.tests-sync/plan.json"),
      inputs: {},
      files: { "s.mjs": { blob, loaded: true, lines: [10, 10], branches: [10, 10], uncovered: "" } },
      suites: [{ name: "unit", ok: true }],
    }),
  );
  commitAll(f.repo, "stamp");
  fs.writeFileSync(path.join(f.repo, "s.mjs"), "changed\n");
  commitAll(f.repo, "edit");
  const r = buildWorklist(f.repo, {});
  assert.deepEqual(r.entries.map((e) => [e.path, e.state]), [["s.mjs", "stale"]]);
});

test("the newest record wins", () => {
  const f = fixture(["a.mjs", "b.mjs"], {
    "audits/2026-12-01-audit.json": record([finding("A", "a.mjs")]),
    "audits/2026-12-02-audit-2.json": record([finding("B", "b.mjs")]),
  });
  assert.deepEqual(paths(buildWorklist(f.repo, {})), ["b.mjs", "a.mjs"]);
});

test("the newest record is the one with the highest run id, not the highest number", () => {
  const withId = (runId, findings) => JSON.stringify({ schema: 1, runId, findings });
  const f = fixture(["a.mjs", "b.mjs"], {
    "audits/2026-12-09-audit.json": withId("20261209T150000Z-aaaa", [finding("B", "b.mjs")]),
    "audits/2026-12-09-audit-2.json": withId("20261209T080000Z-aaaa", [finding("A", "a.mjs")]),
  });
  assert.deepEqual(paths(buildWorklist(f.repo, {})), ["b.mjs", "a.mjs"]);
});

const capture = async (argv) => {
  let out = "";
  let err = "";
  const o = console.log;
  const e = console.error;
  console.log = (...a) => (out += `${a.join(" ")}\n`);
  console.error = (...a) => (err += `${a.join(" ")}\n`);
  const cwd = process.cwd();
  try {
    return { code: await main(argv), out, err };
  } finally {
    console.log = o;
    console.error = e;
    process.chdir(cwd);
  }
};

test("CLI: a bare-array --numbers exits 2 and names the shape", async () => {
  const f = fixture(["a.mjs"]);
  process.chdir(f.repo);
  const r = await capture(["worklist", "--numbers", tmpFile([])]);
  assert.equal(r.code, 2);
  assert.ok(r.err.includes("{ schema: 1, commit, suites, files }"), r.err);
});

test("CLI: --findings prints JSON on stdout and the drop lines on stderr, exit 0", async () => {
  const f = fixture(["a.mjs"]);
  const numbers = f.numbers([row("a.mjs")]);
  process.chdir(f.repo);
  const r = await capture(["worklist", "--numbers", numbers, "--findings", tmpFile(["tests-sync:a.mjs", "docs-sync:x.md"])]);
  assert.equal(r.code, 0);
  assert.deepEqual(JSON.parse(r.out).map((e) => e.path), ["a.mjs"]);
  assert.ok(r.err.includes("docs-sync:x.md"), r.err);
});

test("explicit paths are never cut to the default limit", () => {
  const names = ["a.mjs", "b.mjs", "c.mjs", "d.mjs", "e.mjs", "f.mjs"];
  const f = fixture(names);
  const r = buildWorklist(f.repo, { paths: names });
  assert.deepEqual(paths(r), names);
  assert.deepEqual(r.dropped, []);
});

test("the audit filter keeps every open finding, carried-not-run among them: a resolved or refuted one does not reach the worklist", () => {
  const open = ["new", "still-open", "carried-unchanged", "carried-deferred", "carried-not-run"];
  const closed = ["resolved", "refuted"];
  assert.deepEqual([...open, ...closed].sort(), [...STATUSES].sort(), "a new status belongs on one of the two lists");
  // The closed ones cite the files that sort first by path, so only the findings can put the open ones ahead of them.
  const cites = [...closed, ...open].map((status, i) => ({ status, file: `${"abcdefg"[i]}.mjs` }));
  const f = fixture([...cites.map((c) => c.file), "h.mjs"], {
    "audits/2026-12-01-audit.json": record(cites.map(({ status, file }) => finding(status, file, [], { status }))),
  });
  const r = buildWorklist(f.repo, { limit: 8 });
  assert.deepEqual(r.entries.map((e) => [e.path, e.findings]), [
    ["c.mjs", ["new"]],
    ["d.mjs", ["still-open"]],
    ["e.mjs", ["carried-unchanged"]],
    ["f.mjs", ["carried-deferred"]],
    ["g.mjs", ["carried-not-run"]],
    ["a.mjs", []],
    ["b.mjs", []],
    ["h.mjs", []],
  ]);
});

test("a carried-not-run finding on a covered file lists that file and the path it cites, from the newest record and from --audit", () => {
  const carried = record([finding("F1", "a.mjs", ["README.md"], { status: "carried-not-run" })]);
  const covered = [row("a.mjs", [10, 10], [10, 10])];
  const expected = [["a.mjs", "covered", ["F1"]], ["README.md", "finding-only", ["F1"]]];
  const list = (r) => r.entries.map((e) => [e.path, e.state, e.findings]);

  const newest = fixture(["a.mjs"], { "README.md": "x\n", "audits/2026-12-01-audit.json": carried });
  assert.deepEqual(list(buildWorklist(newest.repo, { numbers: newest.numbers(covered) })), expected);

  const given = fixture(["a.mjs"], { "README.md": "x\n", "audits/2026-12-01-audit.json": record([]) });
  assert.deepEqual(list(buildWorklist(given.repo, { numbers: given.numbers(covered), audit: tmpFile(carried) })), expected);
});

test("--audit reads findings from the given record instead of the newest one, stripping a ./ prefix from cited paths", () => {
  const f = fixture(["a.mjs", "b.mjs", "c.mjs"], {
    "test/y.test.mjs": "t\n",
    "audits/2026-12-01-audit.json": record([finding("NEWEST", "c.mjs")]),
  });
  const audit = tmpFile(record([finding("G1", "./a.mjs", ["./test/y.test.mjs"]), finding("G2", "b.mjs", [], { dimensions: ["docs"] })]));
  const r = buildWorklist(f.repo, { audit });
  assert.deepEqual(paths(r).slice(0, 2), ["a.mjs", "test/y.test.mjs"]);
  assert.deepEqual(r.entries.find((e) => e.path === "a.mjs").findings, ["G1"]);
  assert.equal(r.entries.find((e) => e.path === "test/y.test.mjs").state, "finding-only");
  assert.ok(!r.entries.some((e) => e.findings.includes("NEWEST") || e.findings.includes("G2")));
  assert.ok(!r.entries.some((e) => e.path.startsWith("./")));
  usage(() => buildWorklist(f.repo, { audit: path.join(tmp(), "nope.json") }));
});

test("--limit: 0, a negative number, a fraction and a non-numeric string are refused", async () => {
  const f = fixture(["a.mjs"]);
  for (const limit of [0, -1, 1.5, NaN, "2"]) usage(() => buildWorklist(f.repo, { limit }));
  process.chdir(f.repo);
  for (const bad of ["0", "-1", "abc", "1.5", ""]) {
    // "-1" as a separate argv word reads as an unknown flag, so only the usage line is guaranteed there
    const r = await capture(["worklist", "--limit", bad]);
    assert.equal(r.code, 2, JSON.stringify(bad));
    assert.match(r.err, bad === "-1" ? /usage: / : /--limit must be a positive integer/, JSON.stringify(bad));
    assert.equal(r.out, "", JSON.stringify(bad));
  }
  const eq = await capture(["worklist", "--limit=-1"]);
  assert.equal(eq.code, 2);
  assert.match(eq.err, /--limit must be a positive integer/);
  assert.equal((await capture(["worklist", "--limit", "1"])).code, 0);
});

test("an explicit path that is not a plan source is dropped with a message, the others kept", async () => {
  const f = fixture(["a.mjs", "b.mjs"], { "README.md": "x\n" });
  const r = buildWorklist(f.repo, { paths: ["a.mjs", "README.md", "nope.mjs"] });
  assert.deepEqual(paths(r), ["a.mjs"]);
  assert.deepEqual(r.dropped, ['worklist: dropped "README.md": not a plan source', 'worklist: dropped "nope.mjs": not a plan source']);
  process.chdir(f.repo);
  const cli = await capture(["worklist", "b.mjs", "README.md"]);
  assert.equal(cli.code, 0);
  assert.deepEqual(JSON.parse(cli.out).map((e) => e.path), ["b.mjs"]);
  assert.ok(cli.err.includes('worklist: dropped "README.md": not a plan source'), cli.err);
});

// The grouped finding on files whose coverage is not current: its `file` is the tests plan, the files it stands for are in `cited`.
const stamp = (over = {}) =>
  finding("F9", ".tests-sync/plan.json", ["src/a.ts", "src/b.ts"], { severity: "Minor", key: "tests-stamp", standsFor: 2, ...over });
function stampFixture(findings) {
  const f = fixture(["src/a.ts", "src/b.ts", "src/c.ts"], {
    ".tests-sync/plan.json": PLAN.replace("*.mjs", "src/*.ts"),
    "audits/2026-12-01-audit.json": record(findings),
  });
  // The uncited source has the most churn, so only the finding puts the others ahead of it.
  fs.writeFileSync(path.join(f.repo, "src/c.ts"), "c2\n");
  commitAll(f.repo, "c2");
  return f;
}
const ids = (r) => Object.fromEntries(r.entries.map((e) => [e.path, e.findings]));

test("default mode lists the files a tests-stamp finding cites, not the tests plan it is filed on", () => {
  const f = stampFixture([stamp()]);
  assert.deepEqual(ids(buildWorklist(f.repo, {})), { "src/a.ts": ["F9"], "src/b.ts": ["F9"], "src/c.ts": [] });
  assert.deepEqual(paths(buildWorklist(f.repo, { limit: 2 })), ["src/a.ts", "src/b.ts"]);
});

test("default mode: a normal tests finding still contributes its file beside a stamp, and a resolved stamp adds nothing", () => {
  const both = stampFixture([stamp(), finding("F2", "src/c.ts")]);
  assert.deepEqual(ids(buildWorklist(both.repo, {})), { "src/a.ts": ["F9"], "src/b.ts": ["F9"], "src/c.ts": ["F2"] });
  const done = stampFixture([stamp({ status: "resolved" })]);
  assert.deepEqual(ids(buildWorklist(done.repo, {})), { "src/a.ts": [], "src/b.ts": [], "src/c.ts": [] });
});

test("--findings drops the tests-stamp key: it is not a tests-sync: key", () => {
  const f = fixture(["a.mjs"]);
  const r = buildWorklist(f.repo, { numbers: f.numbers([row("a.mjs")]), findings: tmpFile(["tests-stamp"]) });
  assert.deepEqual(r, { entries: [], dropped: ['worklist: dropped "tests-stamp": not a tests-sync: key'] });
});
