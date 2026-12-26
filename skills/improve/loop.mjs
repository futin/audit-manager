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
// This file is the entry point and the dispatcher; the rest lives beside it, one module each:
//   loop-errors.mjs   Halt, Limited and the small pure helpers
//   process.mjs       runners, the dependency install, the headless session spawn, killSessions, reapSession, unreapedLine, sessionEnd
//   session-guard.mjs the process a headless session runs under: ends the session when the driver is gone
//   loop-context.mjs  makeContext: the state and primitives the steps share
//   loop-steps.mjs    the resumable PR steps: land, reconcile, CI fix, resolve, the post-merge repair
//   loop-round.mjs    one round (playRound), the Measure path, the usage-limit wait, cleanup
//   loop-cli.mjs      the subcommands above
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isMain } from "../audit/cli.mjs";
import { cliMain as cli } from "./loop-cli.mjs";
import { makeContext } from "./loop-context.mjs";
import { Halt, Limited, fail } from "./loop-errors.mjs";
import { cleanup, playRound, reasonOf, runMeasure, waitOutLimit } from "./loop-round.mjs";
import { readLoop, setDriver } from "./loop-state.mjs";
import { TIMEOUTS, killSessions, reapSession, unreapedLine } from "./process.mjs";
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
 * with a reason. It throws in two cases, and saves nothing in either: loop.json itself cannot be read, or a resumed loop's orphaned session may still be
 * running (unreapedLine), where the loop stays dead, without an outcome, and keeps `step.sessionPid`.
 * @param {{ dir: string, runner: Function, spawnSession: Function, install: Function, now?: () => number, sleep?: (ms: number) => Promise<void>,
 *   timeouts?: Partial<typeof TIMEOUTS>, pid?: number, readProc?: (pid: number) => { lstart: string, startId?: string } | null }} o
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

  setDriver(loop, pid, o.readProc);
  // A resumed loop's step may name the session of the driver that died, or the usage-limit wait it died in (the replay runs at once). That session may still
  // be running: it is ended here, before any step resets the worktree it writes to or spawns a second one there.
  if (loop.step) {
    const { sessionPid } = loop.step;
    const reaped = await reapSession(loop);
    // Thrown before the first save, so loop.json still names the group and the loop stays dead: a later resume, or an abandon, tries again.
    const unreaped = unreapedLine(reaped, sessionPid);
    if (unreaped) throw new Error(`resume stopped: ${unreaped}`);
    if (reaped === "killed") ctx.warn(`orphaned session ${sessionPid} killed`);
    if (reaped === "foreign") ctx.warn(`process group ${sessionPid} is not this loop's session: left running`);
    delete loop.step.session;
    delete loop.step.sessionPid;
    delete loop.step.waitUntil;
  }
  ctx.save();
  process.on("SIGTERM", onTerm);
  // The beat also ticks while the driver only waits on a session or a check.
  const stopBeat = every(() => {
    if (loop.outcome) return;
    // Thrown out of a timer, a failed write (a full disk, a locked file) would kill the driver mid-round. The next beat or state write tries again.
    try {
      ctx.save();
    } catch (e) {
      ctx.warn(`heartbeat not written: ${e?.message ?? e}`);
    }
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

// ---- CLI (loop-cli.mjs) ----

/** Spawns `loop.mjs run --loop <dir>` detached, its output appended to `<dir>/logs/driver.log`. `spawn` is a test seam. */
export function spawnDetachedDriver(dir, { spawn: spawnChild = spawn } = {}) {
  const logFile = path.join(dir, "logs", "driver.log");
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const fd = fs.openSync(logFile, "a");
  const child = spawnChild(process.execPath, [SELF, "run", "--loop", dir], { detached: true, stdio: ["ignore", fd, fd] });
  child.unref();
  fs.closeSync(fd);
  return { pid: child.pid, logFile };
}

/** The CLI (loop-cli.mjs) with the real driver, the detached spawn and this file's path; `deps` replaces any of them, and every other side effect, in tests. */
export function cliMain(argv, deps = {}) {
  return cli(argv, { ...deps, runLoop: deps.runLoop ?? runLoop, spawnDriver: deps.spawnDriver ?? spawnDetachedDriver, self: deps.self ?? SELF });
}
export { launchGate } from "./loop-cli.mjs";

if (isMain(import.meta.url)) {
  cliMain(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(e?.stack ?? String(e));
      process.exit(1);
    },
  );
}
