#!/usr/bin/env node
// Step 6's registry write: records an audited folder in the board's registry (spec §4, docs/superpowers/specs/2026-11-30-board-phase1-design.md).
// CLI: node register.mjs --repo <path> [--scope <scope>]  — upserts the folder into <AM_HOME or ~/.audit-manager>/registry.json;
//      node register.mjs --remove --repo <path>           — drops every entry for the folder.
// Never blocks a run: every failure is one `register.mjs: ` line on stderr and the exit code is always 0. The board's server imports the exports.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const SCHEMA = 1;

const USAGE = "usage: register.mjs --repo <path> [--scope <scope>] | --remove --repo <path>";

/** `<AM_HOME or ~/.audit-manager>/registry.json`. */
export function registryFile(env = process.env) {
  return path.join(env.AM_HOME || path.join(os.homedir(), ".audit-manager"), "registry.json");
}

/** The registry at `file`, `{ registry }`, or `{ unreadable: <cause> }`. A missing file is an empty registry. */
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

/** Display name: the folder's basename, with the scope appended for a scoped entry (the root is `path` minus its trailing `/<scope>`). */
export function entryName(p, scope) {
  if (scope === ".") return path.basename(p);
  const root = p.endsWith(`/${scope}`) ? p.slice(0, -(scope.length + 1)) : p;
  return `${path.basename(root)} › ${scope}`;
}

/** A new registry with `path` registered or refreshed; later duplicates of the same path are dropped. */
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

/** A new registry without any entry for `path`, and whether one was dropped. */
export function removeEntry(registry, p) {
  const repos = registry.repos.filter((e) => e.path !== p);
  return { registry: { ...registry, repos }, removed: repos.length !== registry.repos.length };
}

/** Atomic write: temp file in the same directory, then rename. Throws on failure. */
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

const warn = (msg) => process.stderr.write(`register.mjs: ${msg}\n`);

/** Runs the CLI. Always returns 0; every problem is a stderr warning. */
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

    const file = registryFile(env);
    const read = readRegistry(file);
    if (read.unreadable !== undefined) return warn(`registry.json could not be read — ${read.unreadable} — left unchanged`), 0;

    let next;
    if (values.remove) {
      const out = removeEntry(read.registry, target);
      if (!out.removed) return warn(`${target} is not registered`), 0;
      next = out.registry;
    } else {
      next = upsertEntry(read.registry, { path: target, scope: values.scope || "." }, new Date());
    }
    try {
      saveRegistry(file, next);
    } catch (err) {
      warn(`could not save registry.json — ${err.message}`);
    }
  } catch (err) {
    warn(err.message);
  }
  return 0;
}

function resolvedArgv1() {
  try {
    return fs.realpathSync(process.argv[1]);
  } catch {
    return path.resolve(process.argv[1]);
  }
}

if (process.argv[1] && resolvedArgv1() === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
