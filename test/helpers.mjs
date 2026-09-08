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
