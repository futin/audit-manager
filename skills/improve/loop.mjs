// loop.mjs — the /improve driver (spec §5–§6). No model: per round it makes a worktree at origin/<default>, installs dependencies, spawns one headless
// `/improve-round` session, reads its round-<n>.json, pushes the round's audits and fix branches, opens their PRs, waits for every check, updates a
// behind branch by a local merge, spends one CI-fix session on a red fix PR, squash-merges, measures and applies the stop rules. State lives in
// loop.json (docs/subsystems/improve-json.md), rewritten at every phase change, so a killed driver resumes from its `step`.
//
//   node loop.mjs start --repo <dir> <dimension> [to <target>] [max <N>] [read <pct>]    parse, preflight, create the loop, spawn `run` detached
//   node loop.mjs run --loop <dir>                                          the driver itself (resumes when loop.json has a `step`)
//   node loop.mjs status --repo <dir>                                       one line per loop of the repo
//   node loop.mjs resume --loop <dir>                                       spawn `run` detached for a dead, unfinished loop
//   node loop.mjs abandon --loop <dir>                                      end an unfinished loop `stopped` (SIGTERM to a running driver); touches no branch or PR
//   node loop.mjs measure-preflight --repo <dir> [--launch <id>] [deep] [serial] [full] [<dims>]   the Measure form's preflight (spec board-run §7.1)
//   node loop.mjs measure-id --repo <dir>                                   the Measure session's loopId and worktree path; writes nothing
//   node loop.mjs measure --repo <dir> --loop-id <id> --launch <id> [<dims>]   validate measure.json, write loop.json, spawn the driver
//   node loop.mjs prune [--days <N>] [--dry-run]                            remove ended runs of every repo older than N days (30), worktrees included
//
// Library: runLoop({ dir, runner, spawnSession, install, now, sleep }) — every side effect injected; cliMain(argv, deps) — the CLI, injectable too.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isMain, parseCli } from "../audit/cli.mjs";
import { identityOf } from "../audit/identity.mjs";
import { LAUNCH_SCHEMA, launchFile, newLaunchId, readLaunch, updateLaunch, writeLaunch } from "../audit/launch-record.mjs";
import { makeContext } from "./loop-context.mjs";
import { Halt, Limited, fail, lastLine } from "./loop-errors.mjs";
import { cleanup, playRound, reasonOf, runMeasure, waitOutLimit } from "./loop-round.mjs";
import { SCHEMA, amHome, createLoop, findLoops, isRunning, loopDir, newLoopId, readLoop, writeLoop } from "./loop-state.mjs";
import { preflight, preflightMeasure } from "./preflight.mjs";
import { TIMEOUTS, asyncRunner, killSessions, realInstall, realRunner, realSpawnSession } from "./process.mjs";
import { applyPrune, planPrune } from "./prune.mjs";
import { parseRequest } from "./request.mjs";
import { readMeasure } from "./round.mjs";
import { afterRound } from "./stop.mjs";

const SELF = fileURLToPath(import.meta.url);

export {
  RUNNER_TIMEOUT_MS,
  TIMEOUTS,
  asyncRunner,
  installCommand,
  killSessions,
  makeAsyncRunner,
  makeRunner,
  realInstall,
  realRunner,
  realSpawnSession,
  sessionEnd,
} from "./process.mjs";

// ---- the driver ----

/**
 * Runs (or resumes) the loop in `dir` to its end and returns the final loop.json. Never throws for a loop failure: those end `failed` or `stopped`
 * with a reason; throws only when loop.json itself cannot be read.
 * @param {{ dir: string, runner: Function, spawnSession: Function, install: Function, now?: () => number, sleep?: (ms: number) => Promise<void>,
 *   timeouts?: Partial<typeof TIMEOUTS>, pid?: number }} o
 */
export async function runLoop(o) {
  const { pid = process.pid, beatMs = 60_000 } = o;
  const every = o.every ?? ((fn, ms) => {
    const h = setInterval(fn, ms);
    h.unref?.();
    return () => clearInterval(h);
  });
  // `abandon` sends SIGTERM (spec §7.7): the sessions' process groups are killed, and the next step the driver takes ends the loop `stopped`.
  let wake;
  const woken = new Promise((r) => {
    wake = r;
  });
  const read = readLoop(path.resolve(o.dir));
  if (read.error) throw new Error(read.error);
  const loop = read.loop;
  if (loop.outcome) return loop;

  const ctx = makeContext({ ...o, loop, woken });
  const onTerm = () => {
    ctx.stopping = true;
    (o.killSessions ?? killSessions)();
    wake();
  };

  loop.pid = pid;
  // A resumed loop's step may name the session of the driver that died, or the usage-limit wait it died in (the replay runs at once).
  if (loop.step) {
    delete loop.step.session;
    delete loop.step.waitUntil;
  }
  ctx.save();
  process.on("SIGTERM", onTerm);
  // The beat also ticks while the driver only waits on a session or a check.
  const stopBeat = every(() => {
    if (!loop.outcome) ctx.save();
  }, beatMs);
  try {
    ctx.def = ctx.parseJson(await ctx.gh(loop.repo, "repo", "view", "--json", "defaultBranchRef"), "gh repo view")?.defaultBranchRef?.name;
    if (!ctx.def) fail("start: gh repo view named no default branch");
    if (loop.kind === "measure") {
      await runMeasure(ctx);
      return loop;
    }
    let resume = loop.step ?? null;
    let n = resume?.round ?? loop.rounds.length + 1;
    let final = resume?.final === true;
    let pending = resume?.pending ?? null;
    let limitWaits = 0;
    for (;;) {
      let res;
      try {
        res = await playRound(ctx, { n, final, pending, resume });
      } catch (e) {
        if (!(e instanceof Limited)) throw e;
        limitWaits += 1;
        await waitOutLimit(ctx, e.ended, limitWaits);
        // The step the stop left is a resume point like a killed driver's: the session step replays the round from its base, ci-fix and resolve rerun their
        // session.
        resume = loop.step;
        continue;
      }
      resume = null;
      const stop = { round: res.round, n, maxRounds: loop.maxRounds, fixCommits: res.fixCommits, final, priorOutcome: pending };
      const { outcome, needsFinalAudit } = afterRound(stop);
      loop.rounds.push(res.entry);
      // The round's entry and what comes next are saved in one write, so a kill between them cannot lose a pending final audit.
      if (outcome && !needsFinalAudit) {
        ctx.finish(outcome, reasonOf(ctx, outcome, res, n));
        await cleanup(ctx, n);
        return loop;
      }
      if (needsFinalAudit) {
        pending = outcome;
        final = true;
      }
      loop.step = { round: n + 1, at: "session", ...(final ? { final: true, pending } : {}) };
      loop.status = "round";
      ctx.save();
      await cleanup(ctx, n);
      n += 1;
    }
  } catch (e) {
    const halt = e instanceof Halt ? e : new Halt("failed", `${ctx.where}: ${e?.message ?? e}`);
    const kept = ctx.currentWt && fs.existsSync(ctx.currentWt) ? `; worktree kept at ${ctx.currentWt}` : "";
    ctx.finish(halt.outcome, `${halt.message}${kept}`, halt.extra);
    return loop;
  } finally {
    stopBeat();
    process.off("SIGTERM", onTerm);
  }
}

// ---- CLI ----

const USAGE =
  "usage: loop.mjs start --repo <dir> <dimension> [to <target>] [max <N>] [read <pct>] | run --loop <dir> | status --repo <dir> | resume --loop <dir> |" +
  " abandon --loop <dir> (start also takes --launch <id>) | measure-preflight --repo <dir> [--launch <id>] [deep] [serial] [full] [<dims>] |" +
  " measure-id --repo <dir> | measure --repo <dir> --loop-id <id> --launch <id> [<dims>] |" +
  " prune [--days <N>] [--dry-run]";

/** How long an ended run stays under AM_HOME, counted from its last activity (docs/subsystems/improve-json.md, "Retention"). */
const PRUNE_DAYS = 30;
const PRUNE_DAYS_MAX = 3650;

/** Spawns `loop.mjs run --loop <dir>` detached, its output appended to `<dir>/logs/driver.log`. */
export function spawnDetachedDriver(dir) {
  const logFile = path.join(dir, "logs", "driver.log");
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const fd = fs.openSync(logFile, "a");
  const child = spawn(process.execPath, [SELF, "run", "--loop", dir], { detached: true, stdio: ["ignore", fd, fd] });
  child.unref();
  fs.closeSync(fd);
  return { pid: child.pid, logFile };
}

const roundOf = (loop) => loop.step?.round ?? loop.rounds.at(-1)?.n ?? 0;
const unfinishedLine = ({ dir, loop }) =>
  `unfinished loop ${loop.loopId} (round ${loop.step?.round ?? loop.rounds.length + 1}, ${loop.step?.at ?? loop.status}): ` +
  `run "loop.mjs resume --loop ${dir}" or "loop.mjs abandon --loop ${dir}"`;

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
 * The `prune` subcommand: worktrees go too, when git agrees they are clean. Prints every removed run, and the kept ones a person can do something about
 * (a run that is only too recent, or newer than a kept one, is counted alone).
 */
function pruneCli(v, { home, runner, now, log }) {
  const days = v.days === undefined ? PRUNE_DAYS : Number(v.days);
  const dry = v["dry-run"] === true;
  const plan = planPrune({ home, now: new Date(now()), days, withWorktrees: true });
  const { removed, kept } = dry ? { removed: plan.remove, kept: plan.keep } : applyPrune(plan, { runner });
  for (const u of removed) log(`${dry ? "would remove" : "removed"} ${u.id} (${u.repo})`);
  for (const k of kept) if (!/^(ended within|newer than) /.test(k.reason)) log(`kept ${k.id} (${k.repo}): ${k.reason}`);
  log(dry ? `would prune ${removed.length} runs, keep ${kept.length}` : `pruned ${removed.length} runs, kept ${kept.length}`);
  return 0;
}

/**
 * The automatic prune of `start` and `measure`: silent, never touches a run that still has a worktree, and never costs the new loop more than one stderr
 * line. Called once the new loop.json is written, so the new run (and the launch record it names, however old) is unfinished and stays.
 */
function autoPrune({ home, runner, now, error }) {
  try {
    const { kept } = applyPrune(planPrune({ home, now: new Date(now()), days: PRUNE_DAYS, withWorktrees: false }), { runner });
    const failed = kept.find((k) => k.reason.startsWith("remove failed: "));
    if (failed) error(`prune: ${failed.id}: ${failed.reason}`);
  } catch (e) {
    error(`prune: ${e?.message ?? e}`);
  }
}

/** Records the spawned driver's pid unless the driver already wrote loop.json itself. */
function recordPid(dir, pid) {
  const r = readLoop(dir);
  if (r.loop && !Number.isInteger(r.loop.pid)) writeLoop(dir, { ...r.loop, pid });
}

/** Why a loop dir already holds a loop: it is running, finished, dead (resume or abandon it), or its loop.json is unreadable. */
function existingLoopLine(dir, { kill }) {
  const r = readLoop(dir);
  if (r.error) return r.error;
  if (r.loop.outcome) return `loop ${r.loop.loopId} is finished (${r.loop.outcome})`;
  if (isRunning(r.loop, { kill })) return `loop ${r.loop.loopId} is running (pid ${r.loop.pid})`;
  return unfinishedLine({ dir, loop: r.loop });
}

/** A loop dir's loop for resume/abandon: `{ loop }`, or `{ code }` after printing why it is refused. */
function dormant(dir, { kill, error }) {
  const r = readLoop(dir);
  if (r.error) return error(r.error), { code: 1 };
  if (r.loop.outcome) return error(`loop ${r.loop.loopId} is finished (${r.loop.outcome})`), { code: 1 };
  if (isRunning(r.loop, { kill })) return error(`loop ${r.loop.loopId} is running (pid ${r.loop.pid})`), { code: 1 };
  return { loop: r.loop };
}

/**
 * The CLI; resolves the exit code. `deps` replaces the real side effects in tests.
 * @param {string[]} argv
 * @param {{ runner?: Function, env?: object, kill?: Function, spawnDriver?: Function, log?: Function, error?: Function, now?: () => number,
 *   abandonWaitMs?: number, sleep?: (ms: number) => Promise<void> }} [deps]
 */
export async function cliMain(argv, deps = {}) {
  const { runner = realRunner, env = process.env, kill = process.kill, spawnDriver = spawnDetachedDriver, now = Date.now } = deps;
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
    return measureCli(sub, { v, pos, home, runner, kill, spawnDriver, now, log, error });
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
    if (newest && !newest.loop.outcome && !isRunning(newest.loop, { kill })) return refuse(unfinishedLine(newest), undefined, 3);
    const { refusal, allowAutoMerge } = preflight({ repoDir, dim: req.dimension, amHome: home, runner, launchId: v.launch, now: new Date(now()) });
    if (refusal) return refuse(refusal, allowAutoMerge, 1);
    const tip = defaultTip(repoDir, runner);
    if (tip.error) return refuse(tip.error, allowAutoMerge, 1);
    const loopId = newLoopId(new Date(now()), req.dimension, tip.sha);
    const dir = loopDir(home, loopId);
    writeLoop(dir, {
      schema: SCHEMA,
      loopId,
      repo,
      dimension: req.dimension,
      target: req.target,
      maxRounds: req.maxRounds,
      status: "round",
      rounds: [],
      stopCommand: `node ${SELF} abandon --loop ${dir}`,
      ...(gate.file ? { launch: v.launch } : {}),
      allowAutoMerge,
      startedAt: new Date(now()).toISOString(),
    });
    autoPrune({ home, runner, now, error });
    const { pid, logFile } = spawnDriver(dir);
    recordPid(dir, pid);
    if (gate.file) updateLaunch(gate.file, "skill", { status: "started", loopId, allowAutoMerge }, new Date(now()));
    log(`loop ${dir}`);
    log(`log ${logFile}`);
    return 0;
  }

  if (sub === "status") {
    const loops = findLoops(home, identityOf(path.resolve(v.repo)));
    if (!loops.length) log("no loops");
    for (const { loop } of loops) {
      const state = loop.outcome ? loop.status : isRunning(loop, { kill }) ? loop.status : `${loop.status} (dead)`;
      log(`${loop.loopId} ${loop.kind === "measure" ? "measure" : loop.dimension} status ${state} round ${roundOf(loop)} outcome ${loop.outcome ?? "-"}`);
    }
    return 0;
  }

  const dir = path.resolve(v.loop);

  if (sub === "run") {
    const r = readLoop(dir);
    if (r.error) return error(r.error), 1;
    if (!r.loop.outcome && r.loop.pid !== process.pid && isRunning(r.loop, { kill })) return error(`loop ${r.loop.loopId} is running (pid ${r.loop.pid})`), 1;
    const loop = await runLoop({ dir, runner: deps.runner ?? asyncRunner, spawnSession: realSpawnSession, install: realInstall });
    log(`${loop.loopId}: ${loop.outcome} — ${loop.reason}`);
    return 0;
  }

  if (sub === "abandon") {
    const r = readLoop(dir);
    if (!r.error && !r.loop.outcome && r.loop.pid !== process.pid && isRunning(r.loop, { kill })) {
      return stopRunning(dir, r.loop, { kill, sleep, waitMs: abandonWaitMs, log, error, now });
    }
  }

  const d = dormant(dir, { kill, error });
  if (d.code !== undefined) return d.code;

  if (sub === "resume") {
    const { pid, logFile } = spawnDriver(dir);
    writeLoop(dir, { ...readLoop(dir).loop, pid });
    log(`loop ${dir}`);
    log(`log ${logFile}`);
    return 0;
  }

  // abandon of a dead loop: the loop ends `stopped`; no branch, PR or worktree is touched.
  return writeStopped(dir, d.loop, "abandoned", { log, now });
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
async function measureCli(sub, { v, pos, home, runner, kill, spawnDriver, now, log, error }) {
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
      stopCommand: `node ${SELF} abandon --loop ${dir}`,
      launch: v.launch,
      allowAutoMerge: launch.allowAutoMerge === true,
      startedAt: new Date(now()).toISOString(),
    });
    if (!made.created) return fail(existingLoopLine(dir, { kill }));
    updateLaunch(gate.file, "skill", { loopId }, new Date(now()));
    autoPrune({ home, runner, now, error });
    const { pid, logFile } = spawnDriver(dir);
    recordPid(dir, pid);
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

/** Ends `loop` `stopped` with `what` and the kept worktree as its reason, and says so. */
function writeStopped(dir, loop, what, { log, now }) {
  const wt = path.join(dir, `wt-r${loop.step?.round ?? loop.rounds.length + 1}`);
  loop.outcome = "stopped";
  loop.reason = fs.existsSync(wt) ? `${what}; worktree kept at ${wt}` : `${what}; no worktree`;
  loop.status = "done";
  delete loop.step;
  loop.endedAt = new Date(now()).toISOString();
  writeLoop(dir, loop);
  log(`loop ${loop.loopId}: stopped (${loop.reason})`);
  return 0;
}

/**
 * Abandon of a running loop (spec §7.7): SIGTERM to the driver, which ends the loop itself. If its pid is still alive after `waitMs` (polled every
 * 100 ms through `sleep`), the outcome is written here and the line says the driver did not answer. Branches, PRs and worktrees stay as they are.
 */
async function stopRunning(dir, loop, { kill, sleep, waitMs, log, error, now }) {
  try {
    kill(loop.pid, "SIGTERM");
  } catch (e) {
    if (e?.code !== "ESRCH") return error(`cannot signal the driver (pid ${loop.pid}): ${e?.message ?? e}`), 1;
  }
  const step = Math.min(100, waitMs);
  for (let waited = 0; waited < waitMs && isRunning(loop, { kill }); waited += step) await sleep(step);
  const after = readLoop(dir);
  if (after.loop?.outcome) {
    log(`loop ${after.loop.loopId}: ${after.loop.outcome} (${after.loop.reason})`);
    return 0;
  }
  const base = after.loop ?? loop;
  const what = isRunning(base, { kill })
    ? `abandoned while running; the driver (pid ${loop.pid}) did not answer SIGTERM within ${waitMs / 1000} s`
    : "abandoned while running; the driver exited without recording an outcome";
  return writeStopped(dir, base, what, { log, now });
}

if (isMain(import.meta.url)) {
  cliMain(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(e?.stack ?? String(e));
      process.exit(1);
    },
  );
}
