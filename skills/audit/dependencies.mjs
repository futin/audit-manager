#!/usr/bin/env node
// dependencies.mjs — the check behind the script-only `dependencies` dimension: asks pnpm which packages of a repo are vulnerable, deprecated or behind and
// writes the keyed findings to <state>/dependencies.json, which census-findings.mjs files and merges. It writes nothing in the repo.
//
//   { status: "ran", pnpm, checkedAt, findings, notCovered }   the findings, as deps-findings.mjs builds them
//   { status: "not-checked", reason }                          the check could not run: never a score, and never a clean result
//
// If any part fails, the whole check is not-checked: a partial one would score too high. An existing result is kept and the registry is not asked again, so a
// resumed run cannot change its findings halfway.
//
// pnpm runs only with `--trusted`, the census's rule for knip: it can execute the checkout's `.pnpmfile.cjs` and switches to the version `packageManager`
// names. It sends package names and versions to the registry the repo is configured for.
//
// CLI: node dependencies.mjs <repo> --state <dir> [--trusted]     exit 0 for both results, 2 for bad usage
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { isMain, parseCli } from "./cli.mjs";
import { buildDepsFindings, isAuditShape, isOutdatedShape } from "./deps-findings.mjs";
import { findTool } from "./find-tool.mjs";
import { parsePnpmLock, UnsupportedLock } from "./pnpm-lock.mjs";
import { processGroups } from "./process-group.mjs";

const USAGE = "usage: dependencies.mjs <repo> --state <dir> [--trusted]\n";
const RESULT_FILE = "dependencies.json";
const LINE_SHOWN = 300;
const KILL_GRACE_MS = 2000;
// Overridable for tests only.
const TIMEOUT_MS = Number(process.env.AUDIT_PNPM_TIMEOUT_MS ?? 60_000);
const RETRY_MS = Number(process.env.AUDIT_PNPM_RETRY_MS ?? 5_000);

/** The check could not run; `message` is the cause as the report prints it. */
class NotChecked extends Error {}

/** The pnpm processes running now, each leading its own group, so a timeout reaches whatever pnpm itself started and nothing else. */
const groups = processGroups();

/** pnpm waits 10 s before its first fetch retry and a minute before its second, longer than our limit: with one, it still gets to name what failed. */
const pnpmEnv = () => ({ ...process.env, pnpm_config_fetch_retries: "1", npm_config_fetch_retries: "1" });

/** One pnpm process to its end: `{ status, stdout, stderr, timedOut }`. A start that fails is status null with the reason as stderr. Never rejects. */
function runOnce(bin, args, cwd) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const child = spawn(bin, args, { cwd, env: pnpmEnv(), stdio: ["ignore", "pipe", "pipe"], detached: true });
    groups.track(child.pid);
    const timer = setTimeout(() => {
      timedOut = true;
      groups.terminate(child.pid, KILL_GRACE_MS);
    }, TIMEOUT_MS);
    const done = (status, why = "") => {
      clearTimeout(timer);
      groups.release(child.pid);
      resolve({ status, stdout, stderr: stderr + why, timedOut });
    };
    child.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
    child.once("error", (e) => done(null, e.message));
    child.once("close", (status) => done(status));
  });
}

/** The JSON value in `text`, which pnpm may print after warning lines; undefined when there is none. */
function jsonIn(text) {
  for (const { index } of text.matchAll(/^[{[]/gm)) {
    try {
      return JSON.parse(text.slice(index));
    } catch {
      /* a `[WARN] …` line, or output cut short: the value may start further down */
    }
  }
  return undefined;
}

/** The one line that says why a command failed: from stderr, or from stdout when that is empty. A warning is used only when there is nothing else. */
function errorLine({ status, stdout, stderr }) {
  const lines = (stderr.trim() || stdout).split("\n").map((line) => line.trim()).filter(Boolean);
  return lines.find((line) => !/^\[?WARN\b/.test(line)) ?? lines[0] ?? `exit ${status}`;
}

/**
 * What a registry credential looks like in an error line, each with its replacement. They overlap on purpose: losing a harmless word costs nothing, and the
 * line ends up in a committed report. In a URL everything up to the last `@` goes when a `:` opens a password (which may hold an unencoded `/`), except a
 * port followed by a scoped package (`localhost:4873/@scope/pkg`).
 */
const CREDENTIALS = [
  [/(\w:\/\/)[^\s/:@]*:(?!\d+\/(?:[^\s@]*\/)?@)\S*@/g, "$1"],
  [/(\w:\/\/)[^\s/?#]*@/g, "$1"],
  [/(\w:\/\/[^\s?]*)\?\S*/g, "$1"],
  [/([\w-]*(?:auth|token|passw(?:or)?d|secret|api-?key)[\w-]*["']?\s*=\s*)\S+/gi, "$1***"],
  [/((?:\b|_)(?:authorization|authToken|auth|password|token)["']?:\s*["']?)(?:(?:Bearer|Basic)\s+)?[^\s"',}]+/gi, "$1***"],
  [/\b(Bearer|Basic)\s+[^\s"',}]+/gi, "$1 ***"],
  [/\bnpm_[A-Za-z0-9]{20,}/g, "***"],
];

/** `line` as it may be kept in a committed report: without credentials, then cut to length. */
const publicLine = (line) => CREDENTIALS.reduce((text, [shape, shown]) => text.replace(shape, shown), line).slice(0, LINE_SHOWN);

/**
 * Runs `pnpm <args>` and returns what `read` makes of its output. `read` answers undefined for a failure, which is tried once more, and throws NotChecked for
 * output there is no point in asking for again. pnpm exits 1 both when it finds something and when it fails, so the exit code decides nothing here.
 */
async function ask(pnpm, args, read) {
  const name = `pnpm ${args[0]}`;
  for (let attempt = 1; ; attempt++) {
    const result = await runOnce(pnpm.bin, args, pnpm.cwd);
    if (!result.timedOut) {
      const value = read(result);
      if (value !== undefined) return value;
    }
    if (attempt === 2) throw new NotChecked(result.timedOut ? `${name} timed out` : `${name} failed: ${publicLine(result.error ?? errorLine(result))}`);
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
  }
}

/** A reader for a command's JSON: undefined without any, or for pnpm 11's `{ error: { message } }`, whose message becomes the failure's line. */
const jsonOf = (hasShape, version) => (result) => {
  const value = jsonIn(result.stdout);
  if (value === undefined) return undefined;
  if (typeof value?.error?.message === "string") {
    result.error = value.error.message.trim().split("\n")[0];
    return undefined;
  }
  if (!hasShape(value)) throw new NotChecked(`unrecognised pnpm ${version} output`);
  return value;
};

function readLock(repo) {
  try {
    return parsePnpmLock(fs.readFileSync(path.join(repo, "pnpm-lock.yaml"), "utf8"));
  } catch (e) {
    throw new NotChecked(`unsupported pnpm-lock.yaml (${e instanceof UnsupportedLock ? e.message : (e.code ?? e.message)})`);
  }
}

/** Each workspace's `package.json` text by its directory in the lockfile; one that is missing, or outside the audited directory, is left out. */
function readManifests(repo, importers) {
  const manifests = new Map();
  for (const { dir } of importers) {
    if (dir.startsWith("..")) continue;
    try {
      manifests.set(dir, fs.readFileSync(path.join(repo, dir, "package.json"), "utf8"));
    } catch {
      /* a finding there points at the root manifest instead */
    }
  }
  return manifests;
}

async function check(repo, trusted) {
  if (!trusted) throw new NotChecked("untrusted checkout");
  const lock = readLock(repo);
  const found = findTool("pnpm", "AUDIT_PNPM_BIN");
  if (!found) throw new NotChecked("pnpm not installed");

  const pnpm = { bin: found.bin, cwd: repo };
  // First and alone: it may download the version `packageManager` names, which would otherwise count against both limits below.
  const version = await ask(pnpm, ["--version"], ({ status, stdout }) => (status === 0 ? stdout.match(/^\d+\.\d+\.\d+\S*$/m)?.[0] : undefined));
  const [audit, outdated] = await Promise.all([
    ask(pnpm, ["audit", "--json"], jsonOf(isAuditShape, version)),
    ask(pnpm, ["outdated", "-r", "--format", "json"], jsonOf(isOutdatedShape, version)),
  ]);
  const { findings, notCovered } = buildDepsFindings({ audit, outdated, lock, manifests: readManifests(repo, lock.importers) });
  return { status: "ran", pnpm: version, checkedAt: new Date().toISOString(), findings, notCovered };
}

/** This state's earlier result, or null when there is none that parses. */
function existing(file) {
  try {
    const result = JSON.parse(fs.readFileSync(file, "utf8"));
    return result?.status === "ran" || result?.status === "not-checked" ? result : null;
  } catch {
    return null;
  }
}

function write(file, result) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(result, null, 2)}\n`);
  fs.renameSync(temp, file);
}

const summary = (result) => `dependencies: ${result.status === "ran" ? `ran, ${result.findings.length} findings` : `not checked: ${result.reason}`}\n`;

async function main() {
  const cli = parseCli(process.argv.slice(2), { state: { type: "string" }, trusted: { type: "boolean" } });
  if (!cli || cli.positionals.length !== 1 || !cli.values.state) {
    process.stderr.write(USAGE);
    process.exitCode = 2;
    return;
  }
  // The groups are detached: stopped from outside, this process must take them along itself.
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    process.once(signal, () => {
      groups.killAll();
      process.exit(1);
    });
  }
  const file = path.join(cli.values.state, RESULT_FILE);
  let result = existing(file);
  if (!result) {
    result = await check(path.resolve(cli.positionals[0]), cli.values.trusted === true).catch((e) => {
      if (e instanceof NotChecked) return { status: "not-checked", reason: e.message };
      throw e;
    });
    write(file, result);
  }
  // One command can fail for good while the other still runs or waits for its second try: its answer no longer matters, so it ends here with this process.
  process.stdout.write(summary(result), () => {
    groups.killAll();
    process.exit(0);
  });
}

if (isMain(import.meta.url)) await main();
