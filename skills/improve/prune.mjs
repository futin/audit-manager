// The retention rule on AM_HOME (docs/subsystems/improve-json.md, "Retention"): which ended runs are old enough to go, and their removal. A run is a launch
// record and its loop directory, removed together. A stray is a loop directory with a worktree and no readable loop.json, so no run: a Measure that stopped
// early. `planPrune` only reads; `applyPrune` deletes. loop.mjs runs both: `prune`, and before a driver is spawned.
import fs from "node:fs";
import path from "node:path";

import { boxClaim, launchesDir, listLaunches, listLoops, liveness, pairLoop } from "../audit/launch-record.mjs";
import { shellWord } from "../audit/shell-quote.mjs";

const DAY = 24 * 60 * 60_000;

/**
 * @typedef {{ id: string, repo: string, launchFiles: string[], loopDir: string | null, worktrees: string[], keys: string[] }} Unit one run; `keys` the boxes
 *   it claims
 * @typedef {{ id: string, repo: string, reason: string }} Kept
 * @typedef {{ dir: string, worktrees: string[], old: boolean, reason: string | null }} Stray `old`: nothing in it was written within the window; `reason` why
 *   it stays, null when it goes
 * @typedef {{ remove: Unit[], keep: Kept[], winners: Record<string, Record<string, string[]>>, strays: Stray[] }} Plan `winners`: per repo, the possible
 *   winners of each box key
 */

/** Why the automatic prune leaves an ended run the manual one would remove. */
export const RUN_LEFT = "kept worktree: run loop.mjs prune to remove it";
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
  if (!withWorktrees && worktrees.length) return RUN_LEFT;
  return null;
}

/** The winners' key for the dimensions no run of the repo names: only a Measure whose dims are unknown can win one of those. */
const UNNAMED = "*";

/**
 * What a run claims on the board, by the rule the board draws it with (`boxClaim`), over all its records: `named` its dimensions, `unknown` a Measure whose
 * dims are not known, which may claim any dimension, `summary` one the board draws as the repo box, `dismissed` every record of the run dismissed.
 */
function claimOfRun({ loop, records }) {
  const launches = records.length ? records.map((r) => r.record) : [{}];
  const claims = launches.map((launch) => boxClaim(launch, loop));
  return {
    named: new Set(claims.flatMap(({ dims }) => dims ?? [])),
    unknown: claims.some(({ dims }) => dims === null),
    summary: claims.some(({ summary }) => summary),
    dismissed: launches.every((l) => l.dismissedAt),
  };
}

/**
 * The runs that may win each dimension's box, `runs` oldest first. The board gives a box to the newest run that claims it, and an unknown Measure claims only
 * the dimensions that apply to the repo, which the prune does not know. So a dimension's possible winners are the newest run that names it and every unknown
 * Measure newer than that one. Under UNNAMED: the newest unknown Measure.
 * @returns {Record<string, string[]>}
 */
function possibleWinners(runs) {
  const winners = {};
  for (const { run, named, unknown } of runs) {
    for (const dim of named) winners[dim] = [run.id];
    if (!unknown) continue;
    for (const [dim, ids] of Object.entries(winners)) if (dim !== UNNAMED && !named.has(dim)) ids.push(run.id);
    winners[UNNAMED] = [run.id];
  }
  return winners;
}

/**
 * The runs that may win the repo box, `runs` oldest first and `winners` the dimensions' (possibleWinners). The board gives it to the newest run when that is an
 * undismissed typed audit, else to the newest undismissed summary Measure that wins a dimension (`buildRunView`). So: the newest run, and, unless it is such
 * an audit, each undismissed summary that may win a dimension, from the newest down to the first that certainly does: it names a dimension and is that
 * dimension's only possible winner.
 */
function repoBox(runs, winners) {
  const newest = runs.at(-1);
  if (!newest) return [];
  const out = [newest.run.id];
  if (newest.run.records.some(({ record }) => record.kind === "audit" && !record.dismissedAt)) return out;
  for (const { run, named, summary, dismissed } of [...runs].reverse()) {
    const won = Object.entries(winners).filter(([, ids]) => ids.includes(run.id));
    if (!summary || dismissed || !won.length) continue;
    if (!out.includes(run.id)) out.push(run.id);
    if (won.some(([dim, ids]) => named.has(dim) && ids.length === 1)) break;
  }
  return out;
}

/**
 * Grows `retained` (run id → the held run that keeps it) to its closure: while a retained run claims a box one of whose possible winners (possibleWinners,
 * repoBox) is not retained, that winner is retained too, for the same held run. So removing only runs outside it never changes the winner of a box a
 * retained run claims, whichever dimensions apply to the repo.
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
 * The runs of every repo to remove, and those kept with the reason. A run `holdOf` keeps is held; so is, per repo, every possible winner of a box a held run
 * claims (and of theirs in turn): the board gives each box to its newest run, dismissed or not, so removing that run would bring back the held one's box the
 * user had moved past. Every other run goes.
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
      .map((run) => ({ run, start: startOf(run), ...claimOfRun(run) }))
      .sort((a, b) => a.start.localeCompare(b.start));
    const dimensionWinners = possibleWinners(runs);
    const boxes = (winners[repo] = { ...dimensionWinners, repo: repoBox(runs, dimensionWinners) });
    // An unknown Measure claims every dimension the repo's runs name, and the ones none does.
    const keysOf = new Map(runs.map(({ run, named, unknown }) => [run.id, new Set(["repo", ...named, ...(unknown ? Object.keys(dimensionWinners) : [])])]));
    const planned = runs.map(({ run }) => {
      const loopDir = run.loop ? dirs.get(run.loop.loopId) : null;
      const worktrees = loopDir ? worktreesOf(loopDir, fs.readdirSync(loopDir)) : [];
      return { run, keys: keysOf.get(run.id), loopDir, worktrees, hold: holdOf(run, worktrees, { now, days, withWorktrees }) };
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

/**
 * Who owns the worktree directory `wt`, read from files alone. A linked worktree and its repo point at each other: `<wt>/.git` names an entry,
 * `<git dir>/worktrees/<name>`, whose `gitdir` file names `<wt>/.git`. A repo deleted and cloned again has no such entry, or has one of the same name for
 * another folder, and git then refuses the old worktree for good.
 * - `no git file`: there is no `<wt>/.git`;
 * - `repo gone`: neither the entry nor its git directory is there;
 * - `forgotten`: the git directory is there, and the entry is not, or it names the `.git` of another worktree that exists;
 * - `owned or unknown`: anything else, so whatever cannot be read counts as somebody's.
 * @returns {"no git file" | "repo gone" | "forgotten" | "owned or unknown"}
 */
function worktreeOwner(wt) {
  try {
    const dotGit = path.join(wt, ".git");
    let text;
    try {
      text = fs.readFileSync(dotGit, "utf8");
    } catch (e) {
      return e.code === "ENOENT" ? "no git file" : "owned or unknown";
    }
    const named = /^gitdir: (.+)$/m.exec(text)?.[1];
    if (named === undefined) return "owned or unknown";
    // Git may write both paths relative to the real place of the file that holds them, so a linked AM_HOME must not shift them.
    const entry = path.resolve(fs.realpathSync(wt), named);
    if (isGone(entry)) {
      if (isGone(path.dirname(path.dirname(entry)))) return "repo gone";
      // A path cut short names no entry, so nothing says its repo forgot it.
      return path.basename(path.dirname(entry)) === "worktrees" ? "forgotten" : "owned or unknown";
    }
    const back = fs.readFileSync(path.join(entry, "gitdir"), "utf8").trimEnd();
    // realpathSync throws for a path that is not there: a worktree moved by hand looks like that, and is not another's.
    const other = fs.realpathSync(path.resolve(fs.realpathSync(entry), back));
    // An empty or cut-off gitdir file can still name something that exists; only another worktree's `.git` file proves the entry is not this one's.
    const another = other !== fs.realpathSync(dotGit) && path.basename(other) === ".git" && fs.statSync(other).isFile();
    return another ? "forgotten" : "owned or unknown";
  } catch {
    return "owned or unknown";
  }
}

/**
 * Removes one run's worktrees, loop directory, records and their locks, in that order; the reason it stays when git refuses a worktree the repo has not
 * forgotten, else null.
 */
function removeUnit(unit, { runner, rm }) {
  for (const wt of unit.worktrees) {
    // The one deletion that does not ask git first: no repo is left to ask, so the worktree goes dirty or not (improve-json.md, "Retention").
    if (isGone(unit.repo)) {
      rm(wt);
      continue;
    }
    // Never --force: a worktree git calls dirty is a failed loop's evidence.
    const r = runner("git", ["-C", unit.repo, "worktree", "remove", wt]);
    if (r.status === 0) continue;
    // Only a repo that no longer knows the worktree: without a git file, or with its repo gone, it may belong to one on a disk that is not mounted.
    if (worktreeOwner(wt) !== "forgotten") return `git worktree remove refused: ${lastLine(r.stderr) || `exit ${r.status}`}`;
    rm(wt);
  }
  if (unit.loopDir) rm(unit.loopDir);
  for (const file of unit.launchFiles) {
    rm(file);
    rm(`${file}.lock`);
  }
  return null;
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
    if (worktreeOwner(wt) !== "owned or unknown") {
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

/** The shell command that removes a stray by hand; a worktree git cannot place, or no longer knows, goes with the directory. */
export function strayCommand({ dir, worktrees }, runner) {
  const removals = worktrees.map((wt) => (worktreeOwner(wt) === "owned or unknown" ? worktreeRemoval(wt, runner).args : undefined)).filter(Boolean);
  return [...removals.map((args) => ["git", ...args]), ["rm", "-r", dir]].map((words) => words.map(shellWord).join(" ")).join(" && ");
}

/**
 * Carries out a plan. A run whose worktree git refuses to remove (unless its repo has forgotten it), or whose deletion throws, stays with that reason, and
 * so do the later runs planPrune's closure would now keep for it: the possible winners of each box it claims, and of theirs in turn. Those newer than it come
 * later in `plan.remove` (oldest first), so none has gone yet. A possible winner can also be older: a summary Measure the repo box would fall back to, or the
 * newest run that names a dimension an unknown Measure may claim. When the repo had no kept run that one may be gone already, and then only runs newer than it
 * remain, so no older box comes back. Every other run is still removed. A stray whose worktree git refuses to remove, or whose deletion throws, stays with
 * that reason too.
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
