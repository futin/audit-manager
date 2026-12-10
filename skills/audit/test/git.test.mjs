// git.mjs's own contract: which filter drivers count as the checkout's, the exact hardening argv, and gitSafe's environment. The end-to-end "no hook ever
// runs" proofs live in git-hardening.test.mjs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { gitSafe, hardening, localFilterDrivers } from "../git.mjs";
import { makeTmpRepo, withEnv } from "./helpers.mjs";

const FIXED = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "log.showSignature=false"];
const cfg = (dir, ...args) => execFileSync("git", ["-C", dir, "config", ...args], { stdio: "ignore" });
const repo = () => fs.realpathSync(makeTmpRepo({ git: true }).dir);

test("localFilterDrivers: a repo with no filter keys has none, and hardening is the fixed overrides alone", () => {
  const dir = repo();
  assert.deepEqual(localFilterDrivers(dir), []);
  assert.deepEqual(hardening(dir), FIXED);
});

test("localFilterDrivers: lists each driver the repo's own config defines once, sorted, and hardening overrides all four of its fields", () => {
  const dir = repo();
  cfg(dir, "filter.zed.clean", "cat");
  cfg(dir, "filter.zed.smudge", "cat");
  cfg(dir, "filter.alpha.process", "cat");
  assert.deepEqual(localFilterDrivers(dir), ["alpha", "zed"]);
  assert.deepEqual(hardening(dir), [
    ...FIXED,
    ...["alpha", "zed"].flatMap((d) => [
      `--config-env=filter.${d}.clean=AUDIT_GIT_EMPTY`, `--config-env=filter.${d}.process=AUDIT_GIT_EMPTY`,
      `--config-env=filter.${d}.smudge=AUDIT_GIT_EMPTY`, `--config-env=filter.${d}.required=AUDIT_GIT_FALSE`,
    ]),
  ]);
});

test("localFilterDrivers: a driver set in the worktree-scoped config counts as the checkout's own", () => {
  const dir = repo();
  cfg(dir, "extensions.worktreeConfig", "true");
  cfg(dir, "--worktree", "filter.wt.clean", "cat");
  assert.equal(execFileSync("git", ["-C", dir, "config", "--show-scope", "--get", "filter.wt.clean"], { encoding: "utf8" }).split("\t")[0], "worktree", "fixture: scope is worktree");
  assert.deepEqual(localFilterDrivers(dir), ["wt"]);
  assert.ok(hardening(dir).includes("--config-env=filter.wt.clean=AUDIT_GIT_EMPTY"));
});

test("localFilterDrivers: a driver name containing dots keeps them", () => {
  const dir = repo();
  cfg(dir, "filter.a.b.clean", "cat");
  assert.deepEqual(localFilterDrivers(dir), ["a.b"]);
});

test("localFilterDrivers: a filter key with no driver name (filter.<field>) is not a driver", () => {
  const dir = repo();
  cfg(dir, "filter.clean", "cat");
  assert.deepEqual(localFilterDrivers(dir), []);
});

test("localFilterDrivers: a driver defined only in the user's global config is left alone", () => {
  const dir = repo();
  const global = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "git-global-")), "gitconfig");
  fs.writeFileSync(global, '[filter "lfsish"]\n\tclean = cat\n');
  withEnv({ GIT_CONFIG_GLOBAL: global }, () => assert.deepEqual(localFilterDrivers(dir), []));
});

test("localFilterDrivers: the answer is memoised per root, so a driver added later is not seen", () => {
  const dir = repo();
  assert.deepEqual(localFilterDrivers(dir), []);
  cfg(dir, "filter.late.clean", "cat");
  assert.deepEqual(localFilterDrivers(dir), []);
});

test("localFilterDrivers: a path git cannot read config for gives none instead of throwing", () => {
  const missing = path.join(os.tmpdir(), "git-nope-", "x");
  assert.deepEqual(localFilterDrivers(missing), []);
});

test("gitSafe: runs under -C with the hardening, sets the three environment variables, and honours a caller's env", () => {
  const dir = repo();
  assert.equal(gitSafe(dir, ["rev-parse", "--is-inside-work-tree"], { encoding: "utf8" }).trim(), "true");
  // GIT_NO_LAZY_FETCH and the two driver variables reach git: an alias echoes them back.
  const probe = gitSafe(dir, ["-c", "alias.probe=!echo $GIT_NO_LAZY_FETCH-$AUDIT_GIT_FALSE-[$AUDIT_GIT_EMPTY]-$CUSTOM", "probe"], {
    encoding: "utf8", env: { PATH: process.env.PATH, CUSTOM: "mine" },
  });
  assert.equal(probe.trim(), "1-false-[]-mine");
});

test("gitSafe: a failing git throws exactly as execFileSync does", () => {
  assert.throws(() => gitSafe(repo(), ["rev-parse", "--verify", "nope-ref"], { stdio: "ignore" }), (err) => err.status === 128);
});
