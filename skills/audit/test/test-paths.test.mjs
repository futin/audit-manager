import assert from "node:assert/strict";
import { test } from "node:test";

import { isFixturePath, isTestFile, isTestSide } from "../test-paths.mjs";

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
