import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { preflight } from "../preflight.mjs";
import { identityOf } from "../../audit/identity.mjs";
import { SCHEMA, writeLoop } from "../loop-state.mjs";

function setup({ record = { state: { dims: { docs: { status: "measured" } } } }, registered = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pf-"));
  const repoDir = path.join(root, "repo");
  const amHome = path.join(root, "am");
  fs.mkdirSync(path.join(repoDir, "audits"), { recursive: true });
  fs.mkdirSync(amHome, { recursive: true });
  if (record) fs.writeFileSync(path.join(repoDir, "audits", "2026-12-04-audit.json"), JSON.stringify(record));
  const repos = registered ? [{ name: "repo", path: identityOf(repoDir) }] : [];
  fs.writeFileSync(path.join(amHome, "registry.json"), JSON.stringify({ schema: 1, repos }));
  return { repoDir, amHome };
}

function runner({ remote = "git@github.com:acme/widgets.git", auth = 0, autoMerge = true } = {}) {
  return (cmd, args) => {
    if (cmd === "git") return { status: remote ? 0 : 1, stdout: remote + "\n", stderr: "" };
    if (args[0] === "auth") return { status: auth, stdout: "", stderr: "" };
    if (args[0] === "api") return { status: 0, stdout: JSON.stringify({ allow_auto_merge: autoMerge }), stderr: "" };
    return { status: 1, stdout: "", stderr: "" };
  };
}

const base = (s, over = {}) => ({ repoDir: s.repoDir, dim: "docs", amHome: s.amHome, runner: runner(), ...over });

test("all conditions met gives null", () => {
  assert.equal(preflight(base(setup())), null);
});

test("unknown dimension", () => {
  assert.match(preflight(base(setup(), { dim: "nope" })), /dimension.*nope/i);
});

test("no GitHub remote", () => {
  assert.match(preflight(base(setup(), { runner: runner({ remote: "" }) })), /GitHub remote/);
});

test("gh not authenticated", () => {
  assert.match(preflight(base(setup(), { runner: runner({ auth: 1 }) })), /gh auth login/);
});

test("auto-merge not allowed", () => {
  assert.match(preflight(base(setup(), { runner: runner({ autoMerge: false }) })), /allow_auto_merge|auto-merge/i);
});

function loopFor(s, repo, over = {}) {
  const dir = path.join(s.amHome, "improve", over.loopId ?? "l1");
  fs.mkdirSync(dir, { recursive: true });
  writeLoop(dir, { schema: SCHEMA, loopId: over.loopId ?? "l1", repo, dimension: over.dimension ?? "tests", status: "round", pid: 4242, startedAt: "2026-12-04T00:00:00Z", target: { score: 100 }, rounds: [] });
}

test("a running loop on the same repo, any dimension, refuses", () => {
  const s = setup();
  loopFor(s, identityOf(s.repoDir));
  assert.match(preflight(base(s, { kill: () => true })), /already running/);
});

test("a running loop on another repo does not refuse; a dead one does not either", () => {
  const s = setup();
  loopFor(s, "/somewhere/else");
  assert.equal(preflight(base(s, { kill: () => true })), null);
  const t = setup();
  loopFor(t, identityOf(t.repoDir));
  assert.equal(preflight(base(t, { kill: () => { throw Object.assign(new Error("x"), { code: "ESRCH" }); } })), null);
});

test("no run record", () => {
  assert.match(preflight(base(setup({ record: null }))), /\/audit/);
});

test("dimension not-applicable in the newest record", () => {
  const s = setup({ record: { state: { dims: { docs: { status: "not-applicable", reason: "no docs" } } } } });
  assert.match(preflight(base(s)), /not-applicable/);
});

test("repo not in the registry", () => {
  assert.match(preflight(base(setup({ registered: false }))), /registry|register/i);
});
