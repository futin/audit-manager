// evidence-package.mjs — the host side of the evidence queue (audit-observability spec §2 "Package home", §3.3 step 4). The skill never opens the
// database: it stages each finished run's sanitized facts as one package directory under `<AM_HOME>/coverage/pending/`, and the board's ingester (the
// only database writer) applies and removes it. Built-ins only.
//
// A package is `<name>/manifest.json` + `<name>/facts.json`. It is written into `pending/.staging-<random>/`, every file and the directory fsynced,
// then renamed to its final name and the parent fsynced, so a reader of pending/ sees either no package or a complete one. Directories are 0700 and
// files 0600; a linked coverage/, pending/ or package path is refused. Names follow evidence-schema.mjs's per-kind grammar, so no scope text or path
// reaches a name; the manifest carries the project key (a SHA-256), never a path. Staging identical facts again is "unchanged"; other facts under a
// pending name throw EVIDENCE_CONFLICT.
//
// Library: import { projectKey, stagePackage, listPackages, sweepStaging, EvidenceError } from "./evidence-package.mjs"
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { HEX64, PACKAGE_KINDS, PACKAGE_SCHEMA, absoluteLocations, digestInput, parsePackageName, roundProblem, upgradeProblem, validateBatch } from "./evidence-schema.mjs";
import { registryFile } from "./register.mjs";

/** Every failure this module raises: `code` is EVIDENCE_INVALID, EVIDENCE_CONFLICT or EVIDENCE_PATH. */
export class EvidenceError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = "EvidenceError";
    this.code = code;
  }
}

/** A live stagePackage writes, syncs and renames its staging directory within seconds; one this old was left by a process that died. */
const STAGING_STALE_MS = 60 * 60_000;

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const invalid = (why) => new EvidenceError("EVIDENCE_INVALID", `evidence package: ${why}`);

/**
 * The project key: SHA-256 of UTF-8 `JSON.stringify([canonicalRepo, scope])`. `canonicalRepo` is `identityOf(repo)` on the host and the registry's
 * path on the board; `scope` is the exact scope string, whatever it holds.
 * @param {string} canonicalRepo
 * @param {string} scope
 * @returns {string}
 */
export function projectKey(canonicalRepo, scope) {
  if (typeof canonicalRepo !== "string" || !path.isAbsolute(canonicalRepo)) throw invalid("the repo must be an absolute path");
  if (typeof scope !== "string") throw invalid("the scope must be a string");
  return sha256(JSON.stringify([canonicalRepo, scope]));
}

/** `<home>/coverage`, home defaulting to the registry's folder (AM_HOME or ~/.audit-manager). */
export const coverageDir = (home) => path.join(home ?? path.dirname(registryFile()), "coverage");

/** lstat, or null when absent. */
function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

/** Refuses `p` unless it is a real directory (not a link). With `create`, makes it 0700 when missing and tightens it to 0700. False when absent. */
function ownDir(p, { create }) {
  let st = lstatOrNull(p);
  if (!st && create) {
    try {
      fs.mkdirSync(p, { mode: 0o700 });
    } catch (err) {
      if (err.code !== "EEXIST") throw err; // a concurrent stager made it first: re-lstat below and judge what is there
    }
    st = fs.lstatSync(p);
  }
  if (!st) return false;
  if (st.isSymbolicLink() || !st.isDirectory()) throw new EvidenceError("EVIDENCE_PATH", `refusing ${p}: not a real directory`);
  if (create && (st.mode & 0o777) !== 0o700) fs.chmodSync(p, 0o700);
  return true;
}

function fsyncPath(p, flags = "r") {
  const fd = fs.openSync(p, flags);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Creates `file` (it must not exist) 0600 with `data`, fsynced. */
function writeNew(file, data) {
  const fd = fs.openSync(file, "wx", 0o600);
  try {
    fs.writeFileSync(fd, data);
    fs.fchmodSync(fd, 0o600);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** The manifest of an existing pending package `dir`, refusing a linked or non-directory entry; null when unreadable. */
function readManifest(dir) {
  const st = lstatOrNull(dir);
  if (!st) return null;
  if (st.isSymbolicLink() || !st.isDirectory()) throw new EvidenceError("EVIDENCE_PATH", `refusing ${dir}: not a real directory`);
  const file = path.join(dir, "manifest.json");
  const fst = lstatOrNull(file);
  if (!fst?.isFile()) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** The canonical facts and their digest for one package request; throws EVIDENCE_INVALID on anything the contract refuses. */
function prepare({ kind, name, projectKey: key, scope, facts }) {
  if (!Object.hasOwn(PACKAGE_KINDS, kind)) throw invalid(`unknown kind ${JSON.stringify(kind)}`);
  const parsed = parsePackageName(kind, name);
  if (!parsed) throw invalid(`a ${kind} package name must match ${PACKAGE_KINDS[kind].source}`);
  if (typeof key !== "string" || !HEX64.test(key)) throw invalid("the project key must be 64 lowercase hex digits");
  if (typeof scope !== "string") throw invalid("the scope must be a string");
  let canonical;
  if (kind === "run") {
    let rows;
    try {
      ({ rows } = validateBatch(facts));
    } catch (err) {
      throw invalid(err.message);
    }
    const run = rows.runs[0];
    if (run.e !== parsed.e) throw invalid("the facts belong to another evidence id than the name");
    if (run.scope !== scope) throw invalid("the facts belong to another scope");
    canonical = rows;
  } else {
    if (!facts || typeof facts !== "object" || Array.isArray(facts)) throw invalid("facts must be an object");
    const absolute = absoluteLocations(facts);
    if (absolute.length) throw invalid(`${absolute[0]} looks like an absolute path`);
    canonical = facts;
    if (kind === "round") {
      const problem = roundProblem(facts, parsed);
      if (problem) throw invalid(`round facts: ${problem}`);
    }
    if (kind === "upgrade") {
      const problem = upgradeProblem(facts, parsed);
      if (problem) throw invalid(`upgrade facts: ${problem}`);
    }
  }
  return { facts: canonical, digest: sha256(digestInput(kind, key, canonical)) };
}

/**
 * Stages one evidence package as `<home>/coverage/pending/<name>/`: "staged", or "unchanged" when that name is already pending with the same digest.
 * Throws EvidenceError: EVIDENCE_INVALID (unknown kind, a name off its kind's grammar, a bad key, facts the contract refuses, facts for another run or
 * scope, an absolute path anywhere in the facts), EVIDENCE_CONFLICT (the name is pending with another digest; it is kept) or EVIDENCE_PATH (a linked
 * or non-directory coverage/, pending/ or package path). A run package's `facts` is its Batch (evidence-schema.mjs validateBatch); it is stored
 * canonical, and its digest leaves out the staging time and row order. `now` and `beforeRename(stagingDir)` (called once everything is written and
 * synced; a throw aborts and cleans up) are test seams.
 * @param {string | undefined} home
 * @param {{ kind: string, name: string, projectKey: string, scope: string, facts: unknown }} pkg
 * @param {{ now?: Date, beforeRename?: (stagingDir: string) => void }} [opts]
 * @returns {"staged" | "unchanged"}
 */
export function stagePackage(home, pkg, { now, beforeRename } = {}) {
  const { facts, digest } = prepare(pkg);
  const coverage = coverageDir(home);
  fs.mkdirSync(path.dirname(coverage), { recursive: true, mode: 0o700 });
  ownDir(coverage, { create: true });
  const pendingDir = path.join(coverage, "pending");
  ownDir(pendingDir, { create: true });
  const finalDir = path.join(pendingDir, pkg.name);

  const existing = () => {
    if (lstatOrNull(finalDir) === null) return null;
    if (readManifest(finalDir)?.digest === digest) return "unchanged";
    throw new EvidenceError("EVIDENCE_CONFLICT", `evidence package ${pkg.name} is already pending with other facts; it is kept`);
  };
  const already = existing();
  if (already) return already;

  const factsBytes = Buffer.from(JSON.stringify(facts), "utf8");
  const manifest = {
    package: PACKAGE_SCHEMA,
    kind: pkg.kind,
    name: pkg.name,
    projectKey: pkg.projectKey,
    stagedAt: (now ?? new Date()).toISOString(),
    digest,
    facts: { sha256: sha256(factsBytes), length: factsBytes.length },
  };
  const staging = path.join(pendingDir, `.staging-${randomBytes(12).toString("hex")}`);
  fs.mkdirSync(staging, { mode: 0o700 });
  try {
    fs.chmodSync(staging, 0o700);
    writeNew(path.join(staging, "facts.json"), factsBytes);
    writeNew(path.join(staging, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    fsyncPath(staging);
    beforeRename?.(staging);
    try {
      fs.renameSync(staging, finalDir);
    } catch (err) {
      // Someone staged the same name in between: settle it by digest like any restage.
      if (["EEXIST", "ENOTEMPTY", "ENOTDIR"].includes(err.code)) {
        const raced = existing();
        if (raced) return raced;
      }
      throw err;
    }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  fsyncPath(pendingDir);
  return "staged";
}

/**
 * Removes the `pending/.staging-*` directories a killed stagePackage left (its random name means no later stage reuses one), judged by mtime. A younger one
 * is kept: its stager may be alive. Any other name is never touched. Throws EVIDENCE_PATH on a linked folder, before removing anything.
 * @param {string | undefined} home
 * @param {{ now?: Date, dryRun?: boolean }} [opts] `dryRun` reports the same without removing
 * @returns {{ removed: string[], kept: { path: string, reason: string }[] }} absolute paths
 */
export function sweepStaging(home, { now = new Date(), dryRun = false } = {}) {
  const coverage = coverageDir(home);
  const pendingDir = path.join(coverage, "pending");
  const out = { removed: [], kept: [] };
  if (!ownDir(coverage, { create: false }) || !ownDir(pendingDir, { create: false })) return out;
  for (const name of fs.readdirSync(pendingDir).filter((n) => n.startsWith(".staging-")).sort()) {
    const dir = path.join(pendingDir, name);
    try {
      const st = lstatOrNull(dir);
      if (!st) continue; // its stager finished meanwhile
      if (!st.isDirectory()) out.kept.push({ path: dir, reason: "not a real directory" });
      else if (now.getTime() - st.mtimeMs <= STAGING_STALE_MS) {
        out.kept.push({ path: dir, reason: "written within the last hour, so its stager may still run" });
      } else {
        if (!dryRun) fs.rmSync(dir, { recursive: true, force: true });
        out.removed.push(dir);
      }
    } catch (err) {
      out.kept.push({ path: dir, reason: `remove failed: ${err.message}` });
    }
  }
  return out;
}

/**
 * The queue as files alone (no database): pending packages oldest first by stagedAt, then name — those without a readable manifest last, marked
 * `incomplete` — and rejected packages by name with their reason code. `.staging-*` entries are never listed. Throws EVIDENCE_PATH on a linked folder.
 * @param {string | undefined} home
 * @returns {{ pending: { name: string, kind: string | null, stagedAt: string | null, incomplete?: true }[], rejected: { name: string, code: string | null }[] }}
 */
export function listPackages(home) {
  const coverage = coverageDir(home);
  const entries = (dir) => {
    if (!ownDir(coverage, { create: false }) || !ownDir(dir, { create: false })) return [];
    return fs.readdirSync(dir).filter((n) => !n.startsWith(".")).sort();
  };
  const pendingDir = path.join(coverage, "pending");
  const pending = entries(pendingDir).map((name) => {
    const m = readManifest(path.join(pendingDir, name));
    const ok = m && typeof m.kind === "string" && typeof m.stagedAt === "string";
    return ok ? { name, kind: m.kind, stagedAt: m.stagedAt } : { name, kind: null, stagedAt: null, incomplete: true };
  });
  pending.sort((a, b) => (a.stagedAt === null) - (b.stagedAt === null) || (a.stagedAt ?? "").localeCompare(b.stagedAt ?? "") || a.name.localeCompare(b.name));
  const rejectedDir = path.join(coverage, "rejected");
  const rejected = entries(rejectedDir).map((name) => {
    let code = null;
    try {
      const reason = path.join(rejectedDir, name, "reason.json");
      if (lstatOrNull(reason)?.isFile()) code = JSON.parse(fs.readFileSync(reason, "utf8")).code ?? null;
    } catch {
      // An unreadable reason lists the package without a code.
    }
    return { name, code };
  });
  return { pending, rejected };
}
