// loop-steps.mjs — the /improve driver's resumable PR steps, each a function over the step context (loop-context.mjs) so it can run on its own from a
// chosen `loop.step`: pushing and opening a round's PRs, waiting for their checks and merging them (`land`), updating a behind branch, the audits-PR
// reconcile pass, the one CI-fix and the one resolve session of a fix PR, and the post-merge repair of the last window. `step` is always the object
// `loop.step` points at, changed in place, so a `ctx.save()` inside a step persists what the step changed.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { Refusal, mergeSides } from "../audit/merge-rules.mjs";
import { parseReportName } from "../audit/report-name.mjs";
import { storedState } from "../audit/state.mjs";
import { classifyPr, failingChecks } from "./github.mjs";
import { Halt, fail, lastLine, lines, minutes, paths, recordName } from "./loop-errors.mjs";
import { readCiFix, readResolve } from "./round.mjs";

export const RECONCILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "audit", "reconcile-land.mjs");
/** Reconcile passes one audits PR may take before the loop gives up on a default branch that keeps moving. */
export const MAX_RECONCILES = 5;
/** Updates one behind PR may take before the loop gives up the same way. */
export const MAX_UPDATES = 5;

/**
 * A killed round's kept worktree, made ready to respawn its session (spec §6 Resume): uncommitted changes and the fix branch discarded, HEAD back
 * at the base. Returns the run record the local audits branch committed, or null when it has no such commit (the session starts at step 1); a
 * record-less audits branch is deleted too, so the respawned session creates it afresh.
 */
export async function discardRound(ctx, n, wt, base) {
  const { git, branchOf } = ctx;
  await git(wt, "reset", "--hard");
  await git(wt, "clean", "-fd");
  await git(wt, "switch", "--detach", base);
  const auditB = branchOf(n, "audit");
  const fixB = branchOf(n, "fix");
  const have = lines(await git(wt, "for-each-ref", "--format=%(refname:short)", `refs/heads/${auditB}`, `refs/heads/${fixB}`));
  if (have.includes(fixB)) await git(wt, "branch", "-D", fixB);
  if (!have.includes(auditB)) return null;
  const files = paths(await git(wt, "diff", "--name-only", "-z", base, auditB, "--", "audits/")).map((f) => f.replace(/^audits\//, ""));
  const run = files.find((f) => parseReportName(f)?.ext === "json") ?? null;
  if (!run) await git(wt, "branch", "-D", auditB);
  return run;
}

/**
 * Opens the branch's PR; with `lookup`, first picks up the one a killed driver opened but did not record. A failed create is looked up as well before it is
 * repeated: GitHub may have opened the PR although the answer was lost. `gh pr list --head` matches the branch name alone, so it also lists PRs from forks,
 * which anyone can open under that name: only a PR from this repo into the default branch is the driver's own.
 */
export async function openPr(ctx, wt, n, branch, text, lookup, footer = `_/improve loop \`${ctx.loop.loopId}\`, round ${n}._`) {
  const { gh, call, parseJson } = ctx;
  let found = null;
  const find = async () => {
    const fields = "number,url,isCrossRepository,baseRefName";
    const listed = parseJson(await gh(wt, "pr", "list", "--head", branch, "--state", "all", "--json", fields), "gh pr list");
    const own = listed.find((p) => p.isCrossRepository === false && p.baseRefName === ctx.def);
    if (own) found = { number: own.number, url: own.url };
    return found !== null;
  };
  if (lookup && (await find())) return found;
  const body = `${text.body.trimEnd()}\n\n${footer}\n`;
  const made = await call("gh", ["pr", "create", "--base", ctx.def, "--head", branch, "--title", text.title, "--body", body], { cwd: wt }, find);
  if (!made) return found;
  const url = lastLine(made.stdout);
  const number = Number(/\/pull\/(\d+)/.exec(url)?.[1]);
  if (!number) fail(`${ctx.where}: gh pr create printed no PR URL`);
  return { number, url };
}

export async function viewPr(ctx, wt, number) {
  const { gh, parseJson } = ctx;
  const fields = "state,mergeStateStatus,statusCheckRollup,headRefOid,isCrossRepository";
  return parseJson(await gh(wt, "pr", "view", String(number), "--json", fields), `gh pr view ${number}`);
}

/** Files that conflict when origin/<default> is merged into the worktree's branch; the merge is always aborted. */
export async function trialMerge(ctx, wt) {
  const { git, probe, unmerged } = ctx;
  await git(wt, "fetch", "origin");
  const m = await probe(wt, "merge", "--no-commit", "--no-ff", `origin/${ctx.def}`);
  const conflicts = m.status !== 0 ? await unmerged(wt) : [];
  await probe(wt, "merge", "--abort");
  return conflicts;
}

/**
 * A behind PR, updated locally (spec §5): fetch, merge origin/<default> into the branch, push. A conflict ends the loop with the PR left open, except on
 * a fix PR that has not had its resolve session (`resolve` "open"): then the merge is left in progress and the conflicted files are returned, for
 * `runResolve`. A second conflict on a fix PR (`resolve` "spent") ends the loop with the §4.6 string.
 */
export async function updateBranch(ctx, wt, branch, kind, resolve) {
  const { git, probe, unmerged } = ctx;
  await git(wt, "fetch", "origin");
  const m = await probe(wt, "merge", "--no-edit", `origin/${ctx.def}`);
  if (m.status !== 0) {
    const conflicts = await unmerged(wt);
    if (resolve === "open" && conflicts.length) return conflicts;
    await probe(wt, "merge", "--abort");
    const named = conflicts.length ? ` (${conflicts.join(", ")})` : `: ${lastLine(m.stderr || m.stdout)}`;
    if (resolve === "spent" && conflicts.length) fail(`${ctx.where}: still conflicted after the resolve session${named}; PR left open`, { conflicts });
    fail(`${ctx.where}: merging origin/${ctx.def} into ${branch} conflicts${named}; PR left open`, { conflicts });
  }
  // Three-dot, so the audits PR files the default branch brought in with this merge are not the fix branch's own.
  const touched = kind === "fix" ? paths(await git(wt, "diff", "--name-only", "-z", `origin/${ctx.def}...${branch}`, "--", "audits/")) : [];
  if (touched.length) fail(`${ctx.where}: the fix commits change ${touched.join(", ")}; only /audit writes there; nothing pushed, PR left open`);
  await git(wt, "push", "origin", branch);
  return null;
}

/** Fails unless the audits branch's own changes (three-dot against the default branch, so merged-in default files do not count) are all under audits/. */
export async function auditsOnly(ctx, wt, branch) {
  const { git } = ctx;
  const outside = paths(await git(wt, "diff", "--name-only", "-z", `origin/${ctx.def}...${branch}`)).filter((f) => !f.startsWith("audits/"));
  if (outside.length) fail(`${ctx.where}: the audits branch changes files outside audits/ (${outside.join(", ")}); nothing pushed, PR left open`);
}

/**
 * Whether the default branch has commits the audits branch lacks: `origin/<default>` (fetched by the caller) is not an ancestor of the branch. Chosen over
 * comparing merge-bases with a fetched tip because one exit code answers it, and GitHub's own state (green, behind) never has to be trusted for it.
 */
export async function baseMoved(ctx, wt, branch) {
  const { probe } = ctx;
  return (await probe(wt, "merge-base", "--is-ancestor", `origin/${ctx.def}`, branch)).status !== 0;
}

/** The one `audits/*.json` report a branch adds over the default branch (a Measure whose measure.json names no run); null for none or several. */
export async function addedRecord(ctx, wt, branch) {
  const { git } = ctx;
  const added = paths(await git(wt, "diff", "--name-only", "-z", "--diff-filter=A", `origin/${ctx.def}...${branch}`, "--", "audits/"));
  const names = added.map((f) => path.posix.basename(f)).filter((f) => f !== "coverage.json" && parseReportName(f)?.ext === "json");
  return names.length === 1 ? names[0] : null;
}

/**
 * One reconcile pass on an audits PR (spec 4.2): merge origin/<default> into the branch (a clean merge too, reconcile replaces the ledger), let
 * reconcile-land rebuild the record, state and ledger, commit, check the branch is audits-only, push. A conflict outside audits/ or a refusal ends
 * the loop with the PR left open. Returns the pushed head. `name` is the landing record's current file name.
 */
export async function reconcileAudits(ctx, wt, branch, step, name) {
  const { git, probe, save, guard, runner, unmerged } = ctx;
  if ((step.reconciles ?? 0) >= MAX_RECONCILES) fail(`${ctx.where}: the default branch keeps moving (${MAX_RECONCILES} reconcile passes); PR left open`);
  step.reconciles = (step.reconciles ?? 0) + 1;
  save();
  await git(wt, "fetch", "origin");
  const landing = (await git(wt, "rev-parse", branch)).trim();
  // --no-commit --no-ff: even a clean merge stays in progress (MERGE_HEAD set) until the reconcile commit concludes it, so a driver killed between
  // the two resumes with the merge aborted (land's guard) instead of pushing a textual merge that reconcile-land never saw.
  const m = await probe(wt, "merge", "--no-commit", "--no-ff", `origin/${ctx.def}`);
  if (m.status !== 0) {
    const conflicts = await unmerged(wt);
    const outside = conflicts.filter((f) => !f.startsWith("audits/"));
    if (outside.length || !conflicts.length) {
      await probe(wt, "merge", "--abort");
      const named = outside.length ? ` outside audits/ (${outside.join(", ")})` : `: ${lastLine(m.stderr || m.stdout)}`;
      fail(`${ctx.where}: merging origin/${ctx.def} into ${branch} conflicts${named}; PR left open`, { conflicts });
    }
  }
  {
    const args = [RECONCILE, "--repo", wt, "--record", `audits/${name}`, "--default", `origin/${ctx.def}`, "--landing", landing];
    const r = await runner("node", args);
    guard();
    if (r.status !== 0) {
      await probe(wt, "merge", "--abort");
      const why = lastLine(r.stderr || r.stdout);
      fail(r.status === 1 ? `${ctx.where}: reconcile refused: ${why}; PR left open` : `${ctx.where}: reconcile failed (exit ${r.status}): ${why}; PR left open`);
    }
    const moved = /^record audits\/([^/\s]+)$/m.exec(r.stdout ?? "")?.[1];
    if (moved) {
      step.run = moved;
      save();
    }
  }
  // This commit concludes the merge (stopped on conflicts or held open by --no-commit) with what reconcile staged.
  const c = await probe(wt, "commit", "-m", `chore(audit): reconcile with ${ctx.def}`);
  if (c.status !== 0 && (await probe(wt, "status", "--porcelain", "--untracked-files=no")).stdout.trim()) {
    fail(`${ctx.where}: git commit failed: ${lastLine(c.stderr || c.stdout)}; PR left open`);
  }
  await auditsOnly(ctx, wt, branch);
  await git(wt, "push", "origin", branch);
  return (await git(wt, "rev-parse", branch)).trim();
}

/** The GitHub Actions run a failing check belongs to, from its link; undefined for any other check. */
const runIdOf = (check) => /\/actions\/runs\/(\d+)/.exec(check.link ?? "")?.[1];

/** Polls one GitHub Actions run until it has completed; past `deadline` (in `ctx.awake()` terms) the loop fails. Returns whether it had to wait. */
async function waitForRun(ctx, wt, id, deadline) {
  const { gh, parseJson, awake, sleep, t } = ctx;
  for (let waited = false; ; waited = true) {
    const { status } = parseJson(await gh(wt, "run", "view", id, "--json", "status"), `gh run view ${id}`);
    if (status === "completed") return waited;
    if (awake() >= deadline) fail(`${ctx.where}: run ${id} still going after ${minutes(t.checkMs)} min; PR left open`);
    await sleep(t.pollMs);
  }
}

/**
 * The PR's failing checks once every GitHub Actions run among them has completed. A check is red as soon as its own job fails, but gh gives no log of any job
 * until the whole run has finished, and the PR's checks cannot tell when that is: a job that waits on another has no check yet. After a wait the PR is read
 * again, so a job that failed meanwhile counts too, unless its head moved or nothing on it is red any more: then the checks first seen red stand.
 */
async function finishedFailures(ctx, wt, pr, view) {
  const deadline = ctx.awake() + ctx.t.checkMs;
  const finished = new Set();
  let checks = failingChecks(view);
  for (;;) {
    let waited = false;
    for (const id of new Set(checks.map(runIdOf).filter((id) => id && !finished.has(id)))) {
      if (await waitForRun(ctx, wt, id, deadline)) waited = true;
      finished.add(id);
    }
    if (!waited) return checks;
    const again = await viewPr(ctx, wt, pr.number);
    checks = failingChecks(again);
    if (again.headRefOid !== view.headRefOid || !checks.length) return failingChecks(view);
  }
}

/** The failing checks' logs into `file`: `gh run view <id> --log-failed` per GitHub Actions run, once it has finished, a pointer for any other check. */
export async function writeCiLog(ctx, wt, pr, view, file) {
  const { gh } = ctx;
  const parts = [];
  const seen = new Set();
  for (const c of await finishedFailures(ctx, wt, pr, view)) {
    const id = runIdOf(c);
    if (!id) parts.push(`=== ${c.name}: not a GitHub Actions run, no log here; see ${c.link ?? "(no link)"}`);
    else if (!seen.has(id)) {
      seen.add(id);
      parts.push(`=== ${c.name} (run ${id})\n${await gh(wt, "run", "view", id, "--log-failed")}`);
    }
  }
  fs.writeFileSync(file, `${parts.join("\n\n")}\n`);
}

/** The one CI-fix session of a red fix PR. Pushes its commit only when ci-fix-r<n>.json is valid, `pass`, and the branch moved. */
export async function runCiFix(ctx, n, wt, step, branch, pr, view) {
  const { git, save, loop, dir, dim, logs, auditsTouched, session, noReport } = ctx;
  step.at = "ci-fix";
  step.ciFix = true;
  ctx.where = `round ${n} ci-fix (PR #${pr.number})`;
  save();
  const logFile = path.join(logs, `r${n}-ci.log`);
  await writeCiLog(ctx, wt, pr, view, logFile);
  await git(wt, "reset", "--hard");
  await git(wt, "clean", "-fd");
  // Recorded once, before the session can commit: a resume after a killed CI-fix session then measures from where the fix began, so a commit the
  // killed session already made is judged (audits/ guard, "made no commit") together with the respawned session's.
  if (typeof step.ciBase !== "string") {
    step.ciBase = (await git(wt, "rev-parse", branch)).trim();
    save();
  }
  const before = step.ciBase;
  const file = path.join(dir, `ci-fix-r${n}.json`);
  fs.rmSync(file, { force: true });
  const prompt = `/improve-round ${dim} ci-fix round ${n} loop ${dir} log ${logFile}`;
  const ran = await session({ prompt, cwd: wt, name: `improve ${loop.loopId} r${n} ci-fix`, log: `r${n}-ci` });
  const r = readCiFix(file);
  if (r.error) noReport(ran, `no valid ci-fix-r${n}.json (${r.error}); nothing pushed, PR left open`);
  if (r.ciFix.round !== n) fail(`${ctx.where}: ci-fix-r${n}.json names round ${r.ciFix.round}; nothing pushed, PR left open`);
  if (r.ciFix.checks.result !== "pass") {
    const { command, tail } = r.ciFix.checks;
    fail(`${ctx.where}: the repo's checks still fail after the CI fix (${command}): ${lastLine(tail)}; nothing pushed, PR left open`);
  }
  const after = (await git(wt, "rev-parse", branch)).trim();
  if (after === before) fail(`${ctx.where}: the CI-fix session made no commit (${r.ciFix.note}); nothing pushed, PR left open`);
  const touched = await auditsTouched(wt, before, after);
  if (touched.length) fail(`${ctx.where}: the CI-fix commit changes ${touched.join(", ")}; nothing pushed, PR left open`);
  await git(wt, "push", "origin", branch);
  step.at = "pr-fix";
  delete step.ciBase;
  ctx.where = `round ${n} pr-fix (PR #${pr.number})`;
  save();
  return after;
}

/**
 * The one resolve session of a conflicted fix PR (spec §4.4). `started` says the default branch's merge is already in progress in the worktree (the
 * behind path left it so); otherwise the worktree is made clean and the merge begun here, which may also come out clean. Pushes only a valid `pass`
 * report whose merge is complete and whose branch changes nothing under audits/ (three-dot against the default branch, as the behind path's check).
 */
export async function runResolve(ctx, n, wt, step, branch, pr, started) {
  const { git, probe, save, loop, dir, dim, session, noReport } = ctx;
  step.at = "resolve";
  step.resolved = true;
  ctx.where = `round ${n} resolve (PR #${pr.number})`;
  save();
  if (!started) {
    await probe(wt, "merge", "--abort");
    await git(wt, "reset", "--hard");
    await git(wt, "clean", "-fd");
    await git(wt, "fetch", "origin");
    await probe(wt, "merge", "--no-edit", `origin/${ctx.def}`);
  }
  const file = path.join(dir, `resolve-r${n}.json`);
  fs.rmSync(file, { force: true });
  const prompt = `/improve-round ${dim} resolve round ${n} loop ${dir}`;
  const ran = await session({ prompt, cwd: wt, name: `improve ${loop.loopId} r${n} resolve`, log: `r${n}-resolve` });
  const r = readResolve(file);
  if (r.error) noReport(ran, `no valid resolve-r${n}.json (${r.error}); nothing pushed, PR left open`);
  if (r.resolve.round !== n) fail(`${ctx.where}: resolve-r${n}.json names round ${r.resolve.round}; nothing pushed, PR left open`);
  if (r.resolve.checks.result !== "pass") {
    const { command, tail } = r.resolve.checks;
    fail(`${ctx.where}: the resolve session reports fail (${command}): ${lastLine(tail)}; nothing pushed, PR left open`);
  }
  // Unfinished: the merge still stopped, or the session aborted it and the default branch is not in the branch.
  if ((await probe(wt, "rev-parse", "-q", "--verify", "MERGE_HEAD")).status === 0 || (await baseMoved(ctx, wt, branch))) {
    fail(`${ctx.where}: the resolve session left the merge unfinished; nothing pushed, PR left open`);
  }
  const touched = paths(await git(wt, "diff", "--name-only", "-z", `origin/${ctx.def}...${branch}`, "--", "audits/"));
  if (touched.length) fail(`${ctx.where}: the resolve session changed audits/ (${touched.join(", ")}); nothing pushed, PR left open`);
  await git(wt, "push", "origin", branch);
  step.at = "pr-fix";
  ctx.where = `round ${n} pr-fix (PR #${pr.number})`;
  save();
  return (await git(wt, "rev-parse", branch)).trim();
}

/**
 * Fast-forwards the registered checkout's default branch after a merge (spec §7.4), only when that checkout has it checked out with no change to a
 * tracked file (untracked files cannot be overwritten by a fast-forward, which refuses then) and `git merge --ff-only origin/<default>` succeeds
 * after a fetch. Otherwise the checkout is left alone. Returns whether it moved to origin/<default>; never fails the loop.
 */
export async function pullDefault(ctx) {
  const { probe, loop } = ctx;
  const repo = loop.repo;
  if (lastLine((await probe(repo, "symbolic-ref", "--short", "-q", "HEAD")).stdout) !== ctx.def) return false;
  const status = await probe(repo, "status", "--porcelain", "--untracked-files=no");
  if (status.status !== 0 || status.stdout.trim()) return false;
  if ((await probe(repo, "fetch", "origin")).status !== 0) return false;
  return (await probe(repo, "merge", "--ff-only", `origin/${ctx.def}`)).status === 0;
}

/**
 * Deletes local `branch` when its commit is `sha`: the one that was merged, or the one it was made at. `-D`, because git does not see a squash-merged branch
 * as merged; the comparison is what makes that safe. A branch at any other commit, or one git will not delete, stays with a warning. Never fails the loop.
 */
export async function dropBranch(ctx, branch, sha) {
  const { probe, warn, loop } = ctx;
  const at = await probe(loop.repo, "for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`);
  const commit = at.stdout.trim();
  if (at.status === 0 && !commit) return;
  let why = `git for-each-ref failed: ${lastLine(at.stderr)}`;
  if (at.status === 0) {
    why = `it is at ${commit}, which was not merged (the merged commit is ${sha ?? "unknown"})`;
    if (commit === sha) {
      const deleted = await probe(loop.repo, "branch", "-D", branch);
      if (deleted.status === 0) return;
      why = lastLine(deleted.stderr);
    }
  }
  warn(`${ctx.where}: local branch ${branch} stays: ${why}`);
}

/**
 * The last window (spec 4.2): after an audits PR is squash-merged, the default branch may have moved again before GitHub merged it, leaving a stale
 * `state` block or a ledger missing entries. Checked at the fetched tip (not the squash commit: another run may have landed since, and its entries must
 * survive) on a worktree made from that tip, so `mergeSides` hashes the tip's files: the stored-block test (`storedState`) over every report there, and
 * `mergeSides(tip ledger, PR-head ledger)` equal to the tip's ledger. Either off: reconcile on a fresh branch from the tip, landing record `name`, the PR
 * head the driver pushed as the landing side; commit only what it staged; ship it through `land` (which does not check its own merge, so the repair is
 * one level deep). Records `step.checked` only after all of it ran; a driver killed before that runs it again on resume. The repair's local branch is then
 * deleted; one that did not land is kept, because it holds the unmerged repair.
 */
export async function repairLastWindow(ctx, { n, wt, step, branch, name: given, repairBranch }) {
  const { git, probe, save, guard, runner, loop, dir } = ctx;
  // A Measure with no run, resumed after its merge, names its record from the branch (three-dot, which the squash merge does not change).
  const name = given ?? (await addedRecord(ctx, wt, branch));
  if (!name) {
    // Nothing names the landing record (none or several reports added), so there is nothing to reconcile from.
    step.checked = true;
    save();
    return;
  }
  const rwt = path.join(dir, `wt-r${n}-reconcile`);
  await git(wt, "fetch", "origin");
  const tip = (await git(wt, "rev-parse", `origin/${ctx.def}`)).trim();
  const head = (await git(wt, "rev-parse", branch)).trim();
  if (fs.existsSync(rwt)) await git(loop.repo, "worktree", "remove", "--force", rwt);
  await git(loop.repo, "worktree", "prune");
  await git(loop.repo, "worktree", "add", "--detach", rwt, tip);
  // Once the repair commit exists (step.repair), a resume ships that branch: it may already be pushed, with its PR open but not yet recorded.
  const resumed = Boolean(step.repair);
  // The branch goes last: a driver killed before `checked` is saved comes back here, and a resume that ships `step.repair` needs the branch.
  const repaired = async (sha) => {
    await git(loop.repo, "worktree", "remove", "--force", rwt);
    step.checked = true;
    save();
    await dropBranch(ctx, repairBranch, sha);
  };
  if (!resumed) {
    const showAt = async (ref, file) => {
      const r = await probe(rwt, "show", `${ref}:audits/${file}`);
      return r.status === 0 ? r.stdout : null;
    };
    const records = [];
    for (const f of paths(await git(rwt, "ls-tree", "--name-only", "-z", tip, "audits/")).map((x) => path.posix.basename(x))) {
      if (f === "coverage.json" || parseReportName(f)?.ext !== "json") continue;
      try {
        records.push({ file: f, run: JSON.parse(await showAt(tip, f)) });
      } catch {
        // a record that is not JSON cannot hold a stored block; reconcile decides what to do with it
      }
    }
    const ledgerAt = async (ref) => {
      const text = await showAt(ref, "coverage.json");
      if (text === null) return null;
      try {
        return JSON.parse(text);
      } catch {
        return fail(`${ctx.where}: audits/coverage.json at ${ref} is not JSON; the PR is already merged, nothing repaired`);
      }
    };
    const tipLedger = await ledgerAt(tip);
    let merged;
    try {
      merged = mergeSides(rwt, tipLedger, await ledgerAt(head));
    } catch (err) {
      if (!(err instanceof Refusal)) throw err;
      fail(`${ctx.where}: reconcile refused: ${err.message}; the PR is already merged, nothing repaired`);
    }
    if (storedState(records) && isDeepStrictEqual(merged, tipLedger)) {
      await git(loop.repo, "worktree", "remove", "--force", rwt);
      step.checked = true;
      save();
      return;
    }
    await git(rwt, "switch", "-C", repairBranch);
    const args = [RECONCILE, "--repo", rwt, "--record", `audits/${name}`, "--default", tip, "--landing", head];
    const r = await runner("node", args);
    guard();
    if (r.status !== 0) {
      const why = lastLine(r.stderr || r.stdout);
      const what = r.status === 1 ? "reconcile refused" : `reconcile failed (exit ${r.status})`;
      fail(`${ctx.where}: ${what}: ${why}; the PR is already merged, nothing repaired`);
    }
    if (!paths(await git(rwt, "diff", "--cached", "--name-only", "-z")).length) {
      await repaired(tip);
      return;
    }
    await git(rwt, "commit", "-m", `chore(audit): reconcile ${name} onto ${ctx.def}`);
    step.repair = { prs: { audit: null, fix: null } };
    save();
  }
  let mergedHead;
  await land(ctx, {
    n,
    wt: rwt,
    step: step.repair,
    kind: "audit",
    branch: repairBranch,
    text: {
      title: "chore(audit): reconcile the audits state after the last merge",
      body: "## What's new\n\nNone\n\n## Verification\n\nreconcile-land.mjs rebuilt the state block and the ledger from the default branch's tip.",
    },
    footer: `_/improve loop \`${loop.loopId}\`, reconcile after the last window._`,
    lookup: resumed,
    label: `${repairBranch} pr-audit`,
    record: name,
    checkWindow: false,
    onMerged: (merged) => (mergedHead = merged),
  });
  await repaired(mergedHead);
}

/**
 * Pushes `branch`, opens its PR (or picks up the recorded one), waits for every check and squash-merges it; deletes the remote branch when GitHub
 * kept it. `resumedAt` is the step the loop was resumed at, when this PR's phase is where it was killed. `onMerged(head)` is told the head GitHub merged.
 */
export async function land(ctx, {
  n, wt, step, kind, text, resumedAt, branch = ctx.branchOf(n, kind), footer, lookup = resumedAt === `pr-${kind}`,
  label = `round ${n} pr-${kind}`, onGreen, onMerged, record, repairBranch = ctx.branchOf(n, "reconcile"), checkWindow = true,
}) {
  const { git, probe, save, sleep, awake, t, deleteRemote } = ctx;
  // A killed resolve session or reconcile pass (between its merge and its commit) leaves a merge in progress, which `switch` refuses even onto the
  // current branch; abort it so the resolve step or the reconcile starts the merge afresh.
  if (resumedAt === "resolve" || (await probe(wt, "rev-parse", "-q", "--verify", "MERGE_HEAD")).status === 0) {
    await probe(wt, "merge", "--abort");
    await git(wt, "reset", "--hard");
  }
  await git(wt, "switch", branch);
  let pr = step.prs[kind];
  let expectHead = null;
  if (!pr) {
    if (kind === "audit") await auditsOnly(ctx, wt, branch);
    await git(wt, "push", "origin", branch);
    expectHead = (await git(wt, "rev-parse", branch)).trim();
    // Saved before the create and dropped in the write that saves the PR: a loop that ends in between knows no number, only that GitHub may have a PR.
    step.opening = branch;
    save();
    pr = await openPr(ctx, wt, n, branch, text, lookup, footer);
    step.prs[kind] = pr;
    delete step.opening;
    save();
    await sleep(t.pollMs);
  }
  ctx.where = `${label} (PR #${pr.number})`;
  let ciUsed = step.ciFix === true;
  let resumeCiFix = kind === "fix" && resumedAt === "ci-fix";
  let resumeResolve = kind === "fix" && resumedAt === "resolve";
  // Both limits below count the time the driver was awake: a suspended machine must not end the loop for checks that had no time to run.
  let deadline = awake() + t.checkMs;
  // When the PR's rollup first read empty (`none`) in the current unbroken run of empty reads; any other state, a stale head or a push resets it.
  let noneSince = null;
  // The landing record's name as the last pre-merge look found it (a Measure with no run names it only there).
  let named = record ?? null;
  const pushed = async (head) => {
    expectHead = head;
    deadline = awake() + t.checkMs;
    noneSince = null;
    await sleep(t.pollMs);
  };
  const mergeArgs = ["pr", "merge", String(pr.number), "--squash", "--match-head-commit"];
  const mergeFailed = ctx.pacer("gh", mergeArgs);
  let mergedHead;
  for (;;) {
    const view = await viewPr(ctx, wt, pr.number);
    // A loop.json written before openPr checked this may have recorded a fork's PR.
    if (view?.isCrossRepository !== false) fail(`${ctx.where}: the PR comes from another repository; not merged`);
    let state = classifyPr(view);
    // Right after a push GitHub may still report the old head's checks: until the PR's head is the pushed commit, it is pending.
    const stale = expectHead && typeof view?.headRefOid === "string" && view.headRefOid !== expectHead;
    if (stale && state !== "merged" && state !== "closed") state = "pending";
    if (state === "none") {
      noneSince ??= awake();
      if (awake() - noneSince >= t.noChecksMs) {
        fail(`${ctx.where}: no checks reported after ${minutes(t.noChecksMs)} min; the repo runs no CI on this PR, so it cannot go green; PR left open`);
      }
    } else noneSince = null;
    if (state === "merged") {
      mergedHead = view.headRefOid;
      break;
    }
    if (state === "closed") throw new Halt("stopped", `${ctx.where}: closed by someone else, not merged`);
    // An audits PR is reconciled onto a moved default branch whatever GitHub says (even green: two loops' ledgers merge clean and still clobber).
    if (kind === "audit" && ["green", "behind", "conflicted"].includes(state)) {
      // A Measure whose measure.json names no run reconciles the one report its branch adds; with none or several it merges as it always did.
      await git(wt, "fetch", "origin");
      // A driver killed after a reconcile commit but before its push leaves the branch ahead of the remote, where origin/<default> is already an
      // ancestor, so "moved" reads false: push what is local first (audits-only checked), and the checks then run on the pushed head.
      const ahead = await probe(wt, "rev-list", "--count", `origin/${branch}..${branch}`);
      if (ahead.status === 0 && Number(ahead.stdout.trim()) > 0) {
        await auditsOnly(ctx, wt, branch);
        await git(wt, "push", "origin", branch);
        await pushed((await git(wt, "rev-parse", branch)).trim());
        continue;
      }
      const name = recordName(step, record ?? (await addedRecord(ctx, wt, branch)));
      named = name ?? named;
      if (name && (await baseMoved(ctx, wt, branch))) {
        await pushed(await reconcileAudits(ctx, wt, branch, step, name));
        continue;
      }
    }
    const resolve = kind !== "fix" ? undefined : !step.resolved || resumeResolve ? "open" : "spent";
    // A CI fix the killed driver left unfinished is replayed before the default branch comes in: its commits are judged from `step.ciBase`, and after a merge
    // that range would also hold the default branch's own audits/ files.
    if (resumeCiFix && ["behind", "conflicted", "red"].includes(state)) {
      ciUsed = true;
      resumeCiFix = false;
      await pushed(await runCiFix(ctx, n, wt, step, branch, pr, view));
      continue;
    }
    if (state === "conflicted") {
      if (resolve === "open") {
        resumeResolve = false;
        await pushed(await runResolve(ctx, n, wt, step, branch, pr, false));
        continue;
      }
      const conflicts = await trialMerge(ctx, wt);
      const named = conflicts.length ? ` (${conflicts.join(", ")})` : "";
      const what = resolve === "spent" ? "still conflicted after the resolve session" : "GitHub reports conflicts";
      fail(`${ctx.where}: ${what}${named}; PR left open`, { conflicts });
    }
    if (state === "behind") {
      // Each update restarts the check deadline, so without a cap a busy default branch keeps the loop here for good. Counted before it runs, so a killed one
      // counts too.
      if ((step.updates ?? 0) >= MAX_UPDATES) fail(`${ctx.where}: the default branch keeps moving (${MAX_UPDATES} branch updates); PR left open`);
      step.updates = (step.updates ?? 0) + 1;
      save();
      if (await updateBranch(ctx, wt, branch, kind, resolve)) {
        resumeResolve = false;
        await pushed(await runResolve(ctx, n, wt, step, branch, pr, true));
        continue;
      }
      // A clean update: the conflict the killed resolve session was resuming is gone, so a later one is a new conflict after the resolve step.
      resumeResolve = false;
      await pushed((await git(wt, "rev-parse", branch)).trim());
      continue;
    }
    if (state === "red") {
      const names = failingChecks(view).map((c) => c.name).join(", ");
      if (kind === "audit") fail(`${ctx.where}: check red on the audits PR (${names}); its files are never edited, so nothing to fix; PR left open`);
      if (ciUsed) fail(`${ctx.where}: still red after one CI fix (${names}); PR left open`);
      ciUsed = true;
      await pushed(await runCiFix(ctx, n, wt, step, branch, pr, view));
      continue;
    }
    if (state === "green") {
      // `onGreen` may keep the PR open (the Measure form with auto-merge off) or mark the merge step before it happens.
      if ((await onGreen?.(pr)) === "opened") return "opened";
      // Never --auto: GitHub auto-merge would merge past a red non-required check; the driver merges only after it saw every check green.
      // The commit is named so a push between that look and the merge is refused, not merged unseen.
      if (!view.headRefOid) fail(`${ctx.where}: gh pr view named no head commit; PR left open`);
      const merge = await ctx.attempt("gh", [...mergeArgs, view.headRefOid], { cwd: wt });
      if (merge.status === 0) {
        mergedHead = view.headRefOid;
        break;
      }
      // Not repeated in place: GitHub may have merged although the answer was lost, or the default branch moved. The next look at the PR tells.
      await mergeFailed(merge);
      continue;
    }
    if (awake() >= deadline) fail(`${ctx.where}: checks timed out after ${minutes(t.checkMs)} min; PR left open`);
    await sleep(t.pollMs);
  }
  onMerged?.(mergedHead);
  await deleteRemote(wt, branch);
  pr.pulled = await pullDefault(ctx);
  delete step.updates; // counted per PR
  save();
  if (kind === "audit" && checkWindow && step.checked !== true) {
    await repairLastWindow(ctx, { n, wt, step, branch, name: recordName(step, named), repairBranch });
  }
  return "merged";
}
