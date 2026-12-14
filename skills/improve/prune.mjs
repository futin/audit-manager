// The retention rule on AM_HOME (docs/subsystems/improve-json.md, "Retention"): which ended runs are old enough to go, and their removal. A run is a launch
// record and its loop directory, removed together. `planPrune` only reads; `applyPrune` deletes. loop.mjs runs both: `prune`, and before a driver is spawned.
import fs from "node:fs";
import path from "node:path";

import { launchesDir, listLaunches, listLoops, liveness, pairLoop } from "../audit/launch-record.mjs";

const DAY = 24 * 60 * 60_000;

/**
 * @typedef {{ id: string, repo: string, launchFiles: string[], loopDir: string | null, worktrees: string[] }} Unit one run
 * @typedef {{ id: string, repo: string, reason: string }} Kept
 */

const lastLine = (s) => String(s ?? "").trim().split("\n").filter(Boolean).at(-1) ?? "";
const newerThan = (id) => `newer than kept run ${id}`;

/**
 * Throws when `dir` exists and cannot be listed. The listings below read such a directory as empty, which the board can live with; here a loop whose record
 * could not be seen would look like one nobody claims, and go.
 */
function mustList(dir) {
  try {
    fs.readdirSync(dir);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
}

/**
 * One repo's runs as the board pairs them (collectRuns in server/src/launches/run-view.ts): each launch record with its loop, then the loops no record
 * claims. Records that share a loop are one run here, since they can only go together.
 */
function runsOf(launches, loops) {
  const claimed = new Set();
  const byLoop = new Map();
  const runs = [];
  for (const { file, record } of launches) {
    const loop = pairLoop(record, loops);
    if (record.loopId) claimed.add(record.loopId);
    if (loop) claimed.add(loop.loopId);
    let run = loop && byLoop.get(loop.loopId);
    if (!run) {
      run = { id: record.launchId ?? path.basename(file, ".json"), loop, records: [] };
      runs.push(run);
      if (loop) byLoop.set(loop.loopId, run);
    }
    run.records.push({ file, record });
  }
  for (const loop of loops) if (!claimed.has(loop.loopId)) runs.push({ id: loop.loopId, loop, records: [] });
  return runs;
}

/** When the run started, the board's ordering key; of several records the latest, so a run counts as newer than every run any of its records shadows. */
const startOf = ({ loop, records }) => {
  const stamps = records.map(({ record }) => record.startedAt ?? loop?.startedAt);
  return (records.length ? stamps : [loop.startedAt]).filter((s) => typeof s === "string").sort().at(-1) ?? "";
};

/** The latest parseable timestamp of the run's files, in ms; null when there is none. */
function lastActivity({ loop, records }) {
  const stamps = records.flatMap(({ record }) => [record.updatedAt, record.startedAt, record.beat]).concat(loop?.endedAt, loop?.beat, loop?.startedAt);
  const times = stamps.filter((s) => typeof s === "string").map((s) => Date.parse(s)).filter((t) => !Number.isNaN(t));
  return times.length ? Math.max(...times) : null;
}

/** Why the run stays, or null when nothing holds it. */
function holdOf(run, worktrees, { now, days, withWorktrees }) {
  const launches = run.records.length ? run.records.map((r) => r.record) : [{ status: "started", loopId: run.loop.loopId }];
  if (launches.some((launch) => liveness({ launch, loop: run.loop, now }).state === "live")) return "still running";
  if (run.loop && !run.loop.outcome) return "unfinished: run loop.mjs resume or abandon on it";
  const last = lastActivity(run);
  if (last === null) return "no readable timestamp";
  if (last >= now.getTime() - days * DAY) return `ended within ${days} days`;
  if (!withWorktrees && worktrees.length) return "kept worktree: run loop.mjs prune to remove it";
  return null;
}

/**
 * The runs of every repo to remove, and those kept with the reason. Per repo, oldest start first, removal stops at the first run that stays: the board gives
 * a dimension's box to its newest run, dismissed or not, so removing a run newer than a kept one would bring back a box the user had moved past.
 * Files the listings skip (unreadable, another schema, a directory with no loop.json) are no run and are never touched.
 * @param {{ home: string, now: Date, days: number, withWorktrees: boolean }} o `withWorktrees` also plans runs that still have a worktree
 * @returns {{ remove: Unit[], keep: Kept[] }}
 */
export function planPrune({ home, now, days, withWorktrees }) {
  mustList(launchesDir(home));
  mustList(path.join(home, "improve"));
  const repos = new Map();
  const of = (repo) => repos.get(repo) ?? repos.set(repo, { launches: [], loops: [], dirs: new Map() }).get(repo);
  for (const l of listLaunches(home).launches) if (typeof l.record.repo === "string") of(l.record.repo).launches.push(l);
  for (const { id, file, loop } of listLoops(home)) {
    if (typeof loop.repo !== "string") continue;
    const group = of(loop.repo);
    group.loops.push({ ...loop, loopId: id });
    group.dirs.set(id, path.dirname(file));
  }
  const remove = [];
  const keep = [];
  for (const [repo, { launches, loops, dirs }] of repos) {
    let held = null;
    const runs = runsOf(launches, loops).map((run) => ({ run, start: startOf(run) })).sort((a, b) => a.start.localeCompare(b.start));
    for (const { run } of runs) {
      const loopDir = run.loop ? dirs.get(run.loop.loopId) : null;
      const worktrees = loopDir ? fs.readdirSync(loopDir).filter((n) => n.startsWith("wt-r")).sort().map((n) => path.join(loopDir, n)) : [];
      const reason = held !== null ? newerThan(held) : holdOf(run, worktrees, { now, days, withWorktrees });
      if (reason === null) {
        remove.push({ id: run.id, repo, launchFiles: run.records.map((r) => r.file), loopDir, worktrees });
        continue;
      }
      held ??= run.id;
      keep.push({ id: run.id, repo, reason });
    }
  }
  return { remove, keep };
}

/** Only a path that is certainly not there: a repo that cannot be read for another reason goes to git, which refuses, and the run stays. */
function isGone(dir) {
  try {
    return !fs.statSync(dir).isDirectory();
  } catch (e) {
    return e.code === "ENOENT" || e.code === "ENOTDIR";
  }
}

/** Removes one run's worktrees, loop directory, records and their locks, in that order; the reason it stays when git refuses a worktree, else null. */
function removeUnit(unit, { runner, rm }) {
  for (const wt of unit.worktrees) {
    if (isGone(unit.repo)) {
      rm(wt);
      continue;
    }
    // Never --force: a worktree git calls dirty is a failed loop's evidence.
    const r = runner("git", ["-C", unit.repo, "worktree", "remove", wt]);
    if (r.status !== 0) return `git worktree remove refused: ${lastLine(r.stderr) || `exit ${r.status}`}`;
  }
  if (unit.loopDir) rm(unit.loopDir);
  for (const file of unit.launchFiles) {
    rm(file);
    rm(`${file}.lock`);
  }
  return null;
}

/**
 * Carries out a plan. A run whose worktree git refuses to remove, or whose deletion throws, stays with that reason, and so does every later run of its repo
 * (the same stop as planPrune's).
 * @param {{ remove: Unit[], keep: Kept[] }} plan
 * @param {{ runner: (cmd: string, args: string[]) => { status: number | null, stderr?: string }, rm?: (target: string) => void }} deps
 * @returns {{ removed: Unit[], kept: Kept[] }}
 */
export function applyPrune(plan, { runner, rm = (target) => fs.rmSync(target, { recursive: true, force: true }) }) {
  const removed = [];
  const failed = [];
  const held = new Map();
  for (const unit of plan.remove) {
    let reason;
    if (held.has(unit.repo)) reason = newerThan(held.get(unit.repo));
    else {
      try {
        reason = removeUnit(unit, { runner, rm });
      } catch (e) {
        reason = `remove failed: ${e?.message ?? e}`;
      }
    }
    if (reason === null) {
      removed.push(unit);
      continue;
    }
    if (!held.has(unit.repo)) held.set(unit.repo, unit.id);
    failed.push({ id: unit.id, repo: unit.repo, reason });
  }
  return { removed, kept: [...failed, ...plan.keep] };
}
