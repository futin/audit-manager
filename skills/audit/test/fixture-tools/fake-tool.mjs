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

// The cwd is a temp dir the census removes once the tool exits, so what the tool can see there is recorded while it runs (#71).
const seen = (file) => fs.existsSync(path.join(process.cwd(), file));
if (env("RECORD")) {
  const record = { cwd: process.cwd(), args, cwdHasJscpdJson: seen(".jscpd.json"), cwdHasPackageJson: seen("package.json") };
  fs.appendFileSync(env("RECORD"), `${JSON.stringify(record)}\n`);
}
if (env("SLEEP_MS")) sleep(env("SLEEP_MS"));
if (env("STDERR")) process.stderr.write(env("STDERR"));
if (env("STDOUT_FILE")) process.stdout.write(fs.readFileSync(env("STDOUT_FILE")));
if (env("REPORT_FILE")) {
  const outDir = args[args.indexOf("--output") + 1];
  // `@SCAN_REL@` becomes the scan path (the last arg) relative to the cwd — how jscpd 4.3.0 prints a name scanned from outside its cwd.
  const report = fs.readFileSync(env("REPORT_FILE"), "utf8").replaceAll("@SCAN_REL@", path.relative(process.cwd(), args.at(-1)));
  fs.writeFileSync(path.join(outDir, "jscpd-report.json"), report);
}
process.exitCode = Number(env("EXIT") ?? 0);
