// evidence.mjs — publishes one finished deep run's evidence, and recovers it (audit-observability spec §3.3 steps 2–4). Built-ins only; never opens
// the database: it stages a `run-<evidenceId>` package and a preview snapshot as files under AM_HOME/coverage, and the board's ingester applies them.
//
// record.mjs calls finalizeRun on a real (not --dry-run) deep finalization whose report is bound to this run. finalizeRun journals the frozen facts and
// both ledger texts in `$STATE/publication.json` before replacing the ledger, then advances the journal (evidence-journal.mjs) one stage at a time, so a
// rerun of record.mjs after a crash resumes from the last stage instead of recomputing from a later checkout. A failed ledger write keeps today's exit
// status and leaves a recovery journal outside the state for `recover-ledger`.
//
// CLI:  node evidence.mjs status [<evidenceId>]                 the queue from the files alone: pending and rejected packages, recovery journals
//       node evidence.mjs recover-ledger <evidenceId> --repo <dir>  finish a failed ledger write, then stage `upgrade-<evidenceId>-<attempt>`
// Exit 0 done, 1 refused or failed, 2 usage.
//
// Library: import { assembleBatch, finalizeRun, publishEvidence, recoverLedger, statusOf } from "./evidence.mjs"

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadAttempts } from "./attempt.mjs";
import { isMain, parseCli } from "./cli.mjs";
import { writeWhole } from "./dispatch-facts.mjs";
import { baseBatch, versionCheck, withOutcome } from "./evidence-batch.mjs";
import {
  attemptDigestOf, digestOf, dispatchDigestOfState, ledgerAction, readJournal, readLedgerBytes, readRecovery, recoveryDir, retireRecovery, saveJournal,
  transcriptDigestOf, writeRecovery,
} from "./evidence-journal.mjs";
import { coverageDir, listPackages, projectKey, stagePackage } from "./evidence-package.mjs";
import { UUID, stableJson, upgradeProblem } from "./evidence-schema.mjs";
import { identityOf } from "./identity.mjs";
import { serializeLedger, writeLedgerFile } from "./ledger.mjs";
import { readPlan } from "./plan-facts.mjs";
import { claimRecovery, physicalPath, readProcess, releaseRecovery } from "./state-owner.mjs";

export { assembleBatch } from "./evidence-batch.mjs";

const RECOVER_HINT = (e) => `node "${fileURLToPath(import.meta.url)}" recover-ledger ${e} --repo .`;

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
function snapshotOf(e, preview) {
  const { status, reasons, next_inputs, dims, files, plan, dimensions, decisions, shards, assignments } = preview;
  return { version: 1, e, status, reasons, next_inputs, dims, files, plan, dimensions, decisions, shards, assignments };
}

/**
 * Stages the journal's frozen facts: the preview snapshot first (`$STATE/preview.json`, then `AM_HOME/coverage/previews/<e>.json`, 0600), then the
 * `run-<e>` package. "staged" or "unchanged" (an identical package is already pending); "conflict" when other facts are pending under the name (both kept);
 * "failed" on any other error. Never touches the ledger.
 * @param {{ state: string, home?: string, journal: object, hooks?: object }} a
 * @returns {{ status: "staged" | "unchanged" | "conflict" | "failed", evidenceId: string, warning?: string }}
 */
export function publishEvidence({ state, home, journal: j, hooks = {} }) {
  const e = j.e;
  try {
    const batch = withOutcome(j.base, { ledgerStatus: j.ledger.outcome, ledgerDigest: j.ledger.digest, preview: j.preview, previewStatus: j.previewStatus });
    if (j.preview) {
      const text = `${JSON.stringify(snapshotOf(e, j.preview))}\n`;
      writeWhole(path.join(state, "preview.json"), text);
      writeWhole(path.join(coverageDir(home), "previews", `${e}.json`), text);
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
    return { status, evidenceId: e, warning: `evidence: not staged (${err.message}); the state is kept for recovery — re-run record.mjs on it, or see evidence.mjs status ${e}` };
  }
}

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
 * @param {() => object} a.preview computes the next-plan preview (previewNext) from the written ledger
 * @param {object} [a.hooks] test seams (afterJournal, beforeLedger, afterLedger, beforeStage, afterStage); one that throws an error marked `hook: true`
 *   is a crash at that point and propagates
 * @returns {{ published: boolean, exit: number, stats: object, error?: string, warnings: string[], publication?: object }}
 */
export function finalizeRun(a) {
  const { state, repoRoot, home, scope, hooks = {} } = a;
  const e = evidenceIdIn(state);
  const warnings = [];
  let j = readJournal(state);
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
        error: "evidence: refused to resume: the dispatch facts or the captured attempts changed since this run was finalized; the journal is kept",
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
    j = { ...j, stage: "ledger", ledger: { outcome, error, digest: outcome === "written" ? j.intendedDigest : null } };
    if (outcome === "failed") {
      try {
        writeRecovery(home, e, {
          prior: j.prior, intended: j.intended, priorDigest: j.priorDigest, intendedDigest: j.intendedDigest, attemptDigest: j.attemptDigest,
          dispatchDigest: j.dispatchDigest, transcriptDigest: j.transcriptDigest, facts: j.base, projectKey: j.projectKey, scopePath: j.scopePath, repo: j.repo,
          repoRoot: j.repoRoot, runId: j.runId, report: j.report, upgrades: 0,
        });
      } catch (err) {
        warnings.push(`evidence: the recovery journal was not written (${err.message}); the state keeps the only copy`);
      }
    }
    saveJournal(state, j);
  }

  if (j.stage === "ledger") {
    let preview = null;
    let previewStatus = j.ledger.outcome === "skipped" ? "skipped" : "withheld";
    if (j.ledger.outcome === "written") {
      // After a crash between the ledger and the preview, plan again only from the original inputs: the written ledger and the scope-time bytes.
      const still = fresh || (ledgerAction({ onDisk: readLedgerBytes(repoRoot), priorDigest: j.priorDigest, intendedDigest: j.intendedDigest }) === "skip"
        && stableJson(versionCheck(repoRoot, readPlan(state)?.facts?.files ?? [], scope)) === stableJson(j.versions));
      if (!still) previewStatus = "stale";
      else {
        try {
          preview = a.preview();
        } catch {
          previewStatus = "failed";
        }
      }
    }
    j = { ...j, stage: "previewed", preview, previewStatus };
    saveJournal(state, j);
  }

  let publication = { status: "settled", evidenceId: e };
  if (j.stage === "previewed" || j.stage === "recovery") {
    publication = publishEvidence({ state, home, journal: j, hooks });
    j = { ...j, stage: publication.status === "staged" || publication.status === "unchanged" ? "settled" : "recovery" };
    saveJournal(state, j);
    if (publication.warning) warnings.push(publication.warning);
  }
  const failed = j.ledger.outcome === "failed" || j.ledger.outcome === "conflict";
  return { published: true, exit: failed ? 1 : 0, stats: j.stats, ...(failed ? { error: j.ledger.error } : {}), warnings, publication };
}

/** Every run record under `<repoRoot>/audits` whose evidenceId is `e`: a renamed report still resolves by its identity, never by its name. */
function recordsOf(repoRoot, e) {
  const dir = path.join(repoRoot, "audits");
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".json") && n !== "coverage.json");
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    try {
      const run = JSON.parse(fs.readFileSync(path.join(dir, n), "utf8"));
      if (run?.evidenceId === e) out.push(run);
    } catch {
      // not a run record
    }
  }
  return out;
}

/**
 * Finishes a failed ledger write of run `e` from its recovery journal, under a destination claim: the checkout must be the original one, the journal's
 * digests must hold, a report in `audits/` must carry this evidence id and run id, and step 3's byte comparison must allow the write. Then the ledger
 * is confirmed, `upgrade-<e>-<attempt>` staged and the journal retired. Every refusal keeps the journal and the ledger as they were.
 * @returns {{ ok: boolean, message: string }}
 */
export function recoverLedger({ home, e, repo, ppid = process.ppid, readProc = readProcess, startedAt, hooks = {} }) {
  if (!UUID.test(e ?? "")) return { ok: false, message: "not an evidence id" };
  const r = readRecovery(home, e);
  if (!r) return { ok: false, message: `no recovery journal for ${e} (nothing to recover, or it was retired after a recovery)` };
  const repoRoot = path.resolve(repo);
  let physical;
  try {
    physical = physicalPath(repoRoot);
  } catch {
    return { ok: false, message: "the checkout does not exist" };
  }
  if (physical !== r.repoRoot || identityOf(repoRoot) !== r.repo) return { ok: false, message: "this is not the checkout the run audited; the journal is kept" };
  const intact = digestOf(r.prior) === r.priorDigest && digestOf(r.intended) === r.intendedDigest
    && attemptDigestOf({ e, priorDigest: r.priorDigest, intendedDigest: r.intendedDigest, dispatchDigest: r.dispatchDigest, transcriptDigest: r.transcriptDigest }) === r.attemptDigest;
  if (!intact) return { ok: false, message: "the recovery journal's digests do not hold; it is kept" };
  const records = recordsOf(repoRoot, e);
  if (records.length === 0 || records.some((run) => run.runId !== r.runId)) return { ok: false, message: "no report in audits/ carries this run's evidence id and run id; the journal is kept" };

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
 * The queue as files alone: pending and rejected packages (only those naming `e` when given) and the evidence ids with a recovery journal.
 * @returns {{ pending: object[], rejected: object[], recovery: string[] }}
 */
export function statusOf(home, e) {
  const { pending, rejected } = listPackages(home);
  const names = (n) => !e || n.includes(e);
  let recovery = [];
  try {
    recovery = fs.readdirSync(path.join(coverageDir(home), "recovery")).filter((n) => UUID.test(n) && fs.existsSync(path.join(recoveryDir(home, n), "journal.json"))).sort();
  } catch {
    recovery = [];
  }
  return { pending: pending.filter((p) => names(p.name)), rejected: rejected.filter((p) => names(p.name)), recovery: recovery.filter((id) => !e || id === e) };
}

const USAGE = "usage: evidence.mjs status [<evidenceId>]\n       evidence.mjs recover-ledger <evidenceId> --repo <dir>\n";

/** The CLI body; returns the exit code. */
export function main(argv, { home = process.env.AM_HOME, out = (s) => process.stdout.write(s), err = (s) => process.stderr.write(s) } = {}) {
  const [cmd, ...rest] = argv;
  const parsed = parseCli(rest, { repo: { type: "string" } });
  if (!parsed) {
    err(USAGE);
    return 2;
  }
  const { positionals, values } = parsed;
  if (cmd === "status" && positionals.length <= 1 && !values.repo) {
    const e = positionals[0];
    if (e !== undefined && !UUID.test(e)) {
      err(USAGE);
      return 2;
    }
    const s = statusOf(home, e);
    for (const p of s.pending) out(`pending  ${p.name}${p.incomplete ? " (incomplete)" : ` staged ${p.stagedAt}`}\n`);
    for (const p of s.rejected) out(`rejected ${p.name}${p.code ? ` (${p.code})` : ""}\n`);
    for (const id of s.recovery) out(`recovery ${id}: the ledger write failed; run: ${RECOVER_HINT(id)}\n`);
    if (!s.pending.length && !s.rejected.length && !s.recovery.length) out("nothing pending\n");
    return 0;
  }
  if (cmd === "recover-ledger" && positionals.length === 1 && values.repo) {
    const r = recoverLedger({ home, e: positionals[0], repo: values.repo });
    (r.ok ? out : err)(`evidence: ${r.message}\n`);
    return r.ok ? 0 : 1;
  }
  err(USAGE);
  return 2;
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
