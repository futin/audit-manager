// atomic-write.mjs: a file is written whole or not at all, and a write that fails leaves nothing behind, for the writer itself and for two CLIs that use it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { writeAtomic } from "../atomic-write.mjs";
import { cliEnv, makeTmpRepo } from "./helpers.mjs";

const SKILL = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "atomic-write-"));
const mode = (target) => (fs.statSync(target).mode & 0o777).toString(8);
const run = (script, args) => spawnSync(process.execPath, [path.join(SKILL, script), ...args], { encoding: "utf8", env: cliEnv({ AM_HOME: tmp() }) });

/** A directory holding one file, where a writer wants its own file: a rename over it always fails. */
function inTheWay(file) {
  fs.mkdirSync(file);
  fs.writeFileSync(path.join(file, "mine.txt"), "mine");
}

test("a new file in a missing directory and one that replaces a file both hold exactly what was passed, and no temp file is left", () => {
  const dir = path.join(tmp(), "a", "b");
  const file = path.join(dir, "x.json");
  writeAtomic(file, "one\n");
  assert.equal(fs.readFileSync(file, "utf8"), "one\n");
  writeAtomic(file, "two", { fsync: true });
  assert.equal(fs.readFileSync(file, "utf8"), "two");
  assert.deepEqual(fs.readdirSync(dir), ["x.json"]);
});

test("a rename that fails throws, leaves the target as it was and removes the temp file", () => {
  const dir = tmp();
  const file = path.join(dir, "x.json");
  inTheWay(file);
  assert.throws(() => writeAtomic(file, "new"), { syscall: "rename" });
  assert.deepEqual(fs.readdirSync(dir), ["x.json"]);
  assert.equal(fs.readFileSync(path.join(file, "mine.txt"), "utf8"), "mine");
});

test("beforeRename sees the target still old; its own error comes out, the old content stays and the temp file goes", () => {
  const dir = tmp();
  const file = path.join(dir, "x.json");
  fs.writeFileSync(file, "old");
  const stop = new Error("stop");
  let seen;
  assert.throws(() => writeAtomic(file, "new", { beforeRename: () => { seen = [fs.readFileSync(file, "utf8"), fs.readdirSync(dir).length]; throw stop; } }), (e) => e === stop);
  assert.deepEqual(seen, ["old", 2], "the hook runs between the write and the rename");
  assert.equal(fs.readFileSync(file, "utf8"), "old");
  assert.deepEqual(fs.readdirSync(dir), ["x.json"]);
});

test("mode is the written file's and dirMode a created directory's; an existing directory keeps its own", () => {
  const root = tmp();
  const made = path.join(root, "private");
  writeAtomic(path.join(made, "x.json"), "x", { mode: 0o600, dirMode: 0o700 });
  assert.deepEqual([mode(made), mode(path.join(made, "x.json"))], ["700", "600"]);
  fs.chmodSync(made, 0o755);
  writeAtomic(path.join(made, "x.json"), "y", { mode: 0o600, dirMode: 0o700 });
  assert.deepEqual([mode(made), mode(path.join(made, "x.json"))], ["755", "600"]);
});

test("census.mjs --inventory-out with a directory in the way warns, still prints the census and leaves no temp file", () => {
  const { dir } = makeTmpRepo({ git: true });
  const state = tmp();
  inTheWay(path.join(state, "inventory.json"));
  const r = run("census.mjs", [dir, "--inventory-out", path.join(state, "inventory.json")]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /census: inventory not saved: /);
  assert.ok(JSON.parse(r.stdout).scope);
  assert.deepEqual(fs.readdirSync(state), ["inventory.json"]);
});

test("dependencies.mjs with a directory in the way of its result fails and leaves no temp file", () => {
  const repo = tmp(); // no lockfile: the result is `not checked`, so no pnpm runs
  const state = tmp();
  inTheWay(path.join(state, "dependencies.json"));
  const r = run("dependencies.mjs", [repo, "--state", state]);
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /rename/);
  assert.deepEqual(fs.readdirSync(state), ["dependencies.json"]);
});
