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
// (an `abandoned` journal has no run package to upgrade, so it is retired as soon as the ledger is written).
//
// Library: import { readJournal, saveJournal, ledgerAction, readLedgerBytes, … } from "./evidence-journal.mjs"

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { coverageDir } from "./evidence-package.mjs";
import { UUID, stableJson } from "./evidence-schema.mjs";

export const JOURNAL_FILE = "publication.json";
export const JOURNAL_VERSION = 1;
export const STAGES = Object.freeze(["intended", "ledger", "previewed", "recovery", "settled"]);

const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");
/** SHA-256 of ledger text, or null for an absent ledger. */
export const digestOf = (text) => (text === null || text === undefined ? null : sha256(text));

/**
 * The publication journal of `state`, told apart: `{ journal }` when it reads, `{ absent: true }` when there is no file, `{ unreadable: true }` when a
 * file is there but does not parse, carries another version or an unknown stage (never treated as "no journal": the caller must not overwrite it).
 */
export function journalStateOf(state) {
  let text;
  try {
    text = fs.readFileSync(path.join(state, JOURNAL_FILE), "utf8");
  } catch (err) {
    return err.code === "ENOENT" || err.code === "ENOTDIR" ? { absent: true } : { unreadable: true };
  }
  try {
    const j = JSON.parse(text);
    return j?.version === JOURNAL_VERSION && STAGES.includes(j.stage) ? { journal: j } : { unreadable: true };
  } catch {
    return { unreadable: true };
  }
}

/** The publication journal of `state`, or null when there is none or it is unreadable (journalStateOf tells those apart). */
export function readJournal(state) {
  return journalStateOf(state).journal ?? null;
}

/** Writes `text` to `file` through a temp file that is fsynced, renamed over it, and the directory fsynced (0600): durable across a kernel crash. */
function writeDurable(file, text) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  try {
    const fd = fs.openSync(temp, "w", 0o600);
    try {
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, file);
  } catch (err) {
    fs.rmSync(temp, { force: true }); // best effort: a failed write leaves no temp file behind
    throw err;
  }
  const dfd = fs.openSync(dir, "r");
  try {
    fs.fsyncSync(dfd);
  } finally {
    fs.closeSync(dfd);
  }
}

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
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return null;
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

/** The recovery journal of `e`, or null when there is none (or it does not parse). A link anywhere on the way is refused, never followed. */
export function readRecovery(home, e) {
  const dir = recoveryDir(home, e);
  try {
    for (const p of [coverageDir(home), path.dirname(dir)]) if (!fs.lstatSync(p).isDirectory()) return null; // lstat: a link is not a directory
    if (!fs.lstatSync(dir).isDirectory()) return null;
    const file = path.join(dir, "journal.json");
    if (!fs.lstatSync(file).isFile()) return null;
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    return j?.version === JOURNAL_VERSION && j.e === e ? j : null;
  } catch {
    return null;
  }
}

/** Removes the recovery journal of `e`. */
export function retireRecovery(home, e) {
  fs.rmSync(recoveryDir(home, e), { recursive: true, force: true });
}
