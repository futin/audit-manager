import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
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

// The RegExp translation the matcher replaced, kept as the oracle for what a glob means. It backtracks, so it only ever sees small inputs here.
function globToRegExp(glob) {
  let re = "";
  let inBraces = false;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        const atSegmentStart = i === 0 || glob[i - 1] === "/";
        if (atSegmentStart && glob[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") re += "[^/]";
    else if (c === "{" && glob.indexOf("}", i) !== -1) {
      inBraces = true;
      re += "(?:";
    } else if (c === "}" && inBraces) {
      inBraces = false;
      re += ")";
    } else if (c === "," && inBraces) re += "|";
    else re += c.replace(/[.+^$()|[\]\\{}]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

// A fixed-seed generator (mulberry32), so a mismatch is the same pair on every run. `below(n)` is an integer in [0, n).
function seeded(seed) {
  let a = seed;
  return function below(n) {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
}

test("matchGlob agrees with the RegExp translation on generated globs and paths", () => {
  const tokens = ["a", "b", "/", ".", ",", "*", "**", "**/", "?", "{a,b}", "{a*,/b}", "{"];
  // No line breaks: `**` matches them, where the oracle's `.` does not.
  const alphabet = ["a", "b", "/", ".", ",", "{"];
  const below = seeded(1);
  const word = (from, length) => Array.from({ length }, () => from[below(from.length)]).join("");
  let matched = 0;
  let unmatched = 0;
  while (matched + unmatched < 40_000) {
    const glob = word(tokens, 1 + below(8));
    let oracle;
    try {
      oracle = globToRegExp(glob);
    } catch {
      continue;
    }
    const file = word(alphabet, below(11));
    const expected = oracle.test(file);
    assert.equal(matchGlob(file, glob), expected, `glob ${JSON.stringify(glob)} against path ${JSON.stringify(file)}`);
    if (expected) matched += 1;
    else unmatched += 1;
  }
  assert.ok(matched >= 1000, `only ${matched} pairs match`);
  assert.ok(unmatched >= 1000, `only ${unmatched} pairs do not match`);
});

test("matchGlob agrees with the RegExp translation where a brace, comma or **/ is placed to change its meaning", () => {
  const globs = ["}", "a,b}", "{a}}", "{a},b}", "{}", "a{,}b", "{**/,x}a", "{a,**/}b", "{a/**/,b}a", "a,**/b", "{**/b", "**/**/a", "***", "a/***/b"];
  const paths = ["", "a", "b", "}", "a}", "a,b}", "ab", "a/b", "/a", "/b", "x/a", "a/a", "xa", "a,/b", "a,x/b", "{b", "{/b", "a/x/a", "a/x/y/b", "a/b/a"];
  for (const glob of globs) {
    for (const file of paths) assert.equal(matchGlob(file, glob), globToRegExp(glob).test(file), `glob ${JSON.stringify(glob)} against path ${JSON.stringify(file)}`);
  }
});

test("matchGlob answers in bounded time for a glob with many wildcards", () => {
  for (const star of ["*a", "**a"]) {
    const code = `import { matchGlob } from ${JSON.stringify(new URL("../tools/plan.mjs", import.meta.url).href)};
process.stdout.write(String(matchGlob("a".repeat(200), ${JSON.stringify(star)}.repeat(12) + "b")));`;
    // A child, so a matcher that hangs fails this test instead of stopping the suite.
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL" });
    assert.equal(run.signal, null, `${star}: the match did not finish`);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, "false");
  }
});

test("a brace group inside a brace group is refused, by readPlan naming the field and by matchGlob", () => {
  for (const glob of ["src/{a,{b,c}}.js", "{a,{b}"]) {
    const plans = {
      sources: { ...valid, sources: [glob] },
      exclude: { ...valid, exclude: [glob] },
      config: { ...valid, config: [glob] },
      tests: suiteWith({ tests: [glob] }),
    };
    for (const [field, plan] of Object.entries(plans)) {
      const dir = repoWithPlan(plan);
      assert.throws(() => readPlan(dir), (err) => err instanceof PlanError && err.message.includes(field) && err.message.includes("nested braces"));
    }
    assert.throws(() => matchGlob("src/a.js", glob), (err) => err instanceof PlanError && err.message.includes("nested braces"));
  }
});

test("readPlan holds the globs of sources, exclude, config and every suite's tests to 20000 characters together", () => {
  const block = (c) => c.repeat(4000);
  const globs = () => ({ sources: [block("s")], exclude: [block("e")], config: [block("c")], first: [block("t")], second: [block("u")] });
  const planOf = ({ sources, exclude, config, first, second }) => ({
    ...valid,
    suites: [{ name: "a", command: "x {lcov}", tests: first }, { name: "b", command: "y {lcov}", tests: second }],
    sources,
    exclude,
    config,
  });
  assert.deepEqual(readPlan(repoWithPlan(planOf(globs()))).sources, [block("s")]);
  for (const field of ["exclude", "config", "second"]) {
    const over = globs();
    over[field].push("x");
    const dir = repoWithPlan(planOf(over));
    assert.throws(() => readPlan(dir), (err) => err instanceof PlanError && err.message === "the globs hold 20001 characters, the limit is 20000", field);
  }
});

const TOO_MANY_STEPS = "PlanError: the globs take too many steps to match";

// Runs `body` with plan.mjs's exports in a child, so a matcher with no bound fails the test instead of stopping the suite; returns what it wrote.
// The child records no coverage: under `--experimental-test-coverage` it would inherit NODE_V8_COVERAGE, which makes these 70 million steps about seven
// times slower and runs them into the timeout on a CI machine. The key is set to undefined, not left out, because spawnSync copies a missing one back in.
function inChild(body) {
  const code = `import { inScopeSources, isConfig } from ${JSON.stringify(new URL("../tools/plan.mjs", import.meta.url).href)};
const glob = "*".repeat(19990);
const paths = Array.from({ length: 2000 }, (_, i) => String(i).padStart(100, "a"));
try {
  ${body}
  process.stdout.write("no error");
} catch (err) {
  process.stdout.write(err.name + ": " + err.message);
}`;
  const env = { ...process.env, NODE_V8_COVERAGE: undefined };
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL", env });
  assert.equal(run.signal, null, "the match did not finish");
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
}

test("inScopeSources stops at the step budget", () => {
  assert.equal(inChild("inScopeSources(paths, { sources: [glob] });"), TOO_MANY_STEPS);
});

test("isConfig counts the steps of one config list across calls", () => {
  assert.equal(inChild("const config = [glob]; for (const p of paths) isConfig(p, config);"), TOO_MANY_STEPS);
});

test("the work after a path's last character counts too", () => {
  // One state for the whole path, then 19900 empty alternatives at its end.
  const late = `const late = "s/" + "?".repeat(9) + "{" + ",".repeat(19900) + "}";
const short = Array.from({ length: 5000 }, (_, i) => "s/" + String(i).padStart(9, "a"));`;
  assert.equal(inChild(`${late} inScopeSources(short, { sources: [late] });`), TOO_MANY_STEPS);
  assert.equal(inChild(`${late} const config = [late]; for (const p of short) isConfig(p, config);`), TOO_MANY_STEPS);
});

test("the step budget grows with the listing: an ordinary plan passes on 50000 long paths", () => {
  const sources = ["**/*.ts", "**/*.tsx", "**/*.js", "**/*.mjs", "packages/*/src/**/*.vue"];
  const exclude = ["dist", "build", "coverage", "generated", "vendor", "fixtures", "mocks", "stories", "e2e", "scripts"].map((dir) => `**/${dir}/**`);
  const paths = Array.from({ length: 50_000 }, (_, i) => `packages/scheduling/src/features/appointments/components/Item${String(i).padStart(6, "0")}.ts`);
  assert.equal(inScopeSources(paths, { sources, exclude }).length, paths.length);
  for (const p of paths) assert.equal(isConfig(p, exclude), false);
});

test("this repo's plan stays inside the step budget over 100000 paths", () => {
  const plan = readPlan(fileURLToPath(new URL("../../..", import.meta.url)));
  const shapes = [
    (n) => `skills/audit/census-part-${n}.mjs`,
    (n) => `skills/tests-sync/test/gate-${n}.test.mjs`,
    (n) => `server/src/board/board-${n}.service.ts`,
    (n) => `client/src/features/run/RunFindingList${n}.tsx`,
    (n) => `shared/plans-${n}.ts`,
    (n) => `test/client/features/coverage/CoverageFile${n}.test.tsx`,
    (n) => `site/design/mockups/html/Board${n}.html`,
    (n) => `report/2026-01-01-run-${n}/report.md`,
  ];
  const paths = Array.from({ length: 100_000 }, (_, i) => shapes[i % shapes.length](i));
  assert.ok(inScopeSources(paths, plan).length > 0);
  for (const p of paths) isConfig(p, plan.config);
});

test("every subcommand prints one line and exits 2 when the plan's globs pass the step budget", () => {
  const glob = "*".repeat(19990);
  const names = Array.from({ length: 60 }, (_, i) => `${String(i).padStart(150, "a")}.js`);
  const files = Object.fromEntries(names.map((name) => [name, "x\n"]));
  const planOf = (extra) => JSON.stringify({ schema: 1, suites: [{ name: "a", command: "true {lcov}" }], sources: ["*.js"], ...extra });
  const sourced = makeRepo({ ...files, ".tests-sync/plan.json": planOf({ sources: [glob] }) });
  const configured = makeRepo({ ".tests-sync/plan.json": planOf({ config: [glob] }) });
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(configured, name), text);
  const cli = fileURLToPath(new URL("../tools/tests-sync.mjs", import.meta.url));
  const cases = [
    [sourced, ["check"]],
    [sourced, ["check", "--base", "HEAD"]],
    [sourced, ["worklist"]],
    [sourced, ["measure"]],
    [configured, ["guard"]],
  ];
  for (const [repo, args] of cases) {
    const run = spawnSync(process.execPath, [cli, ...args], { cwd: repo, encoding: "utf8", timeout: 60_000 });
    const said = run.stderr.split("\n").filter((line) => line.includes("too many steps"));
    assert.deepEqual(said, ["tests-sync: plan.json: the globs take too many steps to match"], `${args.join(" ")}: ${run.stderr.slice(0, 2000)}`);
    assert.doesNotMatch(run.stderr, /^\s+at /m, args.join(" "));
    assert.equal(run.status, 2, args.join(" "));
  }
});
