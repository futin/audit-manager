// A census.mjs that fails to load breaks only what runs a census: the driver's commands and the CLIs that never call it keep working.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { cliEnv, makeTmpRepo } from "./helpers.mjs";

const SKILLS = fileURLToPath(new URL("../../", import.meta.url));
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `census-isolation-${name}-`));

/** A copy of skills/ whose audit/census.mjs throws on load. The file is replaced whole: it starts with a shebang, so nothing can go before it. */
const broken = (() => {
  const root = path.join(tmp("skills"), "skills");
  fs.cpSync(SKILLS, root, { recursive: true, filter: (src) => !["test", "node_modules"].includes(path.basename(src)) });
  fs.writeFileSync(path.join(root, "audit", "census.mjs"), 'throw new Error("census load");\n');
  return root;
})();

const run = (root, script, args = [], env = {}) => spawnSync(process.execPath, [path.join(root, script), ...args], { encoding: "utf8", env: cliEnv(env) });
const SCOPE_ARGS = (repo, state) => [repo, "--state", state, "--tier", "deep", "--dims", "docs"];

test("loop.mjs status answers with a census that fails to load", () => {
  const { dir } = makeTmpRepo({ git: true });
  const r = run(broken, "improve/loop.mjs", ["status", "--repo", dir], { AM_HOME: tmp("home") });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "no loops");
});

for (const script of ["reconcile", "record", "runjson", "evidence"]) {
  test(`${script}.mjs without arguments prints its usage with a census that fails to load`, () => {
    const r = run(broken, `audit/${script}.mjs`);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, new RegExp(`usage:.*${script}\\.mjs`));
  });
}

test("scope.mjs plans from census.json without loading the census", () => {
  const { dir } = makeTmpRepo({ git: true });
  const state = tmp("state");
  const census = run(SKILLS, "audit/census.mjs", [dir]);
  assert.equal(census.status, 0, census.stderr);
  fs.writeFileSync(path.join(state, "census.json"), census.stdout);
  const r = run(broken, "audit/scope.mjs", SCOPE_ARGS(dir, state));
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(state, "scope.json"), "utf8")).dims), ["docs"]);
});

test("scope.mjs without census.json needs the census: a failed load exits 1 with the error on stderr and writes no scope.json", () => {
  const { dir } = makeTmpRepo({ git: true });
  const state = tmp("state");
  const r = run(broken, "audit/scope.mjs", SCOPE_ARGS(dir, state));
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /census load/);
  assert.equal(fs.existsSync(path.join(state, "scope.json")), false);
});

test("scope.mjs without census.json runs the census itself", () => {
  const { dir } = makeTmpRepo({ git: true });
  const state = tmp("state");
  const r = run(SKILLS, "audit/scope.mjs", SCOPE_ARGS(dir, state));
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(state, "scope.json"), "utf8")).dims), ["docs"]);
});
