// loop-round.mjs — the /improve driver's round-level steps over the step context (loop-context.mjs): one round from its session (or the step it was
// killed at) to its measurement (`playRound`), the Measure form's audits-PR path (`runMeasure`), the usage-limit wait (`waitOutLimit`), a finished
// round's cleanup and the reason line a stop rule ends the loop with. The PR steps they call are in loop-steps.mjs; runLoop (loop.mjs) dispatches them.
import fs from "node:fs";
import path from "node:path";
import { letterOf } from "../audit/grade.mjs";
import { fail, gradedCriticals, lastLine, lines, recordName } from "./loop-errors.mjs";
import { readPctOf } from "./loop-state.mjs";
import { discardRound, land } from "./loop-steps.mjs";
import { dimReadShare, isProvisional, shownPct } from "./read-share.mjs";
import { compareRecords, dimScore } from "./records.mjs";
import { readMeasure, readRound } from "./round.mjs";

/**
 * The Measure form's driver path (spec board-run §7.1): the audits PR alone. Pushes `measure/<loopId>` (committed by the session in worktree wt-r1), opens
 * the PR from measure.json, waits for every check, squash-merges when green and the repo allows auto-merge, fast-forwards the checkout, ends `merged`.
 * Auto-merge off: green ends `opened`, the PR left for the owner. A red check ends `failed`: an audits PR has nothing to fix.
 */
export async function runMeasure(ctx) {
  const { git, save, runner, loop, dir, wtOf, finish } = ctx;
  const wt = wtOf(1);
  ctx.currentWt = wt;
  const branch = `measure/${loop.loopId}`;
  ctx.where = "measure pr-audit";
  const m = readMeasure(path.join(dir, "measure.json"));
  if (m.error) fail(`${ctx.where}: no valid measure.json (${m.error})`);
  const step = (loop.step ??= { at: "pr-audit", prs: {} });
  step.prs ??= {};
  loop.status = "merging";
  save();
  if (!fs.existsSync(wt)) {
    await git(loop.repo, "worktree", "prune");
    await git(loop.repo, "worktree", "add", wt, branch);
  }
  const landed = await land(ctx, {
    n: 1,
    wt,
    step,
    kind: "audit",
    text: m.measure.prs.audit,
    branch,
    footer: `_/improve measure \`${loop.loopId}\`._`,
    lookup: true,
    label: "measure pr-audit",
    record: m.measure.run ?? null,
    repairBranch: `measure/${loop.loopId}-reconcile`,
    onGreen: () => {
      if (loop.allowAutoMerge !== true) return "opened";
      step.merging = true;
      save();
      return null;
    },
  });
  const opened = landed === "opened";
  const pr = step.prs.audit;
  const run = recordName(step, m.measure.run);
  loop.rounds.push({ n: 1, ...(run ? { run } : {}), dims: loop.dims, prs: { audit: pr }, ...(ctx.lastSession ? { session: ctx.lastSession } : {}) });
  finish(opened ? "opened" : "merged", opened ? `the audits PR #${pr.number} is open for you to merge: this repo does not allow auto-merge` : `the audits PR #${pr.number} merged`);
  // Best effort, as a round's: a leftover worktree or local branch costs disk, not correctness.
  if (fs.existsSync(wt)) await runner("git", ["-C", loop.repo, "worktree", "remove", "--force", wt]);
  await runner("git", ["-C", loop.repo, "branch", "-D", branch]);
  ctx.currentWt = null;
}

/** One round, from its session (or the step it was killed at) to its measurement. */
export async function playRound(ctx, { n, final, pending, resume }) {
  const { git, save, guard, loop, dir, dim, wtOf, branchOf, readRecord, auditsTouched, session, noReport, install } = ctx;
  const wt = wtOf(n);
  ctx.currentWt = wt;
  ctx.lastSession = null;
  const step = resume ? { ...resume } : { round: n, at: "session", ...(final ? { final: true, pending } : {}) };
  step.prs ??= { audit: null, fix: null };
  loop.step = step;
  const resumedAt = resume?.at ?? null;
  const setAt = (at, status) => {
    step.at = at;
    loop.status = status;
    ctx.where = `round ${n} ${at}`;
    save();
  };
  const roundFile = path.join(dir, `round-${n}.json`);
  const prev = loop.rounds.at(-1)?.run ?? null;
  let ran = null;

  if (step.at === "session") {
    setAt("session", "round");
    let resumeAudit = null;
    if (resume && step.base) {
      // A kept worktree is reused; a missing one is rebuilt at the recorded base, so the round's local branches are judged against that base.
      if (!fs.existsSync(wt)) {
        await git(loop.repo, "worktree", "prune");
        await git(loop.repo, "worktree", "add", "--detach", wt, step.base);
      }
      resumeAudit = await discardRound(ctx, n, wt, step.base);
    } else {
      if (fs.existsSync(wt)) await git(loop.repo, "worktree", "remove", "--force", wt);
      await git(loop.repo, "fetch", "origin");
      await git(loop.repo, "worktree", "add", "--detach", wt, `origin/${ctx.def}`);
      step.base = (await git(wt, "rev-parse", "HEAD")).trim();
      save();
    }
    const inst = await install(wt);
    guard();
    if (inst?.status !== 0) fail(`${ctx.where}: dependency install failed in ${wt}: ${lastLine(inst?.stderr || inst?.stdout) || `exit ${inst?.status}`}`);
    fs.rmSync(roundFile, { force: true });
    const prompt = [
      `/improve-round ${dim} round ${n} of ${loop.maxRounds} target ${loop.target.score} read ${readPctOf(loop)} loop ${dir}`,
      prev && `prev ${prev}`,
      final && "final",
      resumeAudit && `resume-audit ${resumeAudit}`,
    ]
      .filter(Boolean)
      .join(" ");
    // A new round session audits again, so the id it reports replaces any the killed one left. One told to resume an audit runs none: the record is the killed
    // session's, and so is the id.
    if (!resumeAudit) delete step.auditSession;
    ran = await session({ prompt, cwd: wt, name: `improve ${loop.loopId} r${n}`, log: `r${n}`, audit: !resumeAudit });
  } else {
    loop.status = "merging";
    ctx.where = `round ${n} ${step.at}`;
    save();
  }

  const got = readRound(roundFile);
  if (got.error) noReport(ran, `the session left no valid round.json (${got.error})`);
  const round = got.round;
  // A round that reused a record ran no audit: its session is not an audit session (the link looks up the producing audit's, below).
  if (round.reused) delete step.auditSession;
  if (round.round !== n) fail(`${ctx.where}: round-${n}.json names round ${round.round}`);
  if (round.checks?.result === "fail") fail(`${ctx.where}: the repo's checks fail (${round.checks.command}): ${lastLine(round.checks.tail)}`);
  // Re-checked here, whatever the session decided: a record that measured nothing for the dimension ends the loop before any PR.
  const auditRef = round.prs.audit ? branchOf(n, "audit") : step.base;
  const run = await readRecord(wt, auditRef, recordName(step, round.run));
  const score = dimScore(run, dim);
  if (score === null) fail(`${ctx.where}: no score for ${dim} in ${recordName(step, round.run)}`);
  // A reached the record does not bear out is a session error, not a stop: the driver verifies it rather than override it.
  if (round.stop === "reached" && score < loop.target.score) {
    fail(`${ctx.where}: round-${n}.json says reached, but ${round.run} scores ${score} for ${dim}, below the target ${loop.target.score}; nothing pushed`);
  }
  // The same check on the read share: reached needs a firm share, provisional a score at the target on a thin one. Both through read-share.mjs.
  const readPct = readPctOf(loop);
  const share = dimReadShare(run, dim);
  const thin = isProvisional(share, readPct);
  const shareText = share === null ? `${dim} has no coverage ledger` : `${shownPct(share)}% of ${dim}'s files are read`;
  if (round.stop === "reached" && thin) {
    fail(`${ctx.where}: round-${n}.json says reached, but ${round.run} is provisional: ${shareText} (firm at ${readPct}%); nothing pushed`);
  }
  if (round.stop === "provisional" && score < loop.target.score) {
    fail(`${ctx.where}: round-${n}.json says provisional, but ${round.run} scores ${score} for ${dim}, below the target ${loop.target.score}; nothing pushed`);
  }
  if (round.stop === "provisional" && !thin) {
    fail(`${ctx.where}: round-${n}.json says provisional, but ${round.run} reads ${shownPct(share)}% of ${dim}'s files, firm at ${readPct}%; nothing pushed`);
  }
  const fixText = final ? null : round.prs.fix;
  const fixCommits = fixText ? Number((await git(wt, "rev-list", "--count", `${step.base}..${branchOf(n, "fix")}`)).trim()) || 0 : 0;
  if (fixText && fixCommits > 0) {
    // A Critical is never fixed unattended: every graded Critical of the dimension must be in findings as skipped, and the round must stop
    // needs-human. Checked against the record, not the session's word, before anything is pushed.
    const listed = new Set(round.findings.filter((f) => f.severity === "Critical" && f.outcome === "skipped").map((f) => f.id));
    const unheld = gradedCriticals(run, dim).filter((id) => !listed.has(id) || round.stop !== "needs-human");
    if (unheld.length) {
      const ids = unheld.map((id) => `Critical ${id}`).join(", ");
      fail(`${ctx.where}: ${ids} in ${round.run} is not recorded skipped with stop needs-human, yet the round has fix commits; nothing pushed`);
    }
    // Checked before the fix PR's first push only: once pushed, a local update merge brings the merged audits PR's files into the branch.
    if (!step.prs.fix) {
      const touched = await auditsTouched(wt, step.base, branchOf(n, "fix"));
      if (touched.length) fail(`${ctx.where}: the fix commits change ${touched.join(", ")}; only /audit writes there; nothing pushed`);
    }
  }

  const order = { session: 0, "pr-audit": 1, "pr-fix": 2, "ci-fix": 2, resolve: 2 };
  if (round.prs.audit && order[step.at] <= 1) {
    setAt("pr-audit", "merging");
    await land(ctx, { n, wt, step, kind: "audit", text: round.prs.audit, resumedAt, record: round.run });
  }
  if (fixText && fixCommits > 0) {
    if (step.at !== "ci-fix" && step.at !== "resolve") setAt("pr-fix", "merging");
    await land(ctx, { n, wt, step, kind: "fix", text: fixText, resumedAt });
  }

  loop.status = "measuring";
  ctx.where = `round ${n} measuring`;
  save();
  const cmp = compareRecords(prev ? await readRecord(wt, step.base, prev) : {}, run, dim);
  const tally = (outcome) => (final ? 0 : round.findings.filter((f) => f.outcome === outcome).length);
  const entry = {
    n,
    run: recordName(step, round.run),
    score,
    grade: letterOf(score),
    resolved: cmp.resolved.length,
    stillOpen: cmp.stillOpen.length,
    new: cmp.new.length,
    addressed: tally("addressed"),
    disputed: tally("disputed"),
    skipped: tally("skipped"),
    prs: final ? { audit: step.prs.audit } : { audit: step.prs.audit, fix: step.prs.fix },
    ...(ctx.lastSession ? { session: ctx.lastSession } : {}),
    ...(final ? { final: true } : {}),
    ...evidenceFields(ctx, { round, run, step }),
  };
  await linkEvidence(ctx, { n, final: Boolean(final), round, run, step });
  return { round, fixCommits, entry, share };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * The session that ran the audit behind `run`'s evidence id, or null when the driver does not know it. A round that audited has `step.auditSession`
 * (null when its session reported no id); a round that reused a record has the one an earlier round of this loop saved in its `rounds[]` entry for that
 * evidence id, and null when the record predates the loop. The run's own `parent_session` is not consulted: the batch does not capture one today.
 */
export function auditSessionOf(ctx, { round, run, step }) {
  if (!round.reused) return step.auditSession ?? null;
  return ctx.loop.rounds.findLast((r) => r.evidenceId === run?.evidenceId && r.auditSession)?.auditSession ?? null;
}

/** The `rounds[]` entry's optional evidence fields: the record's evidence id, and this round's own audit session when it ran one and it is known. */
function evidenceFields(ctx, { round, run, step }) {
  if (typeof run?.evidenceId !== "string" || !UUID.test(run.evidenceId)) return {};
  const own = round.reused ? null : step.auditSession;
  return { evidenceId: run.evidenceId, ...(own ? { auditSession: own } : {}) };
}

/**
 * Stages the round's evidence link (audit-observability spec §3.3 step 5): this loop's id and round, the evidence UUID `run` (the record read from the
 * round's selected audit commit) carries, whether the round reused that record, and the round's own audit session. Keyed by the UUID, never by the
 * record's date or file name, so a renamed record or a removed worktree attaches nothing else. A record without an evidence id (a quick or older run)
 * gets no link. The integration is the optional audit/evidence.mjs, loaded only when a UUID exists; whatever goes wrong here (it is absent, the
 * contract refuses, the queue cannot be written) is a warning, never a change to the round's result. A reused record's link keeps the session of the
 * audit that produced it (auditSessionOf), not the reusing round's own.
 */
export async function linkEvidence(ctx, { n, final, round, run, step }) {
  const { loop } = ctx;
  const e = run?.evidenceId;
  if (typeof e !== "string" || !UUID.test(e)) return;
  const what = `round ${n}'s evidence link`;
  try {
    if (typeof run.scope !== "string") throw new Error("the audit record names no scope");
    const mod = await ctx.loadEvidence();
    if (typeof mod?.linkRound !== "function") throw new Error("the evidence integration has no linkRound");
    const reused = round.reused === true;
    mod.linkRound({
      repo: loop.repo,
      scope: run.scope,
      e,
      loopId: loop.loopId,
      n,
      reused,
      final,
      sessionId: auditSessionOf(ctx, { round, run, step }),
      home: path.dirname(path.dirname(ctx.dir)),
    });
  } catch (err) {
    ctx.warn(`${what} was not staged: ${err?.code === "ERR_MODULE_NOT_FOUND" ? "the evidence integration is not installed" : (err?.message ?? String(err)).split("\n")[0]}`);
  }
}

/** Best effort once the round's state is saved: a leftover worktree or local branch costs disk, not correctness. */
export async function cleanup(ctx, n) {
  const { runner, loop, wtOf, branchOf } = ctx;
  const quiet = async (args) => (await runner("git", args)).status === 0 || (await runner("git", args));
  if (fs.existsSync(wtOf(n))) await quiet(["-C", loop.repo, "worktree", "remove", "--force", wtOf(n)]);
  const refs = [branchOf(n, "audit"), branchOf(n, "fix")].map((b) => `refs/heads/${b}`);
  const local = lines((await runner("git", ["-C", loop.repo, "for-each-ref", "--format=%(refname:short)", ...refs])).stdout ?? "");
  if (local.length) await quiet(["-C", loop.repo, "branch", "-D", ...local]);
  ctx.currentWt = null;
}

export function reasonOf(ctx, outcome, { round, fixCommits, entry, share }, n) {
  const { loop } = ctx;
  const s = `score ${entry.score}, target ${loop.target.score}`;
  if (outcome === "reached") return `${entry.final ? "the final audit" : `round ${n}`} reached the target: ${s}`;
  if (outcome === "provisional") {
    const read = share === null ? `${loop.dimension} has no coverage ledger` : `only ${shownPct(share)}% of ${loop.dimension}'s files are read`;
    return `${entry.final ? "the final audit" : `round ${n}`} met the target at ${entry.score}, but ${read} (firm at ${readPctOf(loop)}%)`;
  }
  if (outcome === "needs-human") return `a finding needs a person (a Critical, or every finding disputed or skipped): ${s}`;
  if (outcome === "budget") return `${loop.maxRounds} fix round${loop.maxRounds === 1 ? "" : "s"} done: ${s}`;
  if (round.stop !== "stalled" && fixCommits === 0) return `round ${n} made no fix commits: ${s}`;
  return `round ${n} resolved no prior finding and the score did not rise: ${s}`;
}

/**
 * Waits out a usage limit (bug #156): saves `step.waitUntil`, sleeps until then (an abandon still wakes it), and clears it. Fails the loop instead when
 * the reset is unknown, more than `limitWaitMs` away, or this is wait number `limitWaits + 1`.
 */
export async function waitOutLimit(ctx, ended, nth) {
  const { save, sleep, now, t, loop } = ctx;
  const kind = [ended.limitType, ended.resetsAt !== null && `resets ${new Date(ended.resetsAt).toISOString()}`].filter(Boolean).join(", ");
  const why = `${ctx.where}: usage limit reached${kind ? ` (${kind})` : ""}: ${ended.text || ended.apiError}`;
  if (ended.resetsAt === null || ended.resetsAt - now() > t.limitWaitMs) fail(why);
  if (nth > t.limitWaits) fail(`${why}; already waited ${t.limitWaits} times in this loop`);
  const until = ended.resetsAt + t.limitMarginMs;
  loop.step.waitUntil = new Date(until).toISOString();
  save();
  await sleep(Math.max(0, until - now()));
  delete loop.step.waitUntil;
  save();
}
