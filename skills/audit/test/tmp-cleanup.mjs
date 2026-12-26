// Gives a test process its own temp folder and deletes it, with everything in it, when the process ends. Most suites here build fixture repos with
// `mkdtempSync(os.tmpdir())` and never remove them; a few hours of runs used up every inode of a tmpfs /tmp. Catching them here means no suite has to
// remember.
//
// `test:skill` loads it with `--import`, so it runs in the `node --test` parent and again in each suite's process, whose folder sits inside the parent's: a
// suite that is killed is cleaned up by the parent. Every suite that uses the temp folder also imports it, itself or through a helpers.mjs, for a run without
// that flag (`node --test <file>`); tmp-cleanup.test.mjs fails on one that does not. Only a killed process with no such parent leaves a folder behind, one
// `am-test-*`.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-test-"));
process.env.TMPDIR = dir;

process.on("exit", () => {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    // A leftover folder must not turn a green suite red.
    process.stderr.write(`tmp-cleanup: could not remove ${dir}: ${error.message}\n`);
  }
});
