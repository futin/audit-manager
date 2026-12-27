// state-owner.mjs — one owner at a time for an audit's run state and for the destination it publishes into. Spec: audit-observability §3.3. Built-ins only.
//
// A claim is a small JSON file under <AM_HOME>/claims/, outside the state directory it protects, keyed by the physical path of that directory (state claim)
// or of `<package>/audits` (destination claim). It holds the exact physical invocation path, a random token and the owner: the host agent process (the first
// ancestor of this CLI that outlives the Bash call), as pid + `ps` start time + the `startId` a clock step cannot move, where the system has one. The
// short-lived CLI pid is never stored. An owner whose process cannot be found, or whose pid another process has now (process-identity.mjs), is dead and the
// claim may be taken over; an owner that cannot be determined at all is "unverifiable" and blocks takeover until the user runs `release-claim` with the token
// the blocked message printed.
//
// CLI:  node state-owner.mjs claim --state <dir> --invoked-at <path>                      prints the token; the same session gets its own back
//       node state-owner.mjs claim --state <dir> --token <t> --destination <package> [--slot <report .md path>]
//       node state-owner.mjs release --state <dir> --token <t> [--destination <package>]   a deliberate pause: state is kept
//       node state-owner.mjs cleanup --state <dir> --token <t>                             owner-checked delete of the state, then release; refused
//                                                                                          while the run's evidence publication is unsettled; a done
//                                                                                          cleanup then sweeps AM_HOME (sweep.mjs)
//       node state-owner.mjs release-claim (--state <dir> | --destination <package>) --token <t>   the user's takeover after confirming the owner is gone
// Exit 0 done, 1 refused or blocked, 2 usage.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { amHome } from "./am-home.mjs";
import { writeAtomic } from "./atomic-write.mjs";
import { isMain, parseCli } from "./cli.mjs";
import { withFileLock } from "./file-lock.mjs";
import { readProcess, sameProcess } from "./process-identity.mjs";
import { shellWord } from "./shell-quote.mjs";

const SELF = fileURLToPath(import.meta.url);
// An ancestor "outlives the Bash call" when it started clearly before this CLI did: the shell (and any per-call wrapper) of the Bash call is spawned moments
// before the command it runs, the host session long before. `ps` start times have one-second resolution, so "clearly" is this margin.
export const OUTLIVES_MARGIN_MS = 2_000;
// Age alone cannot tell the call's own shell from the host (a shell that ran a second or two before the command passes it), and a name alone cannot tell a
// long-running shell or an unlisted wrapper from the host. The owner must pass both: not a known shell or wrapper, and strictly older than the margin.
const WRAPPERS = new Set(["sh", "bash", "zsh", "dash", "fish", "ksh", "csh", "tcsh", "env", "nice", "nohup", "timeout", "xargs", "sudo", "script", "stdbuf", "sandbox-exec", "bwrap"]);
const isWrapper = (comm) => WRAPPERS.has(path.basename(comm).replace(/^-/, ""));
const MAX_HOPS = 64;
/** How long what an ended run leaves under AM_HOME stays: the one window of the /improve prune, the preview snapshots and a run state nobody can place. */
export const RETENTION_DAYS = 30;

/** @typedef {{ pid: number, lstart: string, comm: string, startId?: string }} Owner */
/** @typedef {(pid: number) => { ppid: number, lstart: string, comm: string, startedMs?: number, startId?: string } | null} ReadProc  null = no such process; a throw = the table is unreadable */

const sha = (s) => createHash("sha256").update(s).digest("hex").slice(0, 32);

/** The real path of `p`, or of its deepest existing ancestor joined with the rest, so a not-yet-created directory still has one stable identity. */
export function physicalPath(p) {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    const parent = path.dirname(abs);
    return parent === abs ? abs : path.join(physicalPath(parent), path.basename(abs));
  }
}

/** This process's own start time in ms, the reference an ancestor must predate. */
export const processStartedAt = () => Date.now() - process.uptime() * 1000;

/**
 * The host session that owns this invocation: walk up from `ppid` to the first ancestor that outlives the Bash call, meaning it started at least
 * OUTLIVES_MARGIN_MS before this CLI (`startedAt`, ms) and is not a known shell or wrapper. `ps` start times are whole seconds, so `startedAt` is
 * floored to its second before comparing: the ancestor must be strictly more than the margin older at that resolution.
 * null when there is none (the walk hits pid 1, a missing process, an unreadable table or an unparsable start time): the owner is unverifiable.
 * @param {{ ppid: number, readProc: ReadProc, startedAt: number }} deps
 * @returns {Owner | null}
 */
export function findOwner({ ppid, readProc, startedAt }) {
  let pid = ppid;
  for (let hop = 0; hop < MAX_HOPS && pid > 1; hop++) {
    let proc;
    try {
      proc = readProc(pid);
    } catch {
      return null;
    }
    if (!proc) return null;
    const began = proc.startedMs ?? Date.parse(proc.lstart);
    if (Number.isFinite(began) && !isWrapper(proc.comm) && began < Math.floor(startedAt / 1000) * 1000 - OUTLIVES_MARGIN_MS) {
      return { pid, lstart: proc.lstart, comm: proc.comm, ...(proc.startId ? { startId: proc.startId } : {}) };
    }
    pid = proc.ppid;
  }
  return null;
}

/** "live" | "dead" | "unverifiable" for a stored owner; `seenAt` is the claim's `claimedAt`, which judges an owner stored without a `startId`. */
export function ownerStatus(owner, readProc, seenAt) {
  if (!owner) return "unverifiable";
  let proc;
  try {
    proc = readProc(owner.pid);
  } catch {
    return "unverifiable";
  }
  return sameProcess(owner, proc, seenAt) ? "live" : "dead";
}

// ---- storage -----------------------------------------------------------------------------------------------------------------------------------------

const claimsDir = (home) => path.join(home, "claims");
const stateFile = (home, state) => path.join(claimsDir(home), `state-${sha(state)}.json`);
const destFile = (home, dest) => path.join(claimsDir(home), `dest-${sha(dest)}.json`);
const slotsFile = (home, dest) => path.join(claimsDir(home), `slots-${sha(dest)}.json`);
const destinationOf = (pkg) => physicalPath(path.join(pkg, "audits"));

function readJson(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`unreadable claim file ${file}: remove it only after confirming no audit is running`);
  }
}

function writeJson(file, value) {
  writeAtomic(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 });
}

/** Runs `fn` holding the one short claims lock. Throws when another process holds it past the wait. */
function locked(home, fn, opts) {
  fs.mkdirSync(claimsDir(home), { recursive: true, mode: 0o700 });
  const r = withFileLock(path.join(claimsDir(home), "claims.lock"), fn, opts);
  if (r.busy) throw new Error("the claims lock is busy; retry in a moment");
  return r.value;
}

/** Every destination claim file carrying `token` (the run's one token covers its state claim and its destination claims). */
function destClaimsOf(home, token) {
  let names;
  try {
    names = fs.readdirSync(claimsDir(home));
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    if (!/^dest-[0-9a-f]+\.json$/.test(n)) continue;
    const file = path.join(claimsDir(home), n);
    if (readJson(file)?.token === token) out.push(file);
  }
  return out;
}

const EVIDENCE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * The run's one identity, the evidence UUID: written once into private state (`evidence-id.txt`), so a resumed run under a new token is still the same run
 * and the plan, the dispatch facts and the destination claim all name it. A file that is not a UUID (an interrupted write) is replaced; the write is whole
 * or not at all.
 */
export function evidenceIdOf(state) {
  const file = path.join(state, "evidence-id.txt");
  try {
    const id = fs.readFileSync(file, "utf8").trim();
    if (EVIDENCE_ID.test(id)) return id;
  } catch {
    // absent: made below
  }
  const id = randomUUID();
  writeAtomic(file, `${id}\n`, { mode: 0o600, dirMode: 0o700 });
  return id;
}
// ---- operations --------------------------------------------------------------------------------------------------------------------------------------

/**
 * Claims `state` for the host session `ppid` belongs to; that same session re-enters a claim it already holds.
 * @returns {{ ok: true, token: string, owner: Owner | null, reclaimed: boolean } | { ok: false, reason: "live" | "unverifiable" | "collision", claim: object }}
 */
export function claimState({ home, state, invokedAt, ppid, readProc, startedAt = processStartedAt(), newToken = () => randomBytes(16).toString("hex") }) {
  const physState = physicalPath(state);
  const physInvoked = physicalPath(invokedAt);
  return locked(home, () => {
    const file = stateFile(home, physState);
    const cur = readJson(file);
    const owner = findOwner({ ppid, readProc, startedAt });
    if (cur) {
      if (cur.invokedAt !== physInvoked) return { ok: false, reason: "collision", claim: cur };
      const status = ownerStatus(cur.owner, readProc, cur.claimedAt);
      // The same host session (its own pid, and that pid's process is the recorded owner) re-enters its own claim, e.g. after losing its conversation. The
      // token proves nothing: it sits in <AM_HOME>/claims/, which every session of this user can read.
      if (status === "live" && owner?.pid === cur.owner.pid) return { ok: true, token: cur.token, owner, reclaimed: false };
      if (status !== "dead") return { ok: false, reason: status, claim: cur };
    }
    const fresh = newToken();
    writeJson(file, { version: 1, kind: "state", state: physState, invokedAt: physInvoked, token: fresh, owner, claimedAt: new Date().toISOString() });
    evidenceIdOf(physState);
    return { ok: true, token: fresh, owner, reclaimed: Boolean(cur) };
  });
}

const reportSiblings = (md) => [md, md.replace(/\.md$/, ".json")];

/**
 * Claims the destination `<package>/audits` for the run that holds the state claim `token`, always after that state claim. With `slot` (the report path
 * step 6 chose or resumed) it also checks, under the claim, that the slot still belongs to this run, and records it. Never overwrites an occupied slot.
 * `beforeWrite` is a test seam between the read of the current claim and the write.
 * @returns {{ ok: true, token: string } | { ok: false, reason: "stale-token" | "live" | "unverifiable" | "slot-taken" | "slot-occupied", claim?: object, slot?: string }}
 */
export function claimDestination({ home, state, token, destination, slot, readProc, beforeWrite }) {
  const physState = physicalPath(state);
  const dest = destinationOf(destination);
  return locked(home, () => {
    const sc = readJson(stateFile(home, physState));
    if (!sc || sc.token !== token) return { ok: false, reason: "stale-token" };
    const file = destFile(home, dest);
    const cur = readJson(file);
    if (cur && cur.token !== token) {
      const status = ownerStatus(cur.owner, readProc, cur.claimedAt);
      if (status !== "dead") return { ok: false, reason: status, claim: cur };
    }
    beforeWrite?.(); // test seam: between the read of the current claim and the write, still under the claims lock
    const runId = evidenceIdOf(physState);
    if (slot) {
      const slotPath = physicalPath(slot);
      const regFile = slotsFile(home, dest);
      const reg = readJson(regFile) ?? {};
      const held = reg[slotPath];
      const mine = held?.runId === runId;
      // A reservation blocks while its run is paused (state kept, claim released) or alive; one whose run crashed (claim left behind, owner dead) or whose
      // state is gone does not, or report-path.mjs, which never sees reservations, would hand that slot to every later run.
      const heldClaim = held && fs.existsSync(held.state) ? readJson(stateFile(home, held.state)) : null;
      const holderCrashed = heldClaim && ownerStatus(heldClaim.owner, readProc, heldClaim.claimedAt) === "dead";
      if (held && !mine && fs.existsSync(held.state) && !holderCrashed) return { ok: false, reason: "slot-taken", slot: slotPath, holder: held.state };
      if (!mine && reportSiblings(slotPath).some((f) => fs.existsSync(f))) return { ok: false, reason: "slot-occupied", slot: slotPath };
      writeJson(regFile, { ...reg, [slotPath]: { runId, state: physState } });
    }
    writeJson(file, { version: 1, kind: "destination", destination: dest, state: physState, invokedAt: sc.invokedAt, token, owner: sc.owner, runId, claimedAt: new Date().toISOString() });
    return { ok: true, token };
  });
}

/** A deliberate pause: drops the run's destination claim(s) and state claim, keeps the state. Refuses a token that is not the current claim's. */
export function releaseRun({ home, state, token, destination }) {
  const physState = physicalPath(state);
  return locked(home, () => {
    if (destination) {
      const file = destFile(home, destinationOf(destination));
      const cur = readJson(file);
      if (!cur) return { ok: false, reason: "no-claim" };
      if (cur.token !== token) return { ok: false, reason: "stale-token" };
      fs.rmSync(file, { force: true });
      return { ok: true };
    }
    const file = stateFile(home, physState);
    const cur = readJson(file);
    if (!cur) return { ok: false, reason: "no-claim" };
    if (cur.token !== token) return { ok: false, reason: "stale-token" };
    for (const f of destClaimsOf(home, token)) fs.rmSync(f, { force: true });
    fs.rmSync(file, { force: true });
    return { ok: true };
  });
}

/**
 * Whether `token` is the current state claim's for `state`: the proof every `$STATE` mutator (cleanup, evidence.mjs abandon) takes. `held` is false on
 * any doubt; `error` is set when the answer could not be read at all (the claims lock stayed busy, the claim file is unreadable), so a caller can say that
 * instead of telling the true owner it holds nothing.
 * @returns {{ held: boolean, error?: string }}
 */
export function stateClaimCheck({ home, state, token }) {
  if (typeof token !== "string" || token === "") return { held: false };
  try {
    const physState = physicalPath(state);
    const file = stateFile(home, physState);
    return { held: locked(home, () => readJson(file)?.token === token) };
  } catch (e) {
    return { held: false, error: e.message };
  }
}

/**
 * Deletes `state` for its owner: verifies the token and that the path lies strictly below `<home>/audit-state/`, deletes while the claim is still held (a
 * contender meanwhile finds a live owner), then releases. `beforeDelete` is a test seam between the final check and the deletion.
 */
export function cleanupState({ home, state, token, beforeDelete }) {
  const physState = physicalPath(state);
  const root = physicalPath(path.join(home, "audit-state"));
  if (!physState.startsWith(root + path.sep)) return { ok: false, reason: "outside" };
  const file = stateFile(home, physState);
  const check = locked(home, () => {
    const cur = readJson(file);
    if (!cur) return { ok: false, reason: "no-claim" };
    return cur.token === token ? { ok: true } : { ok: false, reason: "stale-token" };
  });
  if (!check.ok) return check;
  if (!publicationSettled(physState)) return { ok: false, reason: "unpublished" };
  beforeDelete?.();
  fs.rmSync(physState, { recursive: true, force: true });
  locked(home, () => {
    if (readJson(file)?.token !== token) return; // a user's release-claim took over meanwhile: the successor's records are not ours to drop
    for (const f of destClaimsOf(home, token)) fs.rmSync(f, { force: true });
    // The run's report-slot reservations go with it: $STATE is the same path on the next run, which would otherwise find its own old reservation held by its
    // own fresh state claim and be refused "slot-taken" for the rest of the day.
    dropReservations(home, physState);
    fs.rmSync(file, { force: true });
  });
  return { ok: true };
}

/**
 * False while `$STATE/publication.json` (evidence-journal.mjs) exists and is not `settled`: the state then holds the last durable copy of an unpublished
 * deep run's evidence, so cleanup refuses. No journal (a quick run, or a deep run before finalization) is no publication to wait for.
 */
function publicationSettled(state) {
  const file = path.join(state, "publication.json");
  if (!fs.existsSync(file)) return true;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"))?.stage === "settled";
  } catch {
    return false;
  }
}

/** Only a path that is certainly not there; one that cannot be read for another reason counts as present. */
function isGone(p) {
  try {
    fs.statSync(p);
    return false;
  } catch (e) {
    return e.code === "ENOENT" || e.code === "ENOTDIR";
  }
}

/** The checkout a state was made for: its claim's, else its manifest's; null when neither names an absolute path. */
function checkoutOf(state, claim) {
  let invokedAt = claim?.invokedAt;
  if (!invokedAt) {
    try {
      invokedAt = JSON.parse(fs.readFileSync(path.join(state, "manifest.json"), "utf8"))?.invokedAt;
    } catch {
      // absent or torn: no record of the checkout
    }
  }
  return typeof invokedAt === "string" && path.isAbsolute(invokedAt) ? invokedAt : null;
}

/** Why sweepStates leaves `state`, whose current claim is `claim` (null = none), or null when it is an orphan. */
function stateHold(state, claim, { readProc, now }) {
  if (claim) {
    const status = ownerStatus(claim.owner, readProc, claim.claimedAt);
    if (status !== "dead") return status === "live" ? "its audit session is live" : "its owner cannot be verified";
  }
  const checkout = checkoutOf(state, claim);
  if (checkout) {
    if (!isGone(checkout)) return `its checkout still exists (${checkout})`;
  } else if (now.getTime() - fs.statSync(state).mtimeMs <= RETENTION_DAYS * 24 * 60 * 60_000) {
    return `no record of its checkout, and written within ${RETENTION_DAYS} days`;
  }
  return publicationSettled(state) ? null : "unpublished";
}

/**
 * Removes the run states nobody can come back to, each with its claims and slot reservations: `$STATE` is derived from the audited path, so once that
 * checkout is deleted no later run resumes or cleans it. A state goes only when its owner is dead (or it has no claim), its checkout is gone, and no evidence
 * publication is unsettled: a run killed before it reached publication has no `publication.json` and goes too. An `unpublished` one (started, not settled) may
 * be the last copy of a run's evidence and is only ever reported. The judgement is repeated under the claims lock
 * right before the deletion, so a claim taken meanwhile wins. One state that cannot be judged or removed is kept with the reason; the others still go.
 * @param {{ home: string, readProc: ReadProc, now?: Date, dryRun?: boolean }} o `dryRun` reports the same without removing
 * @returns {{ removed: string[], kept: { path: string, reason: string }[] }} physical paths
 */
export function sweepStates({ home, readProc, now = new Date(), dryRun = false }) {
  const root = physicalPath(path.join(home, "audit-state"));
  const out = { removed: [], kept: [] };
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (e) {
    if (e.code === "ENOENT") return out;
    throw e;
  }
  for (const name of entries.filter((d) => d.isDirectory()).map((d) => d.name).sort()) {
    const state = path.join(root, name);
    const file = stateFile(home, state);
    let step = "";
    try {
      let hold = stateHold(state, readJson(file), { readProc, now });
      if (hold === null && !dryRun) {
        step = "remove failed: ";
        hold = locked(home, () => {
          const claim = readJson(file);
          const still = stateHold(state, claim, { readProc, now });
          if (still !== null) return still;
          const dests = claim ? destClaimsOf(home, claim.token) : [];
          fs.rmSync(state, { recursive: true, force: true });
          for (const f of dests) fs.rmSync(f, { force: true });
          dropReservations(home, state);
          fs.rmSync(file, { force: true });
          return null;
        });
      }
      if (hold === null) out.removed.push(state);
      else out.kept.push({ path: state, reason: hold });
    } catch (e) {
      if (e.code !== "ENOENT" || fs.existsSync(state)) out.kept.push({ path: state, reason: `${step}${e.message}` }); // else another sweep took it first
    }
  }
  return out;
}

/**
 * What the sweep does with one file of claims/: null = nothing (its run may still need it, or it is already gone), else the change to make under the claims
 * lock, `gone` when that deletes the file. The run's state is checked before its owner, so a claim that stays because of its state costs no process lookup.
 */
function claimLeft(file, readProc) {
  const value = readJson(file);
  if (!value) return null;
  if (path.basename(file).startsWith("slots-")) {
    const all = Object.entries(value);
    const kept = Object.fromEntries(all.filter(([, e]) => typeof e?.state === "string" && !isGone(e.state)));
    const count = Object.keys(kept).length;
    return count && count === all.length ? null : { gone: count === 0, apply: () => writeRegistry(file, value, kept) };
  }
  const noState = value.kind === "destination" && value.state === null; // a recover-ledger claim: no state was ever its
  if (!noState && !(typeof value.state === "string" && isGone(value.state))) return null;
  return ownerStatus(value.owner, readProc, value.claimedAt) === "dead" ? { gone: true, apply: () => fs.rmSync(file, { force: true }) } : null;
}

/**
 * Removes the claim files whose run is gone: a report-slot registry in which every reservation's state is gone (one that keeps some is rewritten without the
 * others), and a claim whose state is gone, or never was (recover-ledger), once its owner is dead. A claim with a live or unverifiable owner stays, silently:
 * it is not left over. Judged without the claims lock first, so a sweep with nothing to do never waits for it, and again under it before the change. A file
 * that cannot be read is kept with the reason; the others still go.
 * @param {{ home: string, readProc: ReadProc, dryRun?: boolean }} o `dryRun` reports the same without removing
 * @returns {{ removed: string[], kept: { path: string, reason: string }[] }}
 */
export function sweepClaims({ home, readProc, dryRun = false }) {
  const out = { removed: [], kept: [] };
  let names;
  try {
    names = fs.readdirSync(claimsDir(home));
  } catch (e) {
    if (e.code === "ENOENT") return out;
    throw e;
  }
  for (const name of names.filter((n) => /^(state|dest|slots)-[0-9a-f]+\.json$/.test(n)).sort()) {
    const file = path.join(claimsDir(home), name);
    let step = "";
    try {
      let left = claimLeft(file, readProc);
      if (left && !dryRun) {
        step = "remove failed: ";
        left = locked(home, () => {
          const still = claimLeft(file, readProc);
          still?.apply();
          return still;
        });
      }
      if (left?.gone) out.removed.push(file);
    } catch (e) {
      out.kept.push({ path: file, reason: `${step}${e.message}` });
    }
  }
  return out;
}

/**
 * Claims the destination `<package>/audits` for an explicit ledger recovery of evidence id `e` (`evidence.mjs recover-ledger`), with no state claim: the
 * recovering run's state may be gone. A live or unverifiable holder blocks, as for any destination claim; a dead one is taken over.
 * @returns {{ ok: true, token: string } | { ok: false, reason: "live" | "unverifiable", claim: object }}
 */
export function claimRecovery({
  home = amHome(), destination, e, ppid, readProc, startedAt = processStartedAt(), newToken = () => randomBytes(16).toString("hex"),
}) {
  const dest = destinationOf(destination);
  const owner = findOwner({ ppid, readProc, startedAt });
  return locked(home, () => {
    const file = destFile(home, dest);
    const cur = readJson(file);
    if (cur) {
      const status = ownerStatus(cur.owner, readProc, cur.claimedAt);
      if (status !== "dead") return { ok: false, reason: status, claim: cur };
    }
    const token = newToken();
    writeJson(file, { version: 1, kind: "destination", destination: dest, state: null, invokedAt: dest, token, owner, runId: e, recovery: true, claimedAt: new Date().toISOString() });
    return { ok: true, token };
  });
}

/** Drops a recovery's destination claim, only while it is still the one `token` names. */
export function releaseRecovery({ home = amHome(), destination, token }) {
  const file = destFile(home, destinationOf(destination));
  locked(home, () => {
    if (readJson(file)?.token === token) fs.rmSync(file, { force: true });
  });
}

/** Writes a report-slot registry back with only the `kept` reservations; one that holds none is deleted, since nothing else ever would. */
function writeRegistry(file, reg, kept) {
  if (!Object.keys(kept).length) fs.rmSync(file, { force: true });
  else if (Object.keys(kept).length !== Object.keys(reg).length) writeJson(file, kept);
}

/** Drops every report-slot reservation held by the run whose state is `state`, in every destination's registry. */
function dropReservations(home, state) {
  for (const n of fs.readdirSync(claimsDir(home))) {
    if (!/^slots-[0-9a-f]+\.json$/.test(n)) continue;
    const file = path.join(claimsDir(home), n);
    const reg = readJson(file) ?? {};
    const kept = Object.fromEntries(Object.entries(reg).filter(([, e]) => e?.state !== state));
    writeRegistry(file, reg, kept);
  }
}

/** The user's takeover: removes the claim whose token the blocked message printed, whoever owns it. A token that is not the current one is refused. */
export function releaseClaim({ home, state, destination, token }) {
  return locked(home, () => {
    const file = destination ? destFile(home, destinationOf(destination)) : stateFile(home, physicalPath(state));
    const cur = readJson(file);
    if (!cur) return { ok: false, reason: "no-claim" };
    if (cur.token !== token) return { ok: false, reason: "stale-token" };
    if (!destination) {
      for (const f of destClaimsOf(home, token)) fs.rmSync(f, { force: true });
      dropReservations(home, cur.state);
    }
    fs.rmSync(file, { force: true });
    return { ok: true };
  });
}

// ---- CLI ---------------------------------------------------------------------------------------------------------------------------------------------

const USAGE = [
  "usage: state-owner.mjs claim --state <dir> --invoked-at <path>",
  "       state-owner.mjs claim --state <dir> --token <t> --destination <package> [--slot <report .md>]",
  "       state-owner.mjs release --state <dir> --token <t> [--destination <package>]",
  "       state-owner.mjs cleanup --state <dir> --token <t>",
  "       state-owner.mjs release-claim (--state <dir> | --destination <package>) --token <t>",
].join("\n");

const REFUSALS = {
  "stale-token": "the token is not the current claim's (the claim changed hands or was released)",
  "no-claim": "there is no such claim",
  outside: "the state path is not strictly below <AM_HOME>/audit-state/",
  unpublished: "the run's evidence is not published yet ($STATE/publication.json is not settled); re-run record.mjs on this state to finish it",
  "slot-taken": "that report slot belongs to another run",
  "slot-occupied": "that report slot is occupied by a file this run did not write",
};

function blockedMessage(kind, target, r) {
  const c = r.claim;
  const who = c.owner ? `pid ${c.owner.pid} (${c.owner.comm}), started ${c.owner.lstart}` : "unknown (could not be verified)";
  const which = kind === "state" ? `--state ${shellWord(target)}` : `--destination ${shellWord(target)}`;
  const what = r.reason === "collision" ? "belongs to a different checkout" : r.reason === "live" ? "is owned by a live audit session" : "is owned by a session that cannot be verified";
  return [
    `state-owner.mjs: blocked: ${kind} ${target} ${what}.`,
    `  invoked from: ${c.invokedAt}`,
    `  owner: ${who}`,
    `  Only after confirming that session is gone, run: node ${shellWord(SELF)} release-claim ${which} --token ${c.token}`,
  ].join("\n");
}

/**
 * The CLI body, with its environment injected. Returns the exit code.
 * @param {string[]} argv
 * @param {{ home: string, ppid: number, readProc: ReadProc, out: (s: string) => void, err: (s: string) => void, startedAt?: number }} env
 */
export function main(argv, { home, ppid, readProc, out, err, startedAt = processStartedAt() }) {
  const cmd = argv[0];
  const parsed = parseCli(argv.slice(1), { state: { type: "string" }, "invoked-at": { type: "string" }, token: { type: "string" }, destination: { type: "string" }, slot: { type: "string" } });
  const usage = () => {
    err(`state-owner.mjs: ${USAGE}\n`);
    return 2;
  };
  if (!parsed || parsed.positionals.length) return usage();
  const v = parsed.values;
  const refuse = (r) => {
    err(`state-owner.mjs: refused: ${REFUSALS[r.reason] ?? r.reason}${r.slot ? ` (${r.slot})` : ""}\n`);
    if (r.holder) err(`  held by the run whose state is ${r.holder}; finish that run, or if it is abandoned remove that state directory and retry\n`);
    return 1;
  };
  try {
    if (cmd === "claim") {
      if (!v.state) return usage();
      if (v.destination) {
        if (!v.token || v["invoked-at"]) return usage();
        const r = claimDestination({ home, state: v.state, token: v.token, destination: v.destination, slot: v.slot, readProc });
        if (r.ok) {
          out(`${r.token}\n`);
          return 0;
        }
        if (r.claim) {
          err(`${blockedMessage("destination", physicalPath(v.destination), r)}\n`);
          return 1;
        }
        return refuse(r);
      }
      if (!v["invoked-at"] || v.slot || v.token) return usage();
      const r = claimState({ home, state: v.state, invokedAt: v["invoked-at"], ppid, readProc, startedAt });
      if (r.ok) {
        if (!r.owner) err("state-owner.mjs: warning: no host session found above this process; the claim is unverifiable and blocks takeover until released\n");
        out(`${r.token}\n`);
        return 0;
      }
      err(`${blockedMessage("state", physicalPath(v.state), r)}\n`);
      return 1;
    }
    if (cmd === "release") {
      if (!v.state || !v.token || v["invoked-at"] || v.slot) return usage();
      const r = releaseRun({ home, state: v.state, token: v.token, destination: v.destination });
      return r.ok ? 0 : refuse(r);
    }
    if (cmd === "cleanup") {
      if (!v.state || !v.token || v["invoked-at"] || v.slot || v.destination) return usage();
      const r = cleanupState({ home, state: v.state, token: v.token });
      return r.ok ? 0 : refuse(r);
    }
    if (cmd === "release-claim") {
      if (!v.token || Boolean(v.state) === Boolean(v.destination) || v["invoked-at"] || v.slot) return usage();
      const r = releaseClaim({ home, state: v.state, destination: v.destination, token: v.token });
      return r.ok ? 0 : refuse(r);
    }
  } catch (e) {
    err(`state-owner.mjs: ${e.message}\n`);
    return 1;
  }
  return usage();
}

if (isMain(import.meta.url)) {
  const argv = process.argv.slice(2);
  const err = (s) => process.stderr.write(s);
  process.exitCode = main(argv, {
    home: amHome(),
    ppid: process.ppid,
    readProc: readProcess,
    out: (s) => process.stdout.write(s),
    err,
  });
  // Every finished audit sweeps what crashed ones left; the exit code stays cleanup's. sweep.mjs imports this module, so it is loaded only here and never
  // with a top-level await, which would wait on this module's own evaluation.
  if (argv[0] === "cleanup" && process.exitCode === 0) {
    const report = (line) => err(`state-owner.mjs: ${line}\n`);
    import("./sweep.mjs").then(({ trySweep }) => trySweep({ home: amHome() }, report), (e) => report(`sweep: ${e.message}`));
  }
}
