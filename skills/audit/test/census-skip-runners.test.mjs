// Census gaps: the shared skip predicate, runner detection from pytest/go markers, and the fs-walk's symlink and size rules (a non-git repo).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { runCensus, shouldSkipFile } from "../census.mjs";
import { makeTmpRepo } from "./helpers.mjs";

function writeAt(dir, rel, content) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), content);
}

for (const [name, rel, expected] of [
  ["a lockfile at the root", "yarn.lock", true],
  ["a lockfile in a subfolder", "apps/web/pnpm-lock.yaml", true],
  ["a source file whose name only contains a lockfile name", "src/yarn.lock.ts", false],
  ["a binary extension", "assets/logo.png", true],
  ["a binary extension in capitals", "assets/LOGO.PNG", true],
  ["a source file whose name only contains a binary extension", "src/png.ts", false],
  ["a file under a skipped directory", "node_modules/pkg/index.js", true],
  ["an ordinary source file", "src/index.ts", false],
]) {
  test(`shouldSkipFile: ${name}`, () => {
    assert.equal(shouldSkipFile(rel), expected);
  });
}

for (const [name, files, runner, expected] of [
  ["pytest.ini", { "pytest.ini": "[pytest]\n" }, "pytest", true],
  ["conftest.py", { "conftest.py": "import pytest\n" }, "pytest", true],
  ["go.mod with a _test.go file", { "go.mod": "module x\n", "pkg/a_test.go": "package pkg\n" }, "go", true],
  ["go.mod without any _test.go file", { "go.mod": "module x\n", "pkg/a.go": "package pkg\n" }, "go", false],
  ["a _test.go file without go.mod", { "pkg/a_test.go": "package pkg\n" }, "go", false],
]) {
  test(`tests.runners: ${name} ${expected ? "adds" : "does not add"} ${runner}`, () => {
    const { dir } = makeTmpRepo({
      mutate: (repoDir) => {
        for (const [rel, content] of Object.entries(files)) writeAt(repoDir, rel, content);
      },
    });
    assert.equal(runCensus(dir).tests.runners.includes(runner), expected);
  });
}

test("boundary.sharedTypeFiles lists a .d.ts outside the FE/BE dirs but not a symlink to it (the walk never lists symlinks)", () => {
  const { dir } = makeTmpRepo({
    mutate: (repoDir) => {
      writeAt(repoDir, "typings/ext.d.ts", "declare const x: number;\n");
      fs.symlinkSync("ext.d.ts", path.join(repoDir, "typings", "link.d.ts"));
    },
  });
  const { sharedTypeFiles } = runCensus(dir).boundary;
  assert.ok(sharedTypeFiles.includes("typings/ext.d.ts"), JSON.stringify(sharedTypeFiles));
  assert.ok(!sharedTypeFiles.includes("typings/link.d.ts"), JSON.stringify(sharedTypeFiles));
});

test("boundary.sharedTypeFiles skips a shared file over 1 MB and keeps the same file when it is small", () => {
  const body = "export type T = { a: number };\n";
  const { dir } = makeTmpRepo({
    mutate: (repoDir) => {
      writeAt(repoDir, "shared/small-types.ts", body);
      writeAt(repoDir, "shared/big-types.ts", body + "// pad\n".repeat(1024 * 1024 / 7 + 10));
    },
  });
  const { sharedTypeFiles } = runCensus(dir).boundary;
  assert.ok(sharedTypeFiles.includes("shared/small-types.ts"), JSON.stringify(sharedTypeFiles));
  assert.ok(!sharedTypeFiles.includes("shared/big-types.ts"), JSON.stringify(sharedTypeFiles));
});
