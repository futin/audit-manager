// Shared test helper for census.mjs and later section tests.
//
// makeTmpRepo() copies test/fixture/ into a fresh OS tmpdir so tests never
// run census.mjs against the fixture in place and never write inside the
// skills repo.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = path.join(__dirname, "fixture");

// The dead-code census section runs knip/jscpd when it finds them, and they may be installed globally on this machine. No test may reach a real
// one, so both test-seam env vars default to "" (= not installed); a test that exercises a tool overrides only that one (withEnv / cliEnv).
const TOOL_SEAM_VARS = ["AUDIT_KNIP_BIN", "AUDIT_JSCPD_BIN"];
for (const name of TOOL_SEAM_VARS) {
  if (process.env[name] === undefined) process.env[name] = "";
}

/**
 * Sets `vars` on process.env (undefined = delete), runs `fn`, and restores the previous values in `finally`.
 * @template T
 * @param {Record<string, string | undefined>} vars
 * @param {() => T} fn
 * @returns {T}
 */
export function withEnv(vars, fn) {
  const saved = {};
  for (const [name, value] of Object.entries(vars)) {
    saved[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return fn();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/**
 * A child-process env: a copy of process.env with both tool seams forced to "" plus `extra`. A key in `extra` whose value is undefined is
 * deleted, so a test can unset a seam and let discovery run.
 * @param {Record<string, string | undefined>} [extra]
 * @returns {Record<string, string>}
 */
export function cliEnv(extra = {}) {
  const env = { ...process.env };
  for (const name of TOOL_SEAM_VARS) env[name] = "";
  for (const [name, value] of Object.entries(extra)) {
    if (value === undefined) delete env[name];
    else env[name] = value;
  }
  return env;
}

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDir(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

/**
 * Copies test/fixture/ into a fresh fs.mkdtempSync tmpdir, optionally
 * mutates it, and optionally turns it into a git repo.
 *
 * @param {object} [options]
 * @param {boolean} [options.git=false] - when true, runs
 *   `git init && git add -A && git commit` in the tmpdir so callers can
 *   exercise the git ls-files walk path.
 * @param {(dir: string) => void} [options.mutate] - called with the tmpdir
 *   path after the fixture is copied, before the optional git commit, so
 *   tests can add/remove/chmod files.
 * @returns {{dir: string}} the absolute path to the prepared tmpdir.
 */
export function makeTmpRepo({ git = false, mutate } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-"));
  copyDir(FIXTURE_DIR, dir);

  if (typeof mutate === "function") {
    mutate(dir);
  }

  if (git) {
    execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "ignore" });
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "fixture"],
      { cwd: dir, stdio: "ignore" },
    );
  }

  return { dir };
}

const FAKE_TOOL = path.join(__dirname, "fixture-tools", "fake-tool.mjs");

/**
 * Creates `<dir>/<tool>` as a symlink to fixture-tools/fake-tool.mjs (the link name picks the fake's FAKE_<TOOL>_* env prefix) and returns
 * the link path. Creates `dir` when missing.
 * @param {string} dir
 * @param {"knip" | "jscpd"} tool
 * @returns {string}
 */
export function fakeBin(dir, tool) {
  fs.mkdirSync(dir, { recursive: true });
  const link = path.join(dir, tool);
  fs.symlinkSync(FAKE_TOOL, link);
  return link;
}

/**
 * A fresh tmp dir to use as a child's whole PATH: it holds only `node` → process.execPath and `git` → the first git on the current PATH, so a
 * globally installed knip/jscpd can never be found by the discovery under test. Tests add fakes to it with fakeBin.
 * @returns {string}
 */
export function isolatedPathDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-path-"));
  fs.symlinkSync(process.execPath, path.join(dir, "node"));
  fs.symlinkSync(realGit(), path.join(dir, "git"));
  return dir;
}

/** The first executable `git` on the current PATH. */
function realGit() {
  const git = (process.env.PATH ?? "")
    .split(path.delimiter)
    .filter(Boolean)
    .map((entry) => path.join(entry, "git"))
    .find((candidate) => {
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
  if (!git) throw new Error("isolatedPathDir: no git on PATH");
  return git;
}

const FAKE_GIT = path.join(__dirname, "fixture-tools", "fake-git.mjs");

/**
 * Like isolatedPathDir, but `git` is fixture-tools/fake-git.mjs, which logs and delays `git log -1` calls and then runs the real git. Returns the env
 * to merge into the child's: PATH (the dir) and FAKE_GIT_REAL; the caller adds FAKE_GIT_LOG / FAKE_GIT_SLEEP_MS.
 * @returns {{ PATH: string, FAKE_GIT_REAL: string }}
 */
export function fakeGitPathEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-path-"));
  fs.symlinkSync(process.execPath, path.join(dir, "node"));
  fs.symlinkSync(FAKE_GIT, path.join(dir, "git"));
  return { PATH: dir, FAKE_GIT_REAL: realGit() };
}

/**
 * A fresh realpath'd tmpdir (macOS /var → /private/var) holding each `files` entry, keyed by its path relative to the dir; parent folders are made
 * as needed. For import-legacy's fixture repos.
 * @param {Record<string, string>} files
 * @returns {string}
 */
export function makeLegacyRepo(files) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "legacy-")));
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return dir;
}
