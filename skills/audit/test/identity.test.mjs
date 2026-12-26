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

/** A repo with one submodule per name, each with a linked worktree outside the repo: `{ parent, worktrees }`, all realpath'd. */
function submodules(...names) {
  const parent = fs.realpathSync(makeTmpRepo({ git: true }).dir);
  const worktrees = names.map((name) => {
    const src = fs.realpathSync(makeTmpRepo({ git: true }).dir);
    fs.mkdirSync(path.join(src, "sub"));
    fs.writeFileSync(path.join(src, "sub", "x.txt"), "x");
    git(src, "add", "-A");
    git(src, "commit", "-m", "sub");
    git(parent, "-c", "protocol.file.allow=always", "submodule", "add", "-q", src, name);
    const wt = path.join(tmp("identity-subwt-"), "wt");
    git(path.join(parent, name), "worktree", "add", "-q", wt, "-b", "side");
    return fs.realpathSync(wt);
  });
  return { parent, worktrees };
}

test("a worktree of a submodule maps to the submodule's checkout, and its sub-directory to the same one there", () => {
  const { parent, worktrees: [wt] } = submodules("vendor");
  assert.equal(identityOf(wt), path.join(parent, "vendor"));
  assert.equal(identityOf(path.join(wt, "sub")), path.join(parent, "vendor", "sub"));
});

test("worktrees of two submodules of one repo have two identities", () => {
  const { parent, worktrees } = submodules("one", "two");
  assert.deepEqual(worktrees.map(identityOf), [path.join(parent, "one"), path.join(parent, "two")]);
});

test("a worktree of a --separate-git-dir repo is unchanged: git does not record where the main checkout is", () => {
  const root = tmp("identity-sep-");
  const work = path.join(root, "work");
  execFileSync("git", ["init", "-q", "--separate-git-dir", path.join(root, "repo.git"), work], { stdio: "ignore" });
  fs.writeFileSync(path.join(work, "a.txt"), "a");
  git(work, "add", "-A");
  git(work, "commit", "-m", "a");
  const wt = path.join(root, "wt");
  git(work, "worktree", "add", "-q", wt, "-b", "side");
  assert.equal(identityOf(wt), wt);
});

test("a submodule whose core.worktree names an unrelated repo does not hand its worktrees that repo's identity", () => {
  const { parent, worktrees: [wt] } = submodules("vendor");
  const unrelated = fs.realpathSync(makeTmpRepo({ git: true }).dir);
  git(parent, "config", "--file", path.join(parent, ".git", "modules", "vendor", "config"), "core.worktree", unrelated);
  assert.equal(identityOf(wt), wt);
});
