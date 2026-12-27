// process.mjs — the /improve driver's process plumbing: the `git`/`gh` runners (sync and async, each call killed at a timeout), the dependency install,
// the headless `claude -p` session spawn, `killSessions`, which ends every running call and session on SIGTERM, `reapSession`, which ends the session a dead
// driver left running, and `sessionEnd`, which reads how a stream-json session ended. Every side effect runLoop takes injected has its real implementation
// here; loop.mjs re-exports those.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { processGroups } from "../audit/process-group.mjs";

/**
 * Poll interval and timeouts (spec §10; CI took 2–5 minutes per PR on 2026-12-04). Overridable through runLoop's `timeouts`. `noChecksMs` is how long a
 * PR may report no check at all before the loop decides the repo runs no CI on it (bug #118): long enough for a queued runner or slow external CI.
 */
export const TIMEOUTS = Object.freeze({
  pollMs: 30_000,
  checkMs: 45 * 60_000,
  noChecksMs: 10 * 60_000,
  sessionMs: 90 * 60_000,
  // The waits before a failed remote call is tried again: 7 attempts over 7 min 50 s, which outlasts a dropped connection or a short GitHub outage.
  retryMs: Object.freeze([5_000, 15_000, 30_000, 60_000, 120_000, 240_000]),
  // A session the account's usage limit stopped (bug #156): the driver waits for the reset plus `limitMarginMs` and replays the step, when the reset is
  // at most `limitWaitMs` away (a five-hour window, not a weekly one) and the loop has waited fewer than `limitWaits` times.
  limitWaitMs: 6 * 60 * 60_000,
  limitMarginMs: 2 * 60_000,
  limitWaits: 3,
});

/**
 * How a stream-json session ended, from the text it wrote: the last `result` event as `{ isError, apiError, apiErrorStatus, text, resetsAt, limitType }`,
 * or null when it wrote none (killed, or never started). `resetsAt` (ms) and `limitType` come from the last `rate_limit_event` whose status is
 * `rejected` — the CLI's signal that the account's usage limit stopped the turn — and are null without one. A usage-limit stop still says
 * `subtype: "success"`; `is_error` and `api_error` are what tell it apart.
 * @param {string} text
 */
export function sessionEnd(text) {
  let result = null;
  let rejected = null;
  for (const line of String(text).split("\n")) {
    if (!line.includes('"type":"result"') && !line.includes('"type":"rate_limit_event"')) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev?.type === "result") result = ev;
    else if (ev?.type === "rate_limit_event" && ev.rate_limit_info?.status === "rejected") rejected = ev.rate_limit_info;
  }
  if (!result) return null;
  const resetsAt = Number.isFinite(rejected?.resetsAt) ? rejected.resetsAt * 1000 : null;
  return {
    isError: result.is_error === true,
    apiError: typeof result.api_error === "string" ? result.api_error : null,
    apiErrorStatus: Number.isInteger(result.api_error_status) ? result.api_error_status : null,
    text: typeof result.result === "string" ? result.result : "",
    resetsAt,
    limitType: typeof rejected?.rateLimitType === "string" ? rejected.rateLimitType : null,
  };
}

// ---- real side effects, wired by the CLI ----

/** How long one `git`/`gh` call may run before it is killed and counts as failed: a hung `gh` (an auth prompt, a dead network) must not stall the driver. */
export const RUNNER_TIMEOUT_MS = 5 * 60_000;
/** The dependency install's limit: a cold `pnpm install` takes longer than any `git`/`gh` call. */
const INSTALL_TIMEOUT_MS = 30 * 60_000;

/**
 * A runner whose calls are killed at `timeoutMs`. Each call resolves `{ status, stdout, stderr }` of a synchronous child process; a spawn error (a
 * missing binary) or a timeout is status 1 with the reason as stderr.
 */
export function makeRunner(timeoutMs) {
  return (cmd, args, opts = {}) => {
    const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs, ...opts });
    const why = r.error?.code === "ETIMEDOUT" ? `timed out after ${timeoutMs / 1000} s` : r.error ? r.error.message : "";
    return { status: r.error ? 1 : (r.status ?? 1), stdout: r.stdout ?? "", stderr: `${r.stderr ?? ""}${why}` };
  };
}

/** The calls and sessions running now, each spawned `detached`, so one signal reaches its whole tree. */
const groups = processGroups();

/**
 * The driver's runner: like `makeRunner`, but each call is an asynchronous child process (its own process group), so the event loop keeps turning while
 * it runs: the heartbeat still ticks and SIGTERM is heard. A running call is killed with the sessions (`killSessions`) when the driver is told to stop.
 * Resolves `{ status, stdout, stderr }`; a spawn error or a timeout is status 1 with the reason as stderr. A group that ignores the timeout's SIGTERM is
 * sent SIGKILL after `graceMs`; one whose leader exits sooner is sent it then. A child that left the group (`setsid`) gets neither signal and can hold the
 * output pipes open, so `close` never comes: a second after the grace, counted from the timeout or from the leader's own exit, the pipes are dropped and the
 * call resolves.
 */
export function makeAsyncRunner(timeoutMs, { graceMs = 2000 } = {}) {
  return (cmd, args, opts = {}) =>
    new Promise((resolve) => {
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;
      let child;
      let drain;
      const done = (status, why = "") => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(drain);
        groups.release(child?.pid);
        resolve({ status, stdout, stderr: `${stderr}${why}` });
      };
      const ended = (code) => (timedOut ? done(1, `timed out after ${timeoutMs / 1000} s`) : done(code ?? 1));
      const endWithoutClose = () => {
        drain ??= setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          ended(child.exitCode);
        }, graceMs + 1000);
      };
      const timer = setTimeout(() => {
        timedOut = true;
        groups.terminate(child?.pid, graceMs);
        endWithoutClose();
      }, timeoutMs);
      try {
        child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], detached: true, ...opts });
      } catch (e) {
        return done(1, e.message);
      }
      groups.track(child.pid);
      child.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
      child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
      child.once("error", (e) => done(1, e.message));
      child.once("exit", endWithoutClose);
      child.once("close", ended);
    });
}

export const realRunner = makeRunner(RUNNER_TIMEOUT_MS);

/**
 * SIGTERM to every running session's and call's process group, and SIGKILL to what is left of it once its leader exits or `graceMs` is over: what the
 * driver does when it is told to stop.
 */
export function killSessions({ graceMs = 2000 } = {}) {
  groups.terminateAll(graceMs);
}
export const asyncRunner = makeAsyncRunner(RUNNER_TIMEOUT_MS);
const installRunner = makeAsyncRunner(INSTALL_TIMEOUT_MS);

/** The install command for the lockfile in `dir` (spec §5): pnpm for pnpm-lock.yaml, npm ci for package-lock.json, null without one. */
export function installCommand(dir) {
  if (fs.existsSync(path.join(dir, "pnpm-lock.yaml"))) return ["pnpm", ["install", "--frozen-lockfile"]];
  if (fs.existsSync(path.join(dir, "package-lock.json"))) return ["npm", ["ci"]];
  return null;
}

/** Asynchronous, so the driver's heartbeat keeps ticking through a long install. */
export async function realInstall(cwd) {
  const c = installCommand(cwd);
  return c ? installRunner(c[0], c[1], { cwd }) : { status: 0, stdout: "", stderr: "" };
}

const GUARD = fileURLToPath(new URL("./session-guard.mjs", import.meta.url));
/** How much later than the driver's own timeout the guard's deadline is: the driver's fires first and reports `timedOut`. */
const GUARD_MARGIN_MS = 60_000;

/**
 * One headless session, backlog-manager's dispatch line: `claude -p <prompt> --output-format stream-json --verbose --permission-mode auto
 * [--add-dir <addDir>] -n <name>` in `cwd`, stdout and stderr appended to `outFile` / `errFile`. `addDir` is the loop dir, outside `cwd`, where the
 * session writes its JSON report: named so that write is allowed rather than left to auto mode's judgement. Killed at `timeoutMs`: SIGTERM to its
 * process group, then SIGKILL to what is left of it once the session exits, or after `graceMs` if it does not. Resolves
 * `{ status, timedOut, ended }`, plus `error` when the process could not start, exactly once (a spawn failure emits both `error` and `close`); never
 * rejects. `ended` is sessionEnd over the bytes this spawn appended to `outFile` (a replayed round appends to the same log), null when there are none.
 * `onSession(id)` is called once with the `session_id` of the stream-json `init` event, found by reading `outFile` as it grows (every `sessionPollMs`)
 * and once more at exit. `command` is a test seam.
 *
 * The session runs under session-guard.mjs, which leads its process group and kills it when this driver is gone or the timeout is a minute past.
 * `onSpawn(pid)` is called once, right after the spawn, with that group's id; not when the spawn failed.
 */
export function realSpawnSession({ prompt, cwd, name, outFile, errFile, timeoutMs, graceMs = 2000, addDir, command = "claude", onSpawn, onSession, sessionPollMs = 500 }) {
  return new Promise((resolve) => {
    const out = fs.openSync(outFile, "a");
    const err = fs.openSync(errFile, "a");
    // `--add-dir` is variadic: `-n` right after it ends its list.
    const args = ["-p", prompt, "--output-format", "stream-json", "--verbose", "--permission-mode", "auto"];
    if (addDir) args.push("--add-dir", addDir);
    args.push("-n", name);
    // The scan starts where the file ends before the child exists: read after `spawn`, a fast child's `init` line could already be counted as old
    // bytes and never seen (dash on Linux won that race, and the session ran to its timeout).
    let pos = fs.fstatSync(out).size;
    const from = pos;
    const guarded = [GUARD, String(timeoutMs + GUARD_MARGIN_MS), "--", command, ...args];
    const child = spawn(process.execPath, guarded, { cwd, stdio: ["ignore", out, err, "ipc"], detached: true });
    groups.track(child.pid);
    if (child.pid) onSpawn?.(child.pid);
    let startError = null; // the guard started but `command` did not
    child.on("message", (m) => (startError = m?.error ?? null));
    const rd = onSession ? fs.openSync(outFile, "r") : null; // `out` is append-only: the id is read through a second descriptor
    let partial = Buffer.alloc(0); // the bytes after the last newline: a read can end inside a character, so only whole lines are decoded
    let reported = false;
    /** Reads what the session appended since the last look and reports its id from the first complete `init` line. */
    const scan = () => {
      if (reported || !onSession) return;
      try {
        const size = fs.fstatSync(rd).size;
        if (size <= pos) return;
        const buf = Buffer.alloc(size - pos);
        const n = fs.readSync(rd, buf, 0, buf.length, pos);
        pos += n;
        const bytes = Buffer.concat([partial, buf.subarray(0, n)]);
        const whole = bytes.lastIndexOf(0x0a) + 1;
        partial = bytes.subarray(whole);
        for (const line of bytes.toString("utf8", 0, whole).split("\n")) {
          let ev;
          try {
            ev = JSON.parse(line);
          } catch {
            continue;
          }
          if (ev?.type === "system" && ev.subtype === "init" && typeof ev.session_id === "string") {
            reported = true;
            onSession(ev.session_id);
            return;
          }
        }
      } catch {
        /* the file is being closed or unreadable: the next look or the exit scan tries again */
      }
    };
    const poll = onSession ? setInterval(scan, sessionPollMs) : null;
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      groups.terminate(child.pid, graceMs);
    }, timeoutMs);
    const done = (status, error) => {
      if (settled) return;
      settled = true;
      groups.release(child.pid);
      clearTimeout(timer);
      if (poll) clearInterval(poll);
      scan();
      for (const fd of [out, err, rd]) {
        if (fd === null) continue;
        try {
          fs.closeSync(fd);
        } catch {
          /* already closed: nothing to release */
        }
      }
      resolve({ status, timedOut, ended: error ? null : endOf(outFile, from), ...(error ? { error } : {}) });
    };
    child.once("error", (e) => done(null, e.message));
    child.once("close", (code) => (startError ? done(null, startError) : done(code)));
  });
}

/** Every process as `<pgid> <args>` lines, args whole; null when `ps` fails. One `-o` per column: BSD ps reads the rest of an `-o` as its header. */
function processList() {
  const r = spawnSync("ps", ["-A", "-ww", "-o", "pgid=", "-o", "args="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 10_000 });
  return r.error || r.status !== 0 ? null : r.stdout;
}

/** How long a group sent SIGKILL is waited for, and how often a dying one is looked at. */
const KILL_WAIT_MS = 2000;
const REAP_POLL_MS = 50;

/**
 * Ends the session a dead driver left running, before anything reuses its worktree. `loop.step.sessionPid` is the session's process group; it is ours when a
 * process in it carries the session's name (`improve <loopId> r…`), so a pid the OS has since given to something else gets no signal. Every process of the
 * group is asked, not only its leader: the leader is the guard, and a guard that was itself killed is why the session still runs. SIGTERM, then SIGKILL when
 * the group is still there after `graceMs`. Returns `none` (no pid recorded), `gone`, `foreign` (alive, not ours), `killed` (gone now), or one of the two that
 * may leave the session running (unreapedLine): `unknown`, alive and `ps` could not say whose it is, so it got no signal, and `survived`, there after SIGKILL.
 * @param {object} loop
 * @param {{ kill?: Function, ps?: () => string | null, graceMs?: number, sleep?: (ms: number) => Promise<void> }} [o]
 */
export async function reapSession(loop, { kill = process.kill, ps = processList, graceMs = 5000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const pid = loop.step?.sessionPid;
  if (pid === undefined) return "none";
  /** Sends `signal` to the group; false when there is no such group, or none of it is ours to signal. */
  const signal = (sig) => {
    try {
      kill(-pid, sig);
      return true;
    } catch {
      return false;
    }
  };
  const goneWithin = async (ms) => {
    for (let waited = 0; waited < ms; waited += REAP_POLL_MS) {
      if (!signal(0)) return true;
      await sleep(REAP_POLL_MS);
    }
    return !signal(0);
  };
  if (!signal(0)) return "gone";
  const name = `improve ${loop.loopId} r`;
  const list = ps();
  if (list === null) return "unknown";
  const ours = list.split("\n").some((line) => Number.parseInt(line, 10) === pid && line.includes(name));
  if (!ours) return "foreign";
  signal("SIGTERM");
  if (!(await goneWithin(graceMs))) {
    signal("SIGKILL");
    if (!(await goneWithin(KILL_WAIT_MS))) return "survived";
  }
  return "killed";
}

/** What a reapSession result that may have left the session running says about its group; undefined for the other results. */
export function unreapedLine(reaped, pid) {
  if (reaped === "unknown") return `process group ${pid} is alive but could not be identified (ps failed): it may be this loop's session`;
  if (reaped === "survived") return `orphaned session ${pid} is still running after SIGKILL`;
  return undefined;
}

/** sessionEnd over `file` from byte `from` on; null when it cannot be read. */
function endOf(file, from) {
  try {
    const fd = fs.openSync(file, "r");
    try {
      const size = fs.fstatSync(fd).size;
      if (size <= from) return null;
      const buf = Buffer.alloc(size - from);
      const n = fs.readSync(fd, buf, 0, buf.length, from);
      return sessionEnd(buf.subarray(0, n).toString("utf8"));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}
