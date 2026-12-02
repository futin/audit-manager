#!/usr/bin/env node
// Stand-in for git in the census docs-pass budget tests, reached through a symlink named `git` (`fakeGitPathEnv` in `../helpers.mjs`). Every call whose
// argv holds both `log` and `-1` appends one line to FAKE_GIT_LOG and sleeps FAKE_GIT_SLEEP_MS first; then every call runs the real git (FAKE_GIT_REAL)
// with the same argv and inherited stdio, exiting with its status. A Node sleep, not `sleep(1)`: a killed fake must leave no child holding the pipe.
import fs from "node:fs";
import { spawnSync } from "node:child_process";

const args = process.argv.slice(2);
if (args.includes("log") && args.includes("-1")) {
  if (process.env.FAKE_GIT_LOG) fs.appendFileSync(process.env.FAKE_GIT_LOG, `${JSON.stringify(args)}\n`);
  const ms = Number(process.env.FAKE_GIT_SLEEP_MS);
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
const result = spawnSync(process.env.FAKE_GIT_REAL, args, { stdio: "inherit" });
process.exit(result.status ?? 1);
