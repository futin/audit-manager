import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { gate, git as runGit, measure, snapshot } from "../tools/tests-sync.mjs";
import { shellQuote as q } from "../../audit/shell-quote.mjs";
import { commitAll, git, makeRepo } from "./helpers.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(HERE, "fake-suite.mjs");
const CLI = path.join(HERE, "..", "tools", "tests-sync.mjs");
const PASS = "tests-sync: 1 changed source(s) covered";
const RULE3 = "tests-sync: tests, config or plan changed without a re-stamp";
const RULE4 = "tests-sync: stamp does not match this tree — take the base and re-stamp";

const scratch = [];
after(() => {
  for (const d of scratch) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tests-sync-g-")));
  scratch.push(d);
  return d;
};
const lcov = (file, hit, n = 10) => [`SF:${file}`, ...Array.from({ length: n }, (_, i) => `DA:${i + 1},${i < hit ? 1 : 0}`), "end_of_record", ""].join("\n");
const write = (repo, p, text) => {
  fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true });
  fs.writeFileSync(path.join(repo, p), text);
};
const edit = (repo, p, text) => {
  write(repo, p, text);
  commitAll(repo, `edit ${p}`);
};
const stampIt = async (repo) => assert.equal((await measure(repo, { stamp: true })).exitCode, 0);

// A repo on `main`, stamped: src/a.js and src/b.js with the given coverage (hits out of 10 lines), then a branch `feat`. `lcovFile` is rewritable by tests.
async function fixture({ a = 10, b = 10, config = [] } = {}) {
  const dir = tmp();
  const lcovFile = path.join(dir, "cov.info");
  const set = (ha, hb) => fs.writeFileSync(lcovFile, lcov("src/a.js", ha) + lcov("src/b.js", hb) + lcov("src/c.js", 10));
  set(a, b);
  const plan = { schema: 1, suites: [{ name: "unit", command: `node ${q(FAKE)} ${q(lcovFile)} {lcov}` }], sources: ["src/**/*.js"], config };
  const repo = makeRepo({ ".tests-sync/plan.json": JSON.stringify(plan), "src/a.js": "a\n", "src/b.js": "b\n", "src/a.test.js": "t\n", "cfg.json": "{}\n" });
  git(repo, "branch", "-M", "main");
  await stampIt(repo);
  git(repo, "checkout", "-q", "-b", "feat");
  return { repo, set, lcovFile };
}
const lines = (repo, o = {}) => gate(repo, { base: "main", ...o });

test("a changed below, stale and unmeasured source each fail; a changed covered source passes", async () => {
  const f = await fixture();
  f.set(10, 10);
  edit(f.repo, "src/a.js", "a2\n");
  await stampIt(f.repo);
  assert.deepEqual(await lines(f.repo), { exitCode: 0, lines: [PASS] });

  const below = await fixture();
  below.set(7, 10);
  edit(below.repo, "src/a.js", "a2\n");
  await stampIt(below.repo);
  const r = await lines(below.repo);
  assert.equal(r.exitCode, 1);
  assert.equal(r.lines.length, 1);
  assert.match(r.lines[0], /^src\/a\.js {2}below {2}70% \/ n\/a/);

  const stale = await fixture();
  edit(stale.repo, "src/a.js", "a2\n");
  const s = await lines(stale.repo);
  assert.equal(s.exitCode, 1);
  assert.match(s.lines[0], /^src\/a\.js {2}stale {2}100% \/ n\/a/);

  const fresh = await fixture();
  edit(fresh.repo, "src/c.js", "c\n");
  const u = await lines(fresh.repo);
  assert.equal(u.exitCode, 1);
  assert.match(u.lines[0], /^src\/c\.js {2}unmeasured/);
});

test("a changed below source at 796/1000 prints below 79% / n/a with its first five uncovered ranges", async () => {
  const f = await fixture();
  const lcovFile = JSON.parse(fs.readFileSync(path.join(f.repo, ".tests-sync/plan.json"), "utf8")).suites[0].command.match(/'([^']*cov\.info)'/)[1];
  // 204 odd lines (1, 3, ..., 407) unhit leaves 796 of 1000 hit.
  const das = Array.from({ length: 1000 }, (_, i) => `DA:${i + 1},${(i + 1) % 2 === 1 && i + 1 <= 407 ? 0 : 1}`);
  fs.writeFileSync(lcovFile, `SF:src/a.js\n${das.join("\n")}\nend_of_record\n${lcov("src/b.js", 10)}`);
  edit(f.repo, "src/a.js", "a2\n");
  await stampIt(f.repo);
  const r = await lines(f.repo);
  assert.equal(r.exitCode, 1);
  assert.equal(r.lines[0], "src/a.js  below  79% / n/a  1,3,5,7,9");
});

test("a source below on branches alone fails with its branch percentage in the row", async () => {
  const f = await fixture();
  // Every line hit, one of three branches taken.
  const branches = "BRDA:4,0,0,1\nBRDA:4,0,1,0\nBRDA:7,1,0,0\nend_of_record";
  fs.writeFileSync(f.lcovFile, lcov("src/a.js", 10).replace("end_of_record", branches) + lcov("src/b.js", 10));
  edit(f.repo, "src/a.js", "a2\n");
  await stampIt(f.repo);
  const r = await lines(f.repo);
  assert.equal(r.exitCode, 1);
  assert.equal(r.lines[0], "src/a.js  below  100% / 33%  4,7");
});

test("an uncovered file outside the diff prints info and passes", async () => {
  const f = await fixture({ b: 5 });
  edit(f.repo, "src/a.js", "a2\n");
  await stampIt(f.repo);
  const r = await lines(f.repo);
  assert.equal(r.exitCode, 0);
  assert.equal(r.lines[0], PASS);
  assert.equal(r.lines.length, 2);
  assert.match(r.lines[1], /^info: src\/b\.js {2}below/);
});

test("a changed test file needs a re-stamp; so does a deleted one and a renamed config", async () => {
  const f = await fixture();
  edit(f.repo, "src/a.test.js", "t2\n");
  assert.deepEqual(await lines(f.repo), { exitCode: 1, lines: [RULE3] });
  await stampIt(f.repo);
  assert.deepEqual(await lines(f.repo), { exitCode: 0, lines: ["tests-sync: 0 changed source(s) covered"] });

  const d = await fixture();
  git(d.repo, "rm", "-q", "src/a.test.js");
  commitAll(d.repo, "rm test");
  assert.deepEqual(await lines(d.repo), { exitCode: 1, lines: [RULE3] });

  const c = await fixture({ config: ["cfg.json"] });
  git(c.repo, "mv", "cfg.json", "cfg2.json");
  commitAll(c.repo, "mv config");
  assert.deepEqual(await lines(c.repo), { exitCode: 1, lines: [RULE3] });
});

test("usage errors: exit 2 and the exact line", async () => {
  const noPlan = makeRepo({ "a.txt": "x" });
  const want = "no .tests-sync/plan.json — run /tests-sync to bootstrap one";
  assert.deepEqual(await gate(noPlan, { base: "HEAD" }), { exitCode: 2, lines: [want] });
  const outside = tmp();
  assert.deepEqual(await gate(outside, { base: "HEAD" }), { exitCode: 2, lines: ["not a git repository"] });
  const bad = makeRepo({ ".tests-sync/plan.json": "{" });
  const r = await gate(bad, { base: "HEAD" });
  assert.equal(r.exitCode, 2);
  assert.match(r.lines[0], /^tests-sync: plan\.json: /);
  const f = await fixture();
  assert.deepEqual(await lines(f.repo, { base: "nope" }), { exitCode: 2, lines: ["cannot resolve nope"] });

  const run = (cwd, ...args) => spawnSync("node", [CLI, ...args], { cwd, encoding: "utf8" });
  const a = run(noPlan, "check");
  assert.deepEqual([a.status, a.stderr.trim(), a.stdout], [2, want, ""]);
  const b = run(bad, "measure");
  assert.equal(b.status, 2);
  assert.match(b.stderr, /^tests-sync: plan\.json: /);
  const c = run(f.repo, "check", "--measure");
  assert.equal(c.status, 2);
  assert.match(c.stderr, /^usage: /);
  const d = run(f.repo, "check", "--base");
  assert.equal(d.status, 2);
  assert.match(d.stderr, /^usage: /);
  assert.equal(run(f.repo, "check", "--bogus").status, 2);
  const e = run(bad, "check", "--base", "HEAD");
  assert.equal(e.status, 2);
  assert.match(e.stderr, /^tests-sync: plan\.json: /);
});

test("plain check prints the table from the stamp and runs no suite", async () => {
  const dir = tmp();
  const marker = path.join(dir, "ran");
  const plan = { schema: 1, suites: [{ name: "unit", command: `touch ${q(marker)} {lcov}` }], sources: ["src/**/*.js"] };
  const repo = makeRepo({ ".tests-sync/plan.json": JSON.stringify(plan), "src/a.js": "a\n" });
  const r = spawnSync("node", [CLI, "check"], { cwd: repo, encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^src\/a\.js {2}unmeasured \(no-snapshot\)/);
  assert.match(r.stdout, /0\/1 covered/);
  assert.equal(fs.existsSync(marker), false);
});

test("--measure needs no snapshot: a covered changed source passes, a below one fails", async () => {
  const dir = tmp();
  const lcovFile = path.join(dir, "cov.info");
  const plan = { schema: 1, suites: [{ name: "unit", command: `node ${q(FAKE)} ${q(lcovFile)} {lcov}` }], sources: ["src/**/*.js"] };
  const repo = makeRepo({ ".tests-sync/plan.json": JSON.stringify(plan), "src/a.js": "a\n", "src/b.js": "b\n" });
  git(repo, "branch", "-M", "main");
  git(repo, "checkout", "-q", "-b", "feat");
  fs.writeFileSync(lcovFile, lcov("src/a.js", 10) + lcov("src/b.js", 3));
  edit(repo, "src/a.js", "a2\n");
  assert.deepEqual((await lines(repo, { measure: true })).lines.slice(0, 1), [PASS]);
  assert.match((await lines(repo, { measure: true })).lines[1], /^info: src\/b\.js {2}below/);
  edit(repo, "src/b.js", "b2\n");
  const r = await lines(repo, { measure: true });
  assert.equal(r.exitCode, 1);
  assert.match(r.lines[0], /^src\/b\.js {2}below {2}30% \/ n\/a/);
});

test("an unreadable snapshot fails with its own line, even with no changed sources", async () => {
  const f = await fixture();
  edit(f.repo, ".tests-sync/snapshot.json", "{");
  const r = await lines(f.repo);
  assert.equal(r.exitCode, 1);
  assert.equal(r.lines.length, 1);
  assert.match(r.lines[0], /^tests-sync: snapshot unreadable — /);
});

test("two PRs: the silent stale stamp is caught by rule 4 only, and a re-stamp fixes it", async () => {
  const f = await fixture();
  const { repo } = f;
  git(repo, "checkout", "-q", "main");
  git(repo, "branch", "-D", "feat");
  git(repo, "checkout", "-q", "-b", "a");
  edit(repo, "src/a.js", "a2\n");
  await stampIt(repo);
  git(repo, "checkout", "-q", "main");
  git(repo, "checkout", "-q", "-b", "b");
  edit(repo, "src/b.js", "b2\n");
  await stampIt(repo);
  git(repo, "checkout", "-q", "main");
  git(repo, "merge", "-q", "--squash", "a");
  git(repo, "commit", "-q", "-m", "squash a");
  git(repo, "checkout", "-q", "b");
  const merge = spawnSync("git", ["merge", "main", "-m", "merge main"], { cwd: repo, encoding: "utf8" });
  assert.notEqual(merge.status, 0, "snapshot.json should conflict");
  git(repo, "checkout", "--ours", ".tests-sync/snapshot.json");
  commitAll(repo, "merge main");
  assert.deepEqual(await lines(repo), { exitCode: 1, lines: [RULE4] });
  await stampIt(repo);
  assert.deepEqual(await lines(repo), { exitCode: 0, lines: [PASS] });
});

test("--measure with a failing suite fails with the suite's own line, through gate and the CLI", async () => {
  const dir = tmp();
  const lcovFile = path.join(dir, "cov.info");
  fs.writeFileSync(lcovFile, lcov("src/a.js", 10));
  const plan = { schema: 1, suites: [{ name: "unit", command: `node ${q(FAKE)} ${q(lcovFile)} {lcov} 1` }], sources: ["src/**/*.js"] };
  const repo = makeRepo({ ".tests-sync/plan.json": JSON.stringify(plan), "src/a.js": "a\n" });
  git(repo, "branch", "-M", "main");
  git(repo, "checkout", "-q", "-b", "feat");
  edit(repo, "src/a.js", "a2\n");
  const want = "tests-sync: suite unit failed: exit 1";
  const r = await lines(repo, { measure: true });
  assert.notEqual(r.exitCode, 0);
  assert.ok(r.lines.includes(want), r.lines.join("\n"));
  const c = spawnSync("node", [CLI, "check", "--base", "main", "--measure"], { cwd: repo, encoding: "utf8" });
  assert.notEqual(c.status, 0);
  assert.ok(c.stdout.split("\n").includes(want), c.stdout);
});

test("a base with no merge base with HEAD exits 2 with its own line", async () => {
  const f = await fixture();
  git(f.repo, "checkout", "-q", "--orphan", "island");
  commitAll(f.repo, "unrelated root");
  git(f.repo, "checkout", "-q", "feat");
  assert.deepEqual(await lines(f.repo, { base: "island" }), { exitCode: 2, lines: ["no merge base with island"] });
});

test("a diff git cannot produce exits 2 with cannot diff against <base>", async () => {
  const f = await fixture();
  const run = (repo, args) => (args[0] === "diff" ? null : runGit(repo, args));
  assert.deepEqual(await lines(f.repo, { git: run }), { exitCode: 2, lines: ["cannot diff against main"] });
});

test("--measure runs no suite when the diff touches no source, test, config or plan file, and runs them when it does", async () => {
  const dir = tmp();
  const lcovFile = path.join(dir, "cov.info");
  fs.writeFileSync(lcovFile, lcov("src/a.js", 10));
  // The suite always fails, so a pass proves it never ran.
  const plan = { schema: 1, suites: [{ name: "unit", command: `node ${q(FAKE)} ${q(lcovFile)} {lcov} 1` }], sources: ["src/**/*.js"], config: ["cfg.json"] };
  const repo = makeRepo({ ".tests-sync/plan.json": JSON.stringify(plan), "src/a.js": "a\n", "src/a.test.js": "t\n", "cfg.json": "{}\n", "docs/a.md": "a\n" });
  git(repo, "branch", "-M", "main");
  git(repo, "checkout", "-q", "-b", "feat");
  edit(repo, "docs/a.md", "a2\n");
  edit(repo, "src/notes.txt", "outside the plan's sources\n");
  const skip = "tests-sync: no source, test, config or plan file changed — suites not run";
  assert.deepEqual(await lines(repo, { measure: true }), { exitCode: 0, lines: [skip] });
  const ran = "tests-sync: suite unit failed: exit 1";
  for (const [p, text] of [["src/a.test.js", "t2\n"], ["cfg.json", "{ }\n"], [".tests-sync/plan.json", JSON.stringify({ ...plan, threshold: { lines: 80 } })]]) {
    git(repo, "checkout", "-q", "main");
    git(repo, "checkout", "-q", "-B", "feat");
    edit(repo, p, text);
    const r = await lines(repo, { measure: true });
    assert.ok(r.lines.includes(ran), `${p}: ${r.lines.join("\n")}`);
  }
  // A deleted source still counts as a source change.
  git(repo, "checkout", "-q", "main");
  git(repo, "checkout", "-q", "-B", "feat");
  git(repo, "rm", "-q", "src/a.js");
  commitAll(repo, "drop a");
  assert.ok((await lines(repo, { measure: true })).lines.includes(ran));
});

test("a glob in the plan's config: the stamp records what it matches, and a change needs a re-stamp", async () => {
  const cfg = "packages/a/jest.config.js";
  const f = await fixture({ config: ["**/jest.config.*"] });
  edit(f.repo, cfg, "1\n");
  assert.deepEqual(await lines(f.repo), { exitCode: 1, lines: [RULE3] });
  await stampIt(f.repo);
  const { inputs } = JSON.parse(fs.readFileSync(path.join(f.repo, ".tests-sync/snapshot.json"), "utf8"));
  assert.equal(inputs[cfg], git(f.repo, "hash-object", cfg));
  assert.equal((await lines(f.repo)).exitCode, 0);

  edit(f.repo, cfg, "2\n");
  assert.deepEqual(snapshot(f.repo).files.map((x) => `${x.path} ${x.state}/${x.why}`), ["src/a.js stale/inputs", "src/b.js stale/inputs"]);
});

test("--measure runs the suites when the diff touches only a file a config glob matches", async () => {
  const f = await fixture({ config: ["**/jest.config.*"] });
  edit(f.repo, "packages/a/jest.config.js", "1\n");
  assert.deepEqual(await lines(f.repo, { measure: true }), { exitCode: 0, lines: ["tests-sync: 0 changed source(s) covered"] });
});
