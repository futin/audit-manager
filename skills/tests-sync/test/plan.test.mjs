import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { PlanError, inScopeSources, isConfig, matchGlob, readPlan } from "../tools/plan.mjs";
import { makeRepo } from "./helpers.mjs";

const valid = { schema: 1, suites: [{ name: "a", command: "x {lcov}" }], sources: ["src/**/*.js"] };

function repoWithPlan(plan) {
  return makeRepo({ ".tests-sync/plan.json": typeof plan === "string" ? plan : JSON.stringify(plan) });
}

test("readPlan returns null when the plan file is absent", () => {
  assert.equal(readPlan(makeRepo({ "a.txt": "x" })), null);
});

test("readPlan fills the defaults", () => {
  const plan = readPlan(repoWithPlan(valid));
  assert.deepEqual(plan.threshold, { lines: 80, branches: 70 });
  assert.deepEqual(plan.exclude, []);
  assert.deepEqual(plan.config, []);
  assert.deepEqual(plan.sources, ["src/**/*.js"]);
  assert.deepEqual(plan.suites, [{ name: "a", command: "x {lcov}" }]);
});

test("readPlan merges a partial threshold and keeps a full one", () => {
  assert.deepEqual(readPlan(repoWithPlan({ ...valid, threshold: { lines: 60 } })).threshold, { lines: 60, branches: 70 });
  assert.deepEqual(readPlan(repoWithPlan({ ...valid, threshold: { lines: 90, branches: 50 } })).threshold, { lines: 90, branches: 50 });
});

test("readPlan keeps setup, exclude and config", () => {
  const plan = readPlan(repoWithPlan({ ...valid, setup: "pnpm i", exclude: ["src/gen/**"], config: ["jest.config.js"] }));
  assert.equal(plan.setup, "pnpm i");
  assert.deepEqual(plan.exclude, ["src/gen/**"]);
  assert.deepEqual(plan.config, ["jest.config.js"]);
});

function suiteWith(extra) {
  return { ...valid, suites: [{ name: "a", command: "x {lcov}", ...extra }] };
}

test("suite tests and scoped are optional and kept when valid", () => {
  const [full] = readPlan(repoWithPlan(suiteWith({ tests: ["test/**/*.test.mjs"], scoped: "node --test {files}" }))).suites;
  assert.deepEqual(full.tests, ["test/**/*.test.mjs"]);
  assert.equal(full.scoped, "node --test {files}");
  const [bare] = readPlan(repoWithPlan(valid)).suites;
  assert.equal("tests" in bare, false);
  assert.equal("scoped" in bare, false);
});

test("scoped needs {files} exactly once", () => {
  for (const scoped of ["node --test", "node --test {files} {files}"]) {
    assert.throws(() => readPlan(repoWithPlan(suiteWith({ scoped }))), (e) => e instanceof PlanError && e.message.includes("scoped must contain {files} exactly once"));
  }
});

test("scoped may not carry {lcov}", () => {
  assert.throws(
    () => readPlan(repoWithPlan(suiteWith({ scoped: "node --test {files} {lcov}" }))),
    (e) => e instanceof PlanError && e.message.includes("scoped must not contain {lcov}"),
  );
});

test("tests must be a non-empty string array", () => {
  for (const tests of ["x", [1]]) {
    assert.throws(() => readPlan(repoWithPlan(suiteWith({ tests }))), (e) => e instanceof PlanError && e.message.includes("tests must be an array of non-empty strings"));
  }
  assert.throws(() => readPlan(repoWithPlan(suiteWith({ tests: [] }))), (e) => e instanceof PlanError && e.message.includes("tests must not be empty"));
});

test("readPlan keeps a positive integer timeoutMinutes and leaves it out when absent", () => {
  assert.equal(readPlan(repoWithPlan({ ...valid, timeoutMinutes: 5 })).timeoutMinutes, 5);
  assert.equal("timeoutMinutes" in readPlan(repoWithPlan(valid)), false);
});

const malformed = {
  "invalid JSON": "{ nope",
  "schema 2": { ...valid, schema: 2 },
  "empty suites": { ...valid, suites: [] },
  "suite without a name": { ...valid, suites: [{ command: "x {lcov}" }] },
  "duplicate suite names": { ...valid, suites: [{ name: "a", command: "x {lcov}" }, { name: "a", command: "y {lcov}" }] },
  "command without {lcov}": { ...valid, suites: [{ name: "a", command: "x" }] },
  "command with {lcov} twice": { ...valid, suites: [{ name: "a", command: "x {lcov} {lcov}" }] },
  "sources missing": { schema: 1, suites: valid.suites },
  "sources empty": { ...valid, sources: [] },
  "threshold.lines 120": { ...valid, threshold: { lines: 120 } },
  "threshold.lines -1": { ...valid, threshold: { lines: -1 } },
};
for (const [name, plan] of Object.entries(malformed)) {
  test(`readPlan throws PlanError for ${name}`, () => {
    const dir = repoWithPlan(plan);
    assert.throws(() => readPlan(dir), (err) => err instanceof PlanError && err.message.length > 0 && !err.message.includes("\n"));
  });
}

test("readPlan accepts the inclusive threshold bounds 0 and 100", () => {
  assert.deepEqual(readPlan(repoWithPlan({ ...valid, threshold: { lines: 0, branches: 100 } })).threshold, { lines: 0, branches: 100 });
});

// Each refusal with the message it must carry, so a check that stops firing cannot hide behind an earlier one.
const refusals = {
  "threshold.branches 101": [{ ...valid, threshold: { branches: 101 } }, /^threshold\.branches must be a number from 0 to 100$/],
  "threshold as an array": [{ ...valid, threshold: [80] }, /^threshold must be an object$/],
  "threshold as a string": [{ ...valid, threshold: "80" }, /^threshold must be an object$/],
  "setup as a number": [{ ...valid, setup: 1 }, /^setup must be a string$/],
  "timeoutMinutes 0": [{ ...valid, timeoutMinutes: 0 }, /^timeoutMinutes must be a positive integer$/],
  "timeoutMinutes as a string": [{ ...valid, timeoutMinutes: "5" }, /^timeoutMinutes must be a positive integer$/],
  "timeoutMinutes 1.5": [{ ...valid, timeoutMinutes: 1.5 }, /^timeoutMinutes must be a positive integer$/],
  "a top-level array": [[valid], /^plan\.json must be a JSON object$/],
  "a literal null": ["null", /^plan\.json must be a JSON object$/],
  "an empty source pattern": [{ ...valid, sources: [""] }, /^sources must be an array of non-empty strings$/],
  "an empty exclude pattern": [{ ...valid, exclude: [""] }, /^exclude must be an array of non-empty strings$/],
  "config as a string": [{ ...valid, config: "jest.config.js" }, /^config must be an array of non-empty strings$/],
  "an empty config pattern": [{ ...valid, config: [""] }, /^config must be an array of non-empty strings$/],
  "a non-string config entry": [{ ...valid, config: [1] }, /^config must be an array of non-empty strings$/],
};
for (const [name, [plan, message]] of Object.entries(refusals)) {
  test(`readPlan refuses ${name}`, () => {
    const dir = repoWithPlan(plan);
    assert.throws(() => readPlan(dir), (err) => err instanceof PlanError && message.test(err.message));
  });
}

test("readPlan refuses a plan.json that exists but cannot be read, rather than reading it as absent", () => {
  const dir = makeRepo({ "a.txt": "x" });
  fs.mkdirSync(path.join(dir, ".tests-sync", "plan.json"), { recursive: true });
  assert.throws(() => readPlan(dir), (err) => err instanceof PlanError && /^cannot read \.tests-sync\/plan\.json: /.test(err.message));
});

test("PlanError names the offending field", () => {
  const dir = repoWithPlan({ ...valid, suites: [{ name: "a", command: "x" }] });
  assert.throws(() => readPlan(dir), /suite "a": command must contain \{lcov\} exactly once/);
  assert.ok(fs.existsSync(path.join(dir, ".tests-sync/plan.json")));
});

test("matchGlob", () => {
  assert.equal(matchGlob("src/a.js", "src/**/*.js"), true);
  assert.equal(matchGlob("src/x/y/a.js", "src/**/*.js"), true);
  assert.equal(matchGlob("lib/a.js", "src/**/*.js"), false);
  assert.equal(matchGlob("client/src/a/b.tsx", "client/src/**/*.{ts,tsx}"), true);
  assert.equal(matchGlob("client/src/a.css", "client/src/**/*.{ts,tsx}"), false);
  assert.equal(matchGlob("bin/a.js", "bin/*.js"), true);
  assert.equal(matchGlob("bin/x/a.js", "bin/*.js"), false);
  assert.equal(matchGlob("src/gen/b.js", "src/gen/**"), true);
  assert.equal(matchGlob("src/ab.js", "src/a?.js"), true);
  assert.equal(matchGlob("src/a.js", "src/a?.js"), false);
  assert.equal(matchGlob("srcXa.js", "src.a.js"), false);
});

test("matchGlob: a ** that does not start a segment crosses directories, and a { with no } is literal", () => {
  assert.equal(matchGlob("src/ab/c/d.js", "src/a**.js"), true);
  assert.equal(matchGlob("src/ab/c/d.js", "src/a**d.js"), true);
  assert.equal(matchGlob("src/a.js", "src/a**.js"), true);
  assert.equal(matchGlob("src/x/a.js", "src/a**.js"), false);
  assert.equal(matchGlob("src/{a.js", "src/{a.js"), true);
  assert.equal(matchGlob("src/a.js", "src/{a.js"), false);
  assert.equal(matchGlob("src/{a,b.js", "src/{a,b.js"), true);
  assert.equal(matchGlob("src/b.js", "src/{a,b.js"), false);
});

test("inScopeSources applies sources, exclude and the test-side rule, sorted", () => {
  const tracked = ["src/a.js", "src/a.test.js", "src/gen/b.js", "src/test/h.js", "lib/c.js"];
  assert.deepEqual(inScopeSources(tracked, { sources: ["src/**/*.js"], exclude: ["src/gen/**"] }), ["src/a.js"]);
  assert.deepEqual(inScopeSources(["z.js", "a.js"], { sources: ["*.js"], exclude: [] }), ["a.js", "z.js"]);
});

test("readPlan refuses a symlinked plan, and its error holds none of the target's text", () => {
  const root = makeRepo({ "a.txt": "x" });
  const secret = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "outside-")), "secret");
  fs.writeFileSync(secret, "not-a-real-value\n");
  fs.mkdirSync(path.join(root, ".tests-sync"));
  fs.symlinkSync(secret, path.join(root, ".tests-sync", "plan.json"));
  assert.throws(() => readPlan(root), (err) => {
    assert.ok(err instanceof PlanError);
    assert.match(err.message, /^cannot read \.tests-sync\/plan\.json: not a regular file in the repo$/);
    assert.doesNotMatch(err.message, /not-a-rea/);
    return true;
  });
});

test("isConfig: a glob entry matches as a glob, an exact path only itself; no config matches nothing", () => {
  assert.equal(isConfig("packages/a/jest.config.js", ["**/jest.config.*"]), true);
  assert.equal(isConfig("package.json", ["jest.config.js", "package.json"]), true);
  assert.equal(isConfig("web/package.json", ["package.json"]), false);
  assert.equal(isConfig("package.json", undefined), false);
});
