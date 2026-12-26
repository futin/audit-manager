// Census gaps: the shared skip predicate, runner detection from pytest/go markers, the symlink rule of both file sources, and the size rule.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { runCensus, shouldSkipFile } from "../census.mjs";
import { cliEnv, makeTmpRepo } from "./helpers.mjs";

const CENSUS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "census.mjs");

function writeAt(dir, rel, content) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), content);
}

/** Stages `src/link.ts` as a symlink to `target`. */
function linkAt(dir, git, target) {
  fs.symlinkSync(target, path.join(dir, "src/link.ts"));
  git("add", "-A");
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

// The audited checkout is untrusted and git stores symlinks: listing one would hand an auditor, and every content scan, a file outside the repo.
test("in a git repo a tracked symlink is not a census file, wherever it points; the real files beside it are", () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "outside-"));
  fs.writeFileSync(path.join(outside, "secret.ts"), 'eval("not-a-real-value");\n');
  const { dir } = makeTmpRepo({
    git: true,
    mutate: (repoDir) => {
      writeAt(repoDir, "src/real.ts", 'eval("1");\n');
      fs.symlinkSync(path.join(outside, "secret.ts"), path.join(repoDir, "src", "outside.ts"));
      fs.symlinkSync("real.ts", path.join(repoDir, "src", "inside.ts"));
      fs.symlinkSync("gone.ts", path.join(repoDir, "src", "dangling.ts"));
    },
  });
  let listed;
  const census = runCensus(dir, { onInventory: ({ paths }) => (listed = paths) });
  assert.deepEqual(listed.filter((p) => /^src\/(real|outside|inside|dangling)\.ts$/.test(p)), ["src/real.ts"]);
  assert.deepEqual(census.security.grepHits["eval("].map((h) => h.path).filter((p) => p.startsWith("src/")), ["src/real.ts"]);
});

// The index names more than the work tree holds. Each row leaves `src/x.ts`, or the path it names, in the index with no regular file behind it on disk.
for (const [name, unlisted, arrange] of [
  ["removed with rm", "src/x.ts", (dir) => fs.rmSync(path.join(dir, "src/x.ts"))],
  ["left out by a sparse checkout", "src/x.ts", (dir, git) => git("sparse-checkout", "set", "keep")],
  ["a symlink inside the repo", "src/link.ts", (dir, git) => linkAt(dir, git, "../keep/real.ts")],
  ["a symlink out of the repo", "src/link.ts", (dir, git) => linkAt(dir, git, CENSUS)],
  ["a dangling symlink", "src/link.ts", (dir, git) => linkAt(dir, git, "gone.ts")],
  ["a submodule's folder", "libs/foo", (dir, git) => {
    fs.mkdirSync(path.join(dir, "libs/foo"), { recursive: true });
    git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},libs/foo`);
  }],
  ["a file replaced by a directory", "src/x.ts", (dir) => {
    fs.rmSync(path.join(dir, "src/x.ts"));
    fs.mkdirSync(path.join(dir, "src/x.ts"));
  }],
  ["a file whose parent folder is now a file", "src/x.ts", (dir) => {
    fs.rmSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src"), "1\n");
  }],
]) {
  test(`an index entry that is no regular file on disk is not a census file: ${name}`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-index-"));
    const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf8", stdio: "pipe" });
    writeAt(dir, "keep/real.ts", "1\n");
    writeAt(dir, "src/x.ts", "1\n");
    git("init", "-q");
    git("add", "-A");
    git("commit", "-q", "-m", "c");
    arrange(dir, git);
    assert.ok(git("ls-files").split("\n").includes(unlisted), `${unlisted} is not in the index, so this row proves nothing`);
    let listed;
    runCensus(dir, { onInventory: ({ paths }) => (listed = paths) });
    assert.ok(listed.includes("keep/real.ts"), JSON.stringify(listed));
    assert.ok(!listed.includes(unlisted), JSON.stringify(listed));
  });
}

test("a workspace manifest that is a symlink is not read: none of its target's text reaches meta.workspaces", () => {
  const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "outside-")), "other.yaml");
  fs.writeFileSync(outside, "packages:\n  - not-a-real-value\n");
  const { dir } = makeTmpRepo({
    git: true,
    mutate: (repoDir) => {
      fs.rmSync(path.join(repoDir, "pnpm-workspace.yaml"), { force: true });
      fs.symlinkSync(outside, path.join(repoDir, "pnpm-workspace.yaml"));
    },
  });
  assert.doesNotMatch(JSON.stringify(runCensus(dir).meta.workspaces), /not-a-real-value/);
});

// In a child process: a regex that backtracks blocks the event loop, so only killing the process can end it.
for (const [name, script] of [
  ["one node with 200 flags", `node${" --a".repeat(200)} x`],
  ["80000 nodes, each inside the flag before it", `node${" --a=node".repeat(80000)} x`],
]) {
  test(`the node:test runner check stays fast on a package.json built to make it backtrack: ${name}`, () => {
    const { dir } = makeTmpRepo({ mutate: (repoDir) => writeAt(repoDir, "package.json", JSON.stringify({ name: "x", scripts: { test: script } })) });
    const r = spawnSync(process.execPath, [CENSUS, dir], {
      encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024, env: cliEnv(),
    });
    assert.equal(r.signal, null, "the census was still running after 60 s");
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!JSON.parse(r.stdout).tests.runners.includes("node:test"));
  });
}
