// evidence-journal.mjs — the two crash-safe journals of a deep run's publication (audit-observability spec §3.3 steps 3–4).
//
// The publication journal `$STATE/publication.json` is written whole before the ledger is replaced and advanced one stage at a time:
//   intended  the frozen facts, the prior and intended ledger bytes, the dry-run statistics and the attempt digest are saved; the ledger is untouched
//   ledger    the ledger outcome is known (written, skipped, failed or conflict)
//   previewed the next-plan preview, or its failure, is frozen
//   recovery  staging failed, or the run is staged but its recovery journal could not be written (`lastPublish` tells which): the state is kept for
//             publication only, never resumed as model work
//   settled   the run package is staged, or publishing was abandoned; normal cleanup may delete the state
// A resume reads the stage and carries on from it, never recomputing a frozen fact from a later checkout.
//
// A failed ledger also gets a recovery journal outside the state, `AM_HOME/coverage/recovery/<evidenceId>/journal.json` (directory 0700, file 0600): the
// prior and intended bytes, the attempt and dispatch digests, the frozen facts and the destination identity, so `evidence.mjs recover-ledger` can finish
// the write after the state is gone. It is retired only after the ledger is confirmed written and an upgrade package is staged
// (an `abandoned` journal has no run package to upgrade, so it is retired as soon as the ledger is written). The sweep (sweep.mjs) removes one written more
// than 30 days ago that cannot be applied to the checkout as it stands: it is gone, no report there carries the run or the ledger has moved on (recoveryBlock).
//
// Library: import { journalStateOf, recoveryStateOf, sweepRecovery, saveJournal, ledgerAction, readLedgerBytes, … } from "./evidence-journal.mjs"

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { writeAtomic } from "./atomic-write.mjs";
import { coverageDir } from "./evidence-package.mjs";
import { UUID, stableJson } from "./evidence-schema.mjs";

export const JOURNAL_FILE = "publication.json";
export const JOURNAL_VERSION = 1;
export const STAGES = Object.freeze(["intended", "ledger", "previewed", "recovery", "settled"]);

const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");
/** SHA-256 of ledger text, or null for an absent ledger. */
export const digestOf = (text) => (text === null || text === undefined ? null : sha256(text));

/** Certainly not there; any other error (no permission, an I/O fault) leaves the question open. */
const isMissing = (err) => err.code === "ENOENT" || err.code === "ENOTDIR";

/**
 * The one reader of both journals: `{ journal }` for a regular file whose JSON is this version and passes `holds`, `{ absent: true }` when nothing is there,
 * `{ unreadable: true }` for everything else, a link included (never followed). A caller must not take the last for "no journal": the file may hold the only
 * copy of a run's ledger.
 * @returns {{ journal: object } | { absent: true } | { unreadable: true }}
 */
function journalAt(file, holds) {
  try {
    if (!fs.lstatSync(file).isFile()) return { unreadable: true };
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    return j?.version === JOURNAL_VERSION && holds(j) ? { journal: j } : { unreadable: true };
  } catch (err) {
    return isMissing(err) ? { absent: true } : { unreadable: true };
  }
}

/** The publication journal of `state` as journalAt tells it apart; an unknown stage is unreadable too. */
export const journalStateOf = (state) => journalAt(path.join(state, JOURNAL_FILE), (j) => STAGES.includes(j.stage));

/** Writes `text` to `file`, owner-only and fsynced: durable across a kernel crash. */
const writeDurable = (file, text) => writeAtomic(file, text, { mode: 0o600, dirMode: 0o700, fsync: true });

/** Saves the journal whole or not at all (fsynced temp file + rename + directory fsync, 0600). */
export function saveJournal(state, journal) {
  writeDurable(path.join(state, JOURNAL_FILE), `${JSON.stringify({ ...journal, version: JOURNAL_VERSION })}\n`);
}

/**
 * `audits/coverage.json` as text, or null when absent. A link or non-file there is `{ foreign: true }`: never read through, so it compares as other
 * bytes (a conflict), never as the prior or intended ledger.
 * @returns {string | null | { foreign: true }}
 */
export function readLedgerBytes(repoRoot) {
  const file = path.join(repoRoot, "audits", "coverage.json");
  let st;
  try {
    st = fs.lstatSync(file);
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
  if (!st.isFile()) return { foreign: true };
  return fs.readFileSync(file, "utf8");
}

/**
 * Step 3's byte comparison: "skip" when the ledger on disk already holds the intended bytes, "write" when it still holds the prior bytes (absence matching
 * an absent prior), "conflict" for anything else (another run's ledger, a hand edit, a link).
 * @param {{ onDisk: string | null | { foreign: true }, priorDigest: string | null, intendedDigest: string }} a
 * @returns {"skip" | "write" | "conflict"}
 */
export function ledgerAction({ onDisk, priorDigest, intendedDigest }) {
  if (onDisk !== null && typeof onDisk === "object") return "conflict";
  const d = digestOf(onDisk);
  if (d !== null && d === intendedDigest) return "skip";
  if (d === priorDigest) return "write";
  return "conflict";
}

/**
 * The attempt digest binding one finalization attempt: SHA-256 over the evidence id, the prior and intended ledger digests, the dispatch digest and the
 * transcript digest. Any one of them changing is another attempt.
 */
export function attemptDigestOf({ e, priorDigest, intendedDigest, dispatchDigest, transcriptDigest }) {
  return sha256(stableJson({ e, prior: priorDigest, intended: intendedDigest, dispatch: dispatchDigest, transcript: transcriptDigest }));
}

/** SHA-256 of the state's dispatch-facts.json bytes, or null without one. */
export function dispatchDigestOfState(state) {
  try {
    return sha256(fs.readFileSync(path.join(state, "dispatch-facts.json")));
  } catch {
    return null;
  }
}

/** SHA-256 over the canonical text of every saved attempt, sorted by agent id (attempts/ is the run's transcript evidence). */
export function transcriptDigestOf(attempts) {
  const sorted = [...attempts].sort((a, b) => (a.agent.agent_id < b.agent.agent_id ? -1 : a.agent.agent_id > b.agent.agent_id ? 1 : 0));
  return sha256(stableJson(sorted));
}

// ---- recovery journal -----------------------------------------------------------------------------------------------------------------------------

/** `<home>/coverage/recovery/<e>`; throws on an evidence id that is not a UUID (it becomes a path). */
export function recoveryDir(home, e) {
  if (typeof e !== "string" || !UUID.test(e)) throw new Error("evidence: not an evidence id");
  return path.join(coverageDir(home), "recovery", e);
}

function ownDir(p) {
  fs.mkdirSync(p, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(p);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`evidence: ${p} is not a directory`);
  fs.chmodSync(p, 0o700);
}

/**
 * Writes the recovery journal of `e` whole and durably (fsynced), then reads it back and compares (the copy is verified before the state may be cleaned
 * up). Throws on any failure; a failure before the rename leaves the earlier journal (if any) as it was, a read-back mismatch comes after the rename.
 */
export function writeRecovery(home, e, record) {
  const dir = recoveryDir(home, e);
  ownDir(path.dirname(path.dirname(dir)));
  ownDir(path.dirname(dir));
  ownDir(dir);
  const text = `${JSON.stringify({ ...record, version: JOURNAL_VERSION, e })}\n`;
  writeDurable(path.join(dir, "journal.json"), text);
  if (fs.readFileSync(path.join(dir, "journal.json"), "utf8") !== text) throw new Error("evidence: the recovery journal did not read back");
}

/**
 * The recovery journal of `e` as journalAt tells it apart. A journal of another evidence id is unreadable, and so is a link or a file in place of a folder on
 * the way to it (`coverage/`, `recovery/`, the run's own).
 */
export function recoveryStateOf(home, e) {
  const dir = recoveryDir(home, e);
  try {
    for (const p of [coverageDir(home), path.dirname(dir), dir]) if (!fs.lstatSync(p).isDirectory()) return { unreadable: true };
  } catch (err) {
    return isMissing(err) ? { absent: true } : { unreadable: true };
  }
  return journalAt(path.join(dir, "journal.json"), (j) => j.e === e);
}

/** Removes the recovery journal of `e`. */
export function retireRecovery(home, e) {
  fs.rmSync(recoveryDir(home, e), { recursive: true, force: true });
}

/** True only for a checkout that is certainly not there; one that cannot be read for another reason counts as present. */
export function checkoutGone(repoRoot) {
  try {
    fs.statSync(repoRoot);
    return false;
  } catch (err) {
    return isMissing(err);
  }
}

/**
 * Every run record under `<repoRoot>/audits` whose evidenceId is `e`: a renamed report still resolves by its identity, never by its name. `unsure` is true
 * when the folder or a file in it could not be read or does not parse (conflict markers, a cut-off save), so a record may have been missed.
 * @returns {{ runs: object[], unsure: boolean }}
 */
export function recordsOf(repoRoot, e) {
  const dir = path.join(repoRoot, "audits");
  const out = { runs: [], unsure: false };
  let names;
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".json") && n !== "coverage.json");
  } catch (err) {
    return { ...out, unsure: !isMissing(err) };
  }
  for (const n of names) {
    let text;
    try {
      text = fs.readFileSync(path.join(dir, n), "utf8");
    } catch (err) {
      if (!isMissing(err) && err.code !== "EISDIR") out.unsure = true;
      continue;
    }
    try {
      const run = JSON.parse(text);
      if (run?.evidenceId === e) out.runs.push(run);
    } catch {
      out.unsure = true; // it may be this run's report, and repairing it brings the record back
    }
  }
  return out;
}

/**
 * Why recover-ledger would refuse this recovery journal on the checkout as it stands: it is gone, no report there carries the run, or the ledger on disk is
 * neither the prior nor the intended one. It is a judgement of now, not of for ever: another branch may have the report or the prior ledger, and a damaged
 * ledger (conflict markers, a cut-off save) counts as moved on until it is restored. null when none of the three holds, which includes a report that may be a
 * damaged file (`unsure`) as long as the ledger has not moved on, and when reading the checkout fails.
 * @param {object} r a recovery journal (recoveryStateOf)
 * @returns {null | "checkout-gone" | "no-report" | "ledger-moved"}
 */
export function recoveryBlock(r) {
  try {
    if (checkoutGone(r.repoRoot)) return "checkout-gone";
    const { runs, unsure } = recordsOf(r.repoRoot, r.e);
    if (runs.some((run) => run.runId !== r.runId) || (runs.length === 0 && !unsure)) return "no-report";
    const onDisk = readLedgerBytes(r.repoRoot);
    return ledgerAction({ onDisk, priorDigest: r.priorDigest, intendedDigest: r.intendedDigest }) === "conflict" ? "ledger-moved" : null;
  } catch {
    return null;
  }
}

/** Why sweepRecovery leaves the journal `found` of the run folder `dir`, or null when it goes. */
function recoveryHold(dir, found, { now, days }) {
  if (found.unreadable) return "its journal cannot be read";
  const written = fs.lstatSync(path.join(dir, "journal.json")).mtimeMs;
  if (now.getTime() - written <= days * 24 * 60 * 60_000) return `written within ${days} days`;
  return recoveryBlock(found.journal) === null ? "its ledger write can still be finished" : null;
}

/**
 * Removes the recovery journals written more than `days` ago that recoveryBlock rules out on the day of the sweep, also where switching branch or restoring the
 * ledger would have made one apply again: `days` is the time there is for that. One that it does not rule out or that cannot be read stays, whatever its age:
 * it may be the last copy of a run's ledger. Only folders named by an evidence id are looked at, and a linked `recovery/` is never followed.
 * @param {string} home @param {{ now: Date, days: number, dryRun?: boolean }} o `dryRun` reports the same without removing
 * @returns {{ removed: string[], kept: { path: string, reason: string }[] }}
 */
export function sweepRecovery(home, { now, days, dryRun = false }) {
  const root = path.join(coverageDir(home), "recovery");
  const out = { removed: [], kept: [] };
  const st = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!st) return out;
  if (!st.isDirectory()) return { removed: [], kept: [{ path: root, reason: "not a real directory" }] };
  for (const e of fs.readdirSync(root).filter((n) => UUID.test(n)).sort()) {
    const dir = path.join(root, e);
    let step = "";
    try {
      const found = recoveryStateOf(home, e);
      if (found.absent) continue;
      const hold = recoveryHold(dir, found, { now, days });
      if (hold === null) {
        step = "remove failed: ";
        if (!dryRun) retireRecovery(home, e);
        out.removed.push(dir);
      } else out.kept.push({ path: dir, reason: hold });
    } catch (err) {
      if (!isMissing(err)) out.kept.push({ path: dir, reason: `${step}${err.message}` }); // missing: a recovery or another sweep took it first
    }
  }
  return out;
}
