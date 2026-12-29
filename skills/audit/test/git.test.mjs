// git.mjs's own contract: which filter drivers count as the checkout's, the exact hardening argv, and gitSafe's environment. The end-to-end "no hook ever
// runs" proofs live in git-hardening.test.mjs.
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { gitSafe, hardening, isCommitId, localFilterDrivers } from "../git.mjs";
import { makeTmpRepo, OTHER_OWNER, withEnv } from "./helpers.mjs";

const FIXED = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "log.showSignature=false"];
const cfg = (dir, ...args) => execFileSync("git", ["-C", dir, "config", ...args], { stdio: "ignore" });
const repo = () => fs.realpathSync(makeTmpRepo({ git: true }).dir);
/** Adds `text` to the repo's config by hand, for what `git config` refuses to write or is too slow to, and returns a function that takes it out again. */
const appendConfig = (dir, text) => {
  const file = path.join(dir, ".git", "config");
  const before = fs.readFileSync(file);
  fs.appendFileSync(file, text);
  return () => fs.writeFileSync(file, before);
};
/** A FIFO nobody writes to: opening it to read blocks for ever. */
const fifo = () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "git-fifo-")), "pipe");
  execFileSync("mkfifo", [file]);
  return file;
};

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

test("localFilterDrivers: a filter key with no driver name written into the config by hand is not a driver", () => {
  const dir = repo();
  appendConfig(dir, "[filter]\n\tclean = cat\n");
  assert.deepEqual(localFilterDrivers(dir), []);
});

test("localFilterDrivers: a driver whose name is empty is a driver, and hardening overrides all four of its fields", () => {
  const dir = repo();
  appendConfig(dir, '[filter ""]\n\tclean = cat\n');
  assert.deepEqual(localFilterDrivers(dir), [""]);
  assert.deepEqual(hardening(dir), [
    ...FIXED,
    "--config-env=filter..clean=AUDIT_GIT_EMPTY", "--config-env=filter..process=AUDIT_GIT_EMPTY",
    "--config-env=filter..smudge=AUDIT_GIT_EMPTY", "--config-env=filter..required=AUDIT_GIT_FALSE",
  ]);
});

test("localFilterDrivers: a listing over 1 MiB is read whole, so padding keys cannot hide a driver", () => {
  const dir = repo();
  appendConfig(dir, `[filter "pad"]\n${Array.from({ length: 70_000 }, (_, i) => `\tk${i} = 1\n`).join("")}[filter "x"]\n\tclean = cat\n`);
  const listing = execFileSync("git", ["-C", dir, "config", "--show-scope", "--name-only", "--get-regexp", "^filter\\."], { maxBuffer: 64 * 1024 * 1024 });
  assert.ok(listing.length > 1_048_576, `fixture: the listing is ${listing.length} bytes`);
  assert.deepEqual(localFilterDrivers(dir), ["pad", "x"]);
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

test("localFilterDrivers: a listing git made without reading the repo's config is not remembered, with or without global drivers in it", () => {
  const global = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "git-global-")), "gitconfig");
  for (const text of ["", '[filter "lfsish"]\n\tclean = cat\n', "[core]\n\trepositoryformatversion = 0\n"]) {
    fs.writeFileSync(global, text);
    const dir = repo();
    cfg(dir, "filter.x.clean", "cat");
    // git's own test switch for a repo another user owns: it then skips the repo's config, and the listing alone does not fail.
    withEnv({ ...OTHER_OWNER, GIT_CONFIG_GLOBAL: global }, () => assert.deepEqual(localFilterDrivers(dir), []));
    withEnv({ GIT_CONFIG_GLOBAL: global }, () => assert.deepEqual(localFilterDrivers(dir), ["x"]));
  }
});

test("localFilterDrivers: a non-ASCII name that is valid UTF-8 is kept, U+FFFD itself included", () => {
  const dir = repo();
  appendConfig(dir, '[filter "é"]\n\tclean = cat\n[filter "\uFFFD"]\n\tclean = cat\n');
  assert.deepEqual(localFilterDrivers(dir), ["é", "\uFFFD"]);
});

test("localFilterDrivers: a name that is not valid UTF-8 throws for the repo's own config and is ignored in the user's global one", () => {
  const bad = Buffer.concat([Buffer.from('[filter "x'), Buffer.from([0xff]), Buffer.from('"]\n\tclean = cat\n')]);
  const own = repo();
  appendConfig(own, bad);
  assert.throws(() => localFilterDrivers(own), { code: "EILSEQ" });
  const dir = repo();
  const global = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "git-global-")), "gitconfig");
  fs.writeFileSync(global, bad);
  withEnv({ GIT_CONFIG_GLOBAL: global }, () => assert.deepEqual(localFilterDrivers(dir), []));
});

test("localFilterDrivers: a path git cannot enter throws git's own failure instead of reading as no drivers", () => {
  const missing = path.join(os.tmpdir(), "git-nope-", "x");
  assert.throws(() => localFilterDrivers(missing), (err) => err.status === 128);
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

test("gitSafe: a global option other than -c, which could point the command at a config the listing did not read, is refused", () => {
  const dir = repo();
  for (const args of [["-C", "x", "status"], ["--git-dir=x", "status"], ["-c", "core.quotePath=false", "--work-tree=x", "status"]]) {
    assert.throws(() => gitSafe(dir, args, { stdio: "ignore" }), TypeError);
  }
});

test("gitSafe: a failing git throws exactly as execFileSync does", () => {
  assert.throws(() => gitSafe(repo(), ["rev-parse", "--verify", "nope-ref"], { stdio: "ignore" }), (err) => err.status === 128);
});

test("gitSafe: a driver listing that hangs is cut off by the caller's timeout, and the failure is not remembered", () => {
  const dir = repo();
  cfg(dir, "filter.x.clean", "cat");
  const removeInclude = appendConfig(dir, `[include]\n\tpath = ${fifo()}\n`);
  // `--show-scope` in the error's argv says it was the listing that was cut off, not the command after it.
  assert.throws(
    () => gitSafe(dir, ["rev-parse", "--git-dir"], { stdio: "ignore", timeout: 300 }),
    (err) => err.code === "ETIMEDOUT" && err.spawnargs.includes("--show-scope"),
  );
  removeInclude();
  assert.equal(gitSafe(dir, ["rev-parse", "--is-inside-work-tree"], { encoding: "utf8" }).trim(), "true");
  assert.deepEqual(localFilterDrivers(dir), ["x"]);
});

test("gitSafe: a command that hangs is cut off by the caller's timeout with SIGKILL, or with the signal the caller names", () => {
  const dir = repo();
  const args = ["hash-object", "--no-filters", fifo()];
  const started = performance.now();
  assert.throws(() => gitSafe(dir, args, { stdio: "ignore", timeout: 300 }), (err) => err.code === "ETIMEDOUT" && err.signal === "SIGKILL");
  assert.throws(() => gitSafe(dir, args, { stdio: "ignore", timeout: 300, killSignal: "SIGTERM" }), (err) => err.code === "ETIMEDOUT" && err.signal === "SIGTERM");
  assert.ok(performance.now() - started < 10_000);
});

test("gitSafe: the caller's timeout covers the listing and the command together", () => {
  // A git that takes 0.6 s per call: either call alone fits in 1 s, the two do not.
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "git-slow-"));
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\nsleep 0.6\nexec '${real}' "$@"\n`, { mode: 0o755 });
  const [tight, ample] = [repo(), repo()];
  const args = ["rev-parse", "--is-inside-work-tree"];
  withEnv({ PATH: `${bin}${path.delimiter}${process.env.PATH}` }, () => {
    assert.throws(() => gitSafe(tight, args, { stdio: "ignore", timeout: 1000 }), (err) => err.code === "ETIMEDOUT");
    assert.equal(gitSafe(ample, args, { encoding: "utf8", timeout: 60_000 }).trim(), "true");
  });
});

/** The `timeout` of each process `fn` starts through execFileSync, in order; the processes still run. */
function timeoutsOf(fn) {
  const real = childProcess.execFileSync;
  const seen = [];
  childProcess.execFileSync = (file, args, opts) => {
    seen.push(opts?.timeout);
    return real(file, args, opts);
  };
  syncBuiltinESMExports();
  try {
    fn();
  } finally {
    childProcess.execFileSync = real;
    syncBuiltinESMExports();
  }
  return seen;
}

test("gitSafe: a call without a timeout, or with 0, still has one: 10 s for the listing, 120 s in total", () => {
  for (const opts of [{}, { timeout: 0 }]) {
    const dir = repo();
    const [listing, command, ...rest] = timeoutsOf(() => gitSafe(dir, ["rev-parse", "--git-dir"], { stdio: "ignore", ...opts }));
    assert.equal(listing, 10_000);
    assert.ok(Number.isInteger(command) && command > 60_000 && command <= 120_000, `command timeout ${command}`);
    assert.deepEqual(rest, []);
  }
});

test("gitSafe: the listing never gets more than 10 s of a longer timeout, and the command gets the rest", () => {
  const dir = repo();
  const [listing, command] = timeoutsOf(() => gitSafe(dir, ["rev-parse", "--git-dir"], { stdio: "ignore", timeout: 50_000 }));
  assert.equal(listing, 10_000);
  assert.ok(command > 10_000 && command <= 50_000, `command timeout ${command}`);
});

test("isCommitId: 7 to 64 lowercase hex digits and nothing else", () => {
  for (const ok of ["abc1234", "a".repeat(40), "0f".repeat(32)]) assert.equal(isCommitId(ok), true, ok);
  const refused = [
    "", "abc123", "a".repeat(65), `${"a".repeat(40)}\n`, "HEAD", "HEAD~1", "main", "abc1234..def5678", "ABC1234", "--output=x", null, undefined, 1234567,
  ];
  for (const bad of refused) assert.equal(isCommitId(bad), false, JSON.stringify(bad));
});
