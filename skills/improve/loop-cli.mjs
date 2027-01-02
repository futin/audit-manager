// loop-cli.mjs — the /improve driver's command line: `start`, `run`, `status`, `resume`, `abandon`, the Measure form's `measure-preflight`, `measure-id`
// and `measure`, and `prune`, with the launch-record gate and the automatic prune they share. loop.mjs stays the entry point every caller names
// (SKILL.md, the detached driver, every stored `stopCommand`): its `cliMain` calls this one with `runLoop`, `spawnDriver` and its own path injected.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseCli } from "../audit/cli.mjs";
import { identityOf } from "../audit/identity.mjs";
import { LAUNCH_SCHEMA, launchFile, newLaunchId, readLaunch, updateLaunch, writeLaunch } from "../audit/launch-record.mjs";
import { readProcess } from "../audit/process-identity.mjs";
import { shellWord } from "../audit/shell-quote.mjs";
import { RETENTION_DAYS, trySweep } from "../audit/sweep.mjs";
import { lastLine } from "./loop-errors.mjs";
import { SCHEMA, amHome, closeStep, createLoop, findLoops, isRunning, loopDir, newLoopId, readLoop, setDriver, writeLoop } from "./loop-state.mjs";
import { preflight, preflightMeasure } from "./preflight.mjs";
import { asyncRunner, realInstall, realRunner, realSpawnSession, reapSession, unreapedLine } from "./process.mjs";
import { RUN_LEFT, STRAY_LEFT, applyPrune, planPrune, strayCommand } from "./prune.mjs";
import { parseRequest } from "./request.mjs";
import { readMeasure } from "./round.mjs";

const USAGE =
  "usage: loop.mjs start --repo <dir> <dimension> [to <target>] [max <N>] [read <pct>] | run --loop <dir> | status --repo <dir> | resume --loop <dir> |" +
  " abandon --loop <dir> (start also takes --launch <id>) | measure-preflight --repo <dir> [--launch <id>] [deep] [serial] [full] [<dims>] |" +
  " measure-id --repo <dir> | measure --repo <dir> --loop-id <id> --launch <id> [<dims>] |" +
  " prune [--days <N>] [--dry-run]";

/** The longest `--days`. The default, RETENTION_DAYS, counts from a run's last activity (docs/subsystems/improve-json.md, "Retention"). */
const PRUNE_DAYS_MAX = 3650;
// How many ids `start` tries in one second: the plain one, then `-2` … `-9`.
const MAX_LOOP_ID_N = 9;

const roundOf = (loop) => loop.step?.round ?? loop.rounds.at(-1)?.n ?? 0;
const unfinishedLine = ({ dir, loop }) =>
  `unfinished loop ${loop.loopId} (round ${loop.step?.round ?? loop.rounds.length + 1}, ${loop.step?.at ?? loop.status}): ` +
  `run "loop.mjs resume --loop ${shellWord(dir)}" or "loop.mjs abandon --loop ${shellWord(dir)}"`;

/**
 * The launch record a `--launch <id>` names (spec §7.5): `{ file }` to write back into, `{ stop }` (the line to print) when the board marked the launch failed
 * or dismissed it, `{}` for no id or an id that names no readable record (a typed command never fails on it).
 */
export function launchGate(home, launchId) {
  if (!launchId) return {};
  const file = launchFile(home, launchId);
  const read = readLaunch(file);
  if (read.error) return {};
  if (read.record.status === "failed") return { stop: "the board marked this launch failed" };
  if (read.record.dismissedAt) return { stop: "this launch was dismissed on the board" };
  return { file };
}

/**
 * The `prune` subcommand: worktrees go too, when git agrees they are clean or their repo no longer has them. Prints every removed run, and the kept ones a
 * person can do something about (a run that is only too recent, or newer than a kept one, is counted alone). A directory with a worktree and no readable
 * loop.json is no run: it gets a line of its own, a kept one with the command that removes it by hand, and is not counted.
 */
function pruneCli(v, { home, runner, now, log }) {
  const days = v.days === undefined ? RETENTION_DAYS : Number(v.days);
  const dry = v["dry-run"] === true;
  const plan = planPrune({ home, now: new Date(now()), days, withWorktrees: true });
  const planned = {
    removed: plan.remove,
    kept: plan.keep,
    strays: { removed: plan.strays.filter((s) => s.reason === null), kept: plan.strays.filter((s) => s.reason !== null) },
  };
  const { removed, kept, strays } = dry ? planned : applyPrune(plan, { runner });
  for (const u of removed) log(`${dry ? "would remove" : "removed"} ${u.id} (${u.repo})`);
  for (const k of kept) if (!/^(ended within|newer than) /.test(k.reason)) log(`kept ${k.id} (${k.repo}): ${k.reason}`);
  for (const s of strays.removed) log(`${dry ? "would remove" : "removed"} ${s.dir} (no loop.json)`);
  for (const s of strays.kept) log(`kept ${s.dir}: ${s.reason}; ${/^written within /.test(s.reason) ? "if not" : "to remove it"}: ${strayCommand(s, runner)}`);
  log(dry ? `would prune ${removed.length} runs, keep ${kept.length}` : `pruned ${removed.length} runs, kept ${kept.length}`);
  return 0;
}

/**
 * The automatic prune of `start` and `measure`: never touches a run or a directory that still has a worktree, and never costs the new loop more than three
 * stderr lines: a removal that failed, the old ended runs that still have a worktree, and the old directories that hold a worktree and no loop.json (a young
 * one may be a Measure in flight). What it removed goes unsaid. Called once the new loop.json is written, so the new run (and the launch record it names,
 * however old) is unfinished and stays. The sweep of what crashed audits left (audit/sweep.mjs) follows on the same terms, with one stderr line of its own.
 */
function autoPrune({ home, runner, now, error }) {
  try {
    const { kept, strays } = applyPrune(planPrune({ home, now: new Date(now()), days: RETENTION_DAYS, withWorktrees: false }), { runner });
    const failed = kept.find((k) => k.reason.startsWith("remove failed: "));
    if (failed) error(`prune: ${failed.id}: ${failed.reason}`);
    const [run, ...runs] = kept.filter((k) => k.reason === RUN_LEFT);
    if (run) error(`prune: ${run.id}${runs.length ? ` and ${runs.length} more old runs` : ""}: ${RUN_LEFT}`);
    const [first, ...more] = strays.kept.filter((s) => s.reason === STRAY_LEFT);
    if (first) error(`prune: ${first.dir}${more.length ? ` and ${more.length} more` : ""} ${more.length ? "hold" : "holds"} a worktree and ${STRAY_LEFT}`);
  } catch (e) {
    error(`prune: ${e?.message ?? e}`);
  }
  trySweep({ home, now: new Date(now()) }, error);
}

/** Records the spawned driver's pid and start time unless the driver already wrote loop.json itself. */
function recordPid(dir, pid, { readProc }) {
  const r = readLoop(dir);
  if (r.loop && !Number.isInteger(r.loop.pid)) writeLoop(dir, setDriver(r.loop, pid, readProc));
}

/** Why a loop dir already holds a loop: it is running, finished, dead (resume or abandon it), or its loop.json is unreadable. */
function existingLoopLine(dir, live) {
  const r = readLoop(dir);
  if (r.error) return r.error;
  if (r.loop.outcome) return `loop ${r.loop.loopId} is finished (${r.loop.outcome})`;
  if (isRunning(r.loop, live)) return `loop ${r.loop.loopId} is running (pid ${r.loop.pid})`;
  return unfinishedLine({ dir, loop: r.loop });
}

/** A loop dir's loop for resume/abandon: `{ loop }`, or `{ code }` after printing why it is refused. */
function dormant(dir, { live, error }) {
  const r = readLoop(dir);
  if (r.error) return error(r.error), { code: 1 };
  if (r.loop.outcome) return error(`loop ${r.loop.loopId} is finished (${r.loop.outcome})`), { code: 1 };
  if (isRunning(r.loop, live)) return error(`loop ${r.loop.loopId} is running (pid ${r.loop.pid})`), { code: 1 };
  return { loop: r.loop };
}

/**
 * The CLI; resolves the exit code. `deps` replaces the real side effects in tests. `runLoop`, `spawnDriver` and `self` (the absolute path of loop.mjs,
 * which `stopCommand` names) have no default here: loop.mjs's `cliMain` supplies them, so this module never imports loop.mjs.
 * @param {string[]} argv
 * @param {{ runLoop: Function, spawnDriver: Function, self: string, runner?: Function, env?: object, kill?: Function, readProc?: Function, log?: Function,
 *   error?: Function, now?: () => number, abandonWaitMs?: number, sleep?: (ms: number) => Promise<void> }} deps
 */
export async function cliMain(argv, deps) {
  const { runner = realRunner, env = process.env, kill = process.kill, readProc = readProcess, spawnDriver, runLoop, self, now = Date.now } = deps;
  /** What isRunning asks the machine. */
  const live = { kill, readProc, now };
  const { abandonWaitMs = 30_000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = deps;
  const { log = console.log, error = console.error } = deps;
  const [sub, ...rest] = argv;
  const parsed = parseCli(rest, {
    repo: { type: "string" }, loop: { type: "string" }, launch: { type: "string" }, "loop-id": { type: "string" },
    ...(sub === "prune" ? { days: { type: "string" }, "dry-run": { type: "boolean" } } : {}),
  });
  const v = parsed?.values ?? {};
  const pos = parsed?.positionals ?? [];
  if (sub === "prune" && parsed) {
    const foreign = ["repo", "loop", "launch", "loop-id"].some((k) => v[k] !== undefined);
    const badDays = v.days !== undefined && !(/^\d+$/.test(v.days) && Number(v.days) >= 1 && Number(v.days) <= PRUNE_DAYS_MAX);
    if (!foreign && !badDays && !pos.length) return pruneCli(v, { home: amHome(env), runner, now, log });
  }
  const wants = {
    start: "repo", status: "repo", run: "loop", resume: "loop", abandon: "loop", "measure-preflight": "repo", "measure-id": "repo", measure: "repo",
  }[sub];
  const other = wants === "repo" ? "loop" : "repo";
  const takesWords = sub === "start" || sub === "measure-preflight" || sub === "measure";
  const takesLaunch = sub === "start" || sub === "measure-preflight" || sub === "measure";
  if (
    !parsed || !wants || !v[wants] || v[other] !== undefined || (!takesWords && pos.length) || (!takesLaunch && v.launch !== undefined) ||
    (sub === "measure" ? !v.launch || !v["loop-id"] : v["loop-id"] !== undefined)
  ) {
    error(USAGE);
    return 2;
  }
  const home = amHome(env);

  if (sub === "measure-preflight" || sub === "measure-id" || sub === "measure") {
    return measureCli(sub, { v, pos, home, runner, live, spawnDriver, self, now, log, error });
  }

  if (sub === "start") {
    const repoDir = path.resolve(v.repo);
    const gate = launchGate(home, v.launch);
    if (gate.stop) return error(gate.stop), 1;
    // Under a launch the skill never asks: every refusal is written into the record as well as printed.
    const refuse = (line, allowAutoMerge, code) => {
      if (gate.file) updateLaunch(gate.file, "skill", { status: "refused", reason: line, ...(allowAutoMerge === undefined ? {} : { allowAutoMerge }) }, new Date(now()));
      return error(line), code;
    };
    const req = parseRequest(pos);
    if (req.error) return refuse(req.error, undefined, 1);
    const repo = identityOf(repoDir);
    const [newest] = findLoops(home, repo, req.dimension);
    if (newest && !newest.loop.outcome && !isRunning(newest.loop, live)) return refuse(unfinishedLine(newest), undefined, 3);
    const { refusal, allowAutoMerge } = preflight({ repoDir, dim: req.dimension, amHome: home, runner, launchId: v.launch, now: new Date(now()) });
    if (refusal) return refuse(refusal, allowAutoMerge, 1);
    const tip = defaultTip(repoDir, runner);
    if (tip.error) return refuse(tip.error, allowAutoMerge, 1);
    // The loop dir is reserved with createLoop, never overwritten: two clones of one repo pass every per-clone guard above independently, so a second
    // clone starting the same dimension in the same second takes the next free `-<n>` id, while the same clone there is a duplicate racing the first.
    let loopId;
    let dir;
    for (let n = 1; ; n++) {
      if (n > MAX_LOOP_ID_N) return refuse(`loop ids ${newLoopId(new Date(now()), req.dimension, tip.sha)}…-${MAX_LOOP_ID_N} are all taken: try again`, allowAutoMerge, 1);
      loopId = newLoopId(new Date(now()), req.dimension, tip.sha, n);
      dir = loopDir(home, loopId);
      const { created } = createLoop(dir, {
        schema: SCHEMA,
        loopId,
        repo,
        dimension: req.dimension,
        target: req.target,
        maxRounds: req.maxRounds,
        status: "round",
        rounds: [],
        stopCommand: `node ${shellWord(self)} abandon --loop ${shellWord(dir)}`,
        ...(gate.file ? { launch: v.launch } : {}),
        allowAutoMerge,
        startedAt: new Date(now()).toISOString(),
      });
      if (created) break;
      // An unreadable loop.json is not this clone's: it reads as another's, and the next id is tried.
      if (readLoop(dir).loop?.repo === repo) return refuse(existingLoopLine(dir, live), allowAutoMerge, 1);
    }
    autoPrune({ home, runner, now, error });
    const { pid, logFile } = spawnDriver(dir);
    recordPid(dir, pid, live);
    if (gate.file) updateLaunch(gate.file, "skill", { status: "started", loopId, allowAutoMerge }, new Date(now()));
    log(`loop ${dir}`);
    log(`log ${logFile}`);
    return 0;
  }

  if (sub === "status") {
    const loops = findLoops(home, identityOf(path.resolve(v.repo)));
    if (!loops.length) log("no loops");
    for (const { loop } of loops) {
      const state = loop.outcome ? loop.status : isRunning(loop, live) ? loop.status : `${loop.status} (dead)`;
      log(`${loop.loopId} ${loop.kind === "measure" ? "measure" : loop.dimension} status ${state} round ${roundOf(loop)} outcome ${loop.outcome ?? "-"}`);
    }
    return 0;
  }

  const dir = path.resolve(v.loop);

  if (sub === "run") {
    const r = readLoop(dir);
    if (r.error) return error(r.error), 1;
    if (!r.loop.outcome && r.loop.pid !== process.pid && isRunning(r.loop, live)) return error(`loop ${r.loop.loopId} is running (pid ${r.loop.pid})`), 1;
    const loop = await runLoop({ dir, runner: deps.runner ?? asyncRunner, spawnSession: realSpawnSession, install: realInstall });
    log(`${loop.loopId}: ${loop.outcome} — ${loop.reason}`);
    return 0;
  }

  if (sub === "abandon") {
    const r = readLoop(dir);
    if (!r.error && !r.loop.outcome && r.loop.pid !== process.pid && isRunning(r.loop, live)) {
      return stopRunning(dir, r.loop, { live, sleep, waitMs: abandonWaitMs, log, error, now });
    }
  }

  const d = dormant(dir, { live, error });
  if (d.code !== undefined) return d.code;

  if (sub === "resume") {
    const { pid, logFile } = spawnDriver(dir);
    writeLoop(dir, setDriver(readLoop(dir).loop, pid, readProc));
    log(`loop ${dir}`);
    log(`log ${logFile}`);
    return 0;
  }

  // abandon of a dead loop: the loop ends `stopped`; no branch, PR or worktree is touched.
  return writeStopped(dir, d.loop, "abandoned", { kill, log, error, now });
}

/** The default branch's name and `origin/<default>`'s commit, fetched first; `{ error }` (one line) when either is unknown. */
function defaultTip(repoDir, runner) {
  let def;
  try {
    def = JSON.parse(runner("gh", ["repo", "view", "--json", "defaultBranchRef"], { cwd: repoDir }).stdout).defaultBranchRef.name;
  } catch {
    return { error: "gh repo view named no default branch" };
  }
  runner("git", ["-C", repoDir, "fetch", "origin", def]);
  const sha = runner("git", ["-C", repoDir, "rev-parse", `origin/${def}`]);
  return sha.status === 0 ? { def, sha: sha.stdout.trim() } : { error: `no origin/${def} in ${repoDir}: ${lastLine(sha.stderr)}` };
}

/** `measure-preflight`, `measure-id` and `measure`: the Measure form's three steps (spec board-run §5.1, §7.1). Resolves the exit code. */
async function measureCli(sub, { v, pos, home, runner, live, spawnDriver, self, now, log, error }) {
  const repoDir = path.resolve(v.repo);

  if (sub === "measure-id") {
    const tip = defaultTip(repoDir, runner);
    if (tip.error) return error(tip.error), 1;
    const loopId = newLoopId(new Date(now()), "measure", tip.sha);
    log(`loopId ${loopId}`);
    log(`worktree ${path.join(loopDir(home, loopId), "wt-r1")}`);
    return 0;
  }

  const gate = launchGate(home, v.launch);
  if (gate.stop) return error(gate.stop), 1;
  // The words are the ones after `/improve measure`, but a session copying the typed command often passes `measure` along with them: that word is
  // never a dimension, so a leading one is dropped instead of refusing the whole run as `unknown dimension "measure"`.
  const words = pos[0] === "measure" ? pos.slice(1) : pos;
  const req = parseRequest(["measure", ...words]);

  if (sub === "measure") {
    const fail = (line) => (error(line), 1);
    if (req.error) return fail(req.error);
    if (!gate.file) return fail(`no launch record for ${v.launch}: run measure-preflight first and pass the id it printed`);
    if (!/^[A-Za-z0-9._-]+$/.test(v["loop-id"]) || v["loop-id"].startsWith(".")) return fail(`loop id "${v["loop-id"]}" is not one path segment`);
    const dir = loopDir(home, v["loop-id"]);
    const m = readMeasure(path.join(dir, "measure.json"));
    if (m.error) return fail(m.error);
    const dims = req.dims ?? m.measure.dims;
    if (!dims) return fail(`${path.join(dir, "measure.json")}: name the dimensions the record measured: dims`);
    const launch = readLaunch(gate.file).record;
    const loopId = v["loop-id"];
    // Created exactly once: a repeated `measure` for the same id (a retried session, a double click) would otherwise replace a loop already in flight and
    // spawn a second driver over it. It touches nothing and says what the loop it found is doing.
    const made = createLoop(dir, {
      schema: SCHEMA,
      loopId,
      kind: "measure",
      repo: identityOf(repoDir),
      dims,
      status: "merging",
      step: { at: "pr-audit", prs: {} },
      rounds: [],
      stopCommand: `node ${shellWord(self)} abandon --loop ${shellWord(dir)}`,
      launch: v.launch,
      allowAutoMerge: launch.allowAutoMerge === true,
      startedAt: new Date(now()).toISOString(),
    });
    if (!made.created) return fail(existingLoopLine(dir, live));
    updateLaunch(gate.file, "skill", { loopId }, new Date(now()));
    autoPrune({ home, runner, now, error });
    const { pid, logFile } = spawnDriver(dir);
    recordPid(dir, pid, live);
    log(`loop ${dir}`);
    log(`log ${logFile}`);
    return 0;
  }

  // measure-preflight: under a known launch every refusal is written into the record as well as printed; a typed one makes its own record on a pass.
  const refuse = (line, allowAutoMerge) => {
    if (gate.file) {
      updateLaunch(gate.file, "skill", { status: "refused", reason: line, ...(typeof allowAutoMerge === "boolean" ? { allowAutoMerge } : {}) }, new Date(now()));
    }
    return error(line), 1;
  };
  if (req.error) return refuse(req.error);
  const { refusal, allowAutoMerge } = preflightMeasure({ repoDir, dims: req.dims, amHome: home, runner, launchId: v.launch, now: new Date(now()) });
  if (refusal) return refuse(refusal, allowAutoMerge);
  let launchId = v.launch;
  if (gate.file) {
    updateLaunch(gate.file, "skill", { status: "started", phase: "audit", allowAutoMerge, beat: new Date(now()).toISOString() }, new Date(now()));
  } else {
    const at = new Date(now());
    launchId = newLaunchId(at, crypto.randomBytes(3).toString("hex"));
    writeLaunch(launchFile(home, launchId), {
      schema: LAUNCH_SCHEMA,
      launchId,
      origin: "typed",
      kind: "measure",
      repo: identityOf(repoDir),
      depth: req.depth,
      serial: req.serial,
      full: req.full,
      dims: req.dims,
      status: "started",
      phase: "audit",
      allowAutoMerge,
      startedAt: at.toISOString(),
      beat: at.toISOString(),
      updatedAt: at.toISOString(),
    });
  }
  log(`launch ${launchId}`);
  return 0;
}

/** Ends `loop` `stopped`, and the session its driver left running, with `what`, the kept worktree and what became of that session as its reason. */
async function writeStopped(dir, loop, what, { kill, log, error, now }) {
  const sessionPid = loop.step?.sessionPid;
  const reaped = await reapSession(loop, { kill });
  if (reaped === "foreign") error(`process group ${sessionPid} is not this loop's session: left running`);
  const wt = path.join(dir, `wt-r${loop.step?.round ?? loop.rounds.length + 1}`);
  loop.outcome = "stopped";
  loop.reason = fs.existsSync(wt) ? `${what}; worktree kept at ${wt}` : `${what}; no worktree`;
  if (reaped === "killed") loop.reason += `; orphaned session ${sessionPid} killed`;
  const unreaped = unreapedLine(reaped, sessionPid);
  if (unreaped) loop.reason += `; ${unreaped}`;
  loop.status = "done";
  closeStep(loop);
  loop.endedAt = new Date(now()).toISOString();
  writeLoop(dir, loop);
  log(`loop ${loop.loopId}: stopped (${loop.reason})`);
  return 0;
}

/**
 * Abandon of a running loop (spec §7.7): SIGTERM to the driver, which ends the loop itself. If its pid is still alive after `waitMs` (polled every
 * 100 ms through `sleep`), the outcome is written here and the line says the driver did not answer. Branches, PRs and worktrees stay as they are.
 */
async function stopRunning(dir, loop, { live, sleep, waitMs, log, error, now }) {
  const { kill } = live;
  try {
    kill(loop.pid, "SIGTERM");
  } catch (e) {
    if (e?.code !== "ESRCH") return error(`cannot signal the driver (pid ${loop.pid}): ${e?.message ?? e}`), 1;
  }
  const step = Math.min(100, waitMs);
  for (let waited = 0; waited < waitMs && isRunning(loop, live); waited += step) await sleep(step);
  const after = readLoop(dir);
  if (after.loop?.outcome) {
    log(`loop ${after.loop.loopId}: ${after.loop.outcome} (${after.loop.reason})`);
    return 0;
  }
  const base = after.loop ?? loop;
  const what = isRunning(base, live)
    ? `abandoned while running; the driver (pid ${loop.pid}) did not answer SIGTERM within ${waitMs / 1000} s`
    : "abandoned while running; the driver exited without recording an outcome";
  return writeStopped(dir, base, what, { kill, log, error, now });
}
