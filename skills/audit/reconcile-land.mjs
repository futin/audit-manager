// Reconcile for a landing run's audit files on a branch that has just merged the default branch (docs/subsystems/run-json.md, "Reconcile"):
// the ledger merge of the two sides, the landing run's report name when the default branch already holds it, and the duplicate-run-id check.
// A refusal is a `Refusal` (the caller exits 1), as opposed to a bug. Messages are bare: each caller adds its own prefix and suffix.
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { gitSafe } from "./git.mjs";
import { contentVersions } from "./ledger.mjs";
import { mergeLedgers } from "./merge-ledger.mjs";
import { formatReportName, parseReportName } from "./report-name.mjs";

/** A condition the caller reports and exits 1 on (scope mismatch, bad JSON, duplicate run id), not a bug. */
export class Refusal extends Error {}

const LEDGER_REL = "audits/coverage.json";
const git = (repo, args, opts = {}) => gitSafe(repo, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, ...opts });

/** Throws a plain Error (a caller bug, not a Refusal) unless `ref` names a commit: an unknown ref must never read as "the file is absent". */
function assertRef(repo, ref) {
  try {
    git(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    throw new Error(`unknown git ref ${ref}`);
  }
}

/** The text of `rel` at git ref `ref`, or null when the ref has no such file; an unknown `ref` throws. */
function showAt(repo, ref, rel) {
  assertRef(repo, ref);
  try {
    return git(repo, ["show", `${ref}:${rel}`], { stdio: ["ignore", "pipe", "ignore"] });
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

/** One ledger from the default branch's side (first: it supplies `scope` and wins a full tie) and the landing branch's; a null side yields the other. */
export function mergeSides(repo, defaultLedger, landingLedger) {
  if (!defaultLedger) return landingLedger ?? null;
  if (!landingLedger) return defaultLedger;
  if (defaultLedger.scope !== landingLedger.scope) throw new Refusal(`scope differs (${defaultLedger.scope} vs ${landingLedger.scope})`);
  const rels = [...new Set([...Object.keys(defaultLedger.entries ?? {}), ...Object.keys(landingLedger.entries ?? {})])];
  return mergeLedgers(defaultLedger, landingLedger, contentVersions(repo, rels, { git: true }));
}

/** `audits/<name>` of report `n` of `date` (report-name.mjs is the grammar). */
const reportPath = (date, n, ext, spelling) => path.posix.join("audits", formatReportName({ date, n, ext, spelling }));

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
  return onDisk(path.join(repo, rel)) || git(repo, ["ls-files", "--", rel]).trim() !== "" || (defaultRef != null && showAt(repo, defaultRef, rel) !== null);
}

/** The first number from 2 of `date` that is free: no .md or .json of it, in either spelling, on the tree, in the index or (given) at `defaultRef`. */
export function firstFreeNumber(repo, date, defaultRef) {
  const taken = (k) => ["md", "json"].some((ext) => held(repo, reportPath(date, k, ext), defaultRef) || held(repo, reportPath(date, k, ext, "legacy"), defaultRef));
  let n = 2;
  while (taken(n)) n++;
  return n;
}

const outsideState = (text) => {
  try {
    const { state: _state, ...rest } = JSON.parse(text);
    return rest;
  } catch {
    return text;
  }
};

/**
 * The landing record's path (`recordRel`, `audits/<name>.json`) once its name is free on `defaultRef`; `recordRel` itself when it is. Taken means
 * `defaultRef` holds a .json of that name with another run id, or a .md of that name without a .json of `runId`. A .json of that name carrying `runId`
 * is the repair (not taken) when it equals `landingRef:<recordRel>` outside `state`, or when no `landingRef` is given; when it differs it is a
 * duplicate run id, which is a Refusal and never an overwrite. A taken name moves to the next free `<date>-audit-N`. Nothing is written.
 */
export function freeReportName(repo, recordRel, runId, defaultRef, landingRef) {
  assertRef(repo, defaultRef);
  if (landingRef != null) assertRef(repo, landingRef);
  const report = parseReportName(path.posix.basename(recordRel));
  if (!report) return recordRel;
  const dir = path.posix.dirname(recordRel);
  const bare = path.posix.basename(recordRel).replace(/\.(md|json)$/, "");
  const jsonRel = `${dir}/${bare}.json`;
  const mdRel = `${dir}/${bare}.md`;
  const onDefault = showAt(repo, defaultRef, jsonRel);
  let taken;
  if (onDefault !== null) {
    let id = null;
    try {
      id = JSON.parse(onDefault).runId;
    } catch {
      // unreadable: another run's file as far as the name goes
    }
    if (id !== runId) taken = true;
    else {
      const mine = landingRef == null ? null : showAt(repo, landingRef, jsonRel);
      if (mine !== null && !isDeepStrictEqual(outsideState(mine), outsideState(onDefault))) throw new Refusal(`duplicate run id ${runId}`);
      taken = false;
    }
  } else taken = showAt(repo, defaultRef, mdRel) !== null;
  if (!taken) return recordRel;
  return path.posix.join(dir, formatReportName({ date: report.date, n: firstFreeNumber(repo, report.date, defaultRef), ext: report.ext }));
}

/** `runId` when an `audits/*.json` record on the checked-out tree other than `recordRel` carries it, else null. */
export function duplicateRunId(repo, runId, recordRel) {
  const own = path.posix.normalize(recordRel);
  const dir = path.join(repo, "audits");
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  for (const name of names) {
    if (!name.endsWith(".json") || `audits/${name}` === own) continue;
    try {
      if (JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")).runId === runId) return runId;
    } catch {
      // not a record (the ledger, a damaged file): it carries no run id
    }
  }
  return null;
}
