// The retention rule on AM_HOME (docs/subsystems/improve-json.md, "Retention"): which ended runs are old enough to go, and their removal. A run is a launch
// record and its loop directory, removed together. A stray is a loop directory with a worktree and no readable loop.json, so no run: a Measure that stopped
// early. `planPrune` only reads; `applyPrune` deletes. loop.mjs runs both: `prune`, and before a driver is spawned.
import fs from "node:fs";
import path from "node:path";

import { launchesDir, listLaunches, listLoops, liveness, pairLoop } from "../audit/launch-record.mjs";

const DAY = 24 * 60 * 60_000;

/**
 * @typedef {{ id: string, repo: string, launchFiles: string[], loopDir: string | null, worktrees: string[], keys: string[] }} Unit one run; `keys` the boxes
 *   it claims (boxKeys)
 * @typedef {{ id: string, repo: string, reason: string }} Kept
 * @typedef {{ dir: string, worktrees: string[], old: boolean, reason: string | null }} Stray `old`: nothing in it was written within the window; `reason` why
 *   it stays, null when it goes
 * @typedef {{ remove: Unit[], keep: Kept[], winners: Record<string, Record<string, string[]>>, strays: Stray[] }} Plan `winners`: per repo, the runs each box
 *   key keeps (repoBox)
 */

/** Why the automatic prune leaves a stray the manual one would remove. */
export const STRAY_LEFT = "no loop.json: run loop.mjs prune to remove it";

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
 * The boxes a run claims on the board, mirroring `touched` and `isSummary` in `buildRunView` (server/src/launches/run-view.ts; re-derived here because
 * skills/ cannot import server/ or shared/). Every run claims `repo`, the repo box (`repoBox` says which runs win it). An Improve claims its dimension, a
 * Measure its `dims`, a typed audit nothing more. A Measure whose dims are unknown (a whole-repo one) is a wildcard: it claims `*` and is given every
 * dimension the repo's other runs claim by `planPrune`. `summary` is a Measure of several or unknown dims, whose box the board draws as the repo box;
 * `dismissed` is every record of the run dismissed.
 */
function boxKeys({ loop, records }) {
  const keys = new Set(["repo"]);
  let wildcard = false;
  let summary = false;
  const launches = records.length ? records.map((r) => r.record) : [{}];
  for (const launch of launches) {
    if (launch.kind === "audit") continue;
    if (launch.kind === "measure" || loop?.kind === "measure") {
      const list = loop?.dims ?? launch.dims;
      if (Array.isArray(list)) for (const d of list) typeof d === "string" && keys.add(d);
      else wildcard = true;
      if (!Array.isArray(list) || list.length > 1) summary = true;
      continue;
    }
    const dim = loop?.dimension ?? launch.dim;
    if (typeof dim === "string" && dim) keys.add(dim);
  }
  return { keys, wildcard, summary, dismissed: launches.every((l) => l.dismissedAt) };
}

/**
 * The runs that win the repo box, newest start last in `runs`. The board gives it to the newest run when that is an undismissed typed audit, else to the
 * newest undismissed summary Measure that still wins a dimension (`buildRunView`). So: the newest run, and — unless it is such an audit — each undismissed
 * summary from the newest down to the first that wins a dimension, a wildcard that wins only `*` counting as a maybe (it may win a dimension no other run
 * claims). Keeping these keeps the repo box where it is: every other dimension box a kept run claims keeps its winner.
 */
function repoBox(runs, boxes) {
  const newest = runs.at(-1);
  if (!newest) return [];
  const out = [newest.run.id];
  if (newest.run.records.some(({ record }) => record.kind === "audit" && !record.dismissedAt)) return out;
  const wins = new Map();
  for (const [key, id] of Object.entries(boxes)) if (key !== "repo") wins.set(id, [...(wins.get(id) ?? []), key]);
  for (const { run, summary, dismissed } of [...runs].reverse()) {
    const won = wins.get(run.id) ?? [];
    if (!summary || dismissed || !won.length) continue;
    if (!out.includes(run.id)) out.push(run.id);
    if (won.some((key) => key !== "*")) break;
  }
  return out;
}

/**
 * Grows `retained` (run id → the held run that keeps it) to its closure: while a retained run claims a box whose winner, the newest run claiming it, is not
 * retained, that winner is retained too, for the same held run (the repo box can have more than one: repoBox). Removing only runs outside it never changes the winner of a box a retained run claims.
 * @param {Map<string, string>} retained
 * @param {string[]} from the newly retained ids to start from
 * @param {(id: string) => Iterable<string>} keysOf
 * @param {Record<string, string[]>} winners
 * @returns {string[]} the ids it added, in the order it added them
 */
function close(retained, from, keysOf, winners) {
  const added = [];
  const queue = [...from];
  while (queue.length) {
    const id = queue.shift();
    for (const key of keysOf(id)) {
      for (const winner of winners[key] ?? []) {
        if (retained.has(winner)) continue;
        retained.set(winner, retained.get(id));
        added.push(winner);
        queue.push(winner);
      }
    }
  }
  return added;
}

const worktreesOf = (dir, entries) => entries.filter((n) => n.startsWith("wt-r")).sort().map((n) => path.join(dir, n));

/**
 * The loop directories outside `known` (the ids of the readable loops) that hold a worktree. A Measure writes its loop.json only after its audit, so one in
 * flight looks the same as one that died: only age tells them apart. A loop.json that is there but unreadable always keeps its directory.
 * @returns {Stray[]}
 */
function straysOf(root, known, { now, days, withWorktrees }) {
  const cutoff = now.getTime() - days * DAY;
  /** An entry that vanished since the listing is one something is still working on. */
  const isOld = (file) => {
    try {
      return fs.lstatSync(file).mtimeMs < cutoff;
    } catch {
      return false;
    }
  };
  const out = [];
  for (const id of fs.existsSync(root) ? fs.readdirSync(root).sort() : []) {
    const dir = path.join(root, id);
    if (known.has(id) || !fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue; // gone since the listing, or unreadable: nothing here can be judged, and the runs' prune goes on
    }
    const worktrees = worktreesOf(dir, entries);
    if (!worktrees.length) continue;
    const old = [dir, ...entries.map((n) => path.join(dir, n))].every(isOld);
    let reason = null;
    if (entries.includes("loop.json")) reason = "its loop.json cannot be read";
    else if (!old) reason = `written within ${days} days: a Measure may still be running there`;
    else if (!withWorktrees) reason = STRAY_LEFT;
    out.push({ dir, worktrees, old, reason });
  }
  return out;
}

/**
 * The runs of every repo to remove, and those kept with the reason. A run `holdOf` keeps is held; so is, per repo, the newest run on every box a held run
 * claims (and on theirs in turn): the board gives each box to its newest run, dismissed or not, so removing that run would bring back the held one's box the
 * user had moved past. Every other run goes, so at most one run per box stays behind a held one.
 * Files the listings skip (unreadable, another schema, a directory with no loop.json) are no run and are never touched, except a directory that holds a
 * worktree and no loop.json: a stray (straysOf), which goes by its own rule.
 * @param {{ home: string, now: Date, days: number, withWorktrees: boolean }} o `withWorktrees` also plans runs and strays that still have a worktree
 * @returns {Plan}
 */
export function planPrune({ home, now, days, withWorktrees }) {
  mustList(launchesDir(home));
  mustList(path.join(home, "improve"));
  const repos = new Map();
  const known = new Set();
  const of = (repo) => repos.get(repo) ?? repos.set(repo, { launches: [], loops: [], dirs: new Map() }).get(repo);
  for (const l of listLaunches(home).launches) if (typeof l.record.repo === "string") of(l.record.repo).launches.push(l);
  for (const { id, file, loop } of listLoops(home)) {
    if (typeof loop.repo !== "string") continue;
    known.add(id);
    const group = of(loop.repo);
    group.loops.push(loop);
    group.dirs.set(id, path.dirname(file));
  }
  const remove = [];
  const keep = [];
  const winners = {};
  for (const [repo, { launches, loops, dirs }] of repos) {
    const runs = runsOf(launches, loops)
      .map((run) => ({ run, start: startOf(run), ...boxKeys(run) }))
      .sort((a, b) => a.start.localeCompare(b.start));
    const dimensions = new Set(runs.flatMap(({ keys }) => [...keys]));
    for (const { keys, wildcard } of runs) if (wildcard) for (const key of ["*", ...dimensions]) keys.add(key);
    const newestOn = {};
    for (const { run, keys } of runs) for (const key of keys) newestOn[key] = run.id;
    const boxes = (winners[repo] = Object.fromEntries(Object.entries(newestOn).map(([key, id]) => [key, [id]])));
    boxes.repo = repoBox(runs, newestOn);
    const keysOf = new Map(runs.map(({ run, keys }) => [run.id, keys]));
    const planned = runs.map(({ run, keys }) => {
      const loopDir = run.loop ? dirs.get(run.loop.loopId) : null;
      const worktrees = loopDir ? worktreesOf(loopDir, fs.readdirSync(loopDir)) : [];
      return { run, keys, loopDir, worktrees, hold: holdOf(run, worktrees, { now, days, withWorktrees }) };
    });
    const held = planned.filter((p) => p.hold !== null).map((p) => p.run.id);
    const retained = new Map(held.map((id) => [id, id]));
    close(retained, held, (id) => keysOf.get(id), boxes);
    for (const { run, keys, loopDir, worktrees, hold } of planned) {
      if (hold !== null) keep.push({ id: run.id, repo, reason: hold });
      else if (retained.has(run.id)) keep.push({ id: run.id, repo, reason: newerThan(retained.get(run.id)) });
      else remove.push({ id: run.id, repo, launchFiles: run.records.map((r) => r.file), loopDir, worktrees, keys: [...keys] });
    }
  }
  return { remove, keep, winners, strays: straysOf(path.join(home, "improve"), known, { now, days, withWorktrees }) };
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

/** True when `wt` belongs to no repo any more: it has no `.git` file, or the one it has points at a git directory that is gone. */
function isDetached(wt) {
  let text;
  try {
    text = fs.readFileSync(path.join(wt, ".git"), "utf8");
  } catch (e) {
    return e.code === "ENOENT";
  }
  const gitdir = /^gitdir: (.+)$/m.exec(text)?.[1];
  return gitdir !== undefined && isGone(path.resolve(wt, gitdir));
}

/** The git arguments that remove a stray's worktree through its own repo, which no loop.json names; `{ error }` when git cannot say which repo that is. */
function worktreeRemoval(wt, runner) {
  const r = runner("git", ["-C", wt, "rev-parse", "--git-common-dir"]);
  if (r.status !== 0 || !r.stdout?.trim()) return { error: `git rev-parse failed: ${lastLine(r.stderr) || `exit ${r.status}`}` };
  // --force: whatever is in it, no loop can resume it and no reason names it as evidence.
  return { args: [`--git-dir=${path.resolve(wt, r.stdout.trim())}`, "worktree", "remove", "--force", wt] };
}

/** Removes a stray's worktrees, then its directory; the reason it stays when git refuses, else null. */
function removeStray(stray, { runner, rm }) {
  for (const wt of stray.worktrees) {
    if (isDetached(wt)) {
      rm(wt);
      continue;
    }
    const { args, error } = worktreeRemoval(wt, runner);
    if (error) return error;
    const r = runner("git", args);
    if (r.status !== 0) return `git worktree remove refused: ${lastLine(r.stderr) || `exit ${r.status}`}`;
  }
  rm(stray.dir);
  return null;
}

const quoted = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);

/** The shell command that removes a stray by hand; a worktree git cannot place goes with the directory. */
export function strayCommand({ dir, worktrees }, runner) {
  const removals = worktrees.map((wt) => (isDetached(wt) ? undefined : worktreeRemoval(wt, runner).args)).filter(Boolean);
  return [...removals.map((args) => ["git", ...args]), ["rm", "-r", dir]].map((words) => words.map(quoted).join(" ")).join(" && ");
}

/**
 * Carries out a plan. A run whose worktree git refuses to remove, or whose deletion throws, stays with that reason, and so do the later runs planPrune's
 * closure would now keep for it: the newest run on each box it claims, and on theirs in turn. They come later in `plan.remove` (oldest first, and a box's
 * winner is its newest run), so none has gone yet — except a summary Measure the repo box would fall back to, which can be older; when the repo had no kept
 * run that one may be gone already, and then only runs newer than it remain, so no older box comes back. Every other run is still removed. A stray
 * whose worktree git refuses to remove, or whose deletion throws, stays with that reason too.
 * @param {Plan} plan
 * @param {{ runner: (cmd: string, args: string[]) => { status: number | null, stdout?: string, stderr?: string }, rm?: (target: string) => void }} deps
 * @returns {{ removed: Unit[], kept: Kept[], strays: { removed: Stray[], kept: Stray[] } }}
 */
export function applyPrune(plan, { runner, rm = (target) => fs.rmSync(target, { recursive: true, force: true }) }) {
  const removed = [];
  const failed = [];
  const units = new Map(plan.remove.map((u) => [`${u.repo}\0${u.id}`, u]));
  const retained = new Map();
  const of = (repo) => retained.get(repo) ?? retained.set(repo, new Map(plan.keep.filter((k) => k.repo === repo).map((k) => [k.id, k.id]))).get(repo);
  for (const unit of plan.remove) {
    const kept = of(unit.repo);
    let reason;
    if (kept.has(unit.id)) reason = newerThan(kept.get(unit.id));
    else {
      try {
        reason = removeUnit(unit, { runner, rm });
      } catch (e) {
        reason = `remove failed: ${e?.message ?? e}`;
      }
      if (reason !== null) {
        kept.set(unit.id, unit.id);
        close(kept, [unit.id], (id) => units.get(`${unit.repo}\0${id}`)?.keys ?? [], plan.winners?.[unit.repo] ?? {});
      }
    }
    if (reason === null) {
      removed.push(unit);
      continue;
    }
    failed.push({ id: unit.id, repo: unit.repo, reason });
  }
  const strays = { removed: [], kept: [] };
  for (const stray of plan.strays ?? []) {
    let { reason } = stray;
    if (reason === null) {
      try {
        reason = removeStray(stray, { runner, rm });
      } catch (e) {
        reason = `remove failed: ${e?.message ?? e}`;
      }
    }
    (reason === null ? strays.removed : strays.kept).push({ ...stray, reason });
  }
  return { removed, kept: [...failed, ...plan.keep], strays };
}
