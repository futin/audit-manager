// loop-context.mjs — the state one /improve driver shares between its steps. `makeContext` turns runLoop's options and the loop.json it read into one
// plain object: the fixed values (dir, loop, timeouts, the injected side effects), the fields that change as the loop runs (`where`, `currentWt`, `def`,
// `lastSession`, `stopping`), and the primitives every step calls (`call`, `git`, `gh`, `probe`, `save`, `session`, …), each closed over that object so a
// failure reason always names the step running at that moment. The steps themselves are in loop-steps.mjs and loop-round.mjs.
import fs from "node:fs";
import path from "node:path";
import { Halt, Limited, describe, fail, isUsageLimit, lastLine, lines, minutes } from "./loop-errors.mjs";
import { writeLoop } from "./loop-state.mjs";
import { TIMEOUTS } from "./process.mjs";

/** How much of a session's last line a failure reason quotes. */
const LAST_LINE_SHOWN = 300;

/**
 * The step context over the loop in `o.dir`. `o.loop` is the loop.json runLoop read; `o.woken` resolves when the driver is told to stop (runLoop's
 * SIGTERM handler), which wakes `ctx.sleep` early. Makes `<dir>/logs`.
 * @param {{ dir: string, loop: object, runner: Function, spawnSession: Function, install: Function, now?: () => number,
 *   sleep?: (ms: number) => Promise<void>, timeouts?: Partial<typeof TIMEOUTS>, woken?: Promise<void>,
 *   loadEvidence?: () => Promise<{ linkRound?: Function }>, warn?: (message: string) => void }} o
 */
export function makeContext(o) {
  const { loop, runner, spawnSession, install, now = Date.now, timeouts = {} } = o;
  const rawSleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const woken = o.woken ?? new Promise(() => {});
  const dir = path.resolve(o.dir);
  const logs = path.join(dir, "logs");
  fs.mkdirSync(logs, { recursive: true });
  const t = { ...TIMEOUTS, ...timeouts };

  const ctx = {
    dir,
    loop,
    dim: loop.dimension,
    logs,
    t,
    runner,
    spawnSession,
    install,
    now,
    // The step running now, as failure reasons name it; the worktree a failure keeps; the default branch; the last session's id; set by SIGTERM.
    where: "start",
    currentWt: null,
    def: null,
    lastSession: null,
    stopping: false,
    // The optional evidence integration (audit/evidence.mjs): loaded only when a round has an evidence id, so a checkout without it drives as before.
    loadEvidence: o.loadEvidence ?? (() => import("../audit/evidence.mjs")),
    // A warning never changes a round's result: it goes to the driver's log (stderr), as the loop's other diagnostics do.
    warn: o.warn ?? ((message) => console.error(`warning: ${message}`)),
  };

  ctx.wtOf = (n) => path.join(dir, `wt-r${n}`);
  ctx.branchOf = (n, kind) => `improve/${loop.loopId}/r${n}-${kind}`;

  // `abandon` sends SIGTERM (spec §7.7): the sessions' process groups are killed, and the next step the driver takes ends the loop `stopped`.
  ctx.guard = () => {
    if (ctx.stopping) throw new Halt("stopped", "abandoned while running");
  };
  ctx.sleep = async (ms) => {
    await Promise.race([rawSleep(ms), woken]);
    ctx.guard();
  };
  /** Every write is also a heartbeat. */
  ctx.save = () => {
    loop.beat = new Date(now()).toISOString();
    writeLoop(dir, loop);
  };

  /** A git/gh call retried once on non-zero; a second failure ends the loop with the step and the error. */
  ctx.call = async (cmd, args, opts = {}) => {
    ctx.guard();
    let r = await runner(cmd, args, opts);
    // A call killed by `abandon` fails: it ends the loop `stopped`, and no second child is started.
    if (r.status !== 0) ctx.guard();
    if (r.status !== 0) r = await runner(cmd, args, opts);
    if (r.status !== 0) ctx.guard();
    if (r.status !== 0) fail(`${ctx.where}: ${describe(cmd, args)} failed twice: ${lastLine(r.stderr || r.stdout) || `exit ${r.status}`}`);
    return r;
  };
  ctx.git = async (cwd, ...args) => (await ctx.call("git", ["-C", cwd, ...args])).stdout;
  ctx.gh = async (cwd, ...args) => (await ctx.call("gh", args, { cwd })).stdout;
  /** A git call whose non-zero exit is an answer, not an error (a merge that conflicts). */
  ctx.probe = async (cwd, ...args) => {
    const r = await runner("git", ["-C", cwd, ...args]);
    ctx.guard();
    return r;
  };
  ctx.onRemote = async (wt, branch) => Boolean((await ctx.git(wt, "ls-remote", "--heads", "origin", branch)).trim());
  /**
   * Deletes a merged round branch on the remote if it is still there. A repo with delete-on-merge removes it seconds after the merge, so it can vanish
   * between the look and the push: a refused delete is checked again, and a branch already gone is the outcome wanted, not a failure.
   */
  ctx.deleteRemote = async (wt, branch) => {
    if (!(await ctx.onRemote(wt, branch))) return;
    if ((await ctx.probe(wt, "push", "origin", "--delete", branch)).status === 0) return;
    if (await ctx.onRemote(wt, branch)) await ctx.git(wt, "push", "origin", "--delete", branch);
  };

  ctx.parseJson = (text, what) => {
    try {
      return JSON.parse(text);
    } catch {
      return fail(`${ctx.where}: ${what} is not JSON`);
    }
  };
  ctx.readRecord = async (wt, ref, file) => ctx.parseJson(await ctx.git(wt, "show", `${ref}:audits/${file}`), `audits/${file} at ${ref}`);
  /** Paths under `audits/` that commits `from..to` change: a session's commits may never touch them, only `/audit` writes there. */
  ctx.auditsTouched = async (wt, from, to) => lines(await ctx.git(wt, "diff", "--name-only", `${from}..${to}`, "--", "audits/"));
  ctx.unmerged = async (wt) => lines(await ctx.git(wt, "diff", "--name-only", "--diff-filter=U"));

  ctx.finish = (outcome, reason, extra = {}) => {
    loop.outcome = outcome;
    loop.reason = reason;
    if (extra.conflicts) loop.conflicts = extra.conflicts;
    loop.status = "done";
    delete loop.step;
    loop.endedAt = new Date(now()).toISOString();
    ctx.save();
  };

  /**
   * Spawns a session and fails the loop when the spawner killed it at its timeout. The clock is not asked: it also counts the hours a laptop slept. `audit`
   * marks the round's own audit session: only its id is kept as `step.auditSession` (a CI-fix or resolve session never is, and never overwrites it).
   * `step.sessionPid` names the running session's process group, so a later process can end it when this driver dies (reapSession).
   */
  ctx.session = async ({ prompt, cwd, name, log, audit = false }) => {
    const files = { outFile: path.join(logs, `${log}.jsonl`), errFile: path.join(logs, `${log}.err`) };
    const onSession = (id) => {
      ctx.lastSession = id;
      if (loop.step) {
        loop.step.session = id;
        if (audit) loop.step.auditSession = id;
      }
      ctx.save();
    };
    const onSpawn = (pid) => {
      if (loop.step) loop.step.sessionPid = pid;
      ctx.save();
    };
    const r = await spawnSession({ prompt, cwd, name, ...files, timeoutMs: t.sessionMs, addDir: dir, onSpawn, onSession });
    ctx.guard();
    if (loop.step) {
      delete loop.step.session;
      delete loop.step.sessionPid;
    }
    ctx.save();
    if (r?.error) fail(`${ctx.where}: the session could not start: ${r.error}`);
    if (r?.timedOut) fail(`${ctx.where}: session timed out after ${minutes(t.sessionMs)} min`);
    return r;
  };

  /**
   * A session left no valid report. A usage-limit stop is not a failure: it throws Limited for the round loop to wait out. Any other error the session
   * ended with is quoted after `what`, and so is the last line of one that ended by its own rule (it names the cause), so the reason says why the report is
   * missing.
   */
  ctx.noReport = (r, what) => {
    if (isUsageLimit(r?.ended)) throw new Limited(r.ended);
    const last = lastLine(r?.ended?.text).slice(0, LAST_LINE_SHOWN);
    const why = r?.ended?.isError ? `; the session ended with an error: ${r.ended.text || r.ended.apiError || "unknown"}` : last && `; the session's last line: ${last}`;
    fail(`${ctx.where}: ${what}${why}`);
  };

  return ctx;
}
