// evidence.mjs — publishes one finished deep run's evidence, and recovers it (audit-observability spec §3.3 steps 2–4). Built-ins only; never opens
// the database: it stages a `run-<evidenceId>` package and a preview snapshot as files under AM_HOME/coverage, and the board's ingester applies them.
//
// record.mjs calls finalizeRun on a real (not --dry-run) deep finalization whose report is bound to this run. finalizeRun journals the frozen facts and
// both ledger texts in `$STATE/publication.json` before replacing the ledger, then advances the journal (evidence-journal.mjs) one stage at a time, so a
// rerun of record.mjs after a crash resumes from the last stage instead of recomputing from a later checkout. A failed ledger write keeps today's exit
// status and leaves a recovery journal outside the state for `recover-ledger`.
//
// CLI:  node evidence.mjs status [<evidenceId>]                 the queue from the files alone: pending and rejected packages, recovery journals
//                                                                  (and which can no longer be applied or read);
//                                                                  it also sweeps what crashed runs left under AM_HOME (sweep.mjs)
//       node evidence.mjs recover-ledger <evidenceId> --repo <dir>  finish a failed ledger write, then stage `upgrade-<evidenceId>-<attempt>`
//       node evidence.mjs abandon --state <dir> --token <t>        give up publishing a run whose resume is refused or whose staging failed; its
//                                                                  ledger texts are kept
// Exit 0 done, 1 refused or failed, 2 usage.
//
// Library: import { abandonPublication, assembleBatch, boundReport, evidenceIdIn, finalizeRun, linkRound, main, publishEvidence, recoverLedger, snapshotOf, statusOf,
//                  verificationLine } from "./evidence.mjs"

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { amHome } from "./am-home.mjs";
import { writeAtomic } from "./atomic-write.mjs";
import { loadAttempts } from "./attempt.mjs";
import { isMain, parseCli } from "./cli.mjs";
import { baseBatch, versionCheck, withOutcome } from "./evidence-batch.mjs";
import {
  attemptDigestOf, checkoutGone, digestOf, dispatchDigestOfState, ledgerAction, journalStateOf, readLedgerBytes, recordsOf, recoveryBlock, recoveryDir,
  recoveryStateOf, retireRecovery, saveJournal, transcriptDigestOf, writeRecovery,
} from "./evidence-journal.mjs";
import { coverageDir, listPackages, projectKey, stagePackage } from "./evidence-package.mjs";
import { UUID, absoluteLocations, stableJson, upgradeProblem } from "./evidence-schema.mjs";
import { identityOf } from "./identity.mjs";
import { serializeLedger, writeLedgerFile } from "./ledger.mjs";
import { readPlan } from "./plan-facts.mjs";
import { readProcess } from "./process-identity.mjs";
import { shellWord } from "./shell-quote.mjs";
import { claimRecovery, physicalPath, releaseRecovery, stateClaimCheck } from "./state-owner.mjs";
import { RETENTION_DAYS, trySweep } from "./sweep.mjs";

export { assembleBatch } from "./evidence-batch.mjs";

const SELF = fileURLToPath(import.meta.url);
const RECOVER_HINT = (e) => `node ${shellWord(SELF)} recover-ledger ${e} --repo .`;
const ABANDON_HINT = (state) => `node ${shellWord(SELF)} abandon --state ${shellWord(state)} --token "$TOKEN"`;

/**
 * Stages an /improve round's link to the evidence of the audit it used, as `round-<loopId>-<n>` under `<home>/coverage/pending/` (spec §3.3 step 5). The
 * driver calls it with the evidence id read from the round's selected audit record and its own loop id, never by date or file name, so a reused report
 * is referenced by every round that used it and no run is attached by guess. `sessionId` is the round's own audit session, null when unknown (a reused
 * record has none of this round's). A link may be staged before its run is ingested: the ingester keeps it. Restaging identical facts is a no-op;
 * other facts under the name throw EvidenceError EVIDENCE_CONFLICT. Throws EvidenceError for anything the package contract refuses; the caller
 * decides whether that is fatal (the driver warns).
 * @param {{ repo: string, scope: string, e: string, loopId: string, n: number, reused: boolean, final: boolean, sessionId?: string | null, home?: string }} a
 * @returns {void}
 */
export function linkRound({ repo, scope, e, loopId, n, reused, final, sessionId = null, home = amHome() }) {
  stagePackage(home, {
    kind: "round",
    name: `round-${loopId}-${n}`,
    projectKey: projectKey(repo, scope),
    scope,
    facts: { loop_id: loopId, n, e, reused, final, session_id: sessionId ?? null },
  });
}

/** The recovery journal's record of a run whose ledger is not durable yet: both ledger texts, their digests and what an upgrade needs. */
const recoveryRecord = (j, outcome) => ({
  outcome, prior: j.prior, intended: j.intended, priorDigest: j.priorDigest, intendedDigest: j.intendedDigest, attemptDigest: j.attemptDigest,
  dispatchDigest: j.dispatchDigest, transcriptDigest: j.transcriptDigest, facts: j.base, projectKey: j.projectKey, scopePath: j.scopePath, repo: j.repo,
  repoRoot: j.repoRoot, runId: j.runId, report: j.report, upgrades: 0,
});

/** What `status` says of a recovery journal that recoveryBlock rules out. */
const WHY_BLOCKED = {
  "checkout-gone": "its checkout is gone", "no-report": "no report carries this run", "ledger-moved": "audits/coverage.json has moved on",
};

const WHY_NO_PREVIEW = {
  skipped: "the run keeps no coverage ledger, so no next-run preview was taken",
  withheld: "the ledger was not written, so no next-run preview was taken",
  stale: "the checkout changed between the ledger write and the preview, so none was taken",
  failed: "the next-run preview could not be computed or was withheld", // a journal written before `previewFailure` existed
};
/** The same for a failed preview whose journal carries its `previewFailure`, by kind. */
const WHY_PREVIEW_FAILED = {
  threw: 'the next-run preview could not be computed; the cause is in the "evidence:" line on stderr',
  withheld: "the next-run preview was withheld because it named an absolute location",
};
/** The stderr line for a `previewFailure`. Its message may name local paths, so it goes there and into the private journal, never into a package. */
const previewWarning = ({ kind, message }) => (kind === "threw"
  ? `evidence: the next-plan preview could not be computed (${message}); it is not retried for this run`
  : `evidence: the next-plan preview ${message}; it was withheld`);

/**
 * The one stdout line a deep audit's final summary copies verbatim (spec §4): the independent check of the saved preview as a command with the installed
 * skill's absolute directory (symlinks resolved, shell-quoted when it needs it, so a directory with a space works) and the evidence id; or, with no usable
 * preview, the id and why there is nothing to verify. Printed to the user only; never stored in a package or the database.
 * @param {{ e: string, settled: boolean, preview: object | null, previewStatus: string | null,
 *   previewFailure?: { kind: "threw" | "withheld", message: string } | null, abandoned?: boolean, skillDir?: string }} a of `previewFailure` only the kind is
 *   used
 */
export function verificationLine({ e, settled, preview, previewStatus, previewFailure = null, abandoned = false, skillDir = path.dirname(fs.realpathSync(SELF)) }) {
  let why = null;
  if (!settled) why = "the evidence publication is not settled yet; re-run record.mjs to finish it";
  else if (!preview && abandoned && !previewStatus) why = "the publication was abandoned before a next-run preview was taken";
  else if (!preview) why = WHY_PREVIEW_FAILED[previewFailure?.kind] ?? WHY_NO_PREVIEW[previewStatus] ?? WHY_NO_PREVIEW.withheld;
  else if (preview.status === "unavailable" || !preview.plan || !preview.next_inputs) why = "the next-run preview was unavailable when it was taken";
  if (why) return `verify: no preview to verify for evidence ${e}: ${why}`;
  return `verify: node ${shellWord(path.join(skillDir, "verify-preview.mjs"))} . --evidence ${e}`;
}

/** The run's evidence id from `evidence-id.txt` when it is a UUID, else null. Never created here. */
export function evidenceIdIn(state) {
  try {
    const id = fs.readFileSync(path.join(state, "evidence-id.txt"), "utf8").trim();
    return UUID.test(id) ? id : null;
  } catch {
    return null;
  }
}

/**
 * The report this state finalizes, bound to the run: `$STATE/report-path.txt` names an existing `.md` whose sibling `.json` carries this evidence id and
 * run id. Anything else (no path, a renamed or missing report, another run's record) is unbound, and nothing is published.
 * @returns {{ ok: true, md: string, json: string } | { ok: false, reason: string }}
 */
export function boundReport(state, { e, runId }) {
  let md;
  try {
    md = fs.readFileSync(path.join(state, "report-path.txt"), "utf8").trim();
  } catch {
    return { ok: false, reason: "no report-path.txt in the state" };
  }
  if (!md.endsWith(".md") || !fs.existsSync(md)) return { ok: false, reason: "the report named in report-path.txt does not exist" };
  const json = md.replace(/\.md$/, ".json");
  let run;
  try {
    run = JSON.parse(fs.readFileSync(json, "utf8"));
  } catch {
    return { ok: false, reason: "the report's run.json is missing or unreadable" };
  }
  if (run?.evidenceId !== e) return { ok: false, reason: "the report's run.json carries another evidence id" };
  if (run.runId !== runId) return { ok: false, reason: "the report's run.json carries another run id" };
  return { ok: true, md, json };
}

/** What the preview snapshot holds: the `next`-phase plan facts and planning fingerprints only, never spans. */
export function snapshotOf(e, preview) {
  const { status, reasons, next_inputs, dims, files, plan, dimensions, decisions, shards, assignments, planned_dims, tests_override } = preview;
  return { version: 1, e, status, reasons, next_inputs, planned_dims, tests_override, dims, files, plan, dimensions, decisions, shards, assignments };
}

/**
 * Stages the journal's frozen facts: the preview snapshot first (`$STATE/preview.json`, then `AM_HOME/coverage/previews/<e>.json`, 0600), then the
 * `run-<e>` package. "staged" or "unchanged" (an identical package is already pending); "conflict" when other facts are pending under the name (both kept);
 * "failed" on any other error; those two carry the `error` message. Never touches the ledger.
 * @param {{ state: string, home?: string, journal: object, hooks?: object }} a
 * @returns {{ status: "staged" | "unchanged" | "conflict" | "failed", evidenceId: string, warning?: string, error?: string }}
 */
export function publishEvidence({ state, home, journal: j, hooks = {} }) {
  const e = j.e;
  try {
    const batch = withOutcome(j.base, { ledgerStatus: j.ledger.outcome, ledgerDigest: j.ledger.digest, preview: j.preview, previewStatus: j.previewStatus });
    if (j.preview) {
      const snapshot = snapshotOf(e, j.preview);
      const absolute = absoluteLocations(snapshot);
      if (absolute.length > 0) throw new Error(`the preview snapshot names an absolute location at ${absolute[0]}`);
      const text = `${JSON.stringify(snapshot)}\n`;
      writeAtomic(path.join(state, "preview.json"), text, { mode: 0o600, dirMode: 0o700 });
      writeAtomic(path.join(coverageDir(home), "previews", `${e}.json`), text, { mode: 0o600, dirMode: 0o700 });
    }
    hooks.beforeStage?.();
    const status = stagePackage(home, { kind: "run", name: `run-${e}`, projectKey: j.projectKey, scope: j.scopePath, facts: batch });
    hooks.afterStage?.();
    const out = { status, evidenceId: e };
    if (j.ledger.outcome === "failed") out.warning = `evidence: the ledger was not written; once the cause is fixed run: ${RECOVER_HINT(e)}`;
    if (j.ledger.outcome === "conflict") out.warning = `evidence: the ledger on disk is neither this run's prior nor its intended ledger; nothing was overwritten (${e})`;
    return out;
  } catch (err) {
    if (err?.hook) throw err;
    const status = err?.code === "EVIDENCE_CONFLICT" ? "conflict" : "failed";
    const warning = `evidence: not staged (${err.message}); the state is kept for recovery — re-run record.mjs on it, or see evidence.mjs status ${e}`;
    return { status, evidenceId: e, error: err.message, warning };
  }
}

const isStaged = (publish) => publish?.status === "staged" || publish?.status === "unchanged";

/**
 * The real finalization of a deep run with an evidence id: journal, ledger, preview, publication, each stage saved before the next. On a rerun with a
 * journal it resumes: the attempt digest (prior and intended ledger, dispatch facts, captured attempts) must still match, a written ledger is never
 * rewritten (step 3's byte comparison decides) and a frozen preview is never recomputed.
 * @param {object} a
 * @param {string} a.state
 * @param {string} a.repoRoot
 * @param {string} [a.home] AM_HOME (default: the registry's folder)
 * @param {object} a.scope scope.json
 * @param {object | null} a.prior @param {object} a.entries @param {object} a.after @param {object} a.stats record.mjs's computation
 * @param {Map} [a.spansByDim] @param {Map} [a.reportedShards]
 * @param {object | null} a.dryRunStats coverage-stats.json as the dry run left it
 * @param {boolean} a.ledgerNeeded whether any dimension keeps a ledger (else the ledger is skipped, as today)
 * @param {(ledger: object) => object} a.preview computes the next-plan preview (previewNext) from the ledger it is given: always the journal's frozen
 *   intended ledger, never one recomputed on a resume
 * @param {object} [a.hooks] test seams (afterJournal, beforeLedger, afterLedger, beforeStage, afterStage); one that throws an error marked `hook: true`
 *   is a crash at that point and propagates
 * @returns {{ published: boolean, exit: number, stats: object, error?: string, warnings: string[], publication?: object, verify?: string }} `verify` is verificationLine's stdout line
 */
export function finalizeRun(a) {
  const { state, repoRoot, home, scope, hooks = {} } = a;
  const e = evidenceIdIn(state);
  const warnings = [];
  const found = journalStateOf(state);
  if (found.unreadable) {
    return {
      published: true, exit: 1, stats: a.stats, warnings,
      error: `evidence: ${path.join(state, "publication.json")} exists but cannot be read (damaged or another version); it is kept, not overwritten. `
        + "Restore it, or remove it by hand to publish this run from the current checkout",
    };
  }
  let j = found.journal ?? null;
  if (j && j.e !== e) j = null;
  const dispatchDigest = dispatchDigestOfState(state);
  const transcriptDigest = transcriptDigestOf(loadAttempts(state));
  let fresh = false;

  if (!j) {
    const bind = boundReport(state, { e, runId: scope.runId });
    if (!bind.ok) return { published: false, warnings: [`evidence: not published: ${bind.reason}`] };
    const onDisk = readLedgerBytes(repoRoot);
    const prior = typeof onDisk === "string" ? onDisk : null;
    const intended = serializeLedger(a.after);
    const priorDigest = digestOf(prior);
    const intendedDigest = digestOf(intended);
    const attemptDigest = attemptDigestOf({ e, priorDigest, intendedDigest, dispatchDigest, transcriptDigest });
    const plan = readPlan(state);
    const versions = versionCheck(repoRoot, plan?.facts?.files ?? [], scope);
    const base = baseBatch({ ...a, versions, attemptDigest });
    const scopePath = base.runs[0].scope;
    j = {
      e, stage: "intended", projectKey: projectKey(identityOf(repoRoot), scopePath), scopePath, repo: identityOf(repoRoot), repoRoot: physicalPath(repoRoot),
      runId: scope.runId, report: path.relative(repoRoot, bind.json).split(path.sep).join("/"), prior, intended, priorDigest, intendedDigest,
      priorForeign: onDisk !== null && typeof onDisk === "object", attemptDigest, dispatchDigest, transcriptDigest, ledgerNeeded: a.ledgerNeeded,
      stats: a.stats, dryRunStats: a.dryRunStats, versions, base,
    };
    saveJournal(state, j);
    fresh = true;
    hooks.afterJournal?.();
  } else if (j.stage !== "settled") {
    const current = attemptDigestOf({ e, priorDigest: j.priorDigest, intendedDigest: j.intendedDigest, dispatchDigest, transcriptDigest });
    if (current !== j.attemptDigest) {
      return {
        published: true, exit: 1, stats: j.stats, warnings,
        error: "evidence: refused to resume: the dispatch facts or the captured attempts changed since this run was finalized; the journal is kept. "
          + `Restore them and re-run record.mjs, or give up publishing this run (its ledger texts are kept for recover-ledger): ${ABANDON_HINT(state)}`,
      };
    }
  }

  if (j.stage === "intended") {
    let outcome;
    let error = null;
    if (!j.ledgerNeeded) outcome = "skipped";
    else {
      const action = fresh ? "write" : ledgerAction({ onDisk: readLedgerBytes(repoRoot), priorDigest: j.priorDigest, intendedDigest: j.intendedDigest });
      if (action === "skip") outcome = "written";
      else if (action === "conflict") {
        outcome = "conflict";
        error = "evidence: audits/coverage.json holds neither this run's prior nor its intended ledger; it was left as it is";
      } else {
        hooks.beforeLedger?.();
        try {
          writeLedgerFile(repoRoot, j.intended);
          outcome = "written";
        } catch (err) {
          outcome = "failed";
          error = err.message;
        }
        hooks.afterLedger?.();
      }
    }
    // A failed or conflicting ledger leaves the intended bytes durable only in the recovery journal (and, until then, in the state): `recovery` stays
    // "missing" until it is written, which keeps the publication unsettled, so step 7's cleanup refuses and a rerun retries the write.
    const recovery = outcome === "failed" || outcome === "conflict" ? "missing" : null;
    j = { ...j, stage: "ledger", ledger: { outcome, error, digest: outcome === "written" ? j.intendedDigest : null }, recovery };
    saveJournal(state, j);
  }
  if (j.recovery === "missing") {
    try {
      writeRecovery(home, e, recoveryRecord(j, j.ledger.outcome));
      j = { ...j, recovery: "written" };
      saveJournal(state, j);
    } catch (err) {
      warnings.push(`evidence: the recovery journal was not written (${err.message}); the state is kept as the only copy, `
        + "and cleanup refuses until a rerun of record.mjs writes it");
    }
  }

  if (j.stage === "ledger") {
    let preview = null;
    let previewFailure = null;
    let previewStatus = j.ledger.outcome === "skipped" ? "skipped" : "withheld";
    if (j.ledger.outcome === "written") {
      // After a crash between the ledger and the preview, plan again only from the original inputs: the written ledger and the scope-time bytes.
      const still = fresh || (ledgerAction({ onDisk: readLedgerBytes(repoRoot), priorDigest: j.priorDigest, intendedDigest: j.intendedDigest }) === "skip"
        && stableJson(versionCheck(repoRoot, readPlan(state)?.facts?.files ?? [], scope)) === stableJson(j.versions));
      if (!still) previewStatus = "stale";
      else {
        try {
          preview = a.preview(JSON.parse(j.intended));
          previewStatus = null;
        } catch (err) {
          previewStatus = "failed";
          previewFailure = { kind: "threw", message: String(err?.message ?? err ?? "").trim().split("\n")[0] || "no message" };
        }
        // The snapshot leaves the machine's private state: a preview naming an absolute location is withheld, never published.
        if (preview && absoluteLocations(snapshotOf(e, preview)).length > 0) {
          preview = null;
          previewStatus = "failed";
          previewFailure = { kind: "withheld", message: "named an absolute location" };
        }
      }
    }
    j = { ...j, stage: "previewed", preview, previewStatus, ...(previewFailure ? { previewFailure } : {}) };
    saveJournal(state, j);
  }
  if (j.previewFailure) warnings.push(previewWarning(j.previewFailure)); // from the journal, so a rerun, which never plans again, still says why

  let publication = { status: "settled", evidenceId: e };
  if (j.stage === "previewed" || j.stage === "recovery") {
    publication = publishEvidence({ state, home, journal: j, hooks });
    // `lastPublish` says why a journal is in `recovery`: staging failed (abandon may settle it), or the run is staged and only its recovery journal is missing
    // (abandon must not: recover-ledger still owes that stored run an upgrade). A staging that succeeded once therefore stands: the facts are frozen, so a
    // later failure to stage them again takes nothing back.
    if (!isStaged(publication) && isStaged(j.lastPublish)) publication = { status: j.lastPublish.status, evidenceId: e };
    else j = { ...j, lastPublish: { status: publication.status, error: publication.error ?? null, at: new Date().toISOString() } };
    j = { ...j, stage: isStaged(publication) && j.recovery !== "missing" ? "settled" : "recovery" };
    saveJournal(state, j);
    if (publication.warning) warnings.push(publication.warning);
  }
  const verify = verificationLine({
    e, settled: j.stage === "settled", preview: j.preview ?? null, previewStatus: j.previewStatus ?? null, previewFailure: j.previewFailure ?? null,
    abandoned: j.abandoned === true, skillDir: a.skillDir,
  });
  const outcome = j.ledger?.outcome;
  if (outcome === undefined) {
    // Abandoned before the ledger outcome was recorded (evidence.mjs abandon): nothing more is done for it.
    const error = "evidence: this run's publication was abandoned before its ledger was confirmed; see evidence.mjs status";
    return { published: true, exit: 1, stats: j.stats, warnings, publication, error };
  }
  const failed = outcome === "failed" || outcome === "conflict";
  return { published: true, exit: failed ? 1 : 0, stats: j.stats, ...(failed ? { error: j.ledger.error } : {}), warnings, publication, verify };
}

/**
 * Finishes a failed ledger write of run `e` from its recovery journal, under a destination claim: the checkout must be the original one, the journal's
 * digests must hold, a report in `audits/` must carry this evidence id and run id, and step 3's byte comparison must allow the write. Then the ledger
 * is confirmed, `upgrade-<e>-<attempt>` staged and the journal retired. Every refusal keeps the journal and the ledger as they were.
 * @returns {{ ok: boolean, message: string }}
 */
export function recoverLedger({ home = amHome(), e, repo, ppid = process.ppid, readProc = readProcess, startedAt, hooks = {} }) {
  if (!UUID.test(e ?? "")) return { ok: false, message: "not an evidence id" };
  const found = recoveryStateOf(home, e);
  if (found.absent) return { ok: false, message: `no recovery journal for ${e} (nothing to recover, or it was retired after a recovery)` };
  if (found.unreadable) {
    return { ok: false, message: `the recovery journal for ${e} exists but cannot be read (damaged, linked or another version); it is kept: ${recoveryDir(home, e)}` };
  }
  const r = found.journal;
  const repoRoot = path.resolve(repo);
  if (checkoutGone(repoRoot)) return { ok: false, message: "the checkout does not exist; the journal is kept" };
  if (physicalPath(repoRoot) !== r.repoRoot || identityOf(repoRoot) !== r.repo) return { ok: false, message: "this is not the checkout the run audited; the journal is kept" };
  const intact = digestOf(r.prior) === r.priorDigest && digestOf(r.intended) === r.intendedDigest
    && attemptDigestOf({ e, priorDigest: r.priorDigest, intendedDigest: r.intendedDigest, dispatchDigest: r.dispatchDigest, transcriptDigest: r.transcriptDigest }) === r.attemptDigest;
  if (!intact) return { ok: false, message: "the recovery journal's digests do not hold; it is kept" };
  const { runs } = recordsOf(repoRoot, e);
  if (runs.length === 0 || runs.some((run) => run.runId !== r.runId)) return { ok: false, message: "no report in audits/ carries this run's evidence id and run id; the journal is kept" };

  const claim = claimRecovery({ home, destination: repoRoot, e, ppid, readProc, ...(startedAt === undefined ? {} : { startedAt }) });
  if (!claim.ok) return { ok: false, message: `the destination is claimed by another session (${claim.reason}); retry once it is done` };
  try {
    const action = ledgerAction({ onDisk: readLedgerBytes(repoRoot), priorDigest: r.priorDigest, intendedDigest: r.intendedDigest });
    if (action === "conflict") return { ok: false, message: "audits/coverage.json holds neither this run's prior nor its intended ledger; nothing was written and the journal is kept" };
    if (action === "write") {
      try {
        writeLedgerFile(repoRoot, r.intended);
      } catch (err) {
        return { ok: false, message: `the ledger was not written: ${err.message}; the journal is kept` };
      }
    }
    hooks.afterLedger?.();
    if (digestOf(readLedgerBytes(repoRoot)) !== r.intendedDigest) return { ok: false, message: "the written ledger did not read back; the journal is kept" };
    if (r.outcome === "abandoned") {
      // No run package was staged for an abandoned publication, so there is no stored run for an upgrade to lift.
      retireRecovery(home, e);
      return { ok: true, message: "ledger written; no upgrade staged (this run's evidence publication was abandoned)" };
    }
    const attempt = (r.upgrades ?? 0) + 1;
    writeRecovery(home, e, { ...r, upgrades: attempt });
    const facts = { e, attempt, attempt_digest: r.attemptDigest, ledger_status: "written", ledger_digest: r.intendedDigest };
    const problem = upgradeProblem(facts, { e, attempt });
    if (problem) return { ok: false, message: `the upgrade facts are invalid (${problem}); the journal is kept` };
    try {
      stagePackage(home, { kind: "upgrade", name: `upgrade-${e}-${attempt}`, projectKey: r.projectKey, scope: r.scopePath, facts });
    } catch (err) {
      return { ok: false, message: `the ledger is written but the upgrade was not staged (${err.message}); run recover-ledger again` };
    }
    hooks.afterStage?.();
    retireRecovery(home, e);
    return { ok: true, message: `ledger written; upgrade-${e}-${attempt} staged` };
  } finally {
    releaseRecovery({ home, destination: repoRoot, token: claim.token });
  }
}

/**
 * Gives up publishing the run whose state is `state` (the documented way out of a refused resume or a staging that keeps failing), for the holder of the
 * state claim `token` only. It refuses unless the resume really is refused (the attempt digest recomputed from the state differs from the journal's) or the
 * journal is in `recovery` because its last staging failed: a healthy resumable journal is never settled over the last durable copy of its facts, nor one
 * whose run is already staged and waits only for its recovery journal. Its ledger texts move to the recovery journal unless the ledger is already durable
 * (written, skipped, or the intended bytes on disk); a recovery journal already written is rewritten as `abandoned`, because no run package was staged and
 * `recover-ledger` must not stage an upgrade for it, and one that is damaged or gone since is rebuilt from the state. Then the journal is settled with
 * `abandoned: true`, so step 7's cleanup may delete the state. Nothing is staged; a failed write keeps the state unsettled.
 * @returns {{ ok: boolean, message: string }}
 */
export function abandonPublication({ state, home = amHome(), token }) {
  const claim = stateClaimCheck({ home, state, token });
  if (claim.error) return { ok: false, message: `could not check the state claim (${claim.error}); nothing was changed` };
  if (!claim.held) return { ok: false, message: "this session does not hold the state claim (pass the token from state-owner.mjs claim)" };
  const found = journalStateOf(state);
  if (found.unreadable) return { ok: false, message: "the publication journal exists but cannot be read; nothing was changed" };
  const j = found.journal;
  if (!j) return { ok: false, message: "no publication journal in this state" };
  if (j.stage === "settled") return { ok: false, message: "the publication is already settled" };
  const current = attemptDigestOf({
    e: j.e, priorDigest: j.priorDigest, intendedDigest: j.intendedDigest, dispatchDigest: dispatchDigestOfState(state), transcriptDigest: transcriptDigestOf(loadAttempts(state)),
  });
  const stagingFailed = j.stage === "recovery" && (j.lastPublish?.status === "failed" || j.lastPublish?.status === "conflict");
  if (current === j.attemptDigest && !stagingFailed) {
    if (j.stage === "recovery") {
      const why = j.lastPublish
        ? "the run's evidence is already staged and only its recovery journal is missing; re-run record.mjs to write it"
        : "the journal does not record why staging stopped; re-run record.mjs once: it finishes the publication, or records the failure for abandon to settle";
      return { ok: false, message: why };
    }
    return { ok: false, message: "the resume is not refused: the dispatch facts and attempts still match the journal, so record.mjs would resume it; re-run record.mjs instead" };
  }
  let ledger = j.ledger ?? null;
  if (!ledger && !j.ledgerNeeded) ledger = { outcome: "skipped", error: null, digest: null };
  if (!ledger && ledgerAction({ onDisk: readLedgerBytes(j.repoRoot), priorDigest: j.priorDigest, intendedDigest: j.intendedDigest }) === "skip") {
    ledger = { outcome: "written", error: null, digest: j.intendedDigest };
  }
  const outcome = ledger?.outcome ?? null;
  const durable = outcome === "written" || outcome === "skipped";
  let kept = !durable || j.recovery === "written"; // whether the ledger texts live on in a recovery journal
  try {
    if (j.recovery === "written") {
      const r = recoveryStateOf(home, j.e);
      // Gone with the intended ledger on disk: recover-ledger finished the write and retired it. Gone or damaged otherwise: this state holds the last copy.
      if (r.absent && ledgerAction({ onDisk: readLedgerBytes(j.repoRoot), priorDigest: j.priorDigest, intendedDigest: j.intendedDigest }) === "skip") kept = false;
      else if (r.journal?.outcome !== "abandoned") writeRecovery(home, j.e, r.journal ? { ...r.journal, outcome: "abandoned" } : recoveryRecord(j, "abandoned"));
    } else if (!durable) {
      writeRecovery(home, j.e, recoveryRecord(j, "abandoned"));
    }
  } catch (err) {
    return { ok: false, message: `the recovery journal was not written (${err.message}); the state is kept` };
  }
  saveJournal(state, { ...j, ...(ledger ? { ledger } : {}), stage: "settled", abandoned: true, recovery: kept ? "written" : null });
  return { ok: true, message: kept ? `publication abandoned; the ledger texts are kept: ${RECOVER_HINT(j.e)}` : "publication abandoned; nothing staged" };
}

/**
 * The queue as files alone: pending and rejected packages (only those naming `e` when given) and the evidence ids with a recovery journal, damaged ones
 * included.
 * @returns {{ pending: object[], rejected: object[], recovery: string[] }}
 */
export function statusOf(home, e) {
  const { pending, rejected } = listPackages(home);
  const names = (n) => !e || n.includes(e);
  let recovery = [];
  try {
    recovery = fs.readdirSync(path.join(coverageDir(home), "recovery")).filter((n) => UUID.test(n) && !recoveryStateOf(home, n).absent).sort();
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    recovery = [];
  }
  return { pending: pending.filter((p) => names(p.name)), rejected: rejected.filter((p) => names(p.name)), recovery: recovery.filter((id) => !e || id === e) };
}

const USAGE = "usage: evidence.mjs status [<evidenceId>]\n       evidence.mjs recover-ledger <evidenceId> --repo <dir>\n"
  + "       evidence.mjs abandon --state <dir> --token <t>\n";

/** The CLI body; returns the exit code. */
export function main(argv, { home = amHome(), out = (s) => process.stdout.write(s), err = (s) => process.stderr.write(s), readProc = readProcess } = {}) {
  const [cmd, ...rest] = argv;
  const parsed = parseCli(rest, { repo: { type: "string" }, state: { type: "string" }, token: { type: "string" } });
  if (!parsed) {
    err(USAGE);
    return 2;
  }
  const { positionals, values } = parsed;
  if (cmd === "abandon" && positionals.length === 0 && values.state && values.token && !values.repo) {
    const r = abandonPublication({ state: values.state, home, token: values.token });
    (r.ok ? out : err)(`evidence: ${r.message}\n`);
    return r.ok ? 0 : 1;
  }
  if (cmd === "status" && positionals.length <= 1 && !values.repo && !values.state && !values.token) {
    const e = positionals[0];
    if (e !== undefined && !UUID.test(e)) {
      err(USAGE);
      return 2;
    }
    const swept = trySweep({ home, readProc }, (line) => err(`evidence: ${line}\n`));
    const s = statusOf(home, e);
    const staging = e ? [] : (swept?.kept ?? []).map((k) => path.basename(k.path)).filter((n) => n.startsWith(".staging-"));
    for (const p of s.pending) out(`pending  ${p.name}${p.incomplete ? " (incomplete)" : ` staged ${p.stagedAt}`}\n`);
    for (const p of s.rejected) out(`rejected ${p.name}${p.code ? ` (${p.code})` : ""}\n`);
    for (const id of s.recovery) {
      const found = recoveryStateOf(home, id);
      if (!found.journal) {
        out(`recovery ${id}: its journal exists but cannot be read; look in ${recoveryDir(home, id)}\n`);
        continue;
      }
      const block = recoveryBlock(found.journal);
      if (block) {
        out(`recovery ${id}: it can no longer be applied (${WHY_BLOCKED[block]}); it is removed ${RETENTION_DAYS} days after it was written\n`);
        continue;
      }
      const { outcome } = found.journal;
      const why = { conflict: "another ledger was on disk", abandoned: "its publication was abandoned" }[outcome] ?? "the ledger write failed";
      out(`recovery ${id}: ${why}; run: ${RECOVER_HINT(id)}\n`);
    }
    for (const name of staging) out(`stale-staging ${name}\n`);
    if (!s.pending.length && !s.rejected.length && !s.recovery.length && !staging.length) out("nothing pending\n");
    return 0;
  }
  if (cmd === "recover-ledger" && positionals.length === 1 && values.repo && !values.state && !values.token) {
    const r = recoverLedger({ home, e: positionals[0], repo: values.repo });
    (r.ok ? out : err)(`evidence: ${r.message}\n`);
    return r.ok ? 0 : 1;
  }
  err(USAGE);
  return 2;
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
