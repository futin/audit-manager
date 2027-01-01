import assert from "node:assert/strict";
import { test } from "node:test";

import {
  extractRelativeSpecifiers, hasLineBreak, importCandidates, isDocFile, isDocPath, isRelativeSpecifier, isSourceFile, oneLine, resolveRelativeImport,
  sourceStem, testStem,
} from "../source-paths.mjs";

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

test("isRelativeSpecifier: `.`, `..` and what starts with ./ or ../, not a package or a dotted name", () => {
  for (const spec of [".", "..", "./", "../", "./a", "../a", "./.."]) assert.equal(isRelativeSpecifier(spec), true, spec);
  for (const spec of ["react", ".hidden", "...", "..a", "/abs", "@/lib", ""]) assert.equal(isRelativeSpecifier(spec), false, spec);
});

test("extractRelativeSpecifiers finds `.` and `..`, a directory's index file, in every import form", () => {
  const src = 'import {a} from ".."; import b from "."; export * from "./c"; require(".."); import(".")';
  assert.deepEqual(extractRelativeSpecifiers(src).sort(), [".", ".", "..", "..", "./c"]);
  assert.deepEqual(extractRelativeSpecifiers('import a from "react"; import b from ".hidden"; import c from "...";'), []);
});

test("resolveRelativeImport gives a directory specifier its index file, never the file beside the directory", () => {
  const files = new Set(["src.ts", "src/index.ts", "src/a.ts", "src/a/index.ts"]);
  for (const [spec, expected] of [
    [".", "src/a/index.ts"], ["./", "src/a/index.ts"], ["..", "src/index.ts"], ["../", "src/index.ts"], ["./..", "src/index.ts"],
    ["../a", "src/a.ts"], ["../a/", "src/a/index.ts"],
  ]) {
    assert.equal(resolveRelativeImport("src/a/b.ts", spec, files), expected, spec);
  }
  assert.equal(resolveRelativeImport("src/a/b.ts", "..", new Set(["src.ts", "src/a.ts"])), null);
});

test("importCandidates: the path as written, the emitted extension's sources, each extension, then the index files", () => {
  assert.deepEqual(importCandidates("src/a.js", "./a.js", [".ts", ".tsx"]), [
    "src/a.js", "src/a.ts", "src/a.tsx", "src/a.js.ts", "src/a.js.tsx", "src/a.js/index.ts", "src/a.js/index.tsx",
  ]);
  assert.deepEqual(importCandidates("src", "..", [".ts", ".tsx"]), ["src/index.ts", "src/index.tsx"]);
});

test("oneLine writes each line break visibly and hasLineBreak finds each one", () => {
  for (const [raw, shown] of [
    ["\n", "\\n"], ["\r", "\\r"], ["\v", "\\v"], ["\f", "\\f"], ["\u0085", "\\u0085"], ["\u2028", "\\u2028"], ["\u2029", "\\u2029"], ["\r\n", "\\r\\n"],
  ]) {
    assert.equal(oneLine(`a${raw}b${raw}`), `a${shown}b${shown}`, shown);
    assert.equal(hasLineBreak(`a${raw}b`), true, shown);
    assert.equal(hasLineBreak(`a${raw}b`), true, `${shown}, asked again`);
  }
  assert.equal(oneLine("a b"), "a b");
  assert.equal(hasLineBreak("a b\tc"), false);
});

test("isSourceFile: .mts and .cts files are source, their tests are not", () => {
  for (const p of ["src/index.mts", "src/c.cts"]) assert.equal(isSourceFile(p), true, p);
  assert.equal(isSourceFile("src/a.test.mts"), false);
});

test("resolveRelativeImport: an emitted .mjs or .cjs name finds its .mts or .cts source, and a real file with that name wins", () => {
  assert.equal(resolveRelativeImport("src/a.mts", "./b.mjs", new Set(["src/b.mts"])), "src/b.mts");
  assert.equal(resolveRelativeImport("src/a.cts", "./b.cjs", new Set(["src/b.cts"])), "src/b.cts");
  assert.equal(resolveRelativeImport("src/a.mts", "./b.mjs", new Set(["src/b.mts", "src/b.mjs"])), "src/b.mjs");
});

test("resolveRelativeImport: .cjs, .mts and .cts are tried last for a specifier with no extension", () => {
  for (const ext of [".cjs", ".mts", ".cts"]) assert.equal(resolveRelativeImport("src/a.ts", "./b", new Set([`src/b${ext}`])), `src/b${ext}`, ext);
  assert.equal(resolveRelativeImport("src/a.ts", "./b", new Set(["src/b.cjs", "src/b.mts", "src/b.cts", "src/b.mjs"])), "src/b.mjs");
});
