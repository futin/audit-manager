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
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { isMain, parseCli } from "../audit/cli.mjs";
import { letterOf } from "../audit/grade.mjs";
import { identityOf } from "../audit/identity.mjs";
import { Refusal, mergeSides } from "../audit/reconcile-land.mjs";
import { parseReportName } from "../audit/report-name.mjs";
import { storedState } from "../audit/state.mjs";
import { LAUNCH_SCHEMA, launchFile, newLaunchId, readLaunch, updateLaunch, writeLaunch } from "../audit/launch-record.mjs";
import { GRADED_STATUSES } from "../audit/run-schema.mjs";
import { classifyPr, failingChecks } from "./github.mjs";
import { SCHEMA, amHome, createLoop, findLoops, isRunning, loopDir, newLoopId, readLoop, readPctOf, writeLoop } from "./loop-state.mjs";
import { preflight, preflightMeasure } from "./preflight.mjs";
import { applyPrune, planPrune } from "./prune.mjs";
import { compareRecords, dimScore } from "./records.mjs";
import { parseRequest } from "./request.mjs";
import { dimReadShare, isProvisional, shownPct } from "./read-share.mjs";
import { readCiFix, readMeasure, readResolve, readRound } from "./round.mjs";
import { afterRound } from "./stop.mjs";

const SELF = fileURLToPath(import.meta.url);
const RECONCILE = path.join(path.dirname(SELF), "..", "audit", "reconcile-land.mjs");
/** Reconcile passes one audits PR may take before the loop gives up on a default branch that keeps moving. */
const MAX_RECONCILES = 5;
/** The one read path for a round's or Measure's record name: the name reconcile moved it to when it did, else the session's. */
const recordName = (step, fallback) => step.run ?? fallback;

/**
 * Poll interval and timeouts (spec §10; CI took 2–5 minutes per PR on 2026-12-04). Overridable through runLoop's `timeouts`. `noChecksMs` is how long a
 * PR may report no check at all before the loop decides the repo runs no CI on it (bug #118): long enough for a queued runner or slow external CI.
 */
export const TIMEOUTS = Object.freeze({
  pollMs: 30_000,
  checkMs: 45 * 60_000,
  noChecksMs: 10 * 60_000,
  sessionMs: 90 * 60_000,
  // A session the account's usage limit stopped (bug #156): the driver waits for the reset plus `limitMarginMs` and replays the step, when the reset is
  // at most `limitWaitMs` away (a five-hour window, not a weekly one) and the loop has waited fewer than `limitWaits` times.
  limitWaitMs: 6 * 60 * 60_000,
  limitMarginMs: 2 * 60_000,
  limitWaits: 3,
});

/** Ends the loop: `outcome` `failed` or `stopped`, a one-line reason, and extra loop.json fields (`conflicts`). */
class Halt extends Error {
  constructor(outcome, reason, extra = {}) {
    super(reason);
    this.outcome = outcome;
    this.extra = extra;
  }
}
const fail = (reason, extra) => {
  throw new Halt("failed", reason, extra);
};
/** A session the account's usage limit stopped before it wrote its report: `ended` is sessionEnd's view of it. Caught by the round loop, never final. */
class Limited extends Error {
  constructor(ended) {
    super(ended.text || ended.apiError || "usage limit reached");
    this.ended = ended;
  }
}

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
const isUsageLimit = (ended) => ended?.isError === true && (ended.apiError === "usage_limit_reached" || ended.apiErrorStatus === 429);

const lastLine = (s) => String(s ?? "").trim().split("\n").filter(Boolean).at(-1) ?? "";
const minutes = (ms) => Math.round(ms / 60_000);
const lines = (s) => String(s).split("\n").map((l) => l.trim()).filter(Boolean);
/** Ids of the run record's graded Critical findings of `dim`: the ones no round may fix unattended. */
const gradedCriticals = (run, dim) =>
  (Array.isArray(run?.findings) ? run.findings : [])
    .filter((f) => f?.severity === "Critical" && GRADED_STATUSES.has(f.status) && Array.isArray(f.dimensions) && f.dimensions.includes(dim))
    .map((f) => f.id);
/** A call as it reads in a reason: `git push origin <branch>`, `gh pr create` — never `-C <dir>` or a PR body. */
function describe(cmd, args) {
  const shown = cmd === "git" && args[0] === "-C" ? args.slice(2) : args;
  return [cmd, ...shown.slice(0, cmd === "gh" ? 2 : 3)].join(" ");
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

/**
 * The driver's runner: like `makeRunner`, but each call is an asynchronous child process (its own process group), so the event loop keeps turning while
 * it runs: the heartbeat still ticks and SIGTERM is heard. A running call is killed with the sessions (`killSessions`) when the driver is told to stop.
 * Resolves `{ status, stdout, stderr }`; a spawn error or a timeout is status 1 with the reason as stderr. A group that ignores the timeout's SIGTERM is
 * sent SIGKILL after `graceMs`, so a stubborn child cannot hang the await.
 */
export function makeAsyncRunner(timeoutMs, { graceMs = 2000 } = {}) {
  return (cmd, args, opts = {}) =>
    new Promise((resolve) => {
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;
      let child;
      const done = (status, why = "") => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (child?.pid) liveSessions.delete(child.pid);
        resolve({ status, stdout, stderr: `${stderr}${why}` });
      };
      const timer = setTimeout(() => {
        timedOut = true;
        if (child?.pid) terminate(child.pid, graceMs);
      }, timeoutMs);
      try {
        child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], detached: true, ...opts });
      } catch (e) {
        return done(1, e.message);
      }
      if (child.pid) liveSessions.add(child.pid);
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.once("error", (e) => done(1, e.message));
      child.once("close", (code) => (timedOut ? done(1, `timed out after ${timeoutMs / 1000} s`) : done(code ?? 1)));
    });
}

export const realRunner = makeRunner(RUNNER_TIMEOUT_MS);

/** Pids of the sessions `realSpawnSession` has running; each is a process group leader (spawned `detached`), so one signal reaches its whole tree. */
const liveSessions = new Set();
const killGroup = (pid, signal = "SIGTERM") => {
  try {
    process.kill(-pid, signal);
  } catch {
    /* already gone */
  }
};
/** SIGTERM to a process group, then SIGKILL after `graceMs` if it is still one of ours and running (it leaves `liveSessions` when it exits). */
const terminate = (pid, graceMs) => {
  killGroup(pid);
  setTimeout(() => {
    if (liveSessions.has(pid)) killGroup(pid, "SIGKILL");
  }, graceMs).unref();
};
/** SIGTERM to every running session's and call's process group (SIGKILL after `graceMs`): what the driver does when it is told to stop. */
export function killSessions({ graceMs = 2000 } = {}) {
  for (const pid of liveSessions) terminate(pid, graceMs);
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

/**
 * One headless session, backlog-manager's dispatch line: `claude -p <prompt> --output-format stream-json --verbose --permission-mode auto
 * [--add-dir <addDir>] -n <name>` in `cwd`, stdout and stderr appended to `outFile` / `errFile`. `addDir` is the loop dir, outside `cwd`, where the
 * session writes its JSON report: named so that write is allowed rather than left to auto mode's judgement. Killed at `timeoutMs`; SIGKILL after `graceMs`
 * if the group ignores SIGTERM. Resolves
 * `{ status, timedOut, ended }`, plus `error` when the process could not start, exactly once (a spawn failure emits both `error` and `close`); never
 * rejects. `ended` is sessionEnd over the bytes this spawn appended to `outFile` (a replayed round appends to the same log), null when there are none.
 * `onSession(id)` is called once with the `session_id` of the stream-json `init` event, found by reading `outFile` as it grows (every `sessionPollMs`)
 * and once more at exit. `command` is a test seam.
 */
export function realSpawnSession({ prompt, cwd, name, outFile, errFile, timeoutMs, graceMs = 2000, addDir, command = "claude", onSession, sessionPollMs = 500 }) {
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
    const child = spawn(command, args, { cwd, stdio: ["ignore", out, err], detached: true });
    if (child.pid) liveSessions.add(child.pid);
    const rd = onSession ? fs.openSync(outFile, "r") : null; // `out` is append-only: the id is read through a second descriptor
    let partial = "";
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
        const chunks = (partial + buf.subarray(0, n).toString("utf8")).split("\n");
        partial = chunks.pop();
        for (const line of chunks) {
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
      if (child.pid) terminate(child.pid, graceMs);
    }, timeoutMs);
    const done = (status, error) => {
      if (settled) return;
      settled = true;
      liveSessions.delete(child.pid);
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
    child.once("close", (code) => done(code));
  });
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

// ---- the driver ----

/**
 * Runs (or resumes) the loop in `dir` to its end and returns the final loop.json. Never throws for a loop failure: those end `failed` or `stopped`
 * with a reason; throws only when loop.json itself cannot be read.
 * @param {{ dir: string, runner: Function, spawnSession: Function, install: Function, now?: () => number, sleep?: (ms: number) => Promise<void>,
 *   timeouts?: Partial<typeof TIMEOUTS>, pid?: number }} o
 */
export async function runLoop(o) {
  const { runner, spawnSession, install, now = Date.now, timeouts = {}, pid = process.pid, beatMs = 60_000 } = o;
  const every = o.every ?? ((fn, ms) => {
    const h = setInterval(fn, ms);
    h.unref?.();
    return () => clearInterval(h);
  });
  const rawSleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  // `abandon` sends SIGTERM (spec §7.7): the sessions' process groups are killed, and the next step the driver takes ends the loop `stopped`.
  let stopping = false;
  let wake;
  const woken = new Promise((r) => {
    wake = r;
  });
  const onTerm = () => {
    stopping = true;
    (o.killSessions ?? killSessions)();
    wake();
  };
  const guard = () => {
    if (stopping) throw new Halt("stopped", "abandoned while running");
  };
  const sleep = async (ms) => {
    await Promise.race([rawSleep(ms), woken]);
    guard();
  };
  const dir = path.resolve(o.dir);
  const t = { ...TIMEOUTS, ...timeouts };
  const read = readLoop(dir);
  if (read.error) throw new Error(read.error);
  const loop = read.loop;
  if (loop.outcome) return loop;

  const dim = loop.dimension;
  const logs = path.join(dir, "logs");
  fs.mkdirSync(logs, { recursive: true });
  /** Every write is also a heartbeat. */
  const save = () => {
    loop.beat = new Date(now()).toISOString();
    writeLoop(dir, loop);
  };
  let lastSession = null;
  const wtOf = (n) => path.join(dir, `wt-r${n}`);
  const branchOf = (n, kind) => `improve/${loop.loopId}/r${n}-${kind}`;
  let where = "start";
  let currentWt = null;
  let def = null;

  /** A git/gh call retried once on non-zero; a second failure ends the loop with the step and the error. */
  const call = async (cmd, args, opts = {}) => {
    guard();
    let r = await runner(cmd, args, opts);
    // A call killed by `abandon` fails: it ends the loop `stopped`, and no second child is started.
    if (r.status !== 0) guard();
    if (r.status !== 0) r = await runner(cmd, args, opts);
    if (r.status !== 0) guard();
    if (r.status !== 0) fail(`${where}: ${describe(cmd, args)} failed twice: ${lastLine(r.stderr || r.stdout) || `exit ${r.status}`}`);
    return r;
  };
  const git = async (cwd, ...args) => (await call("git", ["-C", cwd, ...args])).stdout;
  const gh = async (cwd, ...args) => (await call("gh", args, { cwd })).stdout;
  /** A git call whose non-zero exit is an answer, not an error (a merge that conflicts). */
  const probe = async (cwd, ...args) => {
    const r = await runner("git", ["-C", cwd, ...args]);
    guard();
    return r;
  };
  const onRemote = async (wt, branch) => Boolean((await git(wt, "ls-remote", "--heads", "origin", branch)).trim());
  /**
   * Deletes a merged round branch on the remote if it is still there. A repo with delete-on-merge removes it seconds after the merge, so it can vanish
   * between the look and the push: a refused delete is checked again, and a branch already gone is the outcome wanted, not a failure.
   */
  const deleteRemote = async (wt, branch) => {
    if (!(await onRemote(wt, branch))) return;
    if ((await probe(wt, "push", "origin", "--delete", branch)).status === 0) return;
    if (await onRemote(wt, branch)) await git(wt, "push", "origin", "--delete", branch);
  };

  const parseJson = (text, what) => {
    try {
      return JSON.parse(text);
    } catch {
      return fail(`${where}: ${what} is not JSON`);
    }
  };
  const readRecord = async (wt, ref, file) => parseJson(await git(wt, "show", `${ref}:audits/${file}`), `audits/${file} at ${ref}`);
  /** Paths under `audits/` that commits `from..to` change: a session's commits may never touch them, only `/audit` writes there. */
  const auditsTouched = async (wt, from, to) => lines(await git(wt, "diff", "--name-only", `${from}..${to}`, "--", "audits/"));
  const unmerged = async (wt) => lines(await git(wt, "diff", "--name-only", "--diff-filter=U"));

  const finish = (outcome, reason, extra = {}) => {
    loop.outcome = outcome;
    loop.reason = reason;
    if (extra.conflicts) loop.conflicts = extra.conflicts;
    loop.status = "done";
    delete loop.step;
    loop.endedAt = new Date(now()).toISOString();
    save();
  };

  /** Spawns a session and fails the loop when it ran past its timeout. */
  const session = async ({ prompt, cwd, name, log }) => {
    const started = now();
    const files = { outFile: path.join(logs, `${log}.jsonl`), errFile: path.join(logs, `${log}.err`) };
    const onSession = (id) => {
      lastSession = id;
      if (loop.step) loop.step.session = id;
      save();
    };
    const r = await spawnSession({ prompt, cwd, name, ...files, timeoutMs: t.sessionMs, addDir: dir, onSession });
    guard();
    if (loop.step) delete loop.step.session;
    save();
    if (r?.error) fail(`${where}: the session could not start: ${r.error}`);
    if (r?.timedOut || now() - started > t.sessionMs) fail(`${where}: session timed out after ${minutes(t.sessionMs)} min`);
    return r;
  };

  /**
   * A session left no valid report. A usage-limit stop is not a failure: it throws Limited for the round loop to wait out. Any other error the session
   * ended with is quoted after `what`, so the reason says why the report is missing.
   */
  const noReport = (r, what) => {
    if (isUsageLimit(r?.ended)) throw new Limited(r.ended);
    const why = r?.ended?.isError ? `; the session ended with an error: ${r.ended.text || r.ended.apiError || "unknown"}` : "";
    fail(`${where}: ${what}${why}`);
  };

  /**
   * A killed round's kept worktree, made ready to respawn its session (spec §6 Resume): uncommitted changes and the fix branch discarded, HEAD back
   * at the base. Returns the run record the local audits branch committed, or null when it has no such commit (the session starts at step 1); a
   * record-less audits branch is deleted too, so the respawned session creates it afresh.
   */
  const discardRound = async (n, wt, base) => {
    await git(wt, "reset", "--hard");
    await git(wt, "clean", "-fd");
    await git(wt, "switch", "--detach", base);
    const auditB = branchOf(n, "audit");
    const fixB = branchOf(n, "fix");
    const have = lines(await git(wt, "for-each-ref", "--format=%(refname:short)", `refs/heads/${auditB}`, `refs/heads/${fixB}`));
    if (have.includes(fixB)) await git(wt, "branch", "-D", fixB);
    if (!have.includes(auditB)) return null;
    const files = lines(await git(wt, "diff", "--name-only", base, auditB, "--", "audits/")).map((f) => f.replace(/^audits\//, ""));
    const run = files.find((f) => parseReportName(f)?.ext === "json") ?? null;
    if (!run) await git(wt, "branch", "-D", auditB);
    return run;
  };

  const openPr = async (wt, n, branch, text, lookup, footer = `_/improve loop \`${loop.loopId}\`, round ${n}._`) => {
    if (lookup) {
      const found = parseJson(await gh(wt, "pr", "list", "--head", branch, "--state", "all", "--json", "number,url"), "gh pr list")[0];
      if (found) return { number: found.number, url: found.url };
    }
    const body = `${text.body.trimEnd()}\n\n${footer}\n`;
    const url = lastLine(await gh(wt, "pr", "create", "--base", def, "--head", branch, "--title", text.title, "--body", body));
    const number = Number(/\/pull\/(\d+)/.exec(url)?.[1]);
    if (!number) fail(`${where}: gh pr create printed no PR URL`);
    return { number, url };
  };

  const viewPr = async (wt, number) =>
    parseJson(await gh(wt, "pr", "view", String(number), "--json", "state,mergeStateStatus,statusCheckRollup,headRefOid"), `gh pr view ${number}`);

  /** Files that conflict when origin/<default> is merged into the worktree's branch; the merge is always aborted. */
  const trialMerge = async (wt) => {
    await git(wt, "fetch", "origin");
    const m = await probe(wt, "merge", "--no-commit", "--no-ff", `origin/${def}`);
    const conflicts = m.status !== 0 ? await unmerged(wt) : [];
    await probe(wt, "merge", "--abort");
    return conflicts;
  };

  /**
   * A behind PR, updated locally (spec §5): fetch, merge origin/<default> into the branch, push. A conflict ends the loop with the PR left open, except on
   * a fix PR that has not had its resolve session (`resolve` "open"): then the merge is left in progress and the conflicted files are returned, for
   * `runResolve`. A second conflict on a fix PR (`resolve` "spent") ends the loop with the §4.6 string.
   */
  const updateBranch = async (wt, branch, kind, resolve) => {
    await git(wt, "fetch", "origin");
    const m = await probe(wt, "merge", "--no-edit", `origin/${def}`);
    if (m.status !== 0) {
      const conflicts = await unmerged(wt);
      if (resolve === "open" && conflicts.length) return conflicts;
      await probe(wt, "merge", "--abort");
      const named = conflicts.length ? ` (${conflicts.join(", ")})` : `: ${lastLine(m.stderr || m.stdout)}`;
      if (resolve === "spent" && conflicts.length) fail(`${where}: still conflicted after the resolve session${named}; PR left open`, { conflicts });
      fail(`${where}: merging origin/${def} into ${branch} conflicts${named}; PR left open`, { conflicts });
    }
    // Three-dot, so the audits PR files the default branch brought in with this merge are not the fix branch's own.
    const touched = kind === "fix" ? lines(await git(wt, "diff", "--name-only", `origin/${def}...${branch}`, "--", "audits/")) : [];
    if (touched.length) fail(`${where}: the fix commits change ${touched.join(", ")}; only /audit writes there; nothing pushed, PR left open`);
    await git(wt, "push", "origin", branch);
    return null;
  };

  /** Fails unless the audits branch's own changes (three-dot against the default branch, so merged-in default files do not count) are all under audits/. */
  const auditsOnly = async (wt, branch) => {
    const outside = lines(await git(wt, "diff", "--name-only", `origin/${def}...${branch}`)).filter((f) => !f.startsWith("audits/"));
    if (outside.length) fail(`${where}: the audits branch changes files outside audits/ (${outside.join(", ")}); nothing pushed, PR left open`);
  };

  /**
   * Whether the default branch has commits the audits branch lacks: `origin/<default>` (fetched by the caller) is not an ancestor of the branch. Chosen over
   * comparing merge-bases with a fetched tip because one exit code answers it, and GitHub's own state (green, behind) never has to be trusted for it.
   */
  const baseMoved = async (wt, branch) => (await probe(wt, "merge-base", "--is-ancestor", `origin/${def}`, branch)).status !== 0;

  /** The one `audits/*.json` report a branch adds over the default branch (a Measure whose measure.json names no run); null for none or several. */
  const addedRecord = async (wt, branch) => {
    const added = lines(await git(wt, "diff", "--name-only", "--diff-filter=A", `origin/${def}...${branch}`, "--", "audits/"));
    const names = added.map((f) => path.posix.basename(f)).filter((f) => f !== "coverage.json" && parseReportName(f)?.ext === "json");
    return names.length === 1 ? names[0] : null;
  };

  /**
   * One reconcile pass on an audits PR (spec 4.2): merge origin/<default> into the branch (a clean merge too, reconcile replaces the ledger), let
   * reconcile-land rebuild the record, state and ledger, commit, check the branch is audits-only, push. A conflict outside audits/ or a refusal ends
   * the loop with the PR left open. Returns the pushed head. `name` is the landing record's current file name.
   */
  const reconcileAudits = async (wt, branch, step, name) => {
    if ((step.reconciles ?? 0) >= MAX_RECONCILES) fail(`${where}: the default branch keeps moving (${MAX_RECONCILES} reconcile passes); PR left open`);
    step.reconciles = (step.reconciles ?? 0) + 1;
    save();
    await git(wt, "fetch", "origin");
    const landing = (await git(wt, "rev-parse", branch)).trim();
    // --no-commit --no-ff: even a clean merge stays in progress (MERGE_HEAD set) until the reconcile commit concludes it, so a driver killed between
    // the two resumes with the merge aborted (land's guard) instead of pushing a textual merge that reconcile-land never saw.
    const m = await probe(wt, "merge", "--no-commit", "--no-ff", `origin/${def}`);
    if (m.status !== 0) {
      const conflicts = await unmerged(wt);
      const outside = conflicts.filter((f) => !f.startsWith("audits/"));
      if (outside.length || !conflicts.length) {
        await probe(wt, "merge", "--abort");
        const named = outside.length ? ` outside audits/ (${outside.join(", ")})` : `: ${lastLine(m.stderr || m.stdout)}`;
        fail(`${where}: merging origin/${def} into ${branch} conflicts${named}; PR left open`, { conflicts });
      }
    }
    {
      const args = [RECONCILE, "--repo", wt, "--record", `audits/${name}`, "--default", `origin/${def}`, "--landing", landing];
      const r = await runner("node", args);
      guard();
      if (r.status !== 0) {
        await probe(wt, "merge", "--abort");
        const why = lastLine(r.stderr || r.stdout);
        fail(r.status === 1 ? `${where}: reconcile refused: ${why}; PR left open` : `${where}: reconcile failed (exit ${r.status}): ${why}; PR left open`);
      }
      const moved = /^record audits\/([^/\s]+)$/m.exec(r.stdout ?? "")?.[1];
      if (moved) {
        step.run = moved;
        save();
      }
    }
    // This commit concludes the merge (stopped on conflicts or held open by --no-commit) with what reconcile staged.
    const c = await probe(wt, "commit", "-m", `chore(audit): reconcile with ${def}`);
    if (c.status !== 0 && (await probe(wt, "status", "--porcelain", "--untracked-files=no")).stdout.trim()) {
      fail(`${where}: git commit failed: ${lastLine(c.stderr || c.stdout)}; PR left open`);
    }
    await auditsOnly(wt, branch);
    await git(wt, "push", "origin", branch);
    return (await git(wt, "rev-parse", branch)).trim();
  };

  /** The failing checks' logs into `file`: `gh run view <id> --log-failed` per GitHub Actions run, a pointer for any other check. */
  const writeCiLog = async (wt, view, file) => {
    const parts = [];
    const seen = new Set();
    for (const c of failingChecks(view)) {
      const id = /\/actions\/runs\/(\d+)/.exec(c.link ?? "")?.[1];
      if (!id) parts.push(`=== ${c.name}: not a GitHub Actions run, no log here; see ${c.link ?? "(no link)"}`);
      else if (!seen.has(id)) {
        seen.add(id);
        parts.push(`=== ${c.name} (run ${id})\n${await gh(wt, "run", "view", id, "--log-failed")}`);
      }
    }
    fs.writeFileSync(file, `${parts.join("\n\n")}\n`);
  };

  /** The one CI-fix session of a red fix PR. Pushes its commit only when ci-fix-r<n>.json is valid, `pass`, and the branch moved. */
  const runCiFix = async (n, wt, step, branch, pr, view) => {
    step.at = "ci-fix";
    step.ciFix = true;
    where = `round ${n} ci-fix (PR #${pr.number})`;
    save();
    const logFile = path.join(logs, `r${n}-ci.log`);
    await writeCiLog(wt, view, logFile);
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
    if (r.ciFix.round !== n) fail(`${where}: ci-fix-r${n}.json names round ${r.ciFix.round}; nothing pushed, PR left open`);
    if (r.ciFix.checks.result !== "pass") {
      const { command, tail } = r.ciFix.checks;
      fail(`${where}: the repo's checks still fail after the CI fix (${command}): ${lastLine(tail)}; nothing pushed, PR left open`);
    }
    const after = (await git(wt, "rev-parse", branch)).trim();
    if (after === before) fail(`${where}: the CI-fix session made no commit (${r.ciFix.note}); nothing pushed, PR left open`);
    const touched = await auditsTouched(wt, before, after);
    if (touched.length) fail(`${where}: the CI-fix commit changes ${touched.join(", ")}; nothing pushed, PR left open`);
    await git(wt, "push", "origin", branch);
    step.at = "pr-fix";
    delete step.ciBase;
    where = `round ${n} pr-fix (PR #${pr.number})`;
    save();
    return after;
  };

  /**
   * The one resolve session of a conflicted fix PR (spec §4.4). `started` says the default branch's merge is already in progress in the worktree (the
   * behind path left it so); otherwise the worktree is made clean and the merge begun here, which may also come out clean. Pushes only a valid `pass`
   * report whose merge is complete and whose branch changes nothing under audits/ (three-dot against the default branch, as the behind path's check).
   */
  const runResolve = async (n, wt, step, branch, pr, started) => {
    step.at = "resolve";
    step.resolved = true;
    where = `round ${n} resolve (PR #${pr.number})`;
    save();
    if (!started) {
      await probe(wt, "merge", "--abort");
      await git(wt, "reset", "--hard");
      await git(wt, "clean", "-fd");
      await git(wt, "fetch", "origin");
      await probe(wt, "merge", "--no-edit", `origin/${def}`);
    }
    const file = path.join(dir, `resolve-r${n}.json`);
    fs.rmSync(file, { force: true });
    const prompt = `/improve-round ${dim} resolve round ${n} loop ${dir}`;
    const ran = await session({ prompt, cwd: wt, name: `improve ${loop.loopId} r${n} resolve`, log: `r${n}-resolve` });
    const r = readResolve(file);
    if (r.error) noReport(ran, `no valid resolve-r${n}.json (${r.error}); nothing pushed, PR left open`);
    if (r.resolve.round !== n) fail(`${where}: resolve-r${n}.json names round ${r.resolve.round}; nothing pushed, PR left open`);
    if (r.resolve.checks.result !== "pass") {
      const { command, tail } = r.resolve.checks;
      fail(`${where}: the resolve session reports fail (${command}): ${lastLine(tail)}; nothing pushed, PR left open`);
    }
    // Unfinished: the merge still stopped, or the session aborted it and the default branch is not in the branch.
    if ((await probe(wt, "rev-parse", "-q", "--verify", "MERGE_HEAD")).status === 0 || (await baseMoved(wt, branch))) {
      fail(`${where}: the resolve session left the merge unfinished; nothing pushed, PR left open`);
    }
    const touched = lines(await git(wt, "diff", "--name-only", `origin/${def}...${branch}`, "--", "audits/"));
    if (touched.length) fail(`${where}: the resolve session changed audits/ (${touched.join(", ")}); nothing pushed, PR left open`);
    await git(wt, "push", "origin", branch);
    step.at = "pr-fix";
    where = `round ${n} pr-fix (PR #${pr.number})`;
    save();
    return (await git(wt, "rev-parse", branch)).trim();
  };

  /**
   * Fast-forwards the registered checkout's default branch after a merge (spec §7.4), only when that checkout has it checked out with no change to a
   * tracked file (untracked files cannot be overwritten by a fast-forward, which refuses then) and `git merge --ff-only origin/<default>` succeeds
   * after a fetch. Otherwise the checkout is left alone. Returns whether it moved to origin/<default>; never fails the loop.
   */
  const pullDefault = async () => {
    const repo = loop.repo;
    if (lastLine((await probe(repo, "symbolic-ref", "--short", "-q", "HEAD")).stdout) !== def) return false;
    const status = await probe(repo, "status", "--porcelain", "--untracked-files=no");
    if (status.status !== 0 || status.stdout.trim()) return false;
    if ((await probe(repo, "fetch", "origin")).status !== 0) return false;
    return (await probe(repo, "merge", "--ff-only", `origin/${def}`)).status === 0;
  };

  /**
   * The last window (spec 4.2): after an audits PR is squash-merged, the default branch may have moved again before GitHub merged it, leaving a stale
   * `state` block or a ledger missing entries. Checked at the fetched tip (not the squash commit: another run may have landed since, and its entries must
   * survive) on a worktree made from that tip, so `mergeSides` hashes the tip's files: the stored-block test (`storedState`) over every report there, and
   * `mergeSides(tip ledger, PR-head ledger)` equal to the tip's ledger. Either off: reconcile on a fresh branch from the tip, landing record `name`, the PR
   * head the driver pushed as the landing side; commit only what it staged; ship it through `land` (which does not check its own merge, so the repair is
   * one level deep). Records `step.checked` only after all of it ran; a driver killed before that runs it again on resume.
   */
  const repairLastWindow = async ({ n, wt, step, branch, name: given, repairBranch }) => {
    // A Measure with no run, resumed after its merge, names its record from the branch (three-dot, which the squash merge does not change).
    const name = given ?? (await addedRecord(wt, branch));
    if (!name) {
      // Nothing names the landing record (none or several reports added), so there is nothing to reconcile from.
      step.checked = true;
      save();
      return;
    }
    const rwt = path.join(dir, `wt-r${n}-reconcile`);
    await git(wt, "fetch", "origin");
    const tip = (await git(wt, "rev-parse", `origin/${def}`)).trim();
    const head = (await git(wt, "rev-parse", branch)).trim();
    if (fs.existsSync(rwt)) await git(loop.repo, "worktree", "remove", "--force", rwt);
    await git(loop.repo, "worktree", "prune");
    await git(loop.repo, "worktree", "add", "--detach", rwt, tip);
    // Once the repair commit exists (step.repair), a resume ships that branch: it may already be pushed, with its PR open but not yet recorded.
    const resumed = Boolean(step.repair);
    if (!resumed) {
      const showAt = async (ref, file) => {
        const r = await probe(rwt, "show", `${ref}:audits/${file}`);
        return r.status === 0 ? r.stdout : null;
      };
      const records = [];
      for (const f of lines(await git(rwt, "ls-tree", "--name-only", tip, "audits/")).map((x) => path.posix.basename(x))) {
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
          return fail(`${where}: audits/coverage.json at ${ref} is not JSON; the PR is already merged, nothing repaired`);
        }
      };
      const tipLedger = await ledgerAt(tip);
      let merged;
      try {
        merged = mergeSides(rwt, tipLedger, await ledgerAt(head));
      } catch (err) {
        if (!(err instanceof Refusal)) throw err;
        fail(`${where}: reconcile refused: ${err.message}; the PR is already merged, nothing repaired`);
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
        fail(`${where}: ${what}: ${why}; the PR is already merged, nothing repaired`);
      }
      if (!lines(await git(rwt, "diff", "--cached", "--name-only")).length) {
        await git(loop.repo, "worktree", "remove", "--force", rwt);
        step.checked = true;
        save();
        return;
      }
      await git(rwt, "commit", "-m", `chore(audit): reconcile ${name} onto ${def}`);
      step.repair = { prs: { audit: null, fix: null } };
      save();
    }
    await land({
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
    });
    await git(loop.repo, "worktree", "remove", "--force", rwt);
    step.checked = true;
    save();
  };

  /**
   * Pushes `branch`, opens its PR (or picks up the recorded one), waits for every check and squash-merges it; deletes the remote branch when GitHub
   * kept it. `resumedAt` is the step the loop was resumed at, when this PR's phase is where it was killed.
   */
  const land = async ({
    n, wt, step, kind, text, resumedAt, branch = branchOf(n, kind), footer, lookup = resumedAt === `pr-${kind}`,
    label = `round ${n} pr-${kind}`, onGreen, record, repairBranch = branchOf(n, "reconcile"), checkWindow = true,
  }) => {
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
      if (kind === "audit") await auditsOnly(wt, branch);
      await git(wt, "push", "origin", branch);
      expectHead = (await git(wt, "rev-parse", branch)).trim();
      pr = await openPr(wt, n, branch, text, lookup, footer);
      step.prs[kind] = pr;
      save();
      await sleep(t.pollMs);
    }
    where = `${label} (PR #${pr.number})`;
    let ciUsed = step.ciFix === true;
    let resumeCiFix = kind === "fix" && resumedAt === "ci-fix";
    let resumeResolve = kind === "fix" && resumedAt === "resolve";
    let deadline = now() + t.checkMs;
    // When the PR's rollup first read empty (`none`) in the current unbroken run of empty reads; any other state, a stale head or a push resets it.
    let noneSince = null;
    // The landing record's name as the last pre-merge look found it (a Measure with no run names it only there).
    let named = record ?? null;
    const pushed = async (head) => {
      expectHead = head;
      deadline = now() + t.checkMs;
      noneSince = null;
      await sleep(t.pollMs);
    };
    for (;;) {
      const view = await viewPr(wt, pr.number);
      let state = classifyPr(view);
      // Right after a push GitHub may still report the old head's checks: until the PR's head is the pushed commit, it is pending.
      const stale = expectHead && typeof view?.headRefOid === "string" && view.headRefOid !== expectHead;
      if (stale && state !== "merged" && state !== "closed") state = "pending";
      if (state === "none") {
        noneSince ??= now();
        if (now() - noneSince >= t.noChecksMs) {
          fail(`${where}: no checks reported after ${minutes(t.noChecksMs)} min; the repo runs no CI on this PR, so it cannot go green; PR left open`);
        }
      } else noneSince = null;
      if (state === "merged") break;
      if (state === "closed") throw new Halt("stopped", `${where}: closed by someone else, not merged`);
      // An audits PR is reconciled onto a moved default branch whatever GitHub says (even green: two loops' ledgers merge clean and still clobber).
      if (kind === "audit" && ["green", "behind", "conflicted"].includes(state)) {
        // A Measure whose measure.json names no run reconciles the one report its branch adds; with none or several it merges as it always did.
        await git(wt, "fetch", "origin");
        // A driver killed after a reconcile commit but before its push leaves the branch ahead of the remote, where origin/<default> is already an
        // ancestor, so "moved" reads false: push what is local first (audits-only checked), and the checks then run on the pushed head.
        const ahead = await probe(wt, "rev-list", "--count", `origin/${branch}..${branch}`);
        if (ahead.status === 0 && Number(ahead.stdout.trim()) > 0) {
          await auditsOnly(wt, branch);
          await git(wt, "push", "origin", branch);
          await pushed((await git(wt, "rev-parse", branch)).trim());
          continue;
        }
        const name = recordName(step, record ?? (await addedRecord(wt, branch)));
        named = name ?? named;
        if (name && (await baseMoved(wt, branch))) {
          await pushed(await reconcileAudits(wt, branch, step, name));
          continue;
        }
      }
      const resolve = kind !== "fix" ? undefined : !step.resolved || resumeResolve ? "open" : "spent";
      if (state === "conflicted") {
        if (resolve === "open") {
          resumeResolve = false;
          await pushed(await runResolve(n, wt, step, branch, pr, false));
          continue;
        }
        const conflicts = await trialMerge(wt);
        const named = conflicts.length ? ` (${conflicts.join(", ")})` : "";
        const what = resolve === "spent" ? "still conflicted after the resolve session" : "GitHub reports conflicts";
        fail(`${where}: ${what}${named}; PR left open`, { conflicts });
      }
      if (state === "behind") {
        if (await updateBranch(wt, branch, kind, resolve)) {
          resumeResolve = false;
          await pushed(await runResolve(n, wt, step, branch, pr, true));
          continue;
        }
        // A clean update: the conflict the killed resolve session was resuming is gone, so a later one is a new conflict after the resolve step.
        resumeResolve = false;
        await pushed((await git(wt, "rev-parse", branch)).trim());
        continue;
      }
      if (state === "red") {
        const names = failingChecks(view).map((c) => c.name).join(", ");
        if (kind === "audit") fail(`${where}: check red on the audits PR (${names}); its files are never edited, so nothing to fix; PR left open`);
        if (ciUsed && !resumeCiFix) fail(`${where}: still red after one CI fix (${names}); PR left open`);
        ciUsed = true;
        resumeCiFix = false;
        await pushed(await runCiFix(n, wt, step, branch, pr, view));
        continue;
      }
      if (state === "green") {
        // `onGreen` may keep the PR open (the Measure form with auto-merge off) or mark the merge step before it happens.
        if ((await onGreen?.(pr)) === "opened") return "opened";
        // Never --auto: GitHub auto-merge would merge past a red non-required check; the driver merges only after it saw every check green.
        await gh(wt, "pr", "merge", String(pr.number), "--squash");
        break;
      }
      if (now() >= deadline) fail(`${where}: checks timed out after ${minutes(t.checkMs)} min; PR left open`);
      await sleep(t.pollMs);
    }
    await deleteRemote(wt, branch);
    pr.pulled = await pullDefault();
    save();
    if (kind === "audit" && checkWindow && step.checked !== true) {
      await repairLastWindow({ n, wt, step, branch, name: recordName(step, named), repairBranch });
    }
    return "merged";
  };

  /**
   * The Measure form's driver path (spec board-run §7.1): the audits PR alone. Pushes `measure/<loopId>` (committed by the session in worktree wt-r1), opens
   * the PR from measure.json, waits for every check, squash-merges when green and the repo allows auto-merge, fast-forwards the checkout, ends `merged`.
   * Auto-merge off: green ends `opened`, the PR left for the owner. A red check ends `failed`: an audits PR has nothing to fix.
   */
  const runMeasure = async () => {
    const wt = wtOf(1);
    currentWt = wt;
    const branch = `measure/${loop.loopId}`;
    where = "measure pr-audit";
    const m = readMeasure(path.join(dir, "measure.json"));
    if (m.error) fail(`${where}: no valid measure.json (${m.error})`);
    const step = (loop.step ??= { at: "pr-audit", prs: {} });
    step.prs ??= {};
    loop.status = "merging";
    save();
    if (!fs.existsSync(wt)) {
      await git(loop.repo, "worktree", "prune");
      await git(loop.repo, "worktree", "add", wt, branch);
    }
    const landed = await land({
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
    loop.rounds.push({ n: 1, ...(run ? { run } : {}), dims: loop.dims, prs: { audit: pr }, ...(lastSession ? { session: lastSession } : {}) });
    finish(opened ? "opened" : "merged", opened ? `the audits PR #${pr.number} is open for you to merge: this repo does not allow auto-merge` : `the audits PR #${pr.number} merged`);
    // Best effort, as a round's: a leftover worktree or local branch costs disk, not correctness.
    if (fs.existsSync(wt)) await runner("git", ["-C", loop.repo, "worktree", "remove", "--force", wt]);
    await runner("git", ["-C", loop.repo, "branch", "-D", branch]);
    currentWt = null;
  };

  /** One round, from its session (or the step it was killed at) to its measurement. */
  const playRound = async ({ n, final, pending, resume }) => {
    const wt = wtOf(n);
    currentWt = wt;
    lastSession = null;
    const step = resume ? { ...resume } : { round: n, at: "session", ...(final ? { final: true, pending } : {}) };
    step.prs ??= { audit: null, fix: null };
    loop.step = step;
    const resumedAt = resume?.at ?? null;
    const setAt = (at, status) => {
      step.at = at;
      loop.status = status;
      where = `round ${n} ${at}`;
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
        resumeAudit = await discardRound(n, wt, step.base);
      } else {
        if (fs.existsSync(wt)) await git(loop.repo, "worktree", "remove", "--force", wt);
        await git(loop.repo, "fetch", "origin");
        await git(loop.repo, "worktree", "add", "--detach", wt, `origin/${def}`);
        step.base = (await git(wt, "rev-parse", "HEAD")).trim();
        save();
      }
      const inst = await install(wt);
      guard();
      if (inst?.status !== 0) fail(`${where}: dependency install failed in ${wt}: ${lastLine(inst?.stderr || inst?.stdout) || `exit ${inst?.status}`}`);
      fs.rmSync(roundFile, { force: true });
      const prompt = [
        `/improve-round ${dim} round ${n} of ${loop.maxRounds} target ${loop.target.score} read ${readPctOf(loop)} loop ${dir}`,
        prev && `prev ${prev}`,
        final && "final",
        resumeAudit && `resume-audit ${resumeAudit}`,
      ]
        .filter(Boolean)
        .join(" ");
      ran = await session({ prompt, cwd: wt, name: `improve ${loop.loopId} r${n}`, log: `r${n}` });
    } else {
      loop.status = "merging";
      where = `round ${n} ${step.at}`;
      save();
    }

    const got = readRound(roundFile);
    if (got.error) noReport(ran, `the session left no valid round.json (${got.error})`);
    const round = got.round;
    if (round.round !== n) fail(`${where}: round-${n}.json names round ${round.round}`);
    if (round.checks?.result === "fail") fail(`${where}: the repo's checks fail (${round.checks.command}): ${lastLine(round.checks.tail)}`);
    // Re-checked here, whatever the session decided: a record that measured nothing for the dimension ends the loop before any PR.
    const auditRef = round.prs.audit ? branchOf(n, "audit") : step.base;
    const run = await readRecord(wt, auditRef, recordName(step, round.run));
    const score = dimScore(run, dim);
    if (score === null) fail(`${where}: no score for ${dim} in ${recordName(step, round.run)}`);
    // A reached the record does not bear out is a session error, not a stop: the driver verifies it rather than override it.
    if (round.stop === "reached" && score < loop.target.score) {
      fail(`${where}: round-${n}.json says reached, but ${round.run} scores ${score} for ${dim}, below the target ${loop.target.score}; nothing pushed`);
    }
    // The same check on the read share: reached needs a firm share, provisional a score at the target on a thin one. Both through read-share.mjs.
    const readPct = readPctOf(loop);
    const share = dimReadShare(run, dim);
    const thin = isProvisional(share, readPct);
    const shareText = share === null ? `${dim} has no coverage ledger` : `${shownPct(share)}% of ${dim}'s files are read`;
    if (round.stop === "reached" && thin) {
      fail(`${where}: round-${n}.json says reached, but ${round.run} is provisional: ${shareText} (firm at ${readPct}%); nothing pushed`);
    }
    if (round.stop === "provisional" && score < loop.target.score) {
      fail(`${where}: round-${n}.json says provisional, but ${round.run} scores ${score} for ${dim}, below the target ${loop.target.score}; nothing pushed`);
    }
    if (round.stop === "provisional" && !thin) {
      fail(`${where}: round-${n}.json says provisional, but ${round.run} reads ${shownPct(share)}% of ${dim}'s files, firm at ${readPct}%; nothing pushed`);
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
        fail(`${where}: ${ids} in ${round.run} is not recorded skipped with stop needs-human, yet the round has fix commits; nothing pushed`);
      }
      // Checked before the fix PR's first push only: once pushed, a local update merge brings the merged audits PR's files into the branch.
      if (!step.prs.fix) {
        const touched = await auditsTouched(wt, step.base, branchOf(n, "fix"));
        if (touched.length) fail(`${where}: the fix commits change ${touched.join(", ")}; only /audit writes there; nothing pushed`);
      }
    }

    const order = { session: 0, "pr-audit": 1, "pr-fix": 2, "ci-fix": 2, resolve: 2 };
    if (round.prs.audit && order[step.at] <= 1) {
      setAt("pr-audit", "merging");
      await land({ n, wt, step, kind: "audit", text: round.prs.audit, resumedAt, record: round.run });
    }
    if (fixText && fixCommits > 0) {
      if (step.at !== "ci-fix" && step.at !== "resolve") setAt("pr-fix", "merging");
      await land({ n, wt, step, kind: "fix", text: fixText, resumedAt });
    }

    loop.status = "measuring";
    where = `round ${n} measuring`;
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
      ...(lastSession ? { session: lastSession } : {}),
      ...(final ? { final: true } : {}),
    };
    return { round, fixCommits, entry, share };
  };

  /** Best effort once the round's state is saved: a leftover worktree or local branch costs disk, not correctness. */
  const cleanup = async (n) => {
    const quiet = async (args) => (await runner("git", args)).status === 0 || (await runner("git", args));
    if (fs.existsSync(wtOf(n))) await quiet(["-C", loop.repo, "worktree", "remove", "--force", wtOf(n)]);
    const refs = [branchOf(n, "audit"), branchOf(n, "fix")].map((b) => `refs/heads/${b}`);
    const local = lines((await runner("git", ["-C", loop.repo, "for-each-ref", "--format=%(refname:short)", ...refs])).stdout ?? "");
    if (local.length) await quiet(["-C", loop.repo, "branch", "-D", ...local]);
    currentWt = null;
  };

  const reasonOf = (outcome, { round, fixCommits, entry, share }, n) => {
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
  };

  /**
   * Waits out a usage limit (bug #156): saves `step.waitUntil`, sleeps until then (an abandon still wakes it), and clears it. Fails the loop instead when
   * the reset is unknown, more than `limitWaitMs` away, or this is wait number `limitWaits + 1`.
   */
  const waitOutLimit = async (ended, nth) => {
    const kind = [ended.limitType, ended.resetsAt !== null && `resets ${new Date(ended.resetsAt).toISOString()}`].filter(Boolean).join(", ");
    const why = `${where}: usage limit reached${kind ? ` (${kind})` : ""}: ${ended.text || ended.apiError}`;
    if (ended.resetsAt === null || ended.resetsAt - now() > t.limitWaitMs) fail(why);
    if (nth > t.limitWaits) fail(`${why}; already waited ${t.limitWaits} times in this loop`);
    const until = ended.resetsAt + t.limitMarginMs;
    loop.step.waitUntil = new Date(until).toISOString();
    save();
    await sleep(Math.max(0, until - now()));
    delete loop.step.waitUntil;
    save();
  };

  loop.pid = pid;
  // A resumed loop's step may name the session of the driver that died, or the usage-limit wait it died in (the replay runs at once).
  if (loop.step) {
    delete loop.step.session;
    delete loop.step.waitUntil;
  }
  save();
  process.on("SIGTERM", onTerm);
  // The beat also ticks while the driver only waits on a session or a check.
  const stopBeat = every(() => {
    if (!loop.outcome) save();
  }, beatMs);
  try {
    def = parseJson(await gh(loop.repo, "repo", "view", "--json", "defaultBranchRef"), "gh repo view")?.defaultBranchRef?.name;
    if (!def) fail("start: gh repo view named no default branch");
    if (loop.kind === "measure") {
      await runMeasure();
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
        res = await playRound({ n, final, pending, resume });
      } catch (e) {
        if (!(e instanceof Limited)) throw e;
        limitWaits += 1;
        await waitOutLimit(e.ended, limitWaits);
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
        finish(outcome, reasonOf(outcome, res, n));
        await cleanup(n);
        return loop;
      }
      if (needsFinalAudit) {
        pending = outcome;
        final = true;
      }
      loop.step = { round: n + 1, at: "session", ...(final ? { final: true, pending } : {}) };
      loop.status = "round";
      save();
      await cleanup(n);
      n += 1;
    }
  } catch (e) {
    const halt = e instanceof Halt ? e : new Halt("failed", `${where}: ${e?.message ?? e}`);
    const kept = currentWt && fs.existsSync(currentWt) ? `; worktree kept at ${currentWt}` : "";
    finish(halt.outcome, `${halt.message}${kept}`, halt.extra);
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
