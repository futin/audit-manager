// merge-rules.mjs — the rules two sides' audit files merge by, shared by reconcile-land.mjs (a landing run), merge-ledger.mjs (two machines' merge) and
// the /improve driver: the ledger merge, a file read at a git ref, the next free report number and whether two records are the same run. Reads only, no
// CLI, and it reaches no census, record or state code (module-graph.test.mjs), so a load failure there never stops the driver.
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { gitSafe } from "./git.mjs";
import { SCHEMA, contentVersions } from "./ledger.mjs";
import { formatReportName } from "./report-name.mjs";

/** A condition the caller reports and exits 1 on (scope mismatch, bad JSON, duplicate run id), not a bug. */
export class Refusal extends Error {}

export const LEDGER_REL = "audits/coverage.json";
export const git = (repo, args, opts = {}) => gitSafe(repo, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, ...opts });

/** Throws a plain Error (a caller bug, not a Refusal) unless `ref` names a commit: an unknown ref must never read as "the file is absent". */
export function assertRef(repo, ref) {
  try {
    git(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    throw new Error(`unknown git ref ${ref}`);
  }
}

/** The text of `rel` at git ref `ref`, or null when the ref has no such file; an unknown `ref` throws. */
export function showAt(repo, ref, rel) {
  assertRef(repo, ref);
  try {
    return git(repo, ["show", `${ref}:./${rel}`], { stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
}

/** `audits/coverage.json` at `ref`; null when the ref has none (a first Measure's base); a Refusal when it is not valid JSON. */
export function readLedgerAt(repo, ref) {
  const text = showAt(repo, ref, LEDGER_REL);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new Refusal(`${LEDGER_REL} at ${ref} is not valid JSON`);
  }
}

const TIER_RANK = { quick: 0, deep: 1 };

/** Which of two entries for one (file, dimension) survives: matches the merged tree, then deeper tier, then later run date, then larger run id. */
function pick(x, xRuns, y, yRuns, current) {
  const score = (entry, runs) => [entry.v === current ? 1 : 0, TIER_RANK[entry.tier] ?? -1, runs?.[entry.run]?.date ?? "", entry.run];
  const sx = score(x, xRuns);
  const sy = score(y, yRuns);
  for (let i = 0; i < sx.length; i++) {
    if (sx[i] > sy[i]) return x;
    if (sx[i] < sy[i]) return y;
  }
  return x;
}

/** One ledger from two: entries merged per (file, dimension) with `pick`, runs unioned (unreferenced ones dropped), the later `lastFull`. */
export function mergeLedgers(a, b, currentVersions) {
  for (const l of [a, b]) if (l.schema !== SCHEMA) throw new Error(`unknown schema version ${l.schema}`);
  const entries = {};
  for (const rel of new Set([...Object.keys(a.entries ?? {}), ...Object.keys(b.entries ?? {})])) {
    const ea = a.entries?.[rel] ?? {};
    const eb = b.entries?.[rel] ?? {};
    entries[rel] = {};
    for (const dim of new Set([...Object.keys(ea), ...Object.keys(eb)])) {
      if (!eb[dim]) entries[rel][dim] = ea[dim];
      else if (!ea[dim]) entries[rel][dim] = eb[dim];
      else entries[rel][dim] = pick(ea[dim], a.runs, eb[dim], b.runs, currentVersions.get(rel));
    }
  }
  const allRuns = { ...(b.runs ?? {}), ...(a.runs ?? {}) };
  const referenced = new Set(Object.values(entries).flatMap((byDim) => Object.values(byDim).map((e) => e.run)));
  const runs = Object.fromEntries(Object.entries(allRuns).filter(([id]) => referenced.has(id)));
  const lastFull = [a.lastFull, b.lastFull].filter(Boolean).sort().pop() ?? null;
  return { schema: SCHEMA, scope: a.scope, lastFull, runs, entries };
}

/** One ledger from the default branch's side (first: it supplies `scope` and wins a full tie) and the landing branch's; a null side yields the other. */
export function mergeSides(repo, defaultLedger, landingLedger) {
  if (!defaultLedger) return landingLedger ?? null;
  if (!landingLedger) return defaultLedger;
  if (defaultLedger.scope !== landingLedger.scope) throw new Refusal(`scope differs (${defaultLedger.scope} vs ${landingLedger.scope})`);
  const rels = [...new Set([...Object.keys(defaultLedger.entries ?? {}), ...Object.keys(landingLedger.entries ?? {})])];
  return mergeLedgers(defaultLedger, landingLedger, contentVersions(repo, rels, { git: true }));
}

/** `audits/<name>` of report `n` of `date` (report-name.mjs is the grammar). */
export const reportPath = (date, n, ext, spelling) => path.posix.join("audits", formatReportName({ date, n, ext, spelling }));

// lstat, not existsSync: a dangling symlink in the folder holds its number too, so a report is never moved onto a path that would be written through.
function onDisk(abs) {
  try {
    fs.lstatSync(abs);
    return true;
  } catch {
    return false;
  }
}

/** Whether `rel` is held on the checked-out tree or in the index, or (given `defaultRef`) at that ref. */
function held(repo, rel, defaultRef) {
  return onDisk(path.join(repo, rel)) || git(repo, ["ls-files", "-z", "--", rel]) !== "" || (defaultRef != null && showAt(repo, defaultRef, rel) !== null);
}

/** The first number from 2 of `date` that is free: no .md or .json of it, in either spelling, on the tree, in the index or (given) at `defaultRef`. */
export function firstFreeNumber(repo, date, defaultRef) {
  const taken = (k) => ["md", "json"].some((ext) => held(repo, reportPath(date, k, ext), defaultRef) || held(repo, reportPath(date, k, ext, "legacy"), defaultRef));
  let n = 2;
  while (taken(n)) n++;
  return n;
}

const isRecord = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const runOnly = ({ state: _state, reportPath: _reportPath, priorReport: _priorReport, ...rest }) => rest;

/**
 * Whether two parsed records are the same run: both plain objects, deeply equal outside `state` (rebuilt on every merge), `reportPath` (rewritten when
 * a copy moves to another name) and `priorReport` (rewritten when the prior it names moved). Anything else — null, an array, a string — is no record, so it
 * is never the same run.
 */
export const sameRun = (a, b) => isRecord(a) && isRecord(b) && isDeepStrictEqual(runOnly(a), runOnly(b));
