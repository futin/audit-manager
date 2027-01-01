import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import "./tmp-cleanup.mjs";
import { isFixturePath, isTestCodeFile, isTestFile, isTestSide } from "../test-paths.mjs";

const TEST_SIDE = [
  "skills/audit/test/fixture-tools/fake-git.mjs",
  "skills/audit/test/fixture-legacy/a.md",
  "client/src/__snapshots__/x.snap",
  "src/fixtures-x/a.js",
  "src/fixture-y/b.ts",
  "src/foo.test.ts",
  "src/foo.spec.tsx",
  "test/data/x.json",
  "pkg/testdata/a.txt",
  "src/__tests__/a.ts",
];
const SOURCE_SIDE = ["server/src/app.ts", "src/data/x.json", "skills/audit/census.mjs", "bin/tailnet.js", "src/testing.ts"];

test("isTestSide is true for test files, fixtures and snapshot/fixture-* dirs", () => {
  for (const p of TEST_SIDE) assert.equal(isTestSide(p), true, p);
});

test("isTestSide is false for ordinary source paths", () => {
  for (const p of SOURCE_SIDE) assert.equal(isTestSide(p), false, p);
});

test("isTestSide equals isTestFile || isFixturePath || snapshot/fixture-* segment", () => {
  for (const p of [...TEST_SIDE, ...SOURCE_SIDE]) {
    const dirs = p.split("/").slice(0, -1);
    const expected = isTestFile(p) || isFixturePath(p) || dirs.some((s) => s === "__snapshots__" || /^fixtures?-/.test(s));
    assert.equal(isTestSide(p), expected, p);
  }
});

test("isTestCodeFile: a .mts or .cts helper in a test folder is test code", () => {
  for (const p of ["test/helpers.mts", "test/setup.cts"]) assert.equal(isTestCodeFile(p), true, p);
});

// PR 2: the census will `await import()` tests-sync, so tests-sync reaching census.mjs back would deadlock the module graph.
// A static scan, as module-graph.test.mjs does.
const SKILLS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CENSUS = path.join(SKILLS, "audit", "census.mjs");

/** Absolute paths of the relative specifiers in `file`: static `import … from`, `export … from`, bare `import "…"` and literal `import("…")`. */
function relativeImports(file) {
  const src = fs.readFileSync(file, "utf8");
  const re = /^\s*(?:import|export)\b[^;]*?\bfrom\s*["'](\.[^"']*)["']|^\s*import\s*["'](\.[^"']*)["']|\bimport\(\s*["'](\.[^"']*)["']\s*\)/gm;
  return [...src.matchAll(re)].map((m) => path.resolve(path.dirname(file), m[1] ?? m[2] ?? m[3]));
}

/** Every file reachable from `roots` through relative imports, roots included. */
function reach(roots) {
  const seen = new Set();
  const stack = [...roots];
  while (stack.length) {
    const f = stack.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    stack.push(...relativeImports(f));
  }
  return seen;
}

test("the import scan follows relative imports transitively and sees the census through them", () => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR ?? "/tmp"), "graph-"));
  try {
    fs.writeFileSync(path.join(tmp, "a.mjs"), 'import {\n  x,\n} from "./b.mjs";\n');
    fs.writeFileSync(path.join(tmp, "b.mjs"), 'export * from "./c.mjs";\n');
    fs.writeFileSync(path.join(tmp, "c.mjs"), 'const m = await import("./d.mjs");\n');
    fs.writeFileSync(path.join(tmp, "d.mjs"), "");
    assert.ok(reach([path.join(tmp, "a.mjs")]).has(path.join(tmp, "d.mjs")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("no tests-sync tool reaches the census through relative imports", () => {
  const toolsDir = path.join(SKILLS, "tests-sync", "tools");
  const roots = fs.readdirSync(toolsDir).filter((f) => f.endsWith(".mjs") && !f.endsWith(".test.mjs")).map((f) => path.join(toolsDir, f));
  assert.ok(roots.length >= 3, `tools found: ${roots.join(", ")}`);
  const reached = reach(roots);
  assert.ok(reached.has(path.join(SKILLS, "audit", "cli.mjs")), "the scan sees cli.mjs");
  assert.ok(!reached.has(CENSUS), `census.mjs reached: ${[...reached].join(", ")}`);
});

test("test-paths.mjs has no relative import at all", () => {
  assert.deepEqual(relativeImports(path.join(SKILLS, "audit", "test-paths.mjs")), []);
});
