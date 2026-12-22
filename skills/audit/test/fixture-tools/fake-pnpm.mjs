#!/usr/bin/env node
// Stand-in for pnpm in the dependencies.mjs tests, named by AUDIT_PNPM_BIN. FAKE_PNPM is JSON: `{ version, audit, outdated }`, each a list of attempts
// `{ stdout, stderr, exit, sleep, hang, grandchild }`; the n-th start of a command takes the n-th attempt, or the last one. Every start and end is a JSON
// line in FAKE_PNPM_RECORD, so a test reads what ran, where, in what order and under which pid. Built-ins only.
import { spawn } from "node:child_process";
import fs from "node:fs";

const args = process.argv.slice(2);
const command = args[0] === "--version" ? "version" : args[0];
const record = process.env.FAKE_PNPM_RECORD;
const note = (event, extra = {}) => fs.appendFileSync(record, `${JSON.stringify({ event, command, at: Date.now(), pid: process.pid, ...extra })}\n`);

const starts = fs.existsSync(record)
  ? fs.readFileSync(record, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((e) => e.event === "start" && e.command === command).length
  : 0;
const attempts = JSON.parse(process.env.FAKE_PNPM)[command];
const attempt = attempts[Math.min(starts, attempts.length - 1)];
const retries = [process.env.pnpm_config_fetch_retries, process.env.npm_config_fetch_retries];
note("start", { args, cwd: process.cwd(), retries });

// A child that ignores SIGTERM and holds the output pipe: what a timeout must still end.
if (attempt.grandchild) {
  const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: ["ignore", "inherit", "inherit"] });
  note("grandchild", { pid: child.pid });
}
if (attempt.hang) setInterval(() => {}, 1000);
else {
  setTimeout(() => {
    process.stdout.write(attempt.stdout ?? "");
    process.stderr.write(attempt.stderr ?? "");
    note("end");
    process.exitCode = attempt.exit ?? 0;
  }, attempt.sleep ?? 0);
}
