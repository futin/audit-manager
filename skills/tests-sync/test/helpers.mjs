// Test helpers for the tests-sync suites: throwaway git repos built in tmpdirs.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Deletes this process's temp folder at the end, for what the suites make beside `makeRepo`.
import "../../audit/test/tmp-cleanup.mjs";

const made = [];
process.on("exit", () => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

/** Runs git in `dir` and returns trimmed stdout; throws on failure (a test convenience, not the library's git wrapper). */
export function git(dir, ...args) {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Stages everything in `dir` and commits it with `msg`. */
export function commitAll(dir, msg) {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", msg);
}

/** Makes a tmp git repo holding `files` (relative path to content), with local identity and no signing; one commit unless `commit` is false. */
export function makeRepo(files, { commit = true } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tests-sync-")));
  made.push(dir);
  git(dir, "init", "-q");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "commit.gpgsign", "false");
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  if (commit) commitAll(dir, "initial");
  return dir;
}
