#!/usr/bin/env node
// Stand-in for knip / jscpd in census tests. Reached through a symlink named `knip` or `jscpd`; the link name picks the env prefix
// (FAKE_KNIP_* / FAKE_JSCPD_*), so one test can give the two tools different behaviour. Node built-ins only, so the link works from anywhere.
import fs from "node:fs";
import path from "node:path";

const tool = path.basename(process.argv[1]).toUpperCase();
const env = (name) => process.env[`FAKE_${tool}_${name}`];
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(ms));
const args = process.argv.slice(2);

if (args.includes("--version")) {
  if (env("VERSION_SLEEP_MS")) sleep(env("VERSION_SLEEP_MS"));
  if (env("VERSION_EXIT")) process.exit(Number(env("VERSION_EXIT")));
  process.stdout.write(`${env("VERSION") ?? "9.9.9"}\n`);
  process.exit(0);
}

if (env("RECORD")) fs.appendFileSync(env("RECORD"), `${JSON.stringify({ cwd: process.cwd(), args })}\n`);
if (env("SLEEP_MS")) sleep(env("SLEEP_MS"));
if (env("STDERR")) process.stderr.write(env("STDERR"));
if (env("STDOUT_FILE")) process.stdout.write(fs.readFileSync(env("STDOUT_FILE")));
if (env("REPORT_FILE")) {
  const outDir = args[args.indexOf("--output") + 1];
  fs.copyFileSync(env("REPORT_FILE"), path.join(outDir, "jscpd-report.json"));
}
process.exitCode = Number(env("EXIT") ?? 0);
