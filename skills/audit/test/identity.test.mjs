import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { identityOf } from "../identity.mjs";
import { makeTmpRepo } from "./helpers.mjs";

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "ignore" });
const tmp = (prefix) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

/** A main checkout plus a linked worktree of it (both realpath'd), with `packages/a` in both. */
function linked() {
  const main = fs.realpathSync(makeTmpRepo({ git: true }).dir);
  fs.mkdirSync(path.join(main, "packages", "a"), { recursive: true });
  fs.writeFileSync(path.join(main, "packages", "a", "x.txt"), "x");
  git(main, "add", "-A");
  git(main, "commit", "-m", "pkg");
  const wt = path.join(tmp("identity-wt-"), "wt");
  git(main, "worktree", "add", "-q", wt, "-b", "side");
  return { main, wt: fs.realpathSync(wt) };
}

test("a linked worktree's top level maps to the main checkout", () => {
  const { main, wt } = linked();
  assert.equal(identityOf(wt), main);
});

test("a sub-directory of a linked worktree keeps its sub-path under the main checkout", () => {
  const { main, wt } = linked();
  assert.equal(identityOf(path.join(wt, "packages", "a")), path.join(main, "packages", "a"));
});

test("a file inside a linked worktree maps through its directory", () => {
  const { main, wt } = linked();
  assert.equal(identityOf(path.join(wt, "packages", "a", "x.txt")), path.join(main, "packages", "a", "x.txt"));
});

test("a plain checkout and a sub-directory of it are unchanged", () => {
  const { dir } = makeTmpRepo({ git: true });
  const top = fs.realpathSync(dir);
  fs.mkdirSync(path.join(top, "sub"));
  assert.equal(identityOf(top), top);
  assert.equal(identityOf(path.join(top, "sub")), path.join(top, "sub"));
});

test("the main checkout of a repo with a linked worktree is unchanged", () => {
  const { main } = linked();
  assert.equal(identityOf(main), main);
});

test("a non-git directory is unchanged", () => {
  const dir = tmp("identity-plain-");
  assert.equal(identityOf(dir), dir);
});

test("a path that does not exist gives path.resolve without throwing", () => {
  const missing = path.join(os.tmpdir(), "identity-nope", "x", "..", "y");
  assert.equal(identityOf(missing), path.resolve(missing));
});

test("a submodule's top level is unchanged", () => {
  const sub = fs.realpathSync(makeTmpRepo({ git: true }).dir);
  const parent = fs.realpathSync(makeTmpRepo({ git: true }).dir);
  execFileSync("git", ["-c", "protocol.file.allow=always", "-c", "user.name=t", "-c", "user.email=t@t", "submodule", "add", "-q", sub, "vendor"], {
    cwd: parent, stdio: "ignore",
  });
  const inner = path.join(parent, "vendor");
  assert.equal(identityOf(inner), inner);
});

test("a worktree of a bare repo is unchanged", () => {
  const src = fs.realpathSync(makeTmpRepo({ git: true }).dir);
  const root = tmp("identity-bare-");
  const bare = path.join(root, "bare.git");
  execFileSync("git", ["clone", "-q", "--bare", src, bare], { stdio: "ignore" });
  const wt = path.join(root, "wt");
  git(bare, "worktree", "add", "-q", wt, "-b", "side");
  assert.equal(identityOf(wt), fs.realpathSync(wt));
});
