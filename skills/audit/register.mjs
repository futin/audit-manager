#!/usr/bin/env node
// Step 6's registry write: records an audited folder in the board's registry.
// CLI: node register.mjs --repo <path> [--scope <scope>]  — upserts the folder into <AM_HOME or ~/.audit-manager>/registry.json (a folder under the OS
//      temp dir is refused while AM_HOME is unset);
//      node register.mjs --remove --repo <path>           — drops every entry for the folder.
// Never blocks a run: every failure is one `register.mjs: ` line on stderr and the exit code is always 0. The board's server imports the exports.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import { isMain } from "./cli.mjs";
import { withFileLock, withFileLockAsync } from "./file-lock.mjs";
import { identityOf } from "./identity.mjs";

// Types: the JSDoc below is the board's type for this module. After changing an exported signature, run `pnpm types:skill` to regenerate the committed
// register.d.mts beside it (never hand-edit that file); a Jest test fails while the two differ.

/** @typedef {{ path: string, scope: string, name: string, registeredAt: string, updatedAt: string }} Entry */
/** @typedef {{ schema: number, repos: Entry[] }} Registry */

export const SCHEMA = 1;

const USAGE = "usage: register.mjs --repo <path> [--scope <scope>] | --remove --repo <path>";

/** The CLIs' wait for the registry lock: past its stale limit (10 s), so a lock left by a crashed writer is reclaimed instead of losing the entry. */
export const CLI_LOCK_WAIT_MS = 12_000;

/**
 * The CLIs' registry lock wait under `env`: `AM_REGISTRY_LOCK_WAIT_MS` when it is a whole number of milliseconds (a test hook, so a held-lock case does
 * not wait 12 s), else `CLI_LOCK_WAIT_MS`.
 * @param {Record<string, string | undefined>} env
 * @returns {number}
 */
export function cliLockWait(env) {
  const ms = Number(env.AM_REGISTRY_LOCK_WAIT_MS);
  return Number.isInteger(ms) && ms >= 0 ? ms : CLI_LOCK_WAIT_MS;
}

/**
 * `<AM_HOME or ~/.audit-manager>/registry.json`.
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function registryFile(env = process.env) {
  return path.join(env.AM_HOME || path.join(os.homedir(), ".audit-manager"), "registry.json");
}

/**
 * The registry at `file`, `{ registry }`, or `{ unreadable: <cause> }`. A missing file is an empty registry.
 * @param {string} file
 * @returns {{ registry: Registry } | { unreadable: string }}
 */
export function readRegistry(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return { registry: { schema: SCHEMA, repos: [] } };
    return { unreadable: err.message };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { unreadable: "invalid JSON" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { unreadable: "invalid JSON" };
  if (parsed.schema !== SCHEMA) return { unreadable: `schema ${String(parsed.schema)} — expected ${SCHEMA}` };
  if (!Array.isArray(parsed.repos)) return { unreadable: "invalid JSON" };
  return { registry: parsed };
}

/**
 * Display name: the folder's basename, with the scope appended for a scoped entry (the root is `path` minus its trailing `/<scope>`).
 * @param {string} p
 * @param {string} scope
 * @returns {string}
 */
export function entryName(p, scope) {
  if (scope === ".") return path.basename(p);
  const root = p.endsWith(`/${scope}`) ? p.slice(0, -(scope.length + 1)) : p;
  return `${path.basename(root)} › ${scope}`;
}

/**
 * A new registry with `path` registered or refreshed; later duplicates of the same path are dropped.
 * @param {Registry} registry
 * @param {{ path: string, scope: string }} entry
 * @param {Date} now
 * @returns {Registry}
 */
export function upsertEntry(registry, { path: p, scope }, now) {
  const stamp = now.toISOString();
  const repos = [];
  let seen = false;
  for (const e of registry.repos) {
    if (e.path !== p) repos.push(e);
    else if (!seen) {
      seen = true;
      repos.push({ ...e, path: p, scope, name: entryName(p, scope), updatedAt: stamp });
    }
  }
  if (!seen) repos.push({ path: p, scope, name: entryName(p, scope), registeredAt: stamp, updatedAt: stamp });
  return { ...registry, repos };
}

/**
 * A new registry without any entry for `path`, and whether one was dropped.
 * @param {Registry} registry
 * @param {string} p
 * @returns {{ registry: Registry, removed: boolean }}
 */
export function removeEntry(registry, p) {
  const repos = registry.repos.filter((e) => e.path !== p);
  return { registry: { ...registry, repos }, removed: repos.length !== registry.repos.length };
}

/**
 * Atomic write: temp file in the same directory, then rename. Throws on failure.
 * @param {string} file
 * @param {Registry} registry
 * @returns {void}
 */
export function saveRegistry(file, registry) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.registry.json.${process.pid}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(registry, null, 2) + "\n");
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/** @typedef {{ registry: Registry, changed: boolean } | { unreadable: string } | { locked: true }} RegistryUpdate */

/**
 * The read-change-save `updateRegistry` and `updateRegistryAsync` run under the lock.
 * @param {string} file
 * @param {(registry: Registry) => Registry | null} change
 * @returns {RegistryUpdate}
 */
function changeRegistry(file, change) {
  const read = readRegistry(file);
  if ("unreadable" in read) return { unreadable: read.unreadable };
  const next = change(read.registry);
  if (next === null) return { registry: read.registry, changed: false };
  saveRegistry(file, next);
  return { registry: next, changed: true };
}

/**
 * Creates the registry's directory first unless `mkdir` is false, so two first-ever registrations take the lock instead of both running unlocked; a
 * remove passes false, and with no directory it runs unlocked and creates nothing.
 * @param {string} file
 * @param {boolean} mkdir
 */
function lockOf(file, mkdir) {
  if (mkdir) fs.mkdirSync(path.dirname(file), { recursive: true });
  return `${file}.lock`;
}

/**
 * Reads the registry at `file`, calls `change` on it and saves what it returns, all under `<file>.lock` (`file-lock.mjs`), so register.mjs, import-legacy
 * and the board (separate processes) never interleave a read-modify-write and lose each other's entry. `change` returning null writes nothing. Answers
 * `{ registry, changed }` (the registry now on disk), `{ unreadable }`, or `{ locked: true }` when another writer held the lock for `waitMs` (2 s); a
 * failed save throws. Waits synchronously, for the CLIs; the board uses `updateRegistryAsync`.
 * @param {string} file
 * @param {(registry: Registry) => Registry | null} change
 * @param {{ waitMs?: number, mkdir?: boolean }} [opts]
 * @returns {RegistryUpdate}
 */
export function updateRegistry(file, change, { waitMs, mkdir = true } = {}) {
  const out = withFileLock(lockOf(file, mkdir), () => changeRegistry(file, change), { waitMs });
  return out.busy ? { locked: true } : out.value;
}

/**
 * `updateRegistry` waiting on a timer, so the board's event loop keeps serving while another process holds the lock.
 * @param {string} file
 * @param {(registry: Registry) => Registry | null} change
 * @param {{ waitMs?: number, mkdir?: boolean }} [opts]
 * @returns {Promise<RegistryUpdate>}
 */
export async function updateRegistryAsync(file, change, { waitMs, mkdir = true } = {}) {
  const out = await withFileLockAsync(lockOf(file, mkdir), () => changeRegistry(file, change), { waitMs });
  return out.busy ? { locked: true } : out.value;
}

/** Whether `p` (a realpath) is inside the OS temp dir. */
function isUnderTmp(p) {
  let tmp;
  try {
    tmp = fs.realpathSync(os.tmpdir());
  } catch {
    return false;
  }
  const rel = path.relative(tmp, p);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

const warn = (msg) => process.stderr.write(`register.mjs: ${msg}\n`);

/**
 * Runs the CLI. Always returns 0; every problem is a stderr warning.
 * @param {string[]} argv
 * @param {Record<string, string | undefined>} [env]
 * @returns {number}
 */
export function main(argv, env = process.env) {
  try {
    let values;
    try {
      ({ values } = parseArgs({ args: argv, options: { repo: { type: "string" }, scope: { type: "string" }, remove: { type: "boolean" } } }));
    } catch {
      values = {};
    }
    if (!values.repo) return warn(USAGE), 0;

    const abs = path.resolve(values.repo);
    let target;
    try {
      target = fs.realpathSync(abs);
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
      if (!values.remove) return warn(`${abs} does not exist — not registered`), 0;
      target = abs;
    }
    target = identityOf(target);

    // A stray run (a test, a probe) with no AM_HOME would write a throwaway folder into the user's real registry and the board would list it for good.
    if (!values.remove && !env.AM_HOME && isUnderTmp(target)) return warn(`${target} is under the OS temp dir and AM_HOME is unset — not registered`), 0;

    const file = registryFile(env);
    let missing = false;
    const change = (registry) => {
      if (!values.remove) return upsertEntry(registry, { path: target, scope: values.scope || "." }, new Date());
      const out = removeEntry(registry, target);
      missing = !out.removed;
      return out.removed ? out.registry : null;
    };
    let out;
    try {
      out = updateRegistry(file, change, { waitMs: cliLockWait(env), mkdir: !values.remove });
    } catch (err) {
      return warn(`could not save registry.json — ${err.message}`), 0;
    }
    if ("unreadable" in out) return warn(`registry.json could not be read — ${out.unreadable} — left unchanged`), 0;
    if ("locked" in out) return warn(`registry.json is locked by another writer — ${target} not ${values.remove ? "removed" : "registered"}`), 0;
    if (missing) warn(`${target} is not registered`);
  } catch (err) {
    warn(err.message);
  }
  return 0;
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
