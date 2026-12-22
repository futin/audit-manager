import assert from "node:assert/strict";
import { test } from "node:test";

import { isDocFile, isDocPath, sourceStem, testStem } from "../source-paths.mjs";

test("isDocPath: a README at any depth or markdown under a docs/ dir, ignored doc dirs included", () => {
  for (const p of ["README.md", "pkg/readme.markdown", "docs/a.md", "docs/superpowers/specs/x.md"]) assert.equal(isDocPath(p), true, p);
  for (const p of ["src/notes.md", "docs/a.png", "README.txt"]) assert.equal(isDocPath(p), false, p);
});

test("isDocFile: a doc path outside the ignored doc dirs", () => {
  assert.equal(isDocFile("docs/a.md"), true);
  for (const p of ["docs/superpowers/specs/x.md", "pkg/docs/superpowers/README.md"]) assert.equal(isDocFile(p), false, p);
});

test("testStem: the name before .test/.spec, null for any other basename", () => {
  assert.equal(testStem("src/foo.test.ts"), "foo");
  assert.equal(testStem("src/foo.ts"), null);
});

test("sourceStem: the basename without its last extension", () => {
  assert.equal(sourceStem("src/foo.bar.ts"), "foo.bar");
  assert.equal(sourceStem("Makefile"), "Makefile");
});
