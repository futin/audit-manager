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

// The repo's own config must not move an identity. With `extensions.worktreeConfig` on, git also obeys `core.worktree` in a linked worktree: the one in its
// own config.worktree and the one in the common config. Each case sets one key and must leave the realpath.
const plainWorktree = () => {
  const { main, wt } = linked();
  git(main, "config", "extensions.worktreeConfig", "true");
  return { main, wt, commonDir: path.join(main, ".git"), inner: path.join("packages", "a") };
};
const submoduleWorktree = () => {
  const { parent, worktrees: [wt] } = submodules("vendor");
  return { main: path.join(parent, "vendor"), wt, commonDir: path.join(parent, ".git", "modules", "vendor"), inner: "sub" };
};

/** The top level git prints in `dir`, to show that git obeys the setting the case is about. */
const topOf = (dir) => execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, encoding: "utf8" }).trim();

for (const [kind, make] of [["plain", plainWorktree], ["submodule's", submoduleWorktree]]) {
  test(`a ${kind} worktree whose config.worktree names a folder inside it keeps the realpath, beside that folder and in it`, () => {
    const { wt, inner } = make();
    git(wt, "config", "extensions.worktreeConfig", "true");
    git(wt, "config", "--worktree", "core.worktree", path.join(wt, inner));
    fs.mkdirSync(path.join(wt, "other"));
    fs.mkdirSync(path.join(wt, inner, "deep"));
    assert.equal(topOf(wt), path.join(wt, inner));
    for (const p of [wt, path.join(wt, "other"), path.join(wt, inner, "deep")]) assert.equal(identityOf(p), p);
  });

  test(`a ${kind} worktree whose config.worktree names a folder above it keeps the realpath`, () => {
    const { wt } = make();
    git(wt, "config", "extensions.worktreeConfig", "true");
    git(wt, "config", "--worktree", "core.worktree", path.dirname(wt));
    assert.equal(topOf(wt), path.dirname(wt));
    assert.equal(identityOf(wt), wt);
  });

  test(`a copy of a ${kind} worktree keeps the realpath when config.worktree names the original: the path is outside that top level`, () => {
    const { wt } = make();
    const copy = path.join(path.dirname(wt), "deep", "copy");
    fs.cpSync(wt, copy, { recursive: true });
    git(wt, "config", "extensions.worktreeConfig", "true");
    // Git runs in the copy and prints the original, whose .git file does name this worktree.
    git(wt, "config", "--worktree", "core.worktree", wt);
    assert.equal(topOf(copy), wt);
    assert.equal(identityOf(copy), copy);
  });
}

test("a plain worktree keeps the realpath when the common config's core.worktree names a folder of the main checkout", () => {
  const { main, wt, inner } = plainWorktree();
  git(main, "config", "core.worktree", path.join(main, inner));
  assert.equal(topOf(wt), path.join(main, inner));
  assert.equal(identityOf(wt), wt);
});

test("a submodule's worktree keeps the realpath when the common config names the checkout and its config.worktree another folder", () => {
  const { main, wt, commonDir } = submoduleWorktree();
  git(main, "config", "--file", path.join(commonDir, "config"), "extensions.worktreeConfig", "true");
  git(main, "config", "--file", path.join(commonDir, "config"), "core.worktree", main);
  git(main, "config", "--file", path.join(commonDir, "config.worktree"), "core.worktree", path.join(wt, "sub"));
  assert.equal(topOf(wt), main);
  assert.equal(topOf(commonDir), path.join(wt, "sub"));
  assert.equal(identityOf(wt), wt);
});

for (const [name, target] of [
  ["another worktree of the submodule", ({ main }) => {
    const other = path.join(tmp("identity-subwt-"), "wt");
    git(main, "worktree", "add", "-q", other, "-b", "other");
    return other;
  }],
  ["a folder of the worktree itself", ({ wt }) => path.join(wt, "sub")],
  ["a folder of the submodule's checkout", ({ main }) => path.join(main, "sub")],
]) {
  test(`a submodule whose core.worktree names ${name}, not its checkout, leaves its worktrees their realpath`, () => {
    const repo = submoduleWorktree();
    git(repo.main, "config", "--file", path.join(repo.commonDir, "config"), "core.worktree", target(repo));
    assert.equal(identityOf(repo.wt), repo.wt);
  });
}

test("a submodule's worktree still maps to its checkout after core.worktree moved to config.worktree, as git's own documentation asks", () => {
  const { main, wt, commonDir } = submoduleWorktree();
  const file = (name, ...args) => git(main, "config", "--file", path.join(commonDir, name), ...args);
  file("config", "extensions.worktreeConfig", "true");
  file("config.worktree", "core.worktree", main);
  file("config", "--unset", "core.worktree");
  assert.equal(identityOf(path.join(wt, "sub")), path.join(main, "sub"));
});

// A checkout writes its own git files, so they must not give it another repo's identity: a linked worktree's git directory sits directly in
// `<commonDir>/worktrees/`, and the `gitdir` file there names that worktree's `.git`.
for (const [name, spell] of [["an absolute", (gitDir, victimGit) => victimGit], ["a relative", (gitDir, victimGit) => path.relative(gitDir, victimGit)]]) {
  test(`a plain checkout whose commondir holds ${name} path of another repo's .git keeps its own path, and so does a sub-directory`, () => {
    const victim = fs.realpathSync(makeTmpRepo({ git: true }).dir);
    const own = fs.realpathSync(makeTmpRepo({ git: true }).dir);
    const gitDir = path.join(own, ".git");
    fs.writeFileSync(path.join(gitDir, "commondir"), `${spell(gitDir, path.join(victim, ".git"))}\n`);
    // Its `gitdir` file is in order, so only the git directory's place gives it away.
    fs.writeFileSync(path.join(gitDir, "gitdir"), `${gitDir}\n`);
    fs.mkdirSync(path.join(own, "sub"));
    assert.equal(topOf(own), own);
    assert.equal(identityOf(own), own);
    assert.equal(identityOf(path.join(own, "sub")), path.join(own, "sub"));
  });
}

for (const [how, place] of [["is a copy of", fs.copyFileSync], ["is a symlink to", fs.symlinkSync]]) {
  test(`a folder whose .git file ${how} the one in another repo's linked worktree keeps its own path`, () => {
    const { wt } = linked();
    const own = tmp("identity-claim-");
    place(path.join(wt, ".git"), path.join(own, ".git"));
    assert.equal(topOf(own), own);
    assert.equal(identityOf(own), own);
  });
}

/** The `gitdir` file of the linked worktree `wt`, and the git directory that holds it. */
function gitdirFile(wt) {
  const gitDir = execFileSync("git", ["rev-parse", "--absolute-git-dir"], { cwd: wt, encoding: "utf8" }).trim();
  return { gitDir, file: path.join(gitDir, "gitdir") };
}

test("a linked worktree whose gitdir file holds a path relative to its git directory still maps to the main checkout", () => {
  const { main, wt } = linked();
  const { gitDir, file } = gitdirFile(wt);
  fs.writeFileSync(file, `${path.relative(gitDir, path.join(wt, ".git"))}\n`);
  assert.equal(identityOf(wt), main);
});

test("a linked worktree with no gitdir file keeps its own path", () => {
  const { wt } = linked();
  fs.rmSync(gitdirFile(wt).file);
  assert.equal(identityOf(wt), wt);
});

test("a worktree moved by hand keeps its own path until git worktree repair", () => {
  const { main, wt } = linked();
  const moved = path.join(path.dirname(wt), "moved");
  fs.renameSync(wt, moved);
  assert.equal(identityOf(moved), moved);
  git(main, "worktree", "repair", moved);
  assert.equal(identityOf(moved), main);
});
