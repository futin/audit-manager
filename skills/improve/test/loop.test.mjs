// The driver: every git/gh call goes through a fake world (a stateful fake GitHub and git, with a script of `{ match, result, times }` overrides taken
// first), every session through a fake spawnSession that writes the round's JSON. Nothing touches the network or spawns `claude`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import "../../audit/test/tmp-cleanup.mjs";
import { RUNNER_TIMEOUT_MS, TIMEOUTS, cliMain, launchGate, installCommand, killSessions, makeAsyncRunner, makeRunner, realInstall, realSpawnSession, runLoop, sessionEnd, spawnDetachedDriver } from "../loop.mjs";
import { SCHEMA, loopDir, readLoop, writeLoop } from "../loop-state.mjs";
import { identityOf } from "../../audit/identity.mjs";
import { launchFile, readLaunch, writeLaunch } from "../../audit/launch-record.mjs";
import { listPackages } from "../../audit/evidence-package.mjs";
import { shellQuote } from "../../audit/shell-quote.mjs";

const LOOP_MJS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "loop.mjs");
const LOOP_ID = "20261204T090000-docs-abc1234";
const RUN = (n) => (n === 1 ? "2026-12-04-audit.json" : `2026-12-04-audit-${n}.json`);
const AUDIT = (n) => `improve/${LOOP_ID}/r${n}-audit`;
const FIX = (n) => `improve/${LOOP_ID}/r${n}-fix`;
const START = Date.parse("2026-12-04T09:00:00Z");
const MIN = 60_000;

const record = (score, ids = [], status = "new", share = 1) => ({
  tier: "deep",
  commit: "c0",
  dimensions: score === null ? { docs: {} } : { docs: { score, ...(share === null ? {} : { buckets: { readShare: share } }) } },
  findings: ids.map((id) => ({ id, dimensions: ["docs"], status, severity: "Minor" })),
});
/** The record a `reached` round names by default: at the target, and still listing `b` so round 2 resolves one finding and leaves one open. */
const REACHED = RUN(9);
const RECORDS = () => ({
  [RUN(1)]: record(80, ["a", "b"]),
  [RUN(2)]: record(95, ["b"], "still-open"),
  [RUN(3)]: record(100),
  [REACHED]: record(100, ["b"], "still-open"),
});
/** `paths` as git prints them under `-z`: a NUL after each one. */
const nulEnded = (paths) => paths.map((p) => `${p}\0`).join("");

/** RECORDS with `RUN(1)` also holding a finding `c` of severity Critical, `status` and `dimensions` as given. */
const withCritical = ({ status = "new", dimensions = ["docs"] } = {}) => {
  const r1 = record(80, ["a", "b"]);
  r1.findings.push({ id: "c", dimensions, status, severity: "Critical" });
  return { ...RECORDS(), [RUN(1)]: r1 };
};

/** A valid round.json. `fix` false: no fix branch (stop at step 2, or the final audit-only session). */
function roundJson(n, o = {}) {
  const { stop = null, run = stop === "reached" ? REACHED : RUN(n), reused = false, audit = !reused, fix = stop === null, findings, checks } = o;
  return {
    schema: 1,
    round: n,
    run,
    reused,
    stop,
    findings: findings ?? (fix ? [{ id: "a", severity: "Minor", outcome: "addressed", note: "reworded" }] : []),
    choices: [],
    checks: checks !== undefined ? checks : fix ? { command: "pnpm test", result: "pass", tail: "" } : null,
    prs: {
      audit: audit ? { title: `chore(audit): docs audit, improve round ${n}`, body: "## What's new\n\nNone\n\n## Verification\n\naudit" } : null,
      fix: fix ? { title: `docs: round ${n} findings`, body: "## What's new\n\nNone\n\n## Verification\n\npnpm test" } : null,
    },
  };
}

const check = (conclusion, status = "COMPLETED") => ({
  __typename: "CheckRun",
  name: "ci / test",
  status,
  conclusion,
  detailsUrl: "https://github.com/acme/widgets/actions/runs/777/job/9",
});
const VIEW = {
  green: { state: "OPEN", mergeStateStatus: "CLEAN", statusCheckRollup: [check("SUCCESS")] },
  red: { state: "OPEN", mergeStateStatus: "BLOCKED", statusCheckRollup: [check("FAILURE")] },
  pending: { state: "OPEN", mergeStateStatus: "BLOCKED", statusCheckRollup: [check("", "IN_PROGRESS")] },
  behind: { state: "OPEN", mergeStateStatus: "BEHIND", statusCheckRollup: [check("SUCCESS")] },
  dirty: { state: "OPEN", mergeStateStatus: "DIRTY", statusCheckRollup: [check("SUCCESS")] },
  closed: { state: "CLOSED", mergeStateStatus: "UNKNOWN", statusCheckRollup: [] },
  merged: { state: "MERGED", mergeStateStatus: "UNKNOWN", statusCheckRollup: [] },
  none: { state: "OPEN", mergeStateStatus: "BLOCKED", statusCheckRollup: [] },
};

const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });

function fakeGit(w, args) {
  const a = args[0] === "-C" ? args.slice(2) : args;
  const [sub, ...r] = a;
  const cwd = args[0] === "-C" ? args[1] : null;
  switch (sub) {
    case "worktree":
      if (r[0] === "add") {
        const dir = r[1] === "--detach" ? r[2] : r[1];
        if (r[1] === "--detach") w.at.set(dir, { sha: r[3] });
        // As real git: an existing directory with anything in it is refused.
        if (fs.existsSync(dir) && fs.readdirSync(dir).length) return { status: 128, stdout: "", stderr: `fatal: '${dir}' already exists` };
        fs.mkdirSync(dir, { recursive: true });
      }
      if (r[0] === "remove") fs.rmSync(r.at(-1), { recursive: true, force: true });
      return ok();
    case "rev-parse":
      if (r.includes("MERGE_HEAD")) return { status: 1, stdout: "", stderr: "" };
      return ok(`${w.head}\n`);
    case "show": {
      const file = r[0].split(":audits/")[1];
      return w.records[file] ? ok(JSON.stringify(w.records[file])) : { status: 128, stdout: "", stderr: `fatal: path 'audits/${file}' does not exist` };
    }
    case "rev-list": {
      const b = r.at(-1).split("..")[1];
      return ok(`${w.commits[b] ?? (b.endsWith("-fix") ? 1 : 0)}\n`);
    }
    case "push":
      if (r[1] === "--delete") w.remote.delete(r[2]);
      else w.remote.add(r[1]);
      return ok();
    case "ls-remote":
      return ok(w.remote.has(r.at(-1)) ? `abc\trefs/heads/${r.at(-1)}\n` : "");
    case "diff": {
      // A `<from>..<to>` range is the driver's audits/ guard on the fix commits; the two-ref form is discardRound's look at the audits branch.
      const range = r.find((x) => x.includes(".."));
      if (range) return ok(nulEnded(w.rangeFiles[range] ?? []));
      return ok(nulEnded(r.includes("--diff-filter=U") ? w.conflicts : w.auditFiles));
    }
    case "for-each-ref": {
      const named = [...w.localBranches].filter((b) => r.includes(`refs/heads/${b}`));
      return ok(named.map((b) => (r[0] === "--format=%(objectname)" ? (w.heads[b] ?? w.head) : b)).join("\n"));
    }
    case "switch":
      // `-C` makes the branch at the worktree's commit; the commit below then moves it to `w.head`, which is what the fake GitHub calls every PR's head.
      if (r[0] === "-C") {
        w.localBranches.add(r[1]);
        w.heads[r[1]] = w.at.get(cwd)?.sha;
        w.at.set(cwd, { branch: r[1] });
      }
      return ok();
    case "commit":
      if (w.at.get(cwd)?.branch) w.heads[w.at.get(cwd).branch] = w.head;
      return ok();
    case "branch":
      if (r[0] === "-D") r.slice(1).forEach((b) => w.localBranches.delete(b));
      return ok();
    default:
      return ok();
  }
}

function fakeGh(w, args) {
  const [a, b, ...r] = args;
  const opt = (name) => r[r.indexOf(name) + 1];
  if (a === "repo" && b === "view") return ok(JSON.stringify({ defaultBranchRef: { name: "main" } }));
  if (a === "pr" && b === "create") {
    const head = opt("--head");
    const n = w.nextPr++;
    w.prs.set(n, { head, state: "OPEN", queue: [...w.views[head.endsWith("-audit") || head.startsWith("measure/") ? "audit" : "fix"]], title: opt("--title"), body: opt("--body") });
    return ok(`https://github.com/acme/widgets/pull/${n}\n`);
  }
  if (a === "pr" && b === "list") return ok("[]");
  if (a === "pr" && b === "view") {
    const pr = w.prs.get(Number(r[0]));
    if (pr.state === "MERGED") return ok(JSON.stringify({ ...VIEW.merged, headRefOid: w.head, isCrossRepository: false }));
    const v = pr.queue.length > 1 ? pr.queue.shift() : pr.queue[0];
    return ok(JSON.stringify({ headRefOid: w.head, isCrossRepository: false, ...(typeof v === "string" ? VIEW[v] : v) }));
  }
  if (a === "pr" && b === "merge") {
    const pr = w.prs.get(Number(r[0]));
    pr.state = "MERGED";
    if (w.githubDeletes) w.remote.delete(pr.head);
    return ok();
  }
  if (a === "run" && b === "view") {
    // `w.runs[id]` scripts the statuses a run reads as, one per `--json status` read, the last one for good; a run it does not name has completed.
    const statuses = (w.runs[r[0]] ??= ["completed"]);
    if (r.includes("--json")) return ok(JSON.stringify({ status: statuses.length > 1 ? statuses.shift() : statuses[0] }));
    // As real gh: no log of any job until the whole run has finished.
    if (statuses[0] !== "completed") return { status: 1, stdout: "", stderr: `run ${r[0]} is still in progress; logs will be available when it is complete` };
    return ok(`log of run ${r[0]}: TypeError in server/app.ts`);
  }
  return { status: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` };
}

/** A loop dir with loop.json; `step` makes it a killed loop to resume. */
function setup({ maxRounds = 3, target = 100, readPct, step, rounds = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "loop-"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const dir = loopDir(path.join(root, "am"), LOOP_ID);
  writeLoop(dir, {
    schema: SCHEMA,
    loopId: LOOP_ID,
    repo,
    dimension: "docs",
    target: { score: target, grade: "A", source: "default", ...(readPct === undefined ? {} : { readPct }) },
    maxRounds,
    status: "round",
    rounds,
    startedAt: "2026-12-04T09:00:00.000Z",
    ...(step ? { step } : {}),
  });
  return { root, repo, dir };
}

/**
 * The default branch's tip, as the post-merge check reads it when a test says nothing: one record whose stored state is consistent, no ledger on either
 * side. Last in the script, so a test's own entries win.
 */
const DEFAULT_TIP = [
  { match: /ls-tree --name-only -z \S+ audits\/$/, result: { stdout: nulEnded(["audits/2026-12-01-audit.json"]) }, times: 9999 },
  { match: /show \S+:audits\/2026-12-01-audit\.json$/, result: { stdout: JSON.stringify({ runId: "D", state: { basis: ["D"] } }) }, times: 9999 },
];

function world(s, o = {}) {
  const w = {
    dir: s.dir,
    calls: [],
    phases: [],
    contents: new Set(),
    sessions: [],
    clock: { t: START },
    records: o.records ?? RECORDS(),
    views: { audit: ["green"], fix: ["green"], ...o.views },
    script: [...(o.script ?? []), ...DEFAULT_TIP].map((e) => ({ times: 1, ...e })),
    commits: { ...o.commits },
    remote: new Set(o.remote ?? []),
    prs: new Map(Object.entries(o.prs ?? {}).map(([k, v]) => [Number(k), { state: "OPEN", ...v, queue: [...v.views] }])),
    nextPr: 10,
    githubDeletes: o.githubDeletes ?? false,
    localBranches: new Set(o.localBranches ?? []),
    heads: { ...o.heads }, // a local branch's commit where it is not `head`
    at: new Map(), // per worktree made from a commit: that commit, or the branch `switch -C` put it on
    auditFiles: o.auditFiles ?? [],
    rangeFiles: o.rangeFiles ?? {},
    conflicts: o.conflicts ?? [],
    runs: { ...o.runs },
    head: "h0",
    queue: [...(o.sessions ?? [])],
  };
  const observe = () => {
    const raw = fs.readFileSync(path.join(w.dir, "loop.json"), "utf8");
    w.contents.add(raw);
    const l = JSON.parse(raw);
    w.phases.push(`${l.status}/${l.step?.at ?? "-"}`);
  };
  w.runner = (cmd, args) => {
    const line = [cmd, ...args].join(" ");
    w.calls.push(line);
    observe();
    const hit = w.script.find((e) => e.times > 0 && e.match.test(line));
    if (hit) {
      hit.times -= 1;
      return { status: 0, stdout: "", stderr: "", ...hit.result };
    }
    return cmd === "git" ? fakeGit(w, args) : fakeGh(w, args);
  };
  w.spawnSession = async (opts) => {
    w.sessions.push(opts);
    w.calls.push(`session ${opts.prompt}`);
    observe();
    const h = w.queue.shift();
    if (!h) throw new Error(`unexpected session: ${opts.prompt}`);
    const extra = await h(opts, w);
    return { status: 0, ...(extra ?? {}) };
  };
  return w;
}

/** Session handler: writes `json` as round-<n>.json; `commits` sets the fix branch's commit count; `advance` moves the clock. */
const writes = (json, { commits, advance } = {}) => async (_o, w) => {
  fs.writeFileSync(path.join(w.dir, `round-${json.round}.json`), JSON.stringify(json));
  if (commits !== undefined) w.commits[FIX(json.round)] = commits;
  if (advance) w.clock.t += advance;
};
/** Session handler that writes nothing (or `raw` as round-<n>.json). */
const writesRaw = (n, raw) => async (_o, w) => {
  if (raw !== undefined) fs.writeFileSync(path.join(w.dir, `round-${n}.json`), raw);
};
/** CI-fix session handler: commits (moves the head) and writes ci-fix-r<n>.json unless told otherwise. */
const ciFix = (n, { result = "pass", commit = true, write = true, raw } = {}) => async (_o, w) => {
  if (commit) w.head = `${w.head}+ci`;
  const file = path.join(w.dir, `ci-fix-r${n}.json`);
  const report = { schema: 1, round: n, checks: { command: "pnpm test", result, tail: "" }, note: "nothing to fix: runner flake" };
  if (raw !== undefined) fs.writeFileSync(file, raw);
  else if (write) fs.writeFileSync(file, JSON.stringify(report));
};
/** Resolve session handler: writes resolve-r<n>.json unless told otherwise; `touch` is audits/ files it changed (the three-dot range). */
const resolveSession = (n, { result = "pass", write = true, raw, tail = "", touch } = {}) => async (_o, w) => {
  const file = path.join(w.dir, `resolve-r${n}.json`);
  const report = { schema: 1, round: n, checks: { command: "pnpm test", result, tail }, note: "kept both sides of src/a.ts" };
  if (raw !== undefined) fs.writeFileSync(file, raw);
  else if (write) fs.writeFileSync(file, JSON.stringify(report));
  if (touch) w.rangeFiles["origin/main..." + FIX(n)] = touch;
};
/** The merge is finished: `rev-parse --verify MERGE_HEAD` finds nothing. */
const NO_MERGE_HEAD = { match: /rev-parse -q --verify MERGE_HEAD/, result: { status: 1 }, times: 9999 };
const CONFLICT = { match: /merge --no-edit origin\/main/, result: { status: 1, stderr: "CONFLICT (content)" } };
const finalSession = (n) => writes(roundJson(n, { fix: false }));
/** What the 2026-12-07 usage-limit stop printed in its stream-json `result` event (loop 20261207T112635-docs-e003ef8, round 3). */
const LIMIT_TEXT = "You've hit your 5-hour limit · resets 3pm (Europe/Berlin)";
/** Session handler for a session the usage limit stopped: writes nothing unless `then` (another handler) is given, and reports how it ended. */
const limited = (resetsAt, { limitType = "five_hour", then } = {}) => async (o, w) => {
  if (then) await then(o, w);
  return { ended: { isError: true, apiError: "usage_limit_reached", apiErrorStatus: 429, text: LIMIT_TEXT, resetsAt, limitType } };
};

const drive = (s, w, over = {}) =>
  runLoop({
    dir: s.dir,
    runner: w.runner,
    spawnSession: w.spawnSession,
    install: over.install ?? (() => ok()),
    now: () => {
      // `watch`: also look at loop.json here, since the saves after the driver's last git/gh call (step.checked) are otherwise never seen
      if (over.watch) w.contents.add(fs.readFileSync(path.join(w.dir, "loop.json"), "utf8"));
      return w.clock.t;
    },
    sleep: async (ms) => {
      w.clock.t += ms;
    },
    pid: 4242,
    ...(over.loadEvidence ? { loadEvidence: over.loadEvidence } : {}),
    ...(over.warn ? { warn: over.warn } : {}),
  });

const count = (w, re) => w.calls.filter((c) => re.test(c)).length;
const index = (w, re) => w.calls.findIndex((c) => re.test(c));
/**
 * Both calls happened, `first` before `then`. Comparing two bare `index` results is no order check: a call that never happened is -1, which is before
 * everything.
 */
const assertOrder = (w, first, then, message = "order") => {
  const [a, b] = [index(w, first), index(w, then)];
  assert.ok(a >= 0, `${message}: no call matches ${first}`);
  assert.ok(b >= 0, `${message}: no call matches ${then}`);
  assert.ok(a < b, `${message}: ${first} is call ${a}, ${then} is call ${b}`);
};
const prCreates = (w) => w.calls.filter((c) => c.startsWith("gh pr create"));

// ---- happy paths and stop rules ----

test("one round reaching the target at step 2: no fix PR, outcome reached, no final entry", async () => {
  const s = setup();
  const w = world(s, { sessions: [writes(roundJson(1, { stop: "reached" }))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "reached");
  assert.equal(loop.rounds.length, 1);
  assert.equal(loop.rounds[0].final, undefined);
  assert.equal(loop.rounds[0].score, 100);
  assert.equal(prCreates(w).length, 1);
  assert.match(prCreates(w)[0], /--head improve\/\S+\/r1-audit/);
  assert.equal(count(w, /gh pr merge \d+ --squash/), 1);
  assert.equal(w.sessions[0].prompt, `/improve-round docs round 1 of 3 target 100 read 80 loop ${s.dir}`);
  assert.equal(w.sessions[0].cwd, path.join(s.dir, "wt-r1"));
  assert.match(w.sessions[0].name, /^improve 20261204T090000-docs-abc1234 r1$/);
  assert.equal(count(w, /--auto|update-branch/), 0, "never auto-merge, never GitHub's update button");
  assert.equal(loop.status, "done");
  assert.equal(loop.step, undefined);
  assert.equal(typeof loop.endedAt, "string");
  assert.equal(loop.pid, 4242);
  assert.equal(fs.existsSync(path.join(s.dir, "wt-r1")), false, "a finished round's worktree is removed");
  assert.deepEqual(readLoop(s.dir).loop, loop);
});

test("the PR body is round.json's, with the loop id line appended; the worktree comes from origin/<default>", async () => {
  const s = setup();
  const w = world(s, { sessions: [writes(roundJson(1, { stop: "reached" }))] });
  await drive(s, w);
  const pr = w.prs.get(10);
  assert.equal(pr.title, "chore(audit): docs audit, improve round 1");
  assert.ok(pr.body.startsWith("## What's new\n\nNone\n\n## Verification\n\naudit"));
  assert.match(pr.body, new RegExp(LOOP_ID));
  assert.ok(count(w, new RegExp(`worktree add --detach ${path.join(s.dir, "wt-r1")} origin/main`)) === 1);
  assertOrder(w, /git -C \S+ fetch origin/, /worktree add/);
});

test("round 1's fixes merge, round 2 reaches: two audits PRs, one fix PR, prev passed on", async () => {
  const s = setup();
  const w = world(s, { sessions: [writes(roundJson(1)), writes(roundJson(2, { stop: "reached" }))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "reached");
  assert.equal(prCreates(w).length, 3);
  assert.equal(w.sessions[1].prompt, `/improve-round docs round 2 of 3 target 100 read 80 loop ${s.dir} prev ${RUN(1)}`);
  assert.equal(loop.rounds.length, 2);
  assert.deepEqual(
    { resolved: loop.rounds[1].resolved, stillOpen: loop.rounds[1].stillOpen, new: loop.rounds[1].new },
    { resolved: 1, stillOpen: 1, new: 0 },
  );
  assert.equal(loop.rounds[0].addressed, 1);
  assert.equal(loop.rounds[0].prs.fix.number, 11);
});

test("round 2 reusing a record has no audits PR", async () => {
  const s = setup();
  const w = world(s, { sessions: [writes(roundJson(1)), writes(roundJson(2, { stop: "reached", reused: true }))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "reached");
  assert.equal(prCreates(w).length, 2);
  assert.equal(prCreates(w).filter((c) => /r2-audit/.test(c)).length, 0);
  assert.equal(loop.rounds[1].prs.audit, null);
});

test("max 1: a final audit-only session measures round 1's fixes, outcome budget", async () => {
  const s = setup({ maxRounds: 1 });
  const w = world(s, { sessions: [writes(roundJson(1)), finalSession(2)] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "budget");
  assert.equal(w.sessions[1].prompt, `/improve-round docs round 2 of 1 target 100 read 80 loop ${s.dir} prev ${RUN(1)} final`);
  assert.equal(loop.rounds.length, 2);
  assert.equal(loop.rounds[1].final, true);
  assert.equal(loop.rounds[1].score, 95);
  assert.deepEqual([loop.rounds[1].addressed, loop.rounds[1].disputed, loop.rounds[1].skipped], [0, 0, 0]);
  assert.deepEqual(Object.keys(loop.rounds[1].prs), ["audit"]);
});

test("max 1: the final session reporting reached makes the outcome reached", async () => {
  const s = setup({ maxRounds: 1 });
  const w = world(s, { sessions: [writes(roundJson(1)), writes(roundJson(2, { stop: "reached" }))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "reached");
  assert.equal(loop.rounds[1].final, true);
});

test("a fix branch with no commits opens no fix PR and stalls", async () => {
  const s = setup();
  const w = world(s, { sessions: [writes(roundJson(1), { commits: 0 })] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "stalled");
  assert.equal(prCreates(w).filter((c) => /r1-fix/.test(c)).length, 0);
  assert.match(loop.reason, /^round 1 made no fix commits: score \d+, target 100$/);
});

test("a round session that reports stop stalled ends the loop stalled with the no-progress reason", async () => {
  const s = setup();
  const w = world(s, { sessions: [writes(roundJson(1, { stop: "stalled" }))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "stalled");
  assert.match(loop.reason, /^round 1 resolved no prior finding and the score did not rise: score \d+, target 100$/);
  assert.doesNotMatch(loop.reason, /made no fix commits/);
});

// ---- the fix PR's checks ----

test("fix PR behind: local merge of origin/main and a push, never GitHub's update; green then squash-merged", async () => {
  const s = setup({ maxRounds: 1 });
  const w = world(s, { views: { fix: ["behind", "green"] }, sessions: [writes(roundJson(1)), finalSession(2)] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "budget");
  const merge = index(w, /git -C \S+wt-r1 merge --no-edit origin\/main/);
  assert.ok(merge > 0);
  assert.ok(w.calls.slice(merge).some((c) => new RegExp(`push origin ${FIX(1)}$`).test(c)), "pushes after the merge");
  assert.equal(count(w, /update-branch/), 0);
  assert.equal(count(w, /gh pr merge 11 --squash/), 1);
});

test("fix PR red: one CI-fix session on the failing check's log, the driver pushes, then green → merged", async () => {
  const s = setup({ maxRounds: 1 });
  const w = world(s, { views: { fix: ["red", "green"] }, sessions: [writes(roundJson(1)), ciFix(1), finalSession(2)] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "budget");
  const log = path.join(s.dir, "logs", "r1-ci.log");
  assert.equal(w.sessions[1].prompt, `/improve-round docs ci-fix round 1 loop ${s.dir} log ${log}`);
  assert.equal(w.sessions[1].cwd, path.join(s.dir, "wt-r1"));
  assert.match(fs.readFileSync(log, "utf8"), /log of run 777/);
  assert.equal(count(w, /gh run view 777 --log-failed/), 1);
  const spawn = index(w, /^session \/improve-round docs ci-fix/);
  assert.ok(w.calls.slice(spawn).some((c) => new RegExp(`push origin ${FIX(1)}$`).test(c)), "the driver pushes the CI fix");
  assert.equal(count(w, /gh pr merge 11 --squash/), 1);
});

test("fix PR red with a non-Actions check and two checks of one run: a pointer for the first, one log for the second", async () => {
  const s = setup({ maxRounds: 1 });
  const status = { __typename: "StatusContext", context: "buildkite/ci", state: "FAILURE", targetUrl: "https://ci.example/b/1" };
  const noLink = { __typename: "StatusContext", context: "legacy/ci", state: "ERROR" };
  const sameRun = { ...check("FAILURE"), name: "ci / lint", detailsUrl: "https://github.com/acme/widgets/actions/runs/777/job/10" };
  const red = { ...VIEW.red, statusCheckRollup: [status, noLink, check("FAILURE"), sameRun] };
  const w = world(s, { views: { fix: [red, "green"] }, sessions: [writes(roundJson(1)), ciFix(1), finalSession(2)] });
  await drive(s, w);
  const text = fs.readFileSync(path.join(s.dir, "logs", "r1-ci.log"), "utf8");
  assert.match(text, /=== buildkite\/ci: not a GitHub Actions run, no log here; see https:\/\/ci\.example\/b\/1/);
  assert.match(text, /=== legacy\/ci: not a GitHub Actions run, no log here; see \(no link\)/);
  assert.equal(text.match(/=== ci \/ test \(run 777\)/g).length, 1);
  assert.doesNotMatch(text, /ci \/ lint/);
  assert.equal(count(w, /gh run view 777 --log-failed/), 1);
});

const LOG_777 = /gh run view 777 --log-failed/;
const STATUS_777 = /gh run view 777 --json status/;
/** A second red check, in another workflow run than `check`'s 777. */
const OTHER_RUN = { ...check("FAILURE"), name: "docs / links", detailsUrl: "https://github.com/acme/widgets/actions/runs/778/job/1" };

test("fix PR red while its run is still going: the driver waits for the run, then takes the log once and starts the one CI-fix session", async () => {
  const s = setup({ maxRounds: 1 });
  const w = world(s, {
    views: { fix: ["red", "red", "green"] },
    runs: { 777: ["in_progress", "in_progress", "completed"] },
    sessions: [writes(roundJson(1)), ciFix(1), finalSession(2)],
  });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "budget", loop.reason);
  assert.equal(count(w, /^session .*ci-fix/), 1);
  assert.equal(count(w, /gh pr merge 11 --squash/), 1);
  assert.equal(count(w, STATUS_777), 3, "the run is waited for once");
  assert.equal(count(w, LOG_777), 1);
  assert.ok(index(w, LOG_777) > w.calls.findLastIndex((c) => STATUS_777.test(c)), "the log is asked for after the read that said completed");
  assert.match(fs.readFileSync(path.join(s.dir, "logs", "r1-ci.log"), "utf8"), /=== ci \/ test \(run 777\)\nlog of run 777/);
});

test("a check that goes red during the wait is in the CI log too, once its own run has finished", async () => {
  const s = setup({ maxRounds: 1 });
  const both = { ...VIEW.red, statusCheckRollup: [check("FAILURE"), OTHER_RUN] };
  const w = world(s, {
    views: { fix: ["red", both, both, "green"] },
    runs: { 777: ["in_progress", "completed"], 778: ["in_progress", "completed"] },
    sessions: [writes(roundJson(1)), ciFix(1), finalSession(2)],
  });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "budget", loop.reason);
  const text = fs.readFileSync(path.join(s.dir, "logs", "r1-ci.log"), "utf8");
  assert.match(text, /=== ci \/ test \(run 777\)\nlog of run 777/);
  assert.match(text, /=== docs \/ links \(run 778\)\nlog of run 778/);
  assert.equal(count(w, STATUS_777), 2, "a run already waited for is not read again");
});

for (const [what, after] of [
  ["on another head", { ...VIEW.red, statusCheckRollup: [OTHER_RUN], headRefOid: "someone-else" }],
  ["with no red check left", VIEW.green],
]) {
  test(`the PR reads back ${what} after the wait: the CI log is of the checks first seen red`, async () => {
    const s = setup({ maxRounds: 1 });
    const w = world(s, {
      views: { fix: ["red", after, "green"] },
      runs: { 777: ["in_progress", "completed"] },
      sessions: [writes(roundJson(1)), ciFix(1), finalSession(2)],
    });
    await drive(s, w);
    const text = fs.readFileSync(path.join(s.dir, "logs", "r1-ci.log"), "utf8");
    assert.equal(text, "=== ci / test (run 777)\nlog of run 777: TypeError in server/app.ts\n");
    assert.equal(count(w, /gh run view 778/), 0);
  });
}

test("fix PR red and its run never finishes: failed after the check timeout, naming the run, no CI-fix session, the PR left open", async () => {
  const s = setup({ maxRounds: 1 });
  const w = world(s, { views: { fix: ["red"] }, runs: { 777: ["in_progress"] }, sessions: [writes(roundJson(1))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /^round 1 ci-fix \(PR #11\): run 777 still going after 45 min; PR left open/);
  assert.equal(w.sessions.length, 1);
  assert.equal(count(w, LOG_777), 0);
  assert.equal(count(w, /gh pr (merge|close) 11/), 0);
});

test("the check timeout covers every run waited for, not each one", async () => {
  const s = setup({ maxRounds: 1 });
  const both = { ...VIEW.red, statusCheckRollup: [check("FAILURE"), OTHER_RUN] };
  const w = world(s, {
    views: { fix: [both] },
    runs: { 777: [...Array(60).fill("in_progress"), "completed"], 778: [...Array(60).fill("in_progress"), "completed"] },
    sessions: [writes(roundJson(1))],
  });
  const loop = await drive(s, w);
  assert.match(loop.reason, /^round 1 ci-fix \(PR #11\): run 778 still going after 45 min; PR left open/);
});

test("fix PR red twice: failed, the PR left open", async () => {
  const s = setup({ maxRounds: 1 });
  const w = world(s, { views: { fix: ["red"] }, sessions: [writes(roundJson(1)), ciFix(1)] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /one CI fix/);
  assert.equal(count(w, /gh pr (merge|close) 11/), 0);
  assert.equal(w.sessions.length, 2);
  assert.equal(loop.step, undefined);
  assert.equal(loop.lastStep.prs.audit.number, 10);
  assert.equal(loop.lastStep.prs.audit.pulled, false);
  assert.equal(loop.lastStep.prs.fix.number, 11);
  assert.deepEqual(loop.rounds, []);
});

test("behind then red: the CI-fix session runs on the updated head", async () => {
  const s = setup({ maxRounds: 1 });
  const w = world(s, { views: { fix: ["behind", "red", "green"] }, sessions: [writes(roundJson(1)), ciFix(1), finalSession(2)] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "budget");
  const merge = index(w, /merge --no-edit origin\/main/);
  const spawn = index(w, /^session \/improve-round docs ci-fix/);
  assert.ok(merge > 0 && spawn > merge);
  assert.ok(w.calls.slice(merge, spawn).some((c) => new RegExp(`push origin ${FIX(1)}$`).test(c)));
});

test("a red PR whose head is not yet the pushed commit is still pending", async () => {
  const s = setup({ maxRounds: 1 });
  const stale = { ...VIEW.red, headRefOid: "old" };
  const fresh = { ...VIEW.green, headRefOid: "h0" };
  const w = world(s, { views: { fix: [stale, fresh] }, sessions: [writes(roundJson(1)), finalSession(2)] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "budget");
  assert.equal(w.sessions.length, 2, "no CI-fix session");
});

// ---- other PR endings ----

test("audits PR red: failed, no CI-fix session, worktree kept and named", async () => {
  const s = setup();
  const w = world(s, { views: { audit: ["red"] }, sessions: [writes(roundJson(1))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.equal(w.sessions.length, 1);
  const wt = path.join(s.dir, "wt-r1");
  assert.ok(loop.reason.includes(`worktree kept at ${wt}`));
  assert.ok(fs.existsSync(wt));
  assert.equal(loop.status, "done");
  assert.equal(loop.step, undefined);
  assert.equal(loop.lastStep.prs.audit.number, 10);
  assert.equal(loop.lastStep.prs.fix, null);
  assert.equal(typeof loop.endedAt, "string");
});

test("conflicted PR: failed, the conflicting files in loop.json", async () => {
  const s = setup();
  const w = world(s, {
    views: { audit: ["dirty"] },
    conflicts: ["audits/coverage.json"],
    script: [{ match: /merge --no-commit --no-ff origin\/main/, result: { status: 1, stderr: "CONFLICT" } }],
    sessions: [writes(roundJson(1))],
  });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.deepEqual(loop.conflicts, ["audits/coverage.json"]);
  // An audits PR gets no resolve session, so its reason is GitHub's, never the resolve-session text a fix PR gets.
  assert.match(loop.reason, /: GitHub reports conflicts \(audits\/coverage\.json\); PR left open/);
  assert.doesNotMatch(loop.reason, /resolve session/);
  assert.ok(count(w, /merge --abort/) >= 1);
  assert.equal(count(w, /gh pr merge/), 0);
});

test("PR closed by someone else: stopped", async () => {
  const s = setup();
  const w = world(s, { views: { audit: ["closed"] }, sessions: [writes(roundJson(1))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "stopped");
  assert.match(loop.reason, /closed/);
  assert.ok(loop.reason.includes("worktree kept at"));
  assert.equal(loop.lastStep.prs.audit.number, 10);
});

test("gh pr merge refused: failed", async () => {
  const s = setup();
  const w = world(s, {
    script: [{ match: /gh pr merge/, result: { status: 1, stderr: "base branch policy prohibits the merge" }, times: 7 }],
    sessions: [writes(roundJson(1, { stop: "reached" }))],
  });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /gh pr merge failed 7 times in 8 min: .*prohibits/);
});

test("a behind fix PR whose merge fails without leaving a conflict: aborted and failed with the last stderr line, no resolve session, PR left open", async () => {
  const s = setup({ maxRounds: 1 });
  const w = world(s, {
    views: { fix: ["behind"] },
    conflicts: [],
    script: [{ match: /merge --no-edit origin\/main/, result: { status: 128, stderr: "fatal: refusing to merge unrelated histories\n" } }],
    sessions: [writes(roundJson(1))],
  });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /^round 1 pr-fix \(PR #11\): merging origin\/main into \S+ conflicts: fatal: refusing to merge unrelated histories; PR left open/);
  assert.equal(count(w, /^session .*resolve/), 0, "an empty conflict list never starts a resolve session");
  assert.ok(count(w, /merge --abort/) >= 1);
  assert.equal(count(w, /gh pr (merge|close) 11/), 0);
});

test("local update merge conflicts twice: the resolve session runs once, then failed, the PR left open, conflicts filled", async () => {
  const s = setup({ maxRounds: 1 });
  const w = world(s, {
    views: { fix: ["behind", "behind"] },
    conflicts: ["docs/overview.md"],
    script: [{ match: /merge --no-edit origin\/main/, result: { status: 1, stderr: "CONFLICT (content)" }, times: 2 }, NO_MERGE_HEAD],
    sessions: [writes(roundJson(1)), resolveSession(1)],
  });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.deepEqual(loop.conflicts, ["docs/overview.md"]);
  assert.equal(count(w, /^session .*resolve/), 1);
  assert.equal(loop.reason.split("; worktree kept")[0], "round 1 pr-fix (PR #11): still conflicted after the resolve session (docs/overview.md); PR left open");
  assert.equal(count(w, /gh pr (merge|close) 11/), 0);
  assert.ok(count(w, /merge --abort/) >= 1);
});

test("after a merge the round branch is deleted on the remote when GitHub kept it, and not when it is gone", async () => {
  const s1 = setup();
  const w1 = world(s1, { sessions: [writes(roundJson(1, { stop: "reached" }))] });
  await drive(s1, w1);
  assert.equal(count(w1, /push origin --delete/), 1);
  assert.equal(count(w1, new RegExp(`push origin --delete ${AUDIT(1)}$`)), 1);

  const s2 = setup();
  const w2 = world(s2, { githubDeletes: true, sessions: [writes(roundJson(1, { stop: "reached" }))] });
  await drive(s2, w2);
  assert.equal(count(w2, /push origin --delete/), 0);
});

test("a round branch GitHub deletes between the look and the delete is gone, which is what the delete wanted: the loop carries on", async () => {
  const s = setup();
  // ls-remote still lists the branch once; by the push GitHub's delete-on-merge has removed it, so the push is refused.
  const w = world(s, {
    githubDeletes: true,
    script: [
      { match: /ls-remote --heads origin .*r1-audit$/, result: { stdout: `abc\trefs/heads/${AUDIT(1)}\n` } },
      { match: /push origin --delete/, result: { status: 1, stderr: "error: failed to push some refs to 'https://github.com/acme/widgets.git'" }, times: 8 },
    ],
    sessions: [writes(roundJson(1, { stop: "reached" }))],
  });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "reached");
  assert.equal(count(w, /push origin --delete/), 1);
});

test("a round branch still on the remote after every attempt to delete it ends the loop failed", async () => {
  const s = setup();
  const w = world(s, {
    script: [{ match: /push origin --delete/, result: { status: 1, stderr: "error: failed to push some refs" }, times: 8 }],
    sessions: [writes(roundJson(1, { stop: "reached" }))],
  });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /round 1 pr-audit .*push origin --delete .*failed 7 times in 8 min/);
});

// ---- session and install failures ----

test("install failure: failed before any session", async () => {
  const s = setup();
  const w = world(s, { sessions: [writes(roundJson(1))] });
  const loop = await drive(s, w, { install: () => ({ status: 1, stdout: "", stderr: "ERR_PNPM_OUTDATED_LOCKFILE" }) });
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /install/);
  assert.match(loop.reason, /ERR_PNPM_OUTDATED_LOCKFILE/);
  assert.equal(w.sessions.length, 0);
});

test("installCommand picks the lockfile's manager, nothing without one", () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "inst-"));
  assert.equal(installCommand(d), null);
  fs.writeFileSync(path.join(d, "package-lock.json"), "{}");
  assert.deepEqual(installCommand(d), ["npm", ["ci"]]);
  fs.writeFileSync(path.join(d, "pnpm-lock.yaml"), "");
  assert.deepEqual(installCommand(d), ["pnpm", ["install", "--frozen-lockfile"]]);
});

for (const [label, handler] of [
  ["no round.json", writesRaw(1)],
  ["an unparseable round.json", writesRaw(1, "{ not json")],
  ["an invalid round.json", writesRaw(1, JSON.stringify({ ...roundJson(1), schema: 2 }))],
]) {
  test(`a session leaving ${label}: failed, nothing pushed`, async () => {
    const s = setup();
    const w = world(s, { sessions: [handler] });
    const loop = await drive(s, w);
    assert.equal(loop.outcome, "failed");
    assert.match(loop.reason, /round\.json/);
    assert.equal(count(w, /git -C \S+ push/), 0);
  });
}

test("a round-<n>.json naming another round: failed naming both, no PR", async () => {
  const s = setup();
  const w = world(s, { sessions: [writesRaw(1, JSON.stringify(roundJson(2)))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /round-1\.json names round 2/);
  assert.equal(prCreates(w).length, 0);
});

test("a ci-fix-r<n>.json naming another round: failed, nothing pushed after the session, the PR left open", async () => {
  const s = setup({ maxRounds: 1 });
  const report = { schema: 1, round: 2, checks: { command: "pnpm test", result: "pass", tail: "" }, note: "n" };
  const w = world(s, { views: { fix: ["red"] }, sessions: [writes(roundJson(1)), ciFix(1, { raw: JSON.stringify(report) })] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /ci-fix-r1\.json names round 2; nothing pushed, PR left open/);
  const spawn = index(w, /^session \/improve-round docs ci-fix/);
  assert.equal(w.calls.slice(spawn).filter((c) => / push /.test(c)).length, 0);
  assert.equal(count(w, /gh pr (merge|close) 11/), 0);
});

test("gh pr create printing no PR URL: failed, the step named", async () => {
  const s = setup();
  const w = world(s, { script: [{ match: /^gh pr create/, result: { stdout: "Creating pull request...\n" } }], sessions: [writes(roundJson(1))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /gh pr create printed no PR URL/);
  assert.equal(count(w, /gh pr merge/), 0);
});

test("gh repo view naming no default branch: failed at start, before any session", async () => {
  const s = setup();
  const w = world(s, { script: [{ match: /^gh repo view/, result: { stdout: JSON.stringify({ defaultBranchRef: null }) } }] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /start: gh repo view named no default branch/);
  assert.equal(w.sessions.length, 0);
});

test("round.json checks fail: failed, no PR", async () => {
  const s = setup();
  const w = world(s, { sessions: [writes(roundJson(1, { checks: { command: "pnpm test", result: "fail", tail: "1 failing" } }))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /pnpm test/);
  assert.equal(prCreates(w).length, 0);
});

test("a round whose record has no score for the dimension: failed, no score for docs", async () => {
  const s = setup();
  const records = { ...RECORDS(), [RUN(1)]: record(null) };
  const w = world(s, { records, sessions: [writes(roundJson(1, { fix: false, findings: [] }))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /no score for docs/);
  assert.equal(prCreates(w).length, 0);
});

// ---- what the driver re-checks before it lands anything ----

/** Nothing of round 1 was pushed and no PR opened. */
const nothingLanded = (w) => {
  assert.equal(count(w, /git -C \S+ push/), 0);
  assert.equal(prCreates(w).length, 0);
  assert.equal(count(w, /gh pr merge/), 0);
};
/** Round 1 landed both its PRs, and nothing of round 2 was pushed, opened as a PR or merged. */
const onlyRoundOneLanded = (w) => {
  assert.deepEqual(w.calls.filter((c) => /git -C \S+ push/.test(c) && !c.includes("--delete")).map((c) => c.split(" ").at(-1)), [AUDIT(1), FIX(1)]);
  assert.equal(prCreates(w).length, 2);
  assert.equal(count(w, /gh pr merge/), 2);
};

test("a session claiming reached below the target: failed, nothing pushed", async () => {
  const s = setup();
  const w = world(s, { sessions: [writes(roundJson(1, { stop: "reached", run: RUN(1) }))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /reached/);
  assert.match(loop.reason, /80/);
  assert.match(loop.reason, /target 100/);
  nothingLanded(w);
});

test("a graded Critical the session left out of findings, stop null: failed, its fix never lands", async () => {
  const s = setup();
  const w = world(s, { records: withCritical(), sessions: [writes(roundJson(1))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /Critical c/);
  nothingLanded(w);
});

test("a graded Critical carried as deferred is held like a new one: failed, its fix never lands", async () => {
  const s = setup();
  const w = world(s, { records: withCritical({ status: "carried-deferred" }), sessions: [writes(roundJson(1))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /Critical c/);
  nothingLanded(w);
});

test("a graded Critical with stop needs-human but not recorded skipped: failed, its fix never lands", async () => {
  const s = setup();
  const findings = [{ id: "a", severity: "Minor", outcome: "addressed", note: "reworded" }];
  const w = world(s, { records: withCritical(), sessions: [writes(roundJson(1, { stop: "needs-human", fix: true, findings }))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /Critical c/);
  nothingLanded(w);
});

test("a graded Critical recorded skipped with stop needs-human: the other fixes land, outcome needs-human", async () => {
  const s = setup();
  const findings = [
    { id: "c", severity: "Critical", outcome: "skipped", note: "needs a person" },
    { id: "a", severity: "Minor", outcome: "addressed", note: "reworded" },
  ];
  const w = world(s, { records: withCritical(), sessions: [writes(roundJson(1, { stop: "needs-human", fix: true, findings })), finalSession(2)] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "needs-human");
  assert.equal(count(w, /gh pr merge 11 --squash/), 1, "the fix PR merged");
});

test("a resolved Critical, or one of another dimension, does not stop a round's fixes", async () => {
  for (const records of [withCritical({ status: "resolved" }), withCritical({ dimensions: ["security"] })]) {
    const s = setup({ maxRounds: 1 });
    const w = world(s, { records, sessions: [writes(roundJson(1)), finalSession(2)] });
    const loop = await drive(s, w);
    assert.equal(loop.outcome, "budget");
    assert.equal(count(w, /gh pr merge 11 --squash/), 1);
  }
});

test("fix commits that change audits/: failed naming the paths, nothing pushed", async () => {
  const s = setup();
  const w = world(s, { rangeFiles: { [`h0..${FIX(1)}`]: ["audits/coverage.json"] }, sessions: [writes(roundJson(1))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /audits\/coverage\.json/);
  assert.ok(count(w, new RegExp(`diff --name-only -z h0\\.\\.${FIX(1)} -- audits/`)) >= 1);
  nothingLanded(w);
});

test("a CI-fix commit that changes audits/: failed, nothing pushed, PR open", async () => {
  const s = setup({ maxRounds: 1 });
  const rangeFiles = { "h0..h0+ci": ["audits/2026-12-04-audit.json"] };
  const w = world(s, { views: { fix: ["red", "green"] }, rangeFiles, sessions: [writes(roundJson(1)), ciFix(1)] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /audits\/2026-12-04-audit\.json/);
  const spawn = index(w, /^session \/improve-round docs ci-fix/);
  assert.equal(w.calls.slice(spawn).filter((c) => /git -C \S+ push origin improve/.test(c)).length, 0);
  assert.equal(count(w, /gh pr merge 11/), 0);
});

// ---- CI-fix session failures ----

for (const [label, opts, re] of [
  ["no ci-fix file", { write: false }, /ci-fix-r1\.json/],
  ["an invalid ci-fix file", { raw: JSON.stringify({ schema: 1, round: 1, checks: null, note: "x" }) }, /ci-fix-r1\.json/],
  ["checks fail", { result: "fail" }, /checks/],
  ["no new commit", { commit: false }, /no commit.*runner flake/],
]) {
  test(`CI-fix session with ${label}: failed, nothing pushed, PR open`, async () => {
    const s = setup({ maxRounds: 1 });
    const w = world(s, { views: { fix: ["red", "green"] }, sessions: [writes(roundJson(1)), ciFix(1, opts)] });
    const loop = await drive(s, w);
    assert.equal(loop.outcome, "failed");
    assert.match(loop.reason, re);
    const spawn = index(w, /^session \/improve-round docs ci-fix/);
    assert.equal(w.calls.slice(spawn).filter((c) => /git -C \S+ push origin improve/.test(c)).length, 0);
    assert.equal(count(w, /gh pr merge 11/), 0);
  });
}

// ---- retries and timeouts ----

test("a gh call failing once then succeeding: the loop goes on", async () => {
  const s = setup();
  const w = world(s, { script: [{ match: /gh pr create/, result: { status: 1, stderr: "HTTP 502" } }], sessions: [writes(roundJson(1, { stop: "reached" }))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "reached");
  assert.equal(count(w, /gh pr create/), 2);
});

test("a gh call failing on all 7 attempts: failed, the step in the reason", async () => {
  const s = setup();
  const script = [{ match: /gh pr create/, result: { status: 1, stderr: "HTTP 502" }, times: 7 }];
  const w = world(s, { script, sessions: [writes(roundJson(1, { stop: "reached" }))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /round 1 pr-audit.*gh pr create failed 7 times in 8 min: HTTP 502/);
});

test("a local git call failing twice: failed", async () => {
  const s = setup();
  const w = world(s, { script: [{ match: /worktree add/, result: { status: 128, stderr: "fatal: invalid reference" }, times: 2 }], sessions: [] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /git worktree add/);
});

test("a session past its timeout: failed, the timeout named", async () => {
  const s = setup();
  const killed = async (o, w) => (await writes(roundJson(1))(o, w), { timedOut: true });
  const w = world(s, { sessions: [killed] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /timed out after 90 min/);
  assert.equal(prCreates(w).length, 0);
});

test("a session that ended by itself is accepted however far the clock moved: a laptop asleep during the round is no timeout", async () => {
  const s = setup();
  const slept = async (o, w) => (await writes(roundJson(1, { stop: "reached" }), { advance: 8 * 60 * MIN })(o, w), { timedOut: false });
  const loop = await drive(s, world(s, { sessions: [slept] }));
  assert.equal(loop.outcome, "reached", loop.reason);
});

test("checks pending past the wait timeout: failed, the timeout named, PR open", async () => {
  const s = setup();
  const w = world(s, { views: { audit: ["pending"] }, sessions: [writes(roundJson(1, { stop: "reached" }))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /timed out after 45 min/);
  assert.equal(count(w, /gh pr merge/), 0);
  assert.ok(w.clock.t - START >= 45 * MIN);
});

// ---- a PR whose rollup stays empty (no CI on the repo) ----

/** Records the fake clock at each `gh pr create`, so a test can measure from the PR's open. */
const openedAt = (w) => {
  const at = [];
  const run = w.runner;
  w.runner = (cmd, args) => {
    if (cmd === "gh" && args[0] === "pr" && args[1] === "create") at.push(w.clock.t);
    return run(cmd, args);
  };
  return at;
};
const times = (n, v) => Array(n).fill(v);

test("a fix PR with no checks on every poll fails after 10 min, not 45, the PR left open", async () => {
  const s = setup({ maxRounds: 1 });
  const w = world(s, { views: { fix: ["none"] }, sessions: [writes(roundJson(1))] });
  const at = openedAt(w);
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /round 1 pr-fix \(PR #11\): no checks reported after 10 min/);
  assert.equal(count(w, /gh pr merge 11/), 0);
  const waited = w.clock.t - at[1];
  assert.ok(waited >= 10 * MIN && waited < 11 * MIN, `failed ${waited / MIN} min after the PR opened`);
});

test("no checks for two polls, then green: merged as usual", async () => {
  const s = setup({ maxRounds: 1 });
  const w = world(s, { views: { fix: ["none", "none", "green"] }, sessions: [writes(roundJson(1)), finalSession(2)] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "budget", loop.reason);
  assert.equal(count(w, /gh pr merge 11 --squash/), 1);
});

test("a push resets the no-checks timer: 9 min none, behind, 9 min none, then green merges", async () => {
  const s = setup({ maxRounds: 1 });
  const fix = [...times(18, "none"), "behind", ...times(18, "none"), "green"];
  const w = world(s, { views: { fix }, sessions: [writes(roundJson(1)), finalSession(2)] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "budget", loop.reason);
  assert.equal(count(w, /merge --no-edit origin\/main/), 1);
  assert.equal(count(w, /gh pr merge 11 --squash/), 1);
});

// ---- state writes ----

test("every phase change rewrites loop.json; the end is stamped and the worktrees are gone", async () => {
  const s = setup({ maxRounds: 1 });
  const w = world(s, { views: { fix: ["red", "green"] }, sessions: [writes(roundJson(1)), ciFix(1), finalSession(2)] });
  const loop = await drive(s, w);
  const phases = new Set(w.phases);
  for (const p of ["round/session", "merging/pr-audit", "merging/pr-fix", "merging/ci-fix"]) assert.ok(phases.has(p), `phase ${p} seen`);
  assert.ok([...phases].some((p) => p.startsWith("measuring/")), "measuring seen");
  assert.ok(w.contents.size >= phases.size, "at least one write per phase");
  assert.equal(loop.outcome, "budget");
  assert.match(loop.reason, /1 fix round/);
  assert.equal(loop.endedAt, new Date(w.clock.t).toISOString());
  assert.equal(fs.existsSync(path.join(s.dir, "wt-r1")), false);
  assert.equal(fs.existsSync(path.join(s.dir, "wt-r2")), false);
});

// ---- resume ----

const prRef = (number) => number && { number, url: `https://github.com/acme/widgets/pull/${number}` };
const RESUME_PRS = (audit, fix) => ({ audit: prRef(audit), fix: prRef(fix) });

function resumable(at, { prs = RESUME_PRS(null, null), round = roundJson(1), maxRounds = 1, extra = {} } = {}) {
  const s = setup({ maxRounds, step: { round: 1, at, base: "h0", prs, ...extra } });
  fs.mkdirSync(path.join(s.dir, "wt-r1"));
  if (round) fs.writeFileSync(path.join(s.dir, "round-1.json"), JSON.stringify(round));
  return s;
}

test("resume at pr-fix with the PR merged by hand: no push, measuring goes on", async () => {
  const s = resumable("pr-fix", { prs: RESUME_PRS(3, 7) });
  const w = world(s, { prs: { 7: { head: FIX(1), views: ["merged"] } }, sessions: [finalSession(2)] });
  const loop = await drive(s, w);
  assert.equal(count(w, /push origin improve\/\S+\/r1-/), 0);
  assert.equal(count(w, /gh pr create .*r1-/), 0);
  assert.equal(count(w, /gh pr merge 7/), 0);
  assert.equal(loop.rounds[0].prs.fix.number, 7);
  assert.equal(loop.rounds[0].prs.audit.number, 3);
  assert.equal(loop.outcome, "budget");
  assert.equal(w.sessions.length, 1);
});

test("resume at session with the audits branch committed: changes discarded, respawned with resume-audit", async () => {
  const s = resumable("session", { round: null });
  const w = world(s, {
    localBranches: [AUDIT(1), FIX(1)],
    auditFiles: [`audits/${RUN(1)}`, "audits/coverage.json"],
    sessions: [writes(roundJson(1, { stop: "reached" }))],
  });
  const loop = await drive(s, w);
  assert.ok(count(w, /wt-r1 reset --hard/) === 1);
  assert.ok(count(w, /wt-r1 clean -fd/) === 1);
  assert.equal(count(w, new RegExp(`branch -D ${FIX(1)}`)), 1, "the unmeasured fix branch is discarded");
  assert.equal(count(w, /worktree add(?!.*-reconcile)/), 0, "the kept worktree is reused");
  assertOrder(w, /reset --hard/, /^session/);
  assert.equal(w.sessions[0].prompt, `/improve-round docs round 1 of 1 target 100 read 80 loop ${s.dir} resume-audit ${RUN(1)}`);
  assert.equal(loop.outcome, "reached");
});

test("resume at session without the audits commit: respawned from step 1", async () => {
  const s = resumable("session", { round: null });
  const w = world(s, { sessions: [writes(roundJson(1, { stop: "reached" }))] });
  const loop = await drive(s, w);
  assert.ok(count(w, /reset --hard/) === 1);
  assert.equal(w.sessions[0].prompt, `/improve-round docs round 1 of 1 target 100 read 80 loop ${s.dir}`);
  assert.equal(loop.outcome, "reached");
});

/** Session handler that records which local round branches exist when the session starts, then writes `json`. */
const seesBranches = (json, seen) => async (o, w) => {
  seen.push([...w.localBranches]);
  await writes(json)(o, w);
};

test("resume at session with a record-less audits branch: the stale branch is deleted before the respawn", async () => {
  const s = resumable("session", { round: null });
  const seen = [];
  const w = world(s, { localBranches: [AUDIT(1)], auditFiles: [], sessions: [seesBranches(roundJson(1, { stop: "reached" }), seen)] });
  const loop = await drive(s, w);
  assert.equal(count(w, new RegExp(`branch -D ${AUDIT(1)}$`)), 1);
  assertOrder(w, new RegExp(`branch -D ${AUDIT(1)}$`), /^session/);
  assert.deepEqual(seen[0], [], "the session starts with no round branch");
  assert.equal(w.sessions[0].prompt, `/improve-round docs round 1 of 1 target 100 read 80 loop ${s.dir}`);
  assert.equal(loop.outcome, "reached");
});

test("resume at session with the worktree gone: rebuilt at the recorded base, stale round branches deleted", async () => {
  const s = resumable("session", { round: null });
  fs.rmSync(path.join(s.dir, "wt-r1"), { recursive: true });
  const seen = [];
  const w = world(s, { localBranches: [AUDIT(1), FIX(1)], auditFiles: [], sessions: [seesBranches(roundJson(1, { stop: "reached" }), seen)] });
  const loop = await drive(s, w);
  assert.equal(count(w, new RegExp(`worktree add --detach ${path.join(s.dir, "wt-r1")} h0$`)), 1, "at the recorded base, not origin/main");
  assertOrder(w, /worktree prune/, /worktree add/);
  assert.deepEqual(seen[0], []);
  assert.equal(w.sessions[0].prompt, `/improve-round docs round 1 of 1 target 100 read 80 loop ${s.dir}`);
  assert.equal(loop.outcome, "reached");
});

test("resume at pr-audit with the PR open: no new push or PR, the wait resumes on the recorded number", async () => {
  const s = resumable("pr-audit", { prs: RESUME_PRS(3, null), round: roundJson(1, { stop: "reached" }) });
  const w = world(s, { prs: { 3: { head: AUDIT(1), views: ["pending", "green"] } } });
  const loop = await drive(s, w);
  assert.equal(count(w, new RegExp(`push origin ${AUDIT(1)}$`)), 0);
  assert.equal(prCreates(w).length, 0);
  assert.equal(count(w, /gh pr merge 3 --squash/), 1);
  assert.equal(w.sessions.length, 0);
  assert.equal(loop.outcome, "reached");
});

test("resume at ci-fix: the CI-fix session respawns once, then a red ends failed", async () => {
  const s = resumable("ci-fix", { prs: RESUME_PRS(null, 7), round: roundJson(1, { reused: true }), extra: { ciFix: true } });
  const w = world(s, { prs: { 7: { head: FIX(1), views: ["red"] } }, sessions: [ciFix(1)] });
  const loop = await drive(s, w);
  assert.equal(w.sessions.length, 1);
  assert.match(w.sessions[0].prompt, /ci-fix round 1/);
  assert.equal(count(w, new RegExp(`push origin ${FIX(1)}$`)), 1);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /one CI fix/);
});

test("resume at ci-fix with ciBase recorded: the killed session's commit is judged with the new one, and an audits/ change is never pushed", async () => {
  const s = resumable("ci-fix", { prs: RESUME_PRS(null, 7), round: roundJson(1, { reused: true }), extra: { ciFix: true, ciBase: "h0" } });
  const w = world(s, { prs: { 7: { head: FIX(1), views: ["red"] } }, rangeFiles: { "h0..h0+prior": ["audits/x.md"] }, sessions: [ciFix(1, { commit: false })] });
  w.head = "h0+prior";
  const loop = await drive(s, w);
  assert.equal(w.sessions.length, 1);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /the CI-fix commit changes audits\/x\.md/);
  assert.equal(count(w, new RegExp(`push origin ${FIX(1)}$`)), 0);
});

test("resume at ci-fix with ciBase recorded and a prior commit outside audits/: the fix branch is pushed and ciBase is dropped with the move to pr-fix", async () => {
  const s = resumable("ci-fix", { prs: RESUME_PRS(null, 7), round: roundJson(1, { reused: true }), extra: { ciFix: true, ciBase: "h0" } });
  const w = world(s, { prs: { 7: { head: FIX(1), views: ["red"] } }, rangeFiles: { "h0..h0+prior": [] }, sessions: [ciFix(1, { commit: false })] });
  w.head = "h0+prior";
  const loop = await drive(s, w);
  assert.equal(count(w, new RegExp(`push origin ${FIX(1)}$`)), 1, "the fix branch is pushed once");
  const states = [...w.contents].map((raw) => JSON.parse(raw).step).filter(Boolean);
  const afterPush = states.filter((st) => st.at === "pr-fix");
  assert.ok(afterPush.length > 0, "pr-fix was written");
  for (const st of afterPush) assert.equal(st.ciBase, undefined, "no ciBase once the step is pr-fix");
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /one CI fix/);
});

for (const state of ["behind", "dirty"]) {
  test(`resume at ci-fix on a PR now ${state}: the killed session's commit is judged from ciBase before the default branch is merged in`, async () => {
    const s = resumable("ci-fix", { prs: RESUME_PRS(null, 7), round: roundJson(1, { reused: true }), extra: { ciFix: true, ciBase: "h0" } });
    const w = world(s, {
      prs: { 7: { head: FIX(1), views: [state, state, "green"] } },
      rangeFiles: { "h0..h0+prior+ci": [] },
      sessions: [ciFix(1), ...(state === "dirty" ? [resolveSession(1)] : []), finalSession(2)],
    });
    w.head = "h0+prior";
    const loop = await drive(s, w);
    assert.equal(loop.outcome, "budget", loop.reason);
    const session = index(w, /^session .* ci-fix round 1/);
    const judged = index(w, /diff --name-only -z h0\.\.h0\+prior\+ci -- audits\/$/);
    const push = index(w, new RegExp(`push origin ${FIX(1)}$`));
    const merge = index(w, /merge --no-edit origin\/main/);
    assert.ok(session >= 0 && judged > session && push > judged && merge > push, `session ${session}, judged ${judged}, push ${push}, merge ${merge}`);
  });
}

test("a fresh red fix PR: loop.json carries step.ciBase while the CI-fix session runs", async () => {
  const s = setup({ maxRounds: 1 });
  const seen = [];
  const watching = async (o, w) => {
    seen.push(readLoop(s.dir).loop.step.ciBase);
    await ciFix(1)(o, w);
  };
  const w = world(s, { views: { fix: ["red", "green"] }, sessions: [writes(roundJson(1)), watching, finalSession(2)] });
  const loop = await drive(s, w);
  assert.deepEqual(seen, ["h0"]);
  assert.equal(count(w, new RegExp(`push origin ${FIX(1)}$`)), 2, "the first push and the CI-fix push");
  assert.equal(loop.outcome, "budget");
});

test("a finished loop is returned untouched", async () => {
  const s = setup();
  const l = readLoop(s.dir).loop;
  writeLoop(s.dir, { ...l, status: "done", outcome: "reached", reason: "x" });
  const w = world(s);
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "reached");
  assert.equal(w.calls.length, 0);
});

// ---- the real session spawn ----

test("realSpawnSession with a command that cannot start resolves once with the error, and the loop ends failed", async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "spawn-"));
  const command = path.join(d, "no-such-claude");
  let resolutions = 0;
  const r = await realSpawnSession({ prompt: "x", cwd: d, name: "n", outFile: path.join(d, "o"), errFile: path.join(d, "e"), timeoutMs: 60_000, command })
    .then((v) => (resolutions++, v));
  await new Promise((res) => setTimeout(res, 50)); // a second settle (close after error) would throw EBADF here
  assert.equal(resolutions, 1);
  assert.equal(r.status, null);
  assert.match(r.error, /ENOENT/);

  const s = setup();
  const w = world(s);
  const loop = await runLoop({
    dir: s.dir,
    runner: w.runner,
    spawnSession: (o) => realSpawnSession({ ...o, command }),
    install: () => ok(),
    now: () => w.clock.t,
    sleep: async () => {},
    pid: 4242,
  });
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /round 1 session: the session could not start: .*ENOENT/);
  assert.equal(loop.step, undefined);
  assert.equal(typeof loop.endedAt, "string");
  assert.deepEqual(readLoop(s.dir).loop, loop);
});

test("every session may write in the loop dir: runLoop passes it, realSpawnSession puts --add-dir <dir> on the command line", async () => {
  const s = setup({ maxRounds: 1 });
  const w = world(s, { views: { fix: ["red", "green"] }, sessions: [writes(roundJson(1)), ciFix(1), finalSession(2)] });
  await drive(s, w);
  assert.equal(w.sessions.length, 3);
  for (const o of w.sessions) assert.equal(o.addDir, s.dir, `${o.prompt}: no addDir`);

  const d = fs.mkdtempSync(path.join(os.tmpdir(), "argv-"));
  const command = path.join(d, "echo-argv");
  fs.writeFileSync(command, '#!/bin/sh\nfor a in "$@"; do printf \'%s\\n\' "$a"; done\n', { mode: 0o755 });
  const outFile = path.join(d, "o");
  const opts = { prompt: "x", cwd: d, name: "n", outFile, errFile: path.join(d, "e"), timeoutMs: 60_000, command, addDir: "/tmp/loop dir" };
  const r = await realSpawnSession(opts);
  assert.equal(r.status, 0);
  const argv = fs.readFileSync(outFile, "utf8").split("\n");
  const at = argv.indexOf("--add-dir");
  assert.ok(at > 0, `no --add-dir in ${JSON.stringify(argv)}`);
  assert.equal(argv[at + 1], "/tmp/loop dir");
  assert.ok(argv[at + 2].startsWith("-"), "the variadic --add-dir is followed by a flag, so it takes one directory");
});

// ---- heartbeat, session id, stop command (spec §7.2, §7.3, §7.7) ----

test("beat: rewritten at least every beatMs while a session runs (fake clock and timer), and once more after it", async () => {
  const s = setup({ maxRounds: 1 });
  let tick = null;
  const beats = [];
  const slow = async (o, w) => {
    for (let i = 0; i < 3; i++) {
      w.clock.t += 50_000;
      tick();
      beats.push(readLoop(s.dir).loop.beat);
    }
    await writes(roundJson(1, { stop: "reached", run: REACHED }))(o, w);
  };
  const w = world(s, { sessions: [slow] });
  const loop = await runLoop({
    dir: s.dir, runner: w.runner, spawnSession: w.spawnSession, install: () => ok(), now: () => w.clock.t, sleep: async (ms) => { w.clock.t += ms; }, pid: 4242,
    beatMs: 60_000,
    every: (fn, ms) => { assert.equal(ms, 60_000); tick = fn; return () => { tick = null; }; },
  });
  assert.equal(beats.length, 3);
  assert.deepEqual(beats, [50_000, 100_000, 150_000].map((d) => new Date(START + d).toISOString()));
  assert.equal(tick, null, "the timer is cancelled when the loop ends");
  assert.equal(loop.beat, new Date(w.clock.t).toISOString());
  assert.ok(Date.parse(loop.beat) >= START + 150_000);
  assert.equal(readLoop(s.dir).loop.beat, loop.beat);
});

test("beat: a heartbeat that cannot be written warns and the loop goes on to its normal outcome", async () => {
  const s = setup({ maxRounds: 1 });
  let tick;
  const warnings = [];
  const blocked = async (o, w) => {
    const away = `${s.dir}.away`; // a file where the loop's directory should be makes the write throw
    fs.renameSync(s.dir, away);
    fs.writeFileSync(s.dir, "");
    tick();
    fs.rmSync(s.dir);
    fs.renameSync(away, s.dir);
    await writes(roundJson(1, { stop: "reached" }))(o, w);
  };
  const w = world(s, { sessions: [blocked] });
  const loop = await runLoop({
    dir: s.dir, runner: w.runner, spawnSession: w.spawnSession, install: () => ok(), now: () => w.clock.t, sleep: async () => {}, pid: 4242,
    every: (fn) => ((tick = fn), () => {}), warn: (m) => warnings.push(m),
  });
  assert.equal(loop.outcome, "reached", loop.reason);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^heartbeat not written: \S/);
});

test("the driver saves its own start time beside its pid, and drops a dead driver's when ps cannot say", async () => {
  for (const [readProc, want] of [[() => ({ lstart: "T1" }), "T1"], [() => null, undefined], [() => { throw new Error("no ps"); }, undefined]]) {
    const s = setup();
    writeLoop(s.dir, { ...readLoop(s.dir).loop, pid: 1, pidStart: "T0" });
    const w = world(s, { sessions: [writes(roundJson(1, { stop: "reached" }))] });
    const loop = await runLoop({ dir: s.dir, runner: w.runner, spawnSession: w.spawnSession, install: () => ok(), now: () => w.clock.t, sleep: async () => {}, pid: 4242, readProc });
    assert.deepEqual([loop.pid, loop.pidStart, readLoop(s.dir).loop.pidStart], [4242, want, want]);
  }
});

test("beat: the real timer fires on beatMs while the driver waits", async () => {
  const s = setup({ maxRounds: 1 });
  const seen = new Set();
  const w = world(s, { sessions: [async (o, w) => {
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 25));
      w.clock.t += 1000;
      seen.add(readLoop(s.dir).loop.beat);
    }
    await writes(roundJson(1, { stop: "reached", run: REACHED }))(o, w);
  }] });
  await runLoop({ dir: s.dir, runner: w.runner, spawnSession: w.spawnSession, install: () => ok(), now: () => w.clock.t, sleep: async () => {}, pid: 4242, beatMs: 10 });
  assert.ok(seen.size >= 3, `only ${seen.size} distinct beats`);
});

test("beat: rewritten while a slow asynchronous install runs (the event loop is not blocked)", async () => {
  const s = setup({ maxRounds: 1 });
  const w = world(s, { sessions: [writes(roundJson(1, { stop: "reached", run: REACHED }))] });
  const seen = new Set();
  const install = async () => {
    for (let i = 0; i < 8; i++) {
      await new Promise((r) => setTimeout(r, 25));
      w.clock.t += 1000;
      seen.add(readLoop(s.dir).loop.beat);
    }
    return ok();
  };
  await runLoop({ dir: s.dir, runner: w.runner, spawnSession: w.spawnSession, install, now: () => w.clock.t, sleep: async () => {}, pid: 4242, beatMs: 10 });
  assert.ok(seen.size >= 4, `only ${seen.size} distinct beats during the install`);
});

test("makeAsyncRunner: output, exit status, a spawn error and a timeout (naming it) without blocking the event loop", async () => {
  const run = makeAsyncRunner(60_000);
  const r = await run(process.execPath, ["-e", "process.stdout.write('hi'); process.stderr.write('e'); process.exit(3)"]);
  assert.deepEqual(r, { status: 3, stdout: "hi", stderr: "e" });
  assert.equal((await run("/no/such/binary", [])).status, 1);
  let ticks = 0;
  const t = setInterval(() => ticks++, 20);
  const slow = await makeAsyncRunner(300)(process.execPath, ["-e", "setTimeout(() => {}, 20000)"]);
  clearInterval(t);
  assert.notEqual(slow.status, 0);
  assert.match(slow.stderr, /timed out after 0\.3 s/);
  assert.ok(ticks >= 5, `the event loop ran ${ticks} ticks during the call`);
});

test("runLoop leaves no SIGTERM listener behind: after a finished loop, an unreadable one and a normal end", async () => {
  const before = process.listenerCount("SIGTERM");
  const s = setup({ maxRounds: 1 });
  const w = world(s, { sessions: [writes(roundJson(1, { stop: "reached", run: REACHED }))] });
  await drive(s, w);
  assert.equal(process.listenerCount("SIGTERM"), before);
  await drive(s, w); // finished: returned untouched
  assert.equal(process.listenerCount("SIGTERM"), before);
  await assert.rejects(runLoop({ dir: path.join(s.root, "none"), runner: w.runner, spawnSession: w.spawnSession, install: () => ok() }));
  assert.equal(process.listenerCount("SIGTERM"), before);
});

/** The pid of a process that has already ended. */
const deadPid = () => spawnSync("/bin/sh", ["-c", "exit 0"]).pid;

test("a resumed loop starts without the dead driver's step.session", async () => {
  const s = setup({ maxRounds: 1, step: { round: 1, at: "session", session: "dead-session", sessionPid: deadPid() } });
  const w = world(s, { sessions: [writes(roundJson(1, { stop: "reached", run: REACHED }))] });
  await drive(s, w);
  const first = [...w.contents].map((c) => JSON.parse(c))[0];
  assert.equal(first.step.session, undefined);
  assert.equal(first.step.sessionPid, undefined);
  assert.ok(![...w.contents].some((c) => c.includes("dead-session")));
});

test("SIGTERM during a call that would be retried: no second child, outcome stopped", async () => {
  const s = setup();
  const w = world(s);
  let seen = 0;
  const runner = (cmd, args) => {
    if (cmd === "gh" && args[0] === "repo") {
      seen++;
      process.emit("SIGTERM"); // abandon arrives while this call runs; the call comes back failed
      return { status: 1, stdout: "", stderr: "killed" };
    }
    return w.runner(cmd, args);
  };
  const loop = await runLoop({ dir: s.dir, runner, spawnSession: w.spawnSession, install: () => ok(), now: () => w.clock.t, sleep: async () => {}, pid: 4242, killSessions: () => {} });
  assert.equal(seen, 1, "the failed call was not retried");
  assert.equal(loop.outcome, "stopped");
  assert.match(loop.reason, /^abandoned while running/);
  assert.equal(w.sessions.length, 0);
  assert.equal(readLoop(s.dir).loop.outcome, "stopped");
});

test("SIGTERM during the install: outcome stopped (not failed), no session spawned", async () => {
  const s = setup();
  const w = world(s);
  const install = async () => {
    process.emit("SIGTERM");
    return { status: 1, stdout: "", stderr: "terminated" };
  };
  const loop = await runLoop({ dir: s.dir, runner: w.runner, spawnSession: w.spawnSession, install, now: () => w.clock.t, sleep: async () => {}, pid: 4242, killSessions: () => {} });
  assert.equal(loop.outcome, "stopped");
  assert.match(loop.reason, /^abandoned while running/);
  assert.equal(w.sessions.length, 0);
});

test("makeAsyncRunner: a child that ignores SIGTERM is sent SIGKILL after the grace", async () => {
  const started = Date.now();
  const r = await makeAsyncRunner(150, { graceMs: 100 })(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"]);
  assert.ok(Date.now() - started < 5000);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /timed out after 0\.15 s/);
});

test("realSpawnSession: a session group that ignores SIGTERM is sent SIGKILL after the grace", { timeout: 10_000 }, async () => {
  const pidFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "spawnpid-")), "pid");
  const { d, command } = fakeClaude(`trap '' TERM\nsleep 60 &\necho $! > '${pidFile}'\nwait`);
  const started = Date.now();
  // 1.5 s, not less: macOS can take a few hundred ms on the first exec of a new script, and a SIGTERM before the `trap` line ends the test early.
  const r = await realSpawnSession({ prompt: "x", cwd: d, name: "n", outFile: path.join(d, "o"), errFile: path.join(d, "e"), timeoutMs: 1500, graceMs: 100, command });
  assert.ok(Date.now() - started < 6000);
  assert.equal(r.timedOut, true);
  assert.notEqual(r.status, 0);
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (let i = 0; i < 40 && alive(); i++) await new Promise((res) => setTimeout(res, 50));
  assert.equal(alive(), false, "the sleep in the session's group is gone");
});

/**
 * A shell body whose leader exits on SIGTERM while a child of its group ignores it: the leader closes at once, so only a signal sent then reaches the child.
 * The child's stdio goes to /dev/null, or it would hold a runner's pipe open and `close` would wait for it. It writes its pid after its `trap`.
 */
const leavesChild = (pidFile) => `sh -c 'trap "" TERM; echo $$ > "${pidFile}"; exec sleep 60' > /dev/null 2>&1 &\nwait`;
const childPidFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "childpid-")), "pid");
/** Asserts that the child named in `pidFile` is gone within 2 s, and kills it when it is not. */
const childGone = async (pidFile) => {
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  assert.ok(pid > 0, "the child wrote its pid");
  try {
    for (let i = 0; i < 40 && alive(pid); i++) await new Promise((res) => setTimeout(res, 50));
    assert.equal(alive(pid), false, "the child that ignores SIGTERM is gone");
  } finally {
    if (alive(pid)) process.kill(pid, "SIGKILL");
  }
};

test("realSpawnSession past its timeout: a child that outlives the session's own exit is killed too", { timeout: 15_000 }, async () => {
  const pidFile = childPidFile();
  const { d, command } = fakeClaude(leavesChild(pidFile));
  const r = await realSpawnSession({ prompt: "x", cwd: d, name: "n", outFile: path.join(d, "o"), errFile: path.join(d, "e"), timeoutMs: 1500, command });
  assert.equal(r.timedOut, true);
  await childGone(pidFile);
});

test("killSessions during a session: it resolves as not timed out, and a child that ignores SIGTERM is killed too", { timeout: 15_000 }, async () => {
  const pidFile = childPidFile();
  const { d, command } = fakeClaude(leavesChild(pidFile));
  const pending = realSpawnSession({ prompt: "x", cwd: d, name: "n", outFile: path.join(d, "o"), errFile: path.join(d, "e"), timeoutMs: 60_000, command });
  await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").endsWith("\n"), "the session's child to start");
  killSessions();
  const r = await pending;
  assert.equal(r.timedOut, false);
  await childGone(pidFile);
});

test("makeAsyncRunner past its timeout: a child that outlives the call's own exit is killed too", { timeout: 15_000 }, async () => {
  const pidFile = childPidFile();
  const r = await makeAsyncRunner(1500)("/bin/sh", ["-c", leavesChild(pidFile)]);
  assert.equal(r.status, 1);
  assert.equal(r.stderr, "timed out after 1.5 s");
  await childGone(pidFile);
});

const initLine = (id) => `${JSON.stringify({ type: "system", subtype: "init", session_id: id })}\n`;
const fakeClaude = (body) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "claude-"));
  const command = path.join(d, "claude");
  fs.writeFileSync(command, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return { d, command };
};

test("the stream-json init event sets step.session while the session runs; afterwards it is gone and rounds[0].session keeps it", async () => {
  const s = setup({ maxRounds: 1 });
  const flag = path.join(s.root, "go");
  const { command } = fakeClaude(`printf '%s\\n' '${initLine("s-1").trim()}'\nwhile [ ! -f '${flag}' ]; do sleep 0.02; done`);
  const w = world(s, { sessions: [writes(roundJson(1, { stop: "reached", run: REACHED }))] });
  const during = [];
  const after = [];
  let ended = false;
  const runner = (cmd, args) => {
    after.push([ended, readLoop(s.dir).loop.step?.session]);
    return w.runner(cmd, args);
  };
  const loop = await runLoop({
    // A missed init line leaves the child waiting for the flag: the short session timeout fails the test in seconds, not 90 minutes.
    dir: s.dir, runner, install: () => ok(), now: () => w.clock.t, sleep: async () => {}, pid: 4242, timeouts: { sessionMs: 15_000 },
    spawnSession: async (o) => {
      const r = await realSpawnSession({ ...o, command, sessionPollMs: 10, onSession: (id) => {
        o.onSession(id);
        during.push(readLoop(s.dir).loop.step.session);
        fs.writeFileSync(flag, "");
      } });
      ended = true;
      await w.spawnSession(o);
      return r;
    },
  });
  assert.deepEqual(during, ["s-1"]);
  assert.ok(after.filter(([e]) => e).length > 0);
  for (const [e, id] of after) if (e) assert.equal(id, undefined, "step.session cleared once the session exited");
  assert.equal(loop.outcome, "reached");
  assert.equal(loop.rounds[0].session, "s-1");
  assert.equal(readLoop(s.dir).loop.rounds[0].session, "s-1");
});

test("realSpawnSession calls onSpawn once with the pid of the session's process group, the guard with the session's deadline plus a minute", async () => {
  const flag = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "onspawn-")), "go");
  const { d, command } = fakeClaude(`while [ ! -f '${flag}' ]; do sleep 0.02; done`);
  const pids = [];
  const pending = realSpawnSession({ prompt: "x", cwd: d, name: "n", outFile: path.join(d, "o"), errFile: path.join(d, "e"), timeoutMs: 15_000, command, onSpawn: (pid) => pids.push(pid) });
  assert.equal(pids.length, 1);
  assert.equal(alive(-pids[0]), true, "the group exists while the session runs");
  const args = () => spawnSync("ps", ["-ww", "-o", "args=", "-p", String(pids[0])], { encoding: "utf8" }).stdout;
  await until(() => args().includes("session-guard.mjs 75000 -- "), "the group leader to be the guard");
  fs.writeFileSync(flag, "");
  assert.equal((await pending).status, 0);
  assert.equal(pids.length, 1);
});

test("step.sessionPid is saved while a session runs and cleared when it ends", async () => {
  const s = setup({ maxRounds: 1 });
  const w = world(s, { sessions: [writes(roundJson(1, { stop: "reached", run: REACHED }))] });
  const seen = [];
  const runner = (cmd, args) => (seen.push(readLoop(s.dir).loop.step?.sessionPid), w.runner(cmd, args));
  let during;
  const loop = await runLoop({
    dir: s.dir, runner, install: () => ok(), now: () => w.clock.t, sleep: async () => {}, pid: 4242,
    spawnSession: async (o) => {
      o.onSpawn(4343);
      during = readLoop(s.dir).loop.step.sessionPid;
      return w.spawnSession(o);
    },
  });
  assert.equal(loop.outcome, "reached");
  assert.equal(during, 4343);
  assert.ok(seen.length > 0);
  assert.ok(seen.every((pid) => pid === undefined), "no git or gh call runs beside a recorded session");
});

test("realSpawnSession reports an init event that arrives only at exit, once, and ignores other lines", async () => {
  const { d, command } = fakeClaude(`printf '%s\\n' '{"type":"assistant"}' 'not json' '${initLine("s-9").trim()}' '${initLine("s-10").trim()}'`);
  const ids = [];
  const r = await realSpawnSession({ prompt: "x", cwd: d, name: "n", outFile: path.join(d, "o"), errFile: path.join(d, "e"), timeoutMs: 60_000, command, onSession: (id) => ids.push(id) });
  assert.equal(r.status, 0);
  assert.deepEqual(ids, ["s-9"]);
});

/** `start` on a registered repo with `<AM_HOME>` named `homeName`, its driver faked as process `pid`; returns the loop directory it printed. */
async function startLoop({ homeName = "am", pid = 5 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "loopstart-"));
  const repoDir = path.join(root, "repo");
  const home = path.join(root, homeName);
  fs.mkdirSync(path.join(repoDir, "audits"), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(repoDir, "audits", "2026-12-04-audit.json"), JSON.stringify({ state: { dims: { docs: { status: "measured" } } } }));
  fs.writeFileSync(path.join(home, "registry.json"), JSON.stringify({ schema: 1, repos: [{ name: "repo", path: identityOf(repoDir) }] }));
  const runner = (cmd, args) => {
    const line = args.join(" ");
    if (/remote get-url/.test(line)) return ok("git@github.com:acme/widgets.git\n");
    if (args[0] === "api") return ok(JSON.stringify({ allow_auto_merge: true }));
    if (/repo view/.test(line)) return ok(JSON.stringify({ defaultBranchRef: { name: "main" } }));
    if (/rev-parse/.test(line)) return ok("abc1234deadbeef\n");
    return ok();
  };
  const c = capture();
  const code = await cliMain(["start", "--repo", repoDir, "docs"], { env: { AM_HOME: home }, kill: dead, runner, spawnDriver: () => ({ pid, logFile: "x" }), ...c });
  assert.equal(code, 0, c.out.join("\n"));
  return { home, dir: c.out[0].replace(/^loop /, "") };
}

test("CLI start writes stopCommand: node <abs loop.mjs> abandon --loop <abs loop dir>", async () => {
  const { dir } = await startLoop();
  const loop = readLoop(dir).loop;
  assert.match(loop.stopCommand, /^node \/.+\/loop\.mjs abandon --loop \/.+$/);
  assert.equal(loop.stopCommand, `node ${LOOP_MJS} abandon --loop ${dir}`);
  assert.ok(fs.existsSync(LOOP_MJS));
});

test("the stored stopCommand runs as typed with a space in AM_HOME: it abandons the loop", async () => {
  const { home, dir } = await startLoop({ homeName: "my am", pid: deadPid() });
  const r = spawnSync("sh", ["-c", readLoop(dir).loop.stopCommand], { env: { ...process.env, AM_HOME: home }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readLoop(dir).loop.outcome, "stopped");
});

// ---- launch write-back (spec §7.5) ----

function launchHome({ record = { state: { dims: { docs: { status: "measured" } } } }, registered = true, launch = {}, autoMerge = true, loopOver } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "launchwb-"));
  const repoDir = path.join(root, "repo");
  const home = path.join(root, "am");
  fs.mkdirSync(path.join(repoDir, "audits"), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  if (record) fs.writeFileSync(path.join(repoDir, "audits", "2026-12-04-audit.json"), JSON.stringify(record));
  fs.writeFileSync(path.join(home, "registry.json"), JSON.stringify({ schema: 1, repos: registered ? [{ name: "repo", path: identityOf(repoDir) }] : [] }));
  const launchId = "20261204T100000-abc123";
  const file = launchFile(home, launchId);
  writeLaunch(file, {
    schema: 1, launchId, row: "r", repo: identityOf(repoDir), kind: "improve", dim: "docs", surface: "dashboard", status: "starting",
    startedAt: "2026-12-04T10:00:00.000Z", updatedAt: "2026-12-04T10:00:00.000Z", ...launch,
  });
  const runner = (cmd, args) => {
    const line = args.join(" ");
    if (/remote get-url/.test(line)) return ok("git@github.com:acme/widgets.git\n");
    if (args[0] === "api") return ok(JSON.stringify({ allow_auto_merge: autoMerge }));
    if (/repo view/.test(line)) return ok(JSON.stringify({ defaultBranchRef: { name: "main" } }));
    if (/rev-parse/.test(line)) return ok("abc1234deadbeef\n");
    return ok();
  };
  // `repo` starts another clone (see `addClone`); `kill` replaces the dead-pid default. Every dir a driver was spawned for lands in `spawnedDirs`.
  const spawnedDirs = [];
  const run = (extra = [], dim = "docs", { repo = repoDir, kill = dead } = {}) => {
    const c = capture();
    let spawned = 0;
    const NOW = Date.parse("2026-12-04T10:00:30Z");
    const spawnDriver = (d) => (spawned++, spawnedDirs.push(d), { pid: 5, logFile: "x" });
    return cliMain(["start", "--repo", repo, dim, ...extra], { env: { AM_HOME: home }, kill, runner, now: () => NOW, spawnDriver, ...c }).then((code) => ({ code, out: c.out, spawned }));
  };
  /** A second registered clone of the same GitHub repo (the runner answers every clone alike), with its own run record. */
  const addClone = (name) => {
    const dir = path.join(root, name);
    fs.mkdirSync(path.join(dir, "audits"), { recursive: true });
    if (record) fs.writeFileSync(path.join(dir, "audits", "2026-12-04-audit.json"), JSON.stringify(record));
    const reg = JSON.parse(fs.readFileSync(path.join(home, "registry.json"), "utf8"));
    reg.repos.push({ name, path: identityOf(dir) });
    fs.writeFileSync(path.join(home, "registry.json"), JSON.stringify(reg));
    return dir;
  };
  return { root, repoDir, home, file, launchId, run, addClone, spawnedDirs, rec: () => readLaunch(file).record };
}

// The loop id launchHome's fixed clock and tip give a docs start.
const SAME_SECOND_ID = "20261204T100030-docs-abc1234";

test("two clones starting the same dimension in the same second get two loops: the second takes the -2 id", async () => {
  const h = launchHome();
  const clone = h.addClone("clone");
  const first = await h.run(["--launch", h.launchId]);
  assert.equal(first.code, 0, first.out.join("\n"));
  const firstDir = loopDir(h.home, SAME_SECOND_ID);
  assert.equal(first.out[0], `loop ${firstDir}`);
  const before = fs.readFileSync(path.join(firstDir, "loop.json"));
  const second = await h.run([], "docs", { repo: clone });
  assert.equal(second.code, 0, second.out.join("\n"));
  const secondDir = loopDir(h.home, `${SAME_SECOND_ID}-2`);
  assert.equal(second.out[0], `loop ${secondDir}`);
  assert.deepEqual(fs.readFileSync(path.join(firstDir, "loop.json")), before);
  const a = readLoop(firstDir).loop;
  const b = readLoop(secondDir).loop;
  assert.deepEqual([a.repo, a.loopId], [identityOf(h.repoDir), SAME_SECOND_ID]);
  assert.deepEqual([b.repo, b.loopId], [identityOf(clone), `${SAME_SECOND_ID}-2`]);
  assert.match(a.stopCommand, new RegExp(`--loop ${firstDir}$`));
  assert.match(b.stopCommand, new RegExp(`--loop ${secondDir}$`));
  assert.deepEqual(h.spawnedDirs, [firstDir, secondDir]);
});

test("a same-clone start racing a loop already at its id: refused with the existing loop's line, nothing spawned or written", async () => {
  const h = launchHome();
  const dir = loopDir(h.home, SAME_SECOND_ID);
  // The racing first start: same clone, same dimension, live pid. Its `launch` is this start's, so preflight's one-run check lets the start through,
  // as it does when both starts pass preflight before either writes.
  writeLoop(dir, {
    schema: SCHEMA, loopId: SAME_SECOND_ID, repo: identityOf(h.repoDir), dimension: "docs", target: { score: 100, grade: "A", source: "default" }, maxRounds: 3,
    status: "round", rounds: [], pid: 4242, launch: h.launchId, startedAt: "2026-12-04T10:00:30.000Z",
  });
  const before = fs.readFileSync(path.join(dir, "loop.json"));
  const live = (pid) => {
    if (pid !== 4242) dead();
    return true;
  };
  const r = await h.run(["--launch", h.launchId], "docs", { kill: live });
  assert.equal(r.code, 1, r.out.join("\n"));
  assert.deepEqual(r.out, [`loop ${SAME_SECOND_ID} is running (pid 4242)`]);
  assert.equal(r.spawned, 0);
  assert.equal(fs.existsSync(loopDir(h.home, `${SAME_SECOND_ID}-2`)), false);
  assert.deepEqual(fs.readFileSync(path.join(dir, "loop.json")), before);
  assert.equal(h.rec().status, "refused");
  assert.equal(h.rec().reason, r.out[0]);
});

test("an unreadable loop.json at the plain id is not this clone's: start takes the -2 id", async () => {
  const h = launchHome();
  fs.mkdirSync(loopDir(h.home, SAME_SECOND_ID), { recursive: true });
  fs.writeFileSync(path.join(loopDir(h.home, SAME_SECOND_ID), "loop.json"), "{");
  const r = await h.run(["--launch", h.launchId]);
  assert.equal(r.code, 0, r.out.join("\n"));
  assert.equal(r.out[0], `loop ${loopDir(h.home, `${SAME_SECOND_ID}-2`)}`);
  assert.equal(fs.readFileSync(path.join(loopDir(h.home, SAME_SECOND_ID), "loop.json"), "utf8"), "{");
});

test("all nine ids of the second taken by other clones: start refuses, spawns nothing", async () => {
  const h = launchHome();
  for (let n = 1; n <= 9; n++) {
    const id = n === 1 ? SAME_SECOND_ID : `${SAME_SECOND_ID}-${n}`;
    writeLoop(loopDir(h.home, id), {
      schema: SCHEMA, loopId: id, repo: `/elsewhere/${n}`, dimension: "docs", target: { score: 100, grade: "A", source: "default" }, maxRounds: 3,
      status: "round", rounds: [], startedAt: "2026-12-04T10:00:30.000Z",
    });
  }
  const r = await h.run(["--launch", h.launchId]);
  assert.equal(r.code, 1);
  assert.deepEqual(r.out, [`loop ids ${SAME_SECOND_ID}…-9 are all taken: try again`]);
  assert.equal(r.spawned, 0);
  assert.equal(fs.existsSync(loopDir(h.home, `${SAME_SECOND_ID}-10`)), false);
});

test("start writes target.readPct: the typed value, else 80", async () => {
  for (const [extra, want] of [[["read", "70"], 70], [[], 80]]) {
    const h = launchHome();
    const r = await h.run(["--launch", h.launchId, ...extra]);
    assert.equal(r.code, 0, r.out.join("\n"));
    const dir = r.out[0].replace(/^loop /, "");
    assert.equal(readLoop(dir).loop.target.readPct, want);
  }
});

test("--launch, auto-merge off: record refused with the preflight line and allowAutoMerge false", async () => {
  const h = launchHome({ autoMerge: false });
  const r = await h.run(["--launch", h.launchId]);
  assert.equal(r.code, 1);
  assert.equal(h.rec().status, "refused");
  assert.equal(h.rec().reason, r.out[0]);
  assert.match(h.rec().reason, /auto-merge/);
  assert.equal(h.rec().allowAutoMerge, false);
});

test("--launch, a later refusal: allowAutoMerge true", async () => {
  const h = launchHome({ record: null });
  const r = await h.run(["--launch", h.launchId]);
  assert.equal(r.code, 1);
  assert.equal(h.rec().status, "refused");
  assert.equal(h.rec().reason, "no audit has run on this repo: run /audit first");
  assert.equal(h.rec().allowAutoMerge, true);
});

test("--launch, an unfinished loop: refused with the unfinished line, nothing asked, exit 3", async () => {
  const h = launchHome();
  const dir = path.join(h.home, "improve", LOOP_ID);
  writeLoop(dir, {
    schema: SCHEMA, loopId: LOOP_ID, repo: identityOf(h.repoDir), dimension: "docs", target: { score: 100, grade: "A", source: "default" }, maxRounds: 3,
    status: "merging", step: { round: 2, at: "pr-fix" }, rounds: [], pid: 4242, startedAt: "2026-12-04T09:00:00.000Z",
  });
  const r = await h.run(["--launch", h.launchId]);
  assert.equal(r.code, 3);
  assert.match(h.rec().reason, /^unfinished loop /);
  assert.equal(h.rec().reason, r.out[0]);
  assert.equal(h.rec().status, "refused");
  assert.equal(r.spawned, 0);
});

test("--launch, a good start: record started with loopId and allowAutoMerge; loop.json carries launch and allowAutoMerge", async () => {
  const h = launchHome();
  const r = await h.run(["--launch", h.launchId]);
  assert.equal(r.code, 0, r.out.join("\n"));
  const loop = readLoop(r.out[0].replace(/^loop /, "")).loop;
  assert.equal(h.rec().status, "started");
  assert.equal(h.rec().loopId, loop.loopId);
  assert.equal(h.rec().allowAutoMerge, true);
  assert.equal(loop.launch, h.launchId);
  assert.equal(loop.allowAutoMerge, true);
});

test("launchGate: a failed record or a dismissed one stops with its line; an unknown id is ignored", async () => {
  const f = launchHome({ launch: { status: "failed" } });
  const r = await f.run(["--launch", f.launchId]);
  assert.equal(r.code, 1);
  assert.deepEqual(r.out, ["the board marked this launch failed"]);
  assert.equal(r.spawned, 0);
  assert.equal(f.rec().status, "failed");
  const d = launchHome({ launch: { dismissedAt: "2026-12-04T10:00:10.000Z" } });
  const r2 = await d.run(["--launch", d.launchId]);
  assert.equal(r2.code, 1);
  assert.deepEqual(r2.out, ["this launch was dismissed on the board"]);
  assert.equal(r2.spawned, 0);
  const u = launchHome();
  assert.deepEqual(launchGate(u.home, "nope"), {});
  assert.deepEqual(launchGate(u.home, undefined), {});
  assert.deepEqual(launchGate(u.home, u.launchId), { file: u.file });
  fs.rmSync(u.file);
  const r3 = await u.run(["--launch", "nope"]);
  assert.equal(r3.code, 0);
  assert.equal(r3.spawned, 1);
});

test("--launch: another live launch record on the repo refuses; the launch's own id is skipped", async () => {
  const h = launchHome();
  writeLaunch(launchFile(h.home, "20261204T095900-other1"), {
    schema: 1, launchId: "20261204T095900-other1", row: "r", repo: identityOf(h.repoDir), kind: "measure", surface: "dashboard", status: "started", phase: "audit",
    startedAt: "2026-12-04T10:00:00.000Z", updatedAt: "2026-12-04T10:00:00.000Z", beat: "2026-12-04T10:00:00.000Z",
  });
  const r = await h.run(["--launch", h.launchId]);
  assert.equal(r.code, 1);
  assert.equal(r.out[0], "An audit of the whole repo is running on this repo: one run per dimension (docs)");
  assert.equal(h.rec().status, "refused");
});

test("--launch: its own live record does not block the start", async () => {
  const h = launchHome({ launch: { status: "started", phase: "audit", kind: "measure", beat: "2026-12-04T10:00:00.000Z" } });
  const r = await h.run(["--launch", h.launchId]);
  assert.equal(r.code, 0, r.out.join("\n"));
});

// ---- fast-forward of the checkout after a merge (spec §7.4) ----

const sh = (cwd, ...args) => {
  const r = spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const commitFile = (cwd, name, text) => {
  fs.writeFileSync(path.join(cwd, name), text);
  sh(cwd, "add", name);
  sh(cwd, "commit", "-q", "-m", `edit ${name}`);
};

/** A loop whose `repo` is a real clone of a real bare origin, with a newer commit on origin/main than the clone has. */
function realCheckout() {
  const s = setup({ maxRounds: 1 });
  const origin = path.join(s.root, "origin.git");
  const other = path.join(s.root, "other");
  fs.rmSync(s.repo, { recursive: true });
  sh(s.root, "init", "-q", "--bare", "-b", "main", origin);
  sh(s.root, "clone", "-q", origin, other);
  commitFile(other, "a.txt", "1");
  sh(other, "push", "-q", "origin", "HEAD:main");
  sh(s.root, "clone", "-q", origin, s.repo);
  commitFile(other, "b.txt", "2");
  sh(other, "push", "-q", "origin", "HEAD:main");
  return { ...s, other, newHead: sh(other, "rev-parse", "HEAD"), oldHead: sh(s.repo, "rev-parse", "HEAD") };
}

/** Runs one round that merges only its audits PR; the driver's calls on the real checkout for the fast-forward go to real git. */
async function mergeWithRealCheckout(c) {
  const w = world(c, { sessions: [writes(roundJson(1, { stop: "reached", run: REACHED }))] });
  const fake = w.runner;
  const realSubs = new Set(["symbolic-ref", "status", "fetch", "merge"]);
  w.runner = (cmd, args) => {
    const [dash, dir, sub] = args;
    if (cmd === "git" && dash === "-C" && dir === c.repo && realSubs.has(sub)) {
      w.calls.push([cmd, ...args].join(" "));
      const r = spawnSync("git", args, { encoding: "utf8" });
      return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
    }
    return fake(cmd, args);
  };
  return drive(c, w);
}

test("a clean checkout on the default branch is fast-forwarded after the merge: pulled true", async () => {
  const c = realCheckout();
  const loop = await mergeWithRealCheckout(c);
  assert.equal(loop.outcome, "reached");
  assert.equal(loop.rounds[0].prs.audit.pulled, true);
  assert.equal(sh(c.repo, "rev-parse", "HEAD"), c.newHead);
  assert.equal(readLoop(c.dir).loop.rounds[0].prs.audit.pulled, true);
});

test("a dirty checkout is left alone: pulled false", async () => {
  const c = realCheckout();
  fs.writeFileSync(path.join(c.repo, "a.txt"), "changed");
  const loop = await mergeWithRealCheckout(c);
  assert.equal(loop.rounds[0].prs.audit.pulled, false);
  assert.equal(sh(c.repo, "rev-parse", "HEAD"), c.oldHead);
  assert.equal(fs.readFileSync(path.join(c.repo, "a.txt"), "utf8"), "changed");
});

test("a checkout on another branch is left alone: pulled false", async () => {
  const c = realCheckout();
  sh(c.repo, "switch", "-q", "-c", "feature");
  const loop = await mergeWithRealCheckout(c);
  assert.equal(loop.rounds[0].prs.audit.pulled, false);
  assert.equal(sh(c.repo, "rev-parse", "main"), c.oldHead);
  assert.equal(sh(c.repo, "rev-parse", "--abbrev-ref", "HEAD"), "feature");
});

test("a diverged local main (--ff-only fails) is left unchanged: pulled false", async () => {
  const c = realCheckout();
  commitFile(c.repo, "local.txt", "mine");
  const mine = sh(c.repo, "rev-parse", "HEAD");
  const loop = await mergeWithRealCheckout(c);
  assert.equal(loop.rounds[0].prs.audit.pulled, false);
  assert.equal(sh(c.repo, "rev-parse", "HEAD"), mine);
});

// ---- the real git/gh runner ----

test("makeRunner kills a call past its timeout and reports a failed call naming it; realRunner's timeout is a few minutes", () => {
  const started = Date.now();
  const r = makeRunner(200)(process.execPath, ["-e", "setTimeout(() => {}, 20000)"]);
  assert.ok(Date.now() - started < 10_000, "the hung call was killed");
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /timed out after 0\.2 s/);
  assert.equal(makeRunner(60_000)(process.execPath, ["-e", "process.stdout.write('hi')"]).stdout, "hi");
  assert.ok(RUNNER_TIMEOUT_MS >= 60_000 && RUNNER_TIMEOUT_MS <= 10 * 60_000, `RUNNER_TIMEOUT_MS ${RUNNER_TIMEOUT_MS}`);
});

// ---- CLI ----

function cliHome({ outcome, beat, pid = 999999, step = { round: 2, at: "pr-fix", base: "h0" } } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "loopcli-"));
  const repoDir = path.join(root, "repo");
  fs.mkdirSync(repoDir);
  const home = path.join(root, "am");
  const dir = loopDir(home, LOOP_ID);
  writeLoop(dir, {
    schema: SCHEMA,
    loopId: LOOP_ID,
    repo: identityOf(repoDir),
    dimension: "docs",
    target: { score: 100, grade: "A", source: "default" },
    maxRounds: 3,
    status: "merging",
    step,
    rounds: [],
    pid,
    startedAt: "2026-12-04T09:00:00.000Z",
    beat,
    ...(outcome ? { outcome, status: "done" } : {}),
  });
  return { root, repoDir, home, dir };
}

/** The beat of a driver at work: with no `pidStart` in the file, a live pid counts as the driver only beside one. */
const beating = () => new Date().toISOString();
const dead = () => {
  throw Object.assign(new Error("no such process"), { code: "ESRCH" });
};
const capture = () => {
  const out = [];
  return { out, log: (m) => out.push(m), error: (m) => out.push(m) };
};
const noRunner = () => {
  throw new Error("no git/gh call expected");
};

test("CLI start on a dead unfinished loop: exit 3 and the resume-or-abandon line", async () => {
  const h = cliHome();
  const c = capture();
  const code = await cliMain(["start", "--repo", h.repoDir, "docs"], { env: { AM_HOME: h.home }, kill: dead, runner: noRunner, ...c });
  assert.equal(code, 3);
  assert.deepEqual(c.out, [`unfinished loop ${LOOP_ID} (round 2, pr-fix): run "loop.mjs resume --loop ${h.dir}" or "loop.mjs abandon --loop ${h.dir}"`]);
});

test("CLI start with a bad request: exit 1 naming the allowed forms", async () => {
  const h = cliHome();
  const c = capture();
  const code = await cliMain(["start", "--repo", h.repoDir, "docs", "to", "F"], { env: { AM_HOME: h.home }, kill: dead, runner: noRunner, ...c });
  assert.equal(code, 1);
  assert.match(c.out[0], /letter A–E/);
});

test("CLI resume on a running loop: exit 1, nothing spawned", async () => {
  const h = cliHome({ pid: process.pid, beat: beating() });
  const c = capture();
  let spawned = 0;
  const code = await cliMain(["resume", "--loop", h.dir], { env: { AM_HOME: h.home }, spawnDriver: () => (spawned++, { pid: 1, logFile: "x" }), ...c });
  assert.equal(code, 1);
  assert.equal(spawned, 0);
  assert.match(c.out[0], /running/);
});

test("resume refuses a live driver after a clock step", async () => {
  const proc = { ppid: 1, comm: "node", lstart: "Fri Dec  4 09:05:08 2026", startedMs: Date.parse("2026-12-04T09:05:08Z"), startId: "linux:boot:500" };
  for (const over of [{ pidStartId: "linux:boot:500" }, {}]) {
    const h = cliHome({ pid: 4242, beat: "2026-12-04T09:30:00.000Z" });
    writeLoop(h.dir, { ...readLoop(h.dir).loop, pidStart: "Fri Dec  4 09:05:07 2026", ...over });
    const c = capture();
    let spawned = 0;
    const spawnDriver = () => (spawned++, { pid: 777, logFile: "x" });
    assert.equal(await cliMain(["resume", "--loop", h.dir], { kill: () => true, readProc: () => proc, spawnDriver, ...c }), 1);
    assert.deepEqual(c.out, [`loop ${LOOP_ID} is running (pid 4242)`]);
    assert.equal(spawned, 0);
  }
});

test("CLI resume on a finished loop: exit 1; on a dead one: spawns the driver", async () => {
  const done = cliHome({ outcome: "reached" });
  assert.equal(await cliMain(["resume", "--loop", done.dir], { kill: dead, spawnDriver: () => assert.fail("spawned"), ...capture() }), 1);
  const h = cliHome();
  const c = capture();
  let spawned = null;
  const spawnDriver = (d) => ((spawned = d), { pid: 777, logFile: path.join(d, "logs", "driver.log") });
  const code = await cliMain(["resume", "--loop", h.dir], { kill: dead, spawnDriver, ...c });
  assert.equal(code, 0);
  assert.equal(spawned, h.dir);
  assert.equal(readLoop(h.dir).loop.pid, 777);
});

/** `run` with a stub driver: the exit code, whether the driver ran (and on which dir), and the lines printed. */
async function runCli(h, kill) {
  const c = capture();
  const ran = [];
  const runLoop = async ({ dir }) => (ran.push(dir), { loopId: LOOP_ID, outcome: "reached", reason: "stub" });
  const code = await cliMain(["run", "--loop", h.dir], { env: { AM_HOME: h.home }, kill, runLoop, runner: noRunner, ...c });
  return { code, ran, out: c.out };
}
const anyPidLive = () => true;

test("CLI run as the driver itself: its own pid in loop.json is no reason to refuse", async () => {
  const h = cliHome({ pid: process.pid });
  const r = await runCli(h, anyPidLive);
  assert.equal(r.code, 0);
  assert.deepEqual(r.ran, [h.dir]);
  assert.deepEqual(r.out, [`${LOOP_ID}: reached — stub`]);
});

test("CLI run while another live driver holds the loop: exit 1 naming its pid, the driver never runs", async () => {
  const h = cliHome({ pid: 999999, beat: beating() });
  const r = await runCli(h, anyPidLive);
  assert.equal(r.code, 1);
  assert.deepEqual(r.ran, []);
  assert.deepEqual(r.out, [`loop ${LOOP_ID} is running (pid 999999)`]);
});

test("CLI run when the recorded driver is dead: the driver runs", async () => {
  const h = cliHome({ pid: 999999 });
  const r = await runCli(h, dead);
  assert.equal(r.code, 0);
  assert.deepEqual(r.ran, [h.dir]);
});

test("CLI abandon: outcome stopped, the worktree named, no git or gh call", async () => {
  const h = cliHome();
  fs.mkdirSync(path.join(h.dir, "wt-r2"));
  const code = await cliMain(["abandon", "--loop", h.dir], { kill: dead, runner: noRunner, ...capture() });
  assert.equal(code, 0);
  const loop = readLoop(h.dir).loop;
  assert.equal(loop.outcome, "stopped");
  assert.equal(loop.reason, `abandoned; worktree kept at ${path.join(h.dir, "wt-r2")}`);
  assert.equal(loop.status, "done");
  assert.equal(loop.step, undefined);
  assert.equal("lastStep" in loop, false, "its step has no PR");
  assert.equal(typeof loop.endedAt, "string");
});

test("CLI abandon of a dead loop with PRs in flight: the step goes, its PRs stay in lastStep", async () => {
  const prs = { audit: { number: 10, url: "https://gh/pull/10", pulled: true }, fix: { number: 11, url: "https://gh/pull/11" } };
  const repair = { prs: { audit: { number: 12, url: "https://gh/pull/12" }, fix: null }, reconciles: 1 };
  const h = cliHome({ step: { round: 2, at: "pr-fix", base: "b0", prs, repair } });
  const code = await cliMain(["abandon", "--loop", h.dir], { kill: dead, runner: noRunner, ...capture() });
  assert.equal(code, 0);
  const loop = readLoop(h.dir).loop;
  assert.equal(loop.outcome, "stopped");
  assert.equal(loop.step, undefined);
  assert.deepEqual(loop.lastStep, { prs, repair: { prs: repair.prs } });
});

/** The note a loop ends with when a PR may have been opened from `branch` but its number was never saved. */
const unrecorded = (branch) => `; a PR from branch ${branch} may have been opened without its number being saved: look for it on GitHub`;

test("CLI abandon of a driver that died inside gh pr create: no lastStep, no PR number, the reason names the branch the PR may be open from", async () => {
  const s = setup();
  const w = world(s, { sessions: [writes(roundJson(1, { stop: "reached" }))] });
  let atCreate;
  const runner = (cmd, args) => {
    // What a SIGKILL here leaves on disk: GitHub may have the PR, loop.json has not.
    if (cmd === "gh" && args[1] === "create") atCreate ??= fs.readFileSync(path.join(s.dir, "loop.json"), "utf8");
    return w.runner(cmd, args);
  };
  const landed = await drive(s, { ...w, runner });
  assert.equal(landed.outcome, "reached", landed.reason);
  assert.doesNotMatch(landed.reason, /may have been opened/);
  const opened = [...w.contents].map((c) => JSON.parse(c)).filter((l) => l.step?.prs?.audit);
  assert.ok(opened.length > 0 && opened.every((l) => !("opening" in l.step)), "the write that saves the PR drops the marker");

  fs.writeFileSync(path.join(s.dir, "loop.json"), atCreate);
  const code = await cliMain(["abandon", "--loop", s.dir], { kill: dead, runner: noRunner, ...capture() });
  assert.equal(code, 0);
  const { loop } = readLoop(s.dir);
  assert.equal(loop.outcome, "stopped");
  assert.equal(loop.step, undefined);
  assert.equal("lastStep" in loop, false, "no PR is known, so none is invented");
  assert.ok(loop.reason.startsWith("abandoned; "), loop.reason);
  assert.ok(loop.reason.endsWith(unrecorded(AUDIT(1))), loop.reason);
});

test("CLI abandon of a driver that died while opening the repair PR: the merged audits PR stays in lastStep, the reason names the repair branch", async () => {
  const prs = { audit: { number: 10, url: "https://gh/pull/10", pulled: true }, fix: null };
  const branch = `improve/${LOOP_ID}/r2-reconcile`;
  const h = cliHome({ step: { round: 2, at: "pr-audit", base: "b0", prs, repair: { prs: { audit: null, fix: null }, opening: branch } } });
  const code = await cliMain(["abandon", "--loop", h.dir], { kill: dead, runner: noRunner, ...capture() });
  assert.equal(code, 0);
  const { loop } = readLoop(h.dir);
  assert.deepEqual(loop.lastStep, { prs, repair: { prs: { audit: null, fix: null } } });
  assert.equal(loop.reason, `abandoned; no worktree${unrecorded(branch)}`);
});

test("SIGTERM during a gh pr create whose answer is lost: stopped, no look-up, the reason names the branch the PR may be open from", async () => {
  const s = setup();
  const w = world(s, { sessions: [writes(roundJson(1, { stop: "reached" }))] });
  const after = [];
  let killed = false;
  const runner = (cmd, args) => {
    if (killed) after.push([cmd, ...args].join(" "));
    if (cmd === "gh" && args[1] === "create") {
      killed = true;
      process.emit("SIGTERM");
      return { status: 1, stdout: "", stderr: "killed" };
    }
    return w.runner(cmd, args);
  };
  const loop = await runLoop({ dir: s.dir, runner, spawnSession: w.spawnSession, install: () => ok(), now: () => w.clock.t, sleep: async () => {}, pid: 4242, killSessions: () => {} });
  assert.deepEqual(after, []);
  assert.equal(loop.outcome, "stopped");
  assert.equal("lastStep" in loop, false);
  assert.match(loop.reason, /^abandoned while running/);
  assert.ok(loop.reason.endsWith(unrecorded(AUDIT(1))), loop.reason);
});

test("only loop-state.mjs deletes a loop's step: every other writer that ends a loop would lose the PRs in flight", () => {
  const dir = path.dirname(LOOP_MJS);
  const found = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".mjs"))
    .flatMap((f) => [...fs.readFileSync(path.join(dir, f), "utf8").matchAll(/delete loop\.step;/g)].map(() => f));
  assert.deepEqual(found, ["loop-state.mjs"]);
});

/** Waits (real time, short polls) until `fn()` is truthy. */
const until = async (fn, what, ms = 6000) => {
  for (let i = 0; i < ms / 20; i++) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail(`timed out waiting for ${what}`);
};
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("CLI abandon on a running driver: SIGTERM, the driver kills its session's process group and writes stopped, abandon exits 0", async () => {
  const s = setup();
  const pidFile = path.join(s.root, "session.pid");
  const { command } = fakeClaude(`echo $$ > '${pidFile}'\nsleep 600`);
  const driver = spawn(process.execPath, [path.join(path.dirname(LOOP_MJS), "test", "fake-driver.mjs"), s.dir, command], { stdio: "ignore" });
  const exited = new Promise((r) => driver.once("exit", (code, sig) => r({ code, sig })));
  try {
    await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim(), "the fake session to start");
    const sessionPid = Number(fs.readFileSync(pidFile, "utf8"));
    assert.equal(readLoop(s.dir).loop.pid, driver.pid);
    const c = capture();
    const code = await cliMain(["abandon", "--loop", s.dir], { ...c });
    assert.equal(code, 0, c.out.join("\n"));
    const loop = readLoop(s.dir).loop;
    assert.equal(loop.outcome, "stopped");
    assert.match(loop.reason, /^abandoned while running/);
    assert.equal(loop.status, "done");
    assert.equal(loop.step, undefined);
    assert.doesNotMatch(loop.reason, /did not answer/);
    assert.equal((await exited).code, 0);
    assert.equal(alive(sessionPid), false, "the session's process group was killed");
  } finally {
    if (driver.exitCode === null && driver.signalCode === null) driver.kill("SIGKILL");
  }
});

/**
 * A fake driver SIGKILLed while its fake `claude` (which only sleeps) runs, as a crash or the OOM killer leaves it: `sessionPid` is the group recorded in
 * loop.json. With `guardToo` the guard is killed first, so nothing but a reap can end the session.
 */
async function killedDriver(t, { guardToo = false } = {}) {
  const s = setup({ maxRounds: 1 });
  const ready = path.join(s.root, "ready");
  const { command } = fakeClaude(`: > '${ready}'\nsleep 60 &\nwait`);
  const driver = spawn(process.execPath, [path.join(path.dirname(LOOP_MJS), "test", "fake-driver.mjs"), s.dir, command], { stdio: "ignore" });
  const exited = new Promise((r) => driver.once("exit", r));
  let sessionPid;
  t.after(() => {
    if (driver.exitCode === null && driver.signalCode === null) driver.kill("SIGKILL");
    if (sessionPid && alive(-sessionPid)) process.kill(-sessionPid, "SIGKILL");
  });
  await until(() => fs.existsSync(ready), "the fake session to start");
  sessionPid = readLoop(s.dir).loop.step.sessionPid;
  assert.ok(sessionPid > 1, "loop.json names the session's process group");
  driver.kill("SIGSTOP"); // so the driver cannot see the guard's end before its own
  if (guardToo) process.kill(sessionPid, "SIGKILL");
  driver.kill("SIGKILL");
  await exited;
  return { ...s, sessionPid };
}

test("a SIGKILLed driver's session ends by itself: its group is gone within 10 s", { timeout: 30_000 }, async (t) => {
  const { sessionPid } = await killedDriver(t);
  await until(() => !alive(-sessionPid), "the orphaned session's group to be gone", 10_000);
});

test("resume after the driver and the guard were killed: the orphaned session is gone before the worktree is reset", { timeout: 30_000 }, async (t) => {
  const s = await killedDriver(t, { guardToo: true });
  assert.equal(alive(-s.sessionPid), true, "the session outlived its driver and its guard");
  const w = world(s, { localBranches: [FIX(1)], sessions: [writes(roundJson(1, { stop: "reached", run: REACHED }))] });
  const alongside = [];
  const runner = (cmd, args) => {
    if (alive(-s.sessionPid)) alongside.push([cmd, ...args].join(" "));
    return w.runner(cmd, args);
  };
  const warnings = [];
  const loop = await drive(s, { ...w, runner }, { warn: (m) => warnings.push(m) });
  assert.equal(loop.outcome, "reached", loop.reason);
  for (const re of [/reset --hard/, /clean -fd/, /branch -D/]) assert.ok(count(w, re) > 0, `${re} ran`);
  assert.deepEqual(alongside, [], "no git or gh call ran beside the orphan");
  assert.deepEqual(warnings, [`orphaned session ${s.sessionPid} killed`]);
});

test("CLI abandon of a dead loop whose session still runs: the session is killed and the reason says so", { timeout: 30_000 }, async (t) => {
  const s = await killedDriver(t, { guardToo: true });
  assert.equal(alive(-s.sessionPid), true);
  const code = await cliMain(["abandon", "--loop", s.dir], { runner: noRunner, ...capture() });
  assert.equal(code, 0);
  assert.equal(alive(-s.sessionPid), false);
  assert.equal(readLoop(s.dir).loop.reason, `abandoned; worktree kept at ${path.join(s.dir, "wt-r1")}; orphaned session ${s.sessionPid} killed`);
});

/** Runs `fn` with a PATH that holds no `ps`: a live group then cannot be identified. */
async function withoutPs(fn) {
  const { PATH } = process.env;
  process.env.PATH = fs.mkdtempSync(path.join(os.tmpdir(), "no-ps-"));
  try {
    return await fn();
  } finally {
    process.env.PATH = PATH;
  }
}

test("resume when the live group cannot be identified: the driver stops, runs nothing beside it and leaves loop.json as it was", { timeout: 30_000 }, async (t) => {
  const s = await killedDriver(t, { guardToo: true });
  const before = fs.readFileSync(path.join(s.dir, "loop.json"), "utf8");
  const w = world(s, { localBranches: [FIX(1)], sessions: [writes(roundJson(1, { stop: "reached", run: REACHED }))] });
  await assert.rejects(withoutPs(() => drive(s, w)), new RegExp(`^Error: resume stopped: process group ${s.sessionPid} is alive but could not be identified`));
  assert.equal(count(w, /./), 0, "no git or gh call ran");
  assert.equal(fs.readFileSync(path.join(s.dir, "loop.json"), "utf8"), before, "sessionPid is kept for the next resume or abandon");
  assert.equal(alive(-s.sessionPid), true);
});

test("CLI abandon when the live group cannot be identified: the loop ends stopped and the reason names the group", { timeout: 30_000 }, async (t) => {
  const s = await killedDriver(t, { guardToo: true });
  const code = await withoutPs(() => cliMain(["abandon", "--loop", s.dir], { runner: noRunner, ...capture() }));
  assert.equal(code, 0);
  const { outcome, reason } = readLoop(s.dir).loop;
  assert.equal(outcome, "stopped");
  assert.match(reason, new RegExp(`; process group ${s.sessionPid} is alive but could not be identified \\(ps failed\\): it may be this loop's session$`));
  assert.equal(alive(-s.sessionPid), true);
});

test("CLI abandon on a driver that does not answer SIGTERM: its recorded session is killed too", { timeout: 30_000 }, async (t) => {
  const s = setup();
  const ready = path.join(s.root, "ready");
  const { command } = fakeClaude(`: > '${ready}'\nsleep 60 &\nwait`);
  const session = spawn(command, ["-n", `improve ${LOOP_ID} r1`], { detached: true, stdio: "ignore" });
  const stubborn = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)"], { stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => {
    stubborn.kill("SIGKILL");
    if (alive(-session.pid)) process.kill(-session.pid, "SIGKILL");
  });
  await new Promise((r) => stubborn.stdout.once("data", r));
  await until(() => fs.existsSync(ready), "the fake session to start");
  writeLoop(s.dir, { ...readLoop(s.dir).loop, pid: stubborn.pid, beat: beating(), step: { round: 1, at: "session", sessionPid: session.pid } });
  const code = await cliMain(["abandon", "--loop", s.dir], { abandonWaitMs: 300, ...capture() });
  assert.equal(code, 0);
  assert.equal(alive(-session.pid), false);
  assert.match(readLoop(s.dir).loop.reason, new RegExp(`did not answer .*; orphaned session ${session.pid} killed$`));
});

test("CLI abandon on a driver that ignores SIGTERM: after the wait, abandon writes stopped itself and says the driver did not answer", async () => {
  const s = setup();
  const stubborn = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)"], { stdio: ["ignore", "pipe", "ignore"] });
  try {
    await new Promise((r) => stubborn.stdout.once("data", r)); // the handler is installed before the signal is sent
    writeLoop(s.dir, { ...readLoop(s.dir).loop, pid: stubborn.pid, beat: beating(), status: "merging", step: { round: 1, at: "pr-audit" } });
    const c = capture();
    const code = await cliMain(["abandon", "--loop", s.dir], { abandonWaitMs: 300, ...c });
    assert.equal(code, 0);
    const loop = readLoop(s.dir).loop;
    assert.equal(loop.outcome, "stopped");
    assert.match(loop.reason, /^abandoned while running/);
    assert.match(loop.reason, /did not answer/);
    assert.equal(loop.status, "done");
    assert.ok(c.out.some((l) => /did not answer/.test(l)), c.out.join("\n"));
    assert.equal(alive(stubborn.pid), true, "nothing but SIGTERM was sent");
  } finally {
    stubborn.kill("SIGKILL");
  }
});

test("CLI abandon when the running driver cannot be signalled (EPERM): exit 1 naming the pid, loop.json untouched", async () => {
  const s = setup();
  const PID = 999_991;
  writeLoop(s.dir, { ...readLoop(s.dir).loop, pid: PID, beat: beating(), status: "merging" });
  const before = fs.readFileSync(path.join(s.dir, "loop.json"), "utf8");
  const signals = [];
  const kill = (pid, sig) => {
    signals.push(sig);
    throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
  };
  const c = capture();
  const code = await cliMain(["abandon", "--loop", s.dir], { kill, sleep: async () => {}, abandonWaitMs: 300, ...c });
  assert.equal(code, 1);
  assert.deepEqual(c.out, [`cannot signal the driver (pid ${PID}): operation not permitted`]);
  assert.deepEqual(signals, [0, "SIGTERM"], "isRunning counts EPERM as running, then SIGTERM is refused");
  assert.equal(fs.readFileSync(path.join(s.dir, "loop.json"), "utf8"), before);
});

test("CLI abandon on a driver that dies on SIGTERM without recording an outcome: abandon writes stopped and says it exited", async () => {
  const s = setup();
  const PID = 999_992;
  writeLoop(s.dir, { ...readLoop(s.dir).loop, pid: PID, beat: beating(), status: "merging" });
  let terminated = false;
  const kill = (pid, sig) => {
    assert.equal(pid, PID);
    if (sig === "SIGTERM") return void (terminated = true);
    if (terminated) throw Object.assign(new Error("no such process"), { code: "ESRCH" });
  };
  const c = capture();
  const code = await cliMain(["abandon", "--loop", s.dir], { kill, sleep: async () => {}, abandonWaitMs: 300, ...c });
  assert.equal(code, 0, c.out.join("\n"));
  const loop = readLoop(s.dir).loop;
  assert.equal(loop.outcome, "stopped");
  assert.match(loop.reason, /^abandoned while running; the driver exited without recording an outcome/);
  assert.doesNotMatch(loop.reason, /did not answer/);
  assert.equal(loop.status, "done");
});

test("CLI status: one line per loop", async () => {
  const h = cliHome();
  const c = capture();
  const code = await cliMain(["status", "--repo", h.repoDir], { env: { AM_HOME: h.home }, kill: dead, ...c });
  assert.equal(code, 0);
  assert.equal(c.out.length, 1);
  assert.match(c.out[0], new RegExp(`^${LOOP_ID} .*round 2.*outcome -`));
});

test("the CLI as a process: abandon works through the entry guard, no subcommand is a usage error", () => {
  const h = cliHome();
  const r = spawnSync(process.execPath, [LOOP_MJS, "abandon", "--loop", h.dir], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readLoop(h.dir).loop.outcome, "stopped");
  const u = spawnSync(process.execPath, [LOOP_MJS], { encoding: "utf8" });
  assert.equal(u.status, 2);
  assert.match(u.stderr, /usage: loop\.mjs/);
});

// ---- the Measure form (spec board-run §5.1, §7.1) ----

const MEASURE_ID = "20261204T100000-measure-abc1234";
const MEASURE_JSON = { schema: 1, run: "2026-12-04-audit.json", dims: ["docs", "tests"], prs: { audit: { title: "docs: add the 2026-12-04 audit report", body: "## What's new\n\nNone\n\n## Verification\n\naudit" } } };

/** A Measure home: a registered repo, a launch record, and (when `json` is not null) the session's measure.json for MEASURE_ID. */
function measureHome({ autoMerge = true, launch = {}, noRecord = false, json = MEASURE_JSON, record = { state: { dims: { docs: { status: "measured" }, tests: { status: "measured" } } } } } = {}) {
  const h = launchHome({ autoMerge, record, launch: { kind: "measure", status: "starting", dim: undefined, ...launch } });
  if (noRecord) fs.rmSync(h.file);
  const dir = loopDir(h.home, MEASURE_ID);
  if (json !== null) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "measure.json"), typeof json === "string" ? json : JSON.stringify(json));
  }
  const cli = (argv, over = {}) => {
    const c = capture();
    let spawned = 0;
    const NOW = Date.parse("2026-12-04T10:00:30Z");
    const runner = (cmd, args) => {
      const line = args.join(" ");
      if (/remote get-url/.test(line)) return ok("git@github.com:acme/widgets.git\n");
      if (args[0] === "api") return ok(JSON.stringify({ allow_auto_merge: autoMerge }));
      if (/repo view/.test(line)) return ok(JSON.stringify({ defaultBranchRef: { name: "main" } }));
      if (/rev-parse/.test(line)) return ok("abc1234deadbeef\n");
      return ok();
    };
    return cliMain(argv, { env: { AM_HOME: h.home }, kill: dead, runner, now: () => NOW, spawnDriver: () => (spawned++, { pid: 5, logFile: "x" }), ...over, ...c }).then((code) => ({ code, out: c.out, spawned }));
  };
  return { ...h, dir, cli, pre: (extra = []) => cli(["measure-preflight", "--repo", h.repoDir, ...extra]) };
}

test("measure-preflight --launch, a pass: the record is started, phase audit, allowAutoMerge; the id is printed", async () => {
  const h = measureHome();
  const r = await h.pre(["--launch", h.launchId, "deep", "docs,tests"]);
  assert.equal(r.code, 0, r.out.join("\n"));
  assert.equal(h.rec().status, "started");
  assert.equal(h.rec().phase, "audit");
  assert.equal(h.rec().allowAutoMerge, true);
  assert.deepEqual(r.out, [`launch ${h.launchId}`]);
});

test("measure-preflight --launch drops a leading `measure` word: the record starts, never refused as an unknown dimension", async () => {
  const h = measureHome();
  const r = await h.pre(["--launch", h.launchId, "measure", "deep"]);
  assert.equal(r.code, 0, r.out.join("\n"));
  assert.equal(h.rec().status, "started");
  assert.deepEqual(r.out, [`launch ${h.launchId}`]);
});

test("measure-preflight --launch drops only the leading `measure` word: the words after it still become the dims and depth", async () => {
  const h = measureHome();
  const r = await h.pre(["--launch", h.launchId, "measure", "deep", "docs,tests"]);
  assert.equal(r.code, 0, r.out.join("\n"));
  const m = await h.cli(["measure", "--repo", h.repoDir, "--loop-id", MEASURE_ID, "--launch", h.launchId, "measure", "deep", "security"]);
  assert.equal(m.code, 0, m.out.join("\n"));
  assert.deepEqual(readLoop(h.dir).loop.dims, ["security"]);
});

test("measure-preflight --launch, auto-merge off: started with allowAutoMerge false, exit 0", async () => {
  const h = measureHome({ autoMerge: false });
  const r = await h.pre(["--launch", h.launchId]);
  assert.equal(r.code, 0, r.out.join("\n"));
  assert.equal(h.rec().status, "started");
  assert.equal(h.rec().allowAutoMerge, false);
});

test("measure-preflight --launch, a refusal: refused with the line, exit 1; a bad request and the gate's stops likewise", async () => {
  const h = measureHome({ record: { state: { dims: { docs: { status: "not-applicable" } } } } });
  const r = await h.pre(["--launch", h.launchId, "docs"]);
  assert.equal(r.code, 1);
  assert.equal(h.rec().status, "refused");
  assert.equal(h.rec().reason, r.out[0]);
  assert.match(r.out[0], /docs as not-applicable/);
  const b = measureHome();
  const r2 = await b.pre(["--launch", b.launchId, "full"]);
  assert.equal(r2.code, 1);
  assert.equal(b.rec().reason, "full needs deep: only a deep audit reads the coverage ledger");
  const f = measureHome({ launch: { status: "failed" } });
  const r3 = await f.pre(["--launch", f.launchId]);
  assert.deepEqual([r3.code, r3.out], [1, ["the board marked this launch failed"]]);
});

test("typed measure-preflight (no --launch) creates its own record; a second typed call on the repo is refused", async () => {
  const h = measureHome({ noRecord: true });
  const r = await h.pre(["deep", "serial", "tests,docs"]);
  assert.equal(r.code, 0, r.out.join("\n"));
  const id = /^launch (\S+)$/.exec(r.out[0])[1];
  const rec = readLaunch(launchFile(h.home, id)).record;
  assert.equal(rec.origin, "typed");
  assert.equal(rec.kind, "measure");
  assert.equal(rec.status, "started");
  assert.equal(rec.phase, "audit");
  assert.equal(rec.depth, "deep");
  assert.equal(rec.serial, true);
  assert.deepEqual(rec.dims, ["tests", "docs"]);
  assert.equal(rec.repo, identityOf(h.repoDir));
  const again = await h.pre(["deep"]);
  assert.equal(again.code, 1);
  assert.match(again.out[0], /is running on this repo: one run per dimension/);
});

test("measure-preflight --launch <unknown id> creates a typed record and prints its new id", async () => {
  const h = measureHome({ noRecord: true });
  const r = await h.pre(["--launch", "nope"]);
  assert.equal(r.code, 0, r.out.join("\n"));
  const id = /^launch (\S+)$/.exec(r.out[0])[1];
  assert.notEqual(id, "nope");
  assert.equal(readLaunch(launchFile(h.home, id)).record.origin, "typed");
});

test("measure-id prints a loopId carrying `measure` and the worktree path, and writes nothing", async () => {
  const h = measureHome({ json: null });
  const before = fs.readdirSync(h.home).sort();
  const r = await h.cli(["measure-id", "--repo", h.repoDir]);
  assert.equal(r.code, 0, r.out.join("\n"));
  assert.equal(r.out[0], "loopId 20261204T100030-measure-abc1234");
  assert.equal(r.out[1], `worktree ${path.join(h.home, "improve", "20261204T100030-measure-abc1234", "wt-r1")}`);
  assert.deepEqual(fs.readdirSync(h.home).sort(), before);
  assert.equal(fs.existsSync(path.join(h.home, "improve")), false);
});

test("measure: a missing or invalid measure.json exits 1 naming the file and writes no loop", async () => {
  for (const json of [null, "{not json", { schema: 1, prs: { audit: null } }]) {
    const h = measureHome({ json, launch: { status: "started", phase: "audit" } });
    const r = await h.cli(["measure", "--repo", h.repoDir, "--loop-id", MEASURE_ID, "--launch", h.launchId]);
    assert.equal(r.code, 1);
    assert.match(r.out[0], /measure\.json/);
    assert.equal(r.spawned, 0);
    assert.equal(fs.existsSync(path.join(h.dir, "loop.json")), false);
    assert.equal(h.rec().loopId, undefined);
  }
});

test("measure: a valid measure.json writes loop.json (kind, dims, merging, step, launch, allowAutoMerge, stopCommand), loopId into the record, spawns the driver", async () => {
  const h = measureHome({ launch: { status: "started", phase: "audit", allowAutoMerge: false } });
  const r = await h.cli(["measure", "--repo", h.repoDir, "--loop-id", MEASURE_ID, "--launch", h.launchId]);
  assert.equal(r.code, 0, r.out.join("\n"));
  assert.equal(r.spawned, 1);
  const { loop } = readLoop(h.dir);
  assert.equal(loop.kind, "measure");
  assert.deepEqual(loop.dims, ["docs", "tests"]);
  assert.equal(loop.status, "merging");
  assert.deepEqual(loop.step, { at: "pr-audit", prs: {} });
  assert.equal(loop.launch, h.launchId);
  assert.equal(loop.allowAutoMerge, false);
  assert.equal(loop.pid, 5);
  assert.equal(loop.stopCommand, `node ${LOOP_MJS} abandon --loop ${h.dir}`);
  assert.equal(h.rec().loopId, MEASURE_ID);
  assert.equal(loop.dimension, undefined);
  assert.equal(loop.target, undefined);
});

test("measure: a second measure for the same loop id refuses with what the loop is doing, writes nothing and spawns no driver", async () => {
  const cases = [
    { name: "running", edit: (l) => l, over: { kill: () => true }, line: `loop ${MEASURE_ID} is running (pid 5)` },
    { name: "finished", edit: (l) => ({ ...l, status: "done", outcome: "merged" }), over: {}, line: `loop ${MEASURE_ID} is finished (merged)` },
    { name: "dead", edit: (l) => l, over: {}, line: /^unfinished loop .* run "loop\.mjs resume --loop .*" or "loop\.mjs abandon --loop .*"$/ },
    { name: "unreadable", raw: "{not json", over: {}, line: /loop\.json: / },
  ];
  for (const c of cases) {
    const h = measureHome({ launch: { status: "started", phase: "audit" } });
    const first = await h.cli(["measure", "--repo", h.repoDir, "--loop-id", MEASURE_ID, "--launch", h.launchId]);
    assert.equal(first.code, 0, first.out.join("\n"));
    const file = path.join(h.dir, "loop.json");
    fs.writeFileSync(file, c.raw ?? `${JSON.stringify(c.edit(readLoop(h.dir).loop), null, 2)}\n`);
    const before = { loop: fs.readFileSync(file), record: fs.readFileSync(h.file), entries: fs.readdirSync(h.dir).sort() };
    const r = await h.cli(["measure", "--repo", h.repoDir, "--loop-id", MEASURE_ID, "--launch", h.launchId], c.over);
    assert.equal(r.code, 1, c.name);
    assert.equal(r.out.length, 1, c.name);
    if (typeof c.line === "string") assert.equal(r.out[0], c.line, c.name);
    else assert.match(r.out[0], c.line, c.name);
    assert.equal(r.spawned, 0, c.name);
    assert.deepEqual(fs.readFileSync(file), before.loop, c.name);
    assert.deepEqual(fs.readFileSync(h.file), before.record, c.name);
    assert.deepEqual(fs.readdirSync(h.dir).sort(), before.entries, `${c.name}: no temp file left`);
  }
});

test("measure: the dims on the command line win over measure.json's; without any it is refused", async () => {
  const h = measureHome({ launch: { status: "started" } });
  const r = await h.cli(["measure", "--repo", h.repoDir, "--loop-id", MEASURE_ID, "--launch", h.launchId, "security"]);
  assert.equal(r.code, 0, r.out.join("\n"));
  assert.deepEqual(readLoop(h.dir).loop.dims, ["security"]);
  const n = measureHome({ json: { ...MEASURE_JSON, dims: undefined }, launch: { status: "started" } });
  const r2 = await n.cli(["measure", "--repo", n.repoDir, "--loop-id", MEASURE_ID, "--launch", n.launchId]);
  assert.equal(r2.code, 1);
  assert.match(r2.out[0], /dims/);
});

// ---- prune (docs/subsystems/improve-json.md, "Retention") ----

/** An ended run in `home`, from 2026-10-01 unless `at` says otherwise, of a repo no other fixture uses: its record and its loop directory. */
function oldRun(home, repo = "/gone/repo", over = {}, { id = "OLD", at = "2026-10-01T00:00:00Z" } = {}) {
  const loopId = `L${id}`;
  const file = launchFile(home, id);
  writeLaunch(file, { schema: 1, launchId: id, repo, kind: "improve", surface: "dashboard", status: "started", loopId, startedAt: at, updatedAt: at });
  const dir = loopDir(home, loopId);
  writeLoop(dir, {
    schema: SCHEMA, loopId, repo, dimension: "docs", target: { score: 100 }, maxRounds: 3, status: "done", rounds: [], outcome: "reached",
    startedAt: at, endedAt: at, ...over,
  });
  return { file, dir, there: () => [file, dir].map((f) => fs.existsSync(f)) };
}
const pruneCli = async (home, args = [], runner = noRunner) => {
  const c = { out: [], err: [] };
  const deps = { env: { AM_HOME: home }, runner, now: () => Date.parse("2026-12-11T00:00:00Z"), log: (m) => c.out.push(m), error: (m) => c.err.push(m) };
  return { code: await cliMain(["prune", ...args], deps), ...c };
};
const realRun = makeRunner(30_000);
const amTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "loopprune-"));

test("prune --dry-run names what would go and deletes nothing", async () => {
  const home = amTmp();
  const old = oldRun(home);
  assert.deepEqual(await pruneCli(home, ["--dry-run"]), { code: 0, out: ["would remove OLD (/gone/repo)", "would prune 1 runs, keep 0"], err: [] });
  assert.deepEqual(old.there(), [true, true]);
});

test("prune removes the old ended run and says so", async () => {
  const home = amTmp();
  const old = oldRun(home);
  assert.deepEqual(await pruneCli(home), { code: 0, out: ["removed OLD (/gone/repo)", "pruned 1 runs, kept 0"], err: [] });
  assert.deepEqual(old.there(), [false, false]);
});

test("prune --days moves the window; a run inside it is counted as kept but not listed", async () => {
  const home = amTmp();
  oldRun(home);
  assert.deepEqual((await pruneCli(home, ["--days", "3650"])).out, ["pruned 0 runs, kept 1"]);
  assert.deepEqual((await pruneCli(home, ["--days", "1"])).out, ["removed OLD (/gone/repo)", "pruned 1 runs, kept 0"]);
});

test("prune usage errors: exit 2 with the usage line, and nothing deleted", async () => {
  const home = amTmp();
  const old = oldRun(home);
  for (const args of [["--days", "0"], ["--days", "3651"], ["--days", "x"], ["--days", "1.5"], ["--repo", "."], ["--loop", "x"], ["--launch", "x"], ["--loop-id", "x"], ["extra"]]) {
    const r = await pruneCli(home, args);
    assert.equal(r.code, 2, args.join(" "));
    assert.deepEqual(r.out, []);
    assert.match(r.err[0], /^usage: loop\.mjs .*prune \[--days <N>\] \[--dry-run\]/);
  }
  assert.deepEqual(old.there(), [true, true]);
});

test("--days and --dry-run belong to prune only", async () => {
  const h = cliHome({ outcome: "reached" });
  for (const extra of [["--days", "5"], ["--dry-run"]]) {
    const c = capture();
    assert.equal(await cliMain(["status", "--repo", h.repoDir, ...extra], { env: { AM_HOME: h.home }, runner: noRunner, ...c }), 2);
  }
});

test("prune keeps a run whose worktree git refuses to remove, and says why", async () => {
  const home = amTmp();
  const repo = amTmp();
  const old = oldRun(home, repo, { outcome: "failed" });
  const wt = path.join(old.dir, "wt-r1");
  fs.mkdirSync(wt);
  const runner = (cmd, args) => {
    assert.deepEqual([cmd, ...args], ["git", "-C", repo, "worktree", "remove", wt]);
    return { status: 128, stdout: "", stderr: "fatal: it contains modified or untracked files\n" };
  };
  const r = await pruneCli(home, [], runner);
  assert.equal(r.code, 0);
  assert.deepEqual(r.out, [`kept OLD (${repo}): git worktree remove refused: fatal: it contains modified or untracked files`, "pruned 0 runs, kept 1"]);
  assert.deepEqual(old.there(), [true, true]);
});

/** `home`/improve/M1 as a Measure that stopped before its loop.json leaves it: a worktree of a real repo, last written at `at`. */
function strayMeasure(home, at) {
  const repo = fs.realpathSync(amTmp());
  const git = (...args) => assert.equal(spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args]).status, 0, args.join(" "));
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "one");
  const dir = loopDir(home, "M1");
  const wt = path.join(dir, "wt-r1");
  fs.mkdirSync(dir, { recursive: true });
  git("worktree", "add", "-q", "--detach", wt);
  for (const f of [wt, dir]) fs.utimesSync(f, new Date(at), new Date(at));
  return { repo, dir, wt };
}

test("prune names a worktree no loop.json owns, with the command that removes it, and removes an old one", async () => {
  const home = amTmp();
  const { repo, dir, wt } = strayMeasure(home, "2026-12-10T00:00:00Z");
  const command = `git --git-dir=${path.join(repo, ".git")} worktree remove --force ${wt} && rm -r ${dir}`;
  assert.deepEqual((await pruneCli(home, [], realRun)).out, [
    `kept ${dir}: written within 30 days: a Measure may still be running there; if not: ${command}`,
    "pruned 0 runs, kept 0",
  ]);
  const loopJson = path.join(dir, "loop.json");
  fs.writeFileSync(loopJson, "{");
  assert.equal((await pruneCli(home, [], realRun)).out[0], `kept ${dir}: its loop.json cannot be read; to remove it: ${command}`);
  fs.rmSync(loopJson);
  for (const f of [wt, dir]) fs.utimesSync(f, new Date("2026-10-01"), new Date("2026-10-01"));
  assert.deepEqual((await pruneCli(home, ["--dry-run"], realRun)).out, [`would remove ${dir} (no loop.json)`, "would prune 0 runs, keep 0"]);
  assert.equal(fs.existsSync(wt), true);
  assert.deepEqual((await pruneCli(home, [], realRun)).out, [`removed ${dir} (no loop.json)`, "pruned 0 runs, kept 0"]);
  assert.equal(fs.existsSync(dir), false);
});

test("start names an old worktree no loop.json owns in one line and leaves it; one that may belong to a Measure in flight goes unmentioned", async () => {
  for (const [at, mentions] of [["2026-10-01T00:00:00Z", 1], ["2026-12-04T09:00:00Z", 0]]) {
    const h = launchHome();
    const { dir } = strayMeasure(h.home, at);
    const r = await h.run(["--launch", h.launchId]);
    assert.equal(r.code, 0);
    assert.deepEqual(r.out.filter((l) => l.startsWith("prune: ")), mentions ? [`prune: ${dir} holds a worktree and no loop.json: run loop.mjs prune to remove it`] : []);
    assert.equal(fs.existsSync(dir), true);
  }
});

/** A start's output with the paths of its own home taken out, so two homes compare. */
const sansHome = (h, out) => out.map((l) => l.replaceAll(h.home, "<home>"));

test("start prunes old ended runs first; its output and exit code are those of a start with nothing to prune", async () => {
  const plain = launchHome();
  const expected = await plain.run(["--launch", plain.launchId]);
  assert.equal(expected.code, 0, expected.out.join("\n"));
  const h = launchHome();
  const old = oldRun(h.home);
  const r = await h.run(["--launch", h.launchId]);
  assert.deepEqual(old.there(), [false, false]);
  assert.deepEqual({ ...r, out: sansHome(h, r.out) }, { ...expected, out: sansHome(plain, expected.out) });
  assert.equal(h.rec().status, "started");
});

test("a start the preflight refuses prunes nothing", async () => {
  const h = launchHome({ autoMerge: false });
  const old = oldRun(h.home);
  assert.equal((await h.run(["--launch", h.launchId])).code, 1);
  assert.deepEqual(old.there(), [true, true]);
});

/** `oldRun` whose loop directory still has a worktree. */
function oldRunWithWorktree(home, opts) {
  const old = oldRun(home, undefined, undefined, opts);
  fs.mkdirSync(path.join(old.dir, "wt-r1"));
  return old;
}

test("start leaves an old run that still has a worktree alone and names it in one line", async () => {
  const h = launchHome();
  const old = oldRunWithWorktree(h.home);
  const r = await h.run(["--launch", h.launchId]);
  assert.equal(r.code, 0);
  assert.equal(r.out.length, 3);
  assert.equal(r.out[0], "prune: OLD: kept worktree: run loop.mjs prune to remove it");
  assert.deepEqual(old.there(), [true, true]);
});

test("start names two old runs that still have a worktree in one line: the first, and how many more", async () => {
  const h = launchHome();
  const runs = ["OLD1", "OLD2"].map((id) => oldRunWithWorktree(h.home, { id }));
  const r = await h.run(["--launch", h.launchId]);
  assert.equal(r.code, 0);
  assert.equal(r.out.length, 3);
  assert.match(r.out[0], /^prune: OLD[12] and 1 more old runs: kept worktree: run loop\.mjs prune to remove it$/);
  for (const old of runs) assert.deepEqual(old.there(), [true, true]);
});

test("start says nothing of a run with a worktree that ended within 30 days", async () => {
  const h = launchHome();
  const young = oldRunWithWorktree(h.home, { at: "2026-12-01T00:00:00Z" });
  const r = await h.run(["--launch", h.launchId]);
  assert.equal(r.code, 0);
  assert.deepEqual(r.out.filter((l) => l.startsWith("prune: ")), []);
  assert.deepEqual(young.there(), [true, true]);
});

test("start under an old launch record keeps that record: it is the new run's", async () => {
  const at = "2026-10-01T00:00:00Z";
  const h = launchHome({ launch: { startedAt: at, updatedAt: at } });
  const r = await h.run(["--launch", h.launchId]);
  assert.equal(r.code, 0);
  assert.equal(h.rec().status, "started");
});

test("a prune that throws costs start one line, never the loop", async () => {
  const h = launchHome();
  fs.rmSync(path.join(h.home, "launches"), { recursive: true });
  fs.writeFileSync(path.join(h.home, "launches"), "");
  const r = await h.run();
  assert.equal(r.code, 0);
  assert.equal(r.spawned, 1);
  assert.match(r.out[0], /^prune: .*ENOTDIR/);
  assert.match(r.out[1], /^loop /);
  assert.equal(r.out.length, 3);
});

test("start also sweeps what crashed audits left under AM_HOME; a sweep that throws costs one line, never the loop", async () => {
  const h = launchHome();
  const orphan = path.join(h.home, "audit-state", "orphan");
  fs.mkdirSync(orphan, { recursive: true });
  fs.writeFileSync(path.join(orphan, "manifest.json"), JSON.stringify({ invokedAt: path.join(h.home, "deleted-worktree") }));
  const r = await h.run(["--launch", h.launchId]);
  assert.equal(r.code, 0);
  assert.equal(r.out.length, 2);
  assert.equal(fs.existsSync(orphan), false);

  const bad = launchHome();
  fs.mkdirSync(path.join(bad.home, "coverage"));
  fs.writeFileSync(path.join(bad.home, "coverage", "pending"), "");
  const b = await bad.run(["--launch", bad.launchId]);
  assert.equal(b.code, 0);
  assert.equal(b.spawned, 1);
  assert.match(b.out[0], /^sweep: refusing .*pending/);
  assert.equal(b.out.length, 3);
});

test("measure prunes old ended runs before it spawns the driver", async () => {
  const h = measureHome({ launch: { status: "started", phase: "audit" } });
  const old = oldRun(h.home);
  const r = await h.cli(["measure", "--repo", h.repoDir, "--loop-id", MEASURE_ID, "--launch", h.launchId]);
  assert.equal(r.code, 0, r.out.join("\n"));
  assert.equal(r.spawned, 1);
  assert.deepEqual(old.there(), [false, false]);
  assert.equal(h.rec().loopId, MEASURE_ID);
});

test("measure subcommands: usage errors", async () => {
  const h = measureHome();
  for (const argv of [["measure", "--repo", h.repoDir, "--launch", "x"], ["measure", "--repo", h.repoDir, "--loop-id", "i"], ["measure-id", "--repo", h.repoDir, "deep"],
    ["measure-id", "--repo", h.repoDir, "--launch", "x"], ["start", "--repo", h.repoDir, "--loop-id", "i", "docs"]]) {
    assert.equal((await h.cli(argv)).code, 2, argv.join(" "));
  }
});

test("measure: a --loop-id that is not one path segment is refused before measure.json is read, and writes no loop", async () => {
  for (const id of ["../x", "a/b", ".x"]) {
    const h = measureHome({ launch: { status: "started", phase: "audit" } });
    const r = await h.cli(["measure", "--repo", h.repoDir, "--loop-id", id, "--launch", h.launchId]);
    assert.equal(r.code, 1, id);
    assert.equal(r.out[0], `loop id "${id}" is not one path segment`);
    assert.equal(r.spawned, 0);
    assert.equal(h.rec().loopId, undefined);
  }
});

/** A Measure loop dir ready for the driver: loop.json (as `measure` writes it) and measure.json. */
function measureLoop({ allowAutoMerge = true, step } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "measure-"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const dir = loopDir(path.join(root, "am"), MEASURE_ID);
  writeLoop(dir, {
    schema: SCHEMA, loopId: MEASURE_ID, kind: "measure", repo: identityOf(repo), dims: ["docs", "tests"], status: "merging", step: step ?? { at: "pr-audit", prs: {} }, rounds: [],
    allowAutoMerge, startedAt: "2026-12-04T09:00:00.000Z",
  });
  fs.writeFileSync(path.join(dir, "measure.json"), JSON.stringify(MEASURE_JSON));
  return { root, repo, dir };
}

test("Measure driver, merge allowed: push measure/<id>, PR from measure.json, squash-merge, outcome merged, step.merging while merging", async () => {
  const s = measureLoop();
  const w = world(s, { views: { audit: ["pending", "green"] } });
  const merging = [];
  const run = w.runner;
  w.runner = (cmd, args) => {
    if (cmd === "gh" && args[1] === "merge") merging.push(JSON.parse(fs.readFileSync(path.join(s.dir, "loop.json"), "utf8")).step?.merging);
    return run(cmd, args);
  };
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "merged", loop.reason);
  assert.equal(loop.status, "done");
  assert.equal(loop.step, undefined);
  assert.deepEqual(merging, [true]);
  assert.ok(w.calls.some((c) => c.endsWith(`push origin measure/${MEASURE_ID}`)));
  assert.equal(prCreates(w).length, 1);
  assert.match(prCreates(w)[0], new RegExp(`--head measure/${MEASURE_ID} `));
  assert.equal(w.prs.get(10).title, "docs: add the 2026-12-04 audit report");
  assert.equal(count(w, /gh pr merge 10 --squash/), 1);
  assert.equal(w.sessions.length, 0, "the driver spawns no session: the Measure session ran the audit itself");
  assert.equal(loop.rounds.length, 1);
  assert.equal(loop.rounds[0].run, "2026-12-04-audit.json");
  assert.equal(loop.rounds[0].prs.audit.number, 10);
  assert.equal(typeof loop.rounds[0].prs.audit.pulled, "boolean");
});

test("Measure driver, auto-merge not allowed: green ends opened, the PR left open and never merged", async () => {
  const s = measureLoop({ allowAutoMerge: false });
  const w = world(s, {});
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "opened", loop.reason);
  assert.equal(loop.status, "done");
  assert.equal(count(w, /gh pr merge/), 0);
  assert.equal(w.prs.get(10).state, "OPEN");
  assert.equal(loop.rounds[0].prs.audit.number, 10);
  assert.match(loop.reason, /PR #10/);
});

test("Measure driver, a red check: failed, nothing to fix, no session, PR left open", async () => {
  const s = measureLoop();
  const w = world(s, { views: { audit: ["pending", "red"] } });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /check red on the audits PR/);
  assert.equal(count(w, /gh pr merge/), 0);
  assert.equal(w.sessions.length, 0);
  assert.equal(loop.lastStep.prs.audit.number, 10);
});

test("Measure driver, no checks on the PR: failed after 10 min with the no-checks reason, PR left open", async () => {
  const s = measureLoop();
  const w = world(s, { views: { audit: ["none"] } });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /measure pr-audit \(PR #10\): no checks reported after 10 min/);
  assert.equal(count(w, /gh pr merge/), 0);
  assert.ok(w.clock.t - START < 11 * MIN);
});

test("Measure driver, a missing measure.json: failed naming it", async () => {
  const s = measureLoop();
  fs.rmSync(path.join(s.dir, "measure.json"));
  const loop = await drive(s, world(s, {}));
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /measure\.json/);
});

test("Measure driver resumed with the PR recorded: no push, no new PR, the wait goes on", async () => {
  const s = measureLoop({ step: { at: "pr-audit", prs: { audit: { number: 10, url: "https://github.com/acme/widgets/pull/10" } } } });
  const w = world(s, { prs: { 10: { head: `measure/${MEASURE_ID}`, views: ["green"] } } });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "merged", loop.reason);
  assert.equal(count(w, /git -C \S+ push origin measure/), 0);
  assert.equal(prCreates(w).length, 0);
});

test("CLI status names a Measure loop `measure`", async () => {
  const s = measureLoop();
  const c = capture();
  await cliMain(["status", "--repo", s.repo], { env: { AM_HOME: path.join(s.root, "am") }, kill: dead, ...c });
  assert.match(c.out[0], new RegExp(`^${MEASURE_ID} measure status merging \\(dead\\)`));
});

// ---- a session stopped by the usage limit (#156) ----

const rateLine = (status, resetsAt = 1796652000) =>
  JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status, resetsAt, rateLimitType: "five_hour", utilization: status === "rejected" ? 1 : 0.99 } });
const resultLine = (o = {}) =>
  JSON.stringify({ type: "result", subtype: "success", is_error: false, terminal_reason: "completed", api_error_status: null, result: "done", ...o });
const LIMIT_RESULT = { is_error: true, terminal_reason: "api_error", api_error_status: 429, api_error_type: "rate_limit_error", api_error: "usage_limit_reached", result: LIMIT_TEXT };

test("sessionEnd: a usage-limit stop reports the API error and the rejected event's reset time in ms", () => {
  const text = [initLine("s").trim(), rateLine("allowed_warning", 1), "not json", rateLine("rejected"), JSON.stringify({ type: "assistant" }), resultLine(LIMIT_RESULT), ""].join("\n");
  assert.deepEqual(sessionEnd(text), {
    isError: true, apiError: "usage_limit_reached", apiErrorStatus: 429, text: LIMIT_TEXT, resetsAt: 1796652000000, limitType: "five_hour",
  });
});

test("sessionEnd: a completed session is no error with no reset; a stream without a result line is null", () => {
  assert.deepEqual(sessionEnd(`${rateLine("allowed_warning")}\n${resultLine()}\n`), {
    isError: false, apiError: null, apiErrorStatus: null, text: "done", resetsAt: null, limitType: null,
  });
  assert.equal(sessionEnd(`${initLine("s")}${rateLine("rejected")}\n`), null);
  assert.equal(sessionEnd(""), null);
});

test("realSpawnSession reports how this spawn ended, never an earlier attempt's lines in the same log", async () => {
  const lines = [rateLine("rejected"), resultLine(LIMIT_RESULT)].map(shellQuote).join(" ");
  const { d, command } = fakeClaude(`printf '%s\\n' ${lines}`);
  const outFile = path.join(d, "o");
  const spawnOnce = () => realSpawnSession({ prompt: "x", cwd: d, name: "n", outFile, errFile: path.join(d, "e"), timeoutMs: 60_000, command });
  const first = await spawnOnce();
  assert.equal(first.status, 0);
  assert.equal(first.ended.apiError, "usage_limit_reached");
  assert.equal(first.ended.resetsAt, 1796652000000);
  // The resumed round appends to the same log: its own clean ending must not read as the earlier stop.
  fs.writeFileSync(command, `#!/bin/sh\nprintf '%s\\n' '${resultLine()}'\n`, { mode: 0o755 });
  const second = await spawnOnce();
  assert.equal(second.ended.isError, false);
  assert.equal(second.ended.resetsAt, null);
});

test("a round session stopped by the usage limit: the driver waits for the reset, records waitUntil, then replays the round", async () => {
  const s = setup();
  const reset = START + 30 * MIN;
  const w = world(s, { sessions: [limited(reset), writes(roundJson(1, { stop: "reached" }))] });
  const waits = [];
  const loop = await runLoop({
    dir: s.dir, runner: w.runner, spawnSession: w.spawnSession, install: () => ok(), now: () => w.clock.t, pid: 4242,
    sleep: async (ms) => {
      waits.push([ms, readLoop(s.dir).loop.step?.waitUntil]);
      w.clock.t += ms;
    },
  });
  assert.equal(loop.outcome, "reached");
  assert.equal(w.sessions.length, 2);
  assert.equal(w.sessions[1].prompt, `/improve-round docs round 1 of 3 target 100 read 80 loop ${s.dir}`, "the same round, replayed from step 1");
  const limitWaits = waits.filter(([, waitUntil]) => waitUntil !== undefined);
  assert.equal(limitWaits.reduce((sum, [ms]) => sum + ms, 0), 32 * MIN);
  assert.ok(limitWaits.every(([ms]) => ms <= TIMEOUTS.pollMs), "the clock is looked at again after every poll");
  assert.deepEqual([...new Set(limitWaits.map(([, waitUntil]) => waitUntil))], [new Date(reset + 2 * MIN).toISOString()]);
  assert.ok(count(w, /wt-r1 reset --hard/) >= 1, "the cut-off session's changes are discarded before the replay");
  assert.equal(loop.rounds.length, 1);
  assert.equal(loop.step, undefined);
});

test("a usage-limit stop whose session still wrote round.json: no wait, the round goes on", async () => {
  const s = setup();
  const w = world(s, { sessions: [limited(START + 30 * MIN, { then: writes(roundJson(1, { stop: "reached" })) })] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "reached");
  assert.equal(w.sessions.length, 1);
});

for (const [label, resetsAt] of [
  ["a reset further away than limitWaitMs", START + TIMEOUTS.limitWaitMs + 3 * MIN],
  ["no reset time", null],
]) {
  test(`a usage-limit stop with ${label}: failed with the limit as the reason, not the missing round.json`, async () => {
    const s = setup();
    const w = world(s, { sessions: [limited(resetsAt, { limitType: resetsAt ? "seven_day" : null })] });
    const loop = await drive(s, w);
    assert.equal(loop.outcome, "failed");
    assert.match(loop.reason, /^round 1 session: usage limit reached/);
    assert.ok(loop.reason.includes(LIMIT_TEXT));
    assert.doesNotMatch(loop.reason, /no valid round\.json/);
    assert.match(loop.reason, /worktree kept at/);
    assert.equal(w.sessions.length, 1);
  });
}

test("more usage-limit stops than limitWaits in one loop: failed with the limit as the reason", async () => {
  const s = setup();
  const n = TIMEOUTS.limitWaits + 1;
  const w = world(s, { sessions: Array.from({ length: n }, () => limited(START + 10 * MIN)) });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /usage limit reached/);
  assert.equal(w.sessions.length, n);
});

test("SIGTERM while waiting out a usage limit: outcome stopped", async () => {
  const s = setup();
  const w = world(s, { sessions: [limited(START + 30 * MIN)] });
  const loop = await runLoop({
    dir: s.dir, runner: w.runner, spawnSession: w.spawnSession, install: () => ok(), now: () => w.clock.t, pid: 4242, killSessions: () => {},
    sleep: async () => {
      process.emit("SIGTERM");
    },
  });
  assert.equal(loop.outcome, "stopped");
  assert.match(loop.reason, /^abandoned while running/);
  assert.equal(w.sessions.length, 1);
});

test("a CI-fix session stopped by the usage limit: the driver waits, the CI fix respawns, the PR merges", async () => {
  const s = setup({ maxRounds: 1 });
  const w = world(s, { views: { fix: ["red", "red", "green"] }, sessions: [writes(roundJson(1)), limited(START + 20 * MIN), ciFix(1), finalSession(2)] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "budget");
  assert.equal(w.sessions.filter((o) => /ci-fix/.test(o.prompt)).length, 2);
  assert.equal(count(w, /gh pr merge 11 --squash/), 1);
  assert.equal(prCreates(w).filter((c) => /r1-fix/.test(c)).length, 1, "the replay reuses the open fix PR");
});

test("a usage-limit stop reporting only one signal (the apiError name, or only HTTP 429) is waited out, not failed", async () => {
  for (const signal of [{ apiError: "usage_limit_reached", apiErrorStatus: null }, { apiError: null, apiErrorStatus: 429 }]) {
    const s = setup();
    const reset = START + 30 * MIN;
    const only = async () => ({ ended: { isError: true, text: LIMIT_TEXT, resetsAt: reset, limitType: "five_hour", ...signal } });
    const w = world(s, { sessions: [only, writes(roundJson(1, { stop: "reached" }))] });
    const loop = await runLoop({
      dir: s.dir, runner: w.runner, spawnSession: w.spawnSession, install: () => ok(), now: () => w.clock.t, pid: 4242,
      sleep: async (ms) => {
        w.clock.t += ms;
      },
    });
    assert.equal(loop.outcome, "reached", JSON.stringify(signal));
    assert.equal(w.sessions.length, 2, JSON.stringify(signal));
  }
});

test("a session ending with another API error and no report: failed, no valid round.json, the session's words quoted", async () => {
  const s = setup();
  const ended = { isError: true, apiError: "overloaded", apiErrorStatus: 529, text: "API Error: Overloaded", resetsAt: null, limitType: null };
  const w = world(s, { sessions: [async () => ({ ended })] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /the session left no valid round\.json .*the session ended with an error: API Error: Overloaded/);
  assert.equal(w.sessions.length, 1);
});

test("a session ending cleanly with no report keeps the reason: no valid round.json, nothing about a limit", async () => {
  const s = setup();
  const ended = { isError: false, apiError: null, apiErrorStatus: null, text: "done", resetsAt: null, limitType: null };
  const w = world(s, { sessions: [async () => ({ ended })] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /^round 1 session: the session left no valid round\.json \(.*ENOENT/);
  assert.doesNotMatch(loop.reason, /limit|ended with an error/);
});

test("a session that ends without a report by its own rule: the reason quotes its last line, which names the cause", async () => {
  const s = setup();
  const last = "Round ended without round.json: dependencies not checked: pnpm audit timed out";
  const ended = { isError: false, apiError: null, apiErrorStatus: null, text: `Some earlier words.\n\n${last}\n`, resetsAt: null, limitType: null };
  const loop = await drive(s, world(s, { sessions: [async () => ({ ended })] }));
  assert.equal(loop.outcome, "failed");
  assert.ok(loop.reason.includes(`; the session's last line: ${last}; worktree kept at `), loop.reason);
  assert.doesNotMatch(loop.reason, /Some earlier words/);
});

test("a driver resumed while its loop.json still holds step.waitUntil: cleared before the replayed session", async () => {
  const s = resumable("session", { round: null, extra: { waitUntil: "2026-12-04T09:30:00.000Z" } });
  let seen = "unset";
  const w = world(s, { sessions: [async (o, ww) => {
    seen = readLoop(s.dir).loop.step?.waitUntil;
    await writes(roundJson(1, { stop: "reached" }))(o, ww);
  }] });
  const loop = await drive(s, w);
  assert.equal(seen, undefined);
  assert.equal(loop.outcome, "reached");
});

// ---- reconcile before an audits PR merges (parallel runs) ----

const MOVED_RUN = "2026-12-09-audit-2.json";
/** The default branch has commits the audits branch lacks: `merge-base --is-ancestor` answers 1, `times` times. */
const moved = (times = 1) => ({ match: /merge-base --is-ancestor origin\/main/, result: { status: 1 }, times });
/** A reconcile-land.mjs run that printed `record audits/<name>`, or exited `status` with `stderr`. */
const reconciled = (name = RUN(1), { status = 0, stderr = "", times = 1 } = {}) => ({
  match: /^node \S+reconcile-land\.mjs /,
  result: status === 0 ? { stdout: `record audits/${name}\n` } : { status, stderr },
  times,
});
/** The audits branch holds a commit origin/<branch> lacks, for the first look only (the push that follows clears it). */
const aheadOnce = { match: /rev-list --count origin\/\S+r1-audit\.\.\S+r1-audit$/, result: { stdout: "1\n" }, times: 1 };
const reconcileCalls = (w) => w.calls.filter((c) => /^node \S+reconcile-land\.mjs /.test(c));

test("audits PR whose base moved is merged, reconciled, pushed, re-checked, then squash-merged, also when GitHub reports it green (not behind)", async () => {
  const s = setup();
  const w = world(s, { views: { audit: ["green"] }, script: [moved(), reconciled()], sessions: [writes(roundJson(1, { stop: "reached" }))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "reached", loop.reason);
  const at = (re, from = 0) => from + w.calls.slice(from).findIndex((c) => re.test(c));
  const merge = at(/git -C \S+wt-r1 merge --no-commit --no-ff origin\/main/);
  const rec = at(/^node \S+reconcile-land\.mjs /, merge);
  const commit = at(/git -C \S+wt-r1 commit /, rec);
  const push = at(new RegExp(`push origin ${AUDIT(1)}$`), commit);
  const squash = at(/gh pr merge 10 --squash/, push);
  assert.ok(merge > 0 && rec > merge && commit > rec && push > commit && squash > push, w.calls.join("\n"));
  assert.ok(w.calls.slice(at(/merge-base --is-ancestor/), merge).some((c) => /fetch origin/.test(c)), "fetched between the moved check and the merge");
  assert.equal(count(w, /gh pr view 10/), 2, "checks read again after the push");
  const wt = path.join(s.dir, "wt-r1");
  assert.equal(
    reconcileCalls(w)[0],
    `node ${path.join(path.dirname(LOOP_MJS), "..", "audit", "reconcile-land.mjs")} --repo ${wt} --record audits/${REACHED} --default origin/main --landing h0`,
  );
  assert.equal(count(w, /update-branch/), 0);
  assert.equal(loop.step, undefined);
  assert.equal(count(w, /git -C \S+wt-r1 merge --no-edit/), 0, "the reconcile merge stays open until the reconcile commit");
});

test("a base that has not moved is merged without a merge or a reconcile", async () => {
  const s = setup();
  const w = world(s, { sessions: [writes(roundJson(1, { stop: "reached" }))] });
  await drive(s, w);
  assert.equal(reconcileCalls(w).length, 0);
  assert.equal(count(w, /git -C \S+ merge --no-(edit|commit)/), 0);
  assert.equal(count(w, /gh pr merge 10 --squash/), 1);
});

test("a conflict on an audits branch inside audits/ is resolved by reconcile (the stopped merge, then reconcile), not failed", async () => {
  const s = setup();
  const w = world(s, {
    conflicts: ["audits/coverage.json", `audits/${RUN(1)}`],
    script: [moved(), { match: /merge --no-commit --no-ff origin\/main/, result: { status: 1, stderr: "CONFLICT (content)" } }, reconciled()],
    sessions: [writes(roundJson(1, { stop: "reached" }))],
  });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "reached", loop.reason);
  assert.equal(reconcileCalls(w).length, 1);
  assert.equal(count(w, /merge --abort/), 0, "the stopped merge is concluded by the commit, not aborted");
  assertOrder(w, /reconcile-land/, /git -C \S+ commit -m/);
});

test("a conflict outside audits/ on an audits branch fails: merging origin/main into <branch> conflicts outside audits/ (src/a.ts)", async () => {
  const s = setup();
  const w = world(s, {
    conflicts: ["audits/coverage.json", "src/a.ts"],
    script: [moved(), { match: /merge --no-commit --no-ff origin\/main/, result: { status: 1, stderr: "CONFLICT (content)" } }],
    sessions: [writes(roundJson(1, { stop: "reached" }))],
  });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  const want = `round 1 pr-audit (PR #10): merging origin/main into ${AUDIT(1)} conflicts outside audits/ (src/a.ts); PR left open`;
  assert.ok(loop.reason.includes(want), loop.reason);
  assert.deepEqual(loop.conflicts, ["audits/coverage.json", "src/a.ts"]);
  assert.equal(reconcileCalls(w).length, 0);
  assert.ok(count(w, /merge --abort/) >= 1);
  assert.equal(count(w, /gh pr merge/), 0);
});

test("a merge that fails without leaving a conflict (dirty tree, unrelated histories) fails: conflicts: <its last line>, no reconcile", async () => {
  const s = setup();
  const w = world(s, {
    conflicts: [],
    script: [moved(), { match: /merge --no-commit --no-ff origin\/main/, result: { status: 128, stderr: "fatal: refusing to merge unrelated histories\n" } }],
    sessions: [writes(roundJson(1, { stop: "reached" }))],
  });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  const want = `round 1 pr-audit (PR #10): merging origin/main into ${AUDIT(1)} conflicts: fatal: refusing to merge unrelated histories; PR left open`;
  assert.ok(loop.reason.includes(want), loop.reason);
  assert.equal(reconcileCalls(w).length, 0, "a merge that never started does not fall through to reconcile-land");
  assert.ok(count(w, /merge --abort/) >= 1);
  assert.equal(count(w, /gh pr merge/), 0);
});

test("reconcile refusing (exit 1) fails with its message after `reconcile refused: `, the PR left open", async () => {
  for (const why of ["scope differs (. vs src)", "duplicate run id X"]) {
    const s = setup();
    const script = [moved(), reconciled(RUN(1), { status: 1, stderr: `${why}\n` })];
    const w = world(s, { script, sessions: [writes(roundJson(1, { stop: "reached" }))] });
    const loop = await drive(s, w);
    assert.equal(loop.outcome, "failed");
    assert.ok(loop.reason.includes(`round 1 pr-audit (PR #10): reconcile refused: ${why}; PR left open`), loop.reason);
    assert.equal(count(w, /gh pr merge/), 0);
    assert.equal(count(w, new RegExp(`push origin ${AUDIT(1)}$`)), 1, "only the PR's first push");
  }
});

test("a commit that fails while the reconcile's changes are still staged fails the loop: git commit failed, the PR left open", async () => {
  const s = setup();
  const script = [
    moved(),
    reconciled(),
    { match: /git -C \S+ commit -m chore\(audit\): reconcile with main/, result: { status: 1, stderr: "hook rejected\n" } },
    { match: /status --porcelain --untracked-files=no/, result: { stdout: "M  audits/coverage.json\n" }, times: 99 },
  ];
  const w = world(s, { script, sessions: [writes(roundJson(1, { stop: "reached" }))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.ok(loop.reason.includes("round 1 pr-audit (PR #10): git commit failed: hook rejected; PR left open"), loop.reason);
  assert.equal(count(w, /gh pr merge/), 0);
  assert.equal(count(w, new RegExp(`push origin ${AUDIT(1)}$`)), 1, "only the PR's first push");
});

test("a commit that exits non-zero with nothing staged (nothing to conclude) is not a failure", async () => {
  const s = setup();
  const script = [moved(), reconciled(), { match: /git -C \S+ commit -m chore\(audit\): reconcile with main/, result: { status: 1, stderr: "nothing to commit" } }];
  const w = world(s, { script, sessions: [writes(roundJson(1, { stop: "reached" }))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "reached", loop.reason);
});

test("reconcile exiting 2 (usage, unknown ref) fails the loop too, the PR left open", async () => {
  const s = setup();
  const script = [moved(), reconciled(RUN(1), { status: 2, stderr: "unknown git ref origin/main\n" })];
  const w = world(s, { script, sessions: [writes(roundJson(1, { stop: "reached" }))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.ok(loop.reason.includes("pr-audit (PR #10): reconcile failed (exit 2): unknown git ref origin/main; PR left open"), loop.reason);
  assert.equal(count(w, /gh pr merge/), 0);
});

test("a moved report is saved as loop.step.run and used by the loop.rounds[] entry; the next round's prev is that name", async () => {
  const s = setup({ maxRounds: 2 });
  const seenRun = [];
  const w = world(s, {
    records: { ...RECORDS(), [MOVED_RUN]: record(80, ["a", "b"]) },
    script: [moved(), reconciled(MOVED_RUN)],
    sessions: [writes(roundJson(1)), writes(roundJson(2, { stop: "reached" }))],
  });
  const base = w.runner;
  w.runner = (cmd, args) => {
    const r = base(cmd, args);
    if (/commit /.test(args.join(" "))) seenRun.push(JSON.parse(fs.readFileSync(path.join(s.dir, "loop.json"), "utf8")).step.run);
    return r;
  };
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "reached", loop.reason);
  assert.ok(seenRun.includes(MOVED_RUN), "step.run is saved before the commit");
  assert.equal(loop.rounds[0].run, MOVED_RUN);
  assert.equal(w.sessions[1].prompt, `/improve-round docs round 2 of 2 target 100 read 80 loop ${s.dir} prev ${MOVED_RUN}`);
  assert.equal(loop.rounds[1].run, REACHED);
});

test("resume after a reconcile reads the score from loop.step.run, not round-<n>.json's run", async () => {
  const round = roundJson(1, { stop: "reached", run: RUN(1) });
  const s = resumable("pr-audit", { prs: RESUME_PRS(3, null), round, extra: { run: MOVED_RUN, reconciles: 1 } });
  const w = world(s, { records: { [RUN(1)]: record(80, ["a"]), [MOVED_RUN]: record(100) }, prs: { 3: { head: AUDIT(1), views: ["green"] } } });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "reached", loop.reason);
  assert.ok(count(w, new RegExp(`show \\S*${AUDIT(1)}:audits/${MOVED_RUN}$`)) >= 1);
  assert.equal(count(w, new RegExp(`show \\S*:audits/${RUN(1)}$`)), 0);
  assert.equal(loop.rounds[0].run, MOVED_RUN);
  assert.equal(loop.rounds[0].score, 100);
});

test("five reconcile passes on one PR fail: <where>: the default branch keeps moving (5 reconcile passes); PR left open", async () => {
  const s = setup();
  const w = world(s, { script: [moved(99), reconciled(RUN(1), { times: 99 })], sessions: [writes(roundJson(1, { stop: "reached" }))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.ok(loop.reason.includes("round 1 pr-audit (PR #10): the default branch keeps moving (5 reconcile passes); PR left open"), loop.reason);
  assert.equal(reconcileCalls(w).length, 5);
  assert.equal(count(w, /gh pr merge/), 0);
});

test("an audits branch with a file outside audits/ is never pushed: <where>: the audits branch changes files outside audits/ (src/x.ts)", async () => {
  const s = setup();
  const rangeFiles = { [`origin/main...${AUDIT(1)}`]: ["audits/coverage.json", "src/x.ts"] };
  const w = world(s, { rangeFiles, sessions: [writes(roundJson(1, { stop: "reached" }))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.ok(loop.reason.includes("round 1 pr-audit: the audits branch changes files outside audits/ (src/x.ts); nothing pushed, PR left open"), loop.reason);
  nothingLanded(w);
});

test("the audits-only check before the reconcile push is three-dot: fails on the branch's own src file, passes on the default branch's", async () => {
  const bad = setup();
  const wb = world(bad, {
    script: [moved(), reconciled()],
    rangeFiles: { [`origin/main...${AUDIT(1)}`]: ["src/x.ts"] },
    sessions: [writes(roundJson(1, { stop: "reached" }))],
  });
  // The first push is checked too, so let it through once and fail the one after the merge.
  const diffs = wb.runner;
  let seen = 0;
  wb.runner = (cmd, args) => {
    if (args.includes(`origin/main...${AUDIT(1)}`)) wb.rangeFiles[`origin/main...${AUDIT(1)}`] = seen++ === 0 ? [] : ["src/x.ts"];
    return diffs(cmd, args);
  };
  const loop = await drive(bad, wb);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /outside audits\/ \(src\/x\.ts\); nothing pushed/);
  assert.equal(count(wb, new RegExp(`push origin ${AUDIT(1)}$`)), 1, "only the first push");

  const good = setup();
  const rangeFiles = { [`origin/main...${AUDIT(1)}`]: ["audits/coverage.json"] };
  const wg = world(good, { script: [moved(), reconciled()], rangeFiles, sessions: [writes(roundJson(1, { stop: "reached" }))] });
  assert.equal((await drive(good, wg)).outcome, "reached");
  assert.ok(count(wg, /diff --name-only -z origin\/main\.\.\.\S+r1-audit$/) >= 2);
});

test("a behind fix PR whose branch changes audits/ is never pushed after the update merge", async () => {
  const s = setup({ maxRounds: 1 });
  const w = world(s, { views: { fix: ["behind"] }, rangeFiles: { [`origin/main...${FIX(1)}`]: ["audits/coverage.json"] }, sessions: [writes(roundJson(1))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /the fix commits change audits\/coverage\.json; only \/audit writes there; nothing pushed/);
  assert.equal(count(w, new RegExp(`push origin ${FIX(1)}$`)), 1, "only the first push");
});

test("Measure: the same reconcile before merge, and loop.rounds[0].run is the moved name", async () => {
  const s = measureLoop();
  const w = world(s, { script: [moved(), reconciled(MOVED_RUN)] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "merged", loop.reason);
  assert.equal(reconcileCalls(w).length, 1);
  assert.ok(reconcileCalls(w)[0].includes("--record audits/2026-12-04-audit.json"));
  assertOrder(w, /reconcile-land/, /gh pr merge 10 --squash/);
  assert.equal(loop.rounds[0].run, MOVED_RUN);
});

/** A Measure loop whose measure.json names no run. */
function measureNoRun() {
  const s = measureLoop();
  const { run, ...rest } = MEASURE_JSON;
  void run;
  fs.writeFileSync(path.join(s.dir, "measure.json"), JSON.stringify(rest));
  return s;
}

test("Measure with no run in measure.json: the one added report (never coverage.json) is reconciled", async () => {
  const s = measureNoRun();
  const added = { [`origin/main...measure/${MEASURE_ID}`]: ["audits/coverage.json", "audits/2026-12-09-audit.json", "audits/2026-12-09-audit.md"] };
  const w = world(s, { rangeFiles: added, script: [moved(), reconciled("2026-12-09-audit.json")] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "merged", loop.reason);
  assert.equal(reconcileCalls(w).length, 1);
  assert.ok(reconcileCalls(w)[0].includes("--record audits/2026-12-09-audit.json"));
  assert.equal(loop.rounds[0].run, "2026-12-09-audit.json");
});

test("Measure with no run in measure.json and two added reports: merged without reconcile, as today", async () => {
  const s = measureNoRun();
  const added = { [`origin/main...measure/${MEASURE_ID}`]: ["audits/2026-12-09-audit.json", "audits/2026-12-09-audit-2.json"] };
  const w = world(s, { rangeFiles: added, script: [moved(99)] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "merged", loop.reason);
  assert.equal(reconcileCalls(w).length, 0);
  assert.equal(count(w, /gh pr merge 10 --squash/), 1);
  assert.equal(loop.rounds[0].run, undefined);
});

test("a behind Measure audits PR that is not reconciled (no run, two added records) merges as today: no audits/ failure from the update merge", async () => {
  const s = measureNoRun();
  const key = `origin/main...measure/${MEASURE_ID}`;
  const w = world(s, { views: { audit: ["behind", "green"] }, rangeFiles: { [key]: ["audits/2026-12-09-audit.json", "audits/2026-12-09-audit-2.json"] } });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "merged", loop.reason);
  assert.equal(reconcileCalls(w).length, 0);
  assert.equal(count(w, /git -C \S+ merge --no-edit origin\/main/), 1);
  assert.equal(count(w, /gh pr merge 10 --squash/), 1);
});

test("resume with a reconcile commit still local (ahead of origin/<branch>): pushed, audits-only checked, before the squash-merge", async () => {
  const s = resumable("pr-audit", { prs: RESUME_PRS(3, null), round: roundJson(1, { stop: "reached" }), extra: { run: REACHED, reconciles: 1 } });
  const w = world(s, { script: [aheadOnce], prs: { 3: { head: AUDIT(1), views: ["green"] } } });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "reached", loop.reason);
  const push = new RegExp(`push origin ${AUDIT(1)}$`);
  assertOrder(w, push, /gh pr merge 3 --squash/);
  assertOrder(w, /diff --name-only -z origin\/main\.\.\.\S+r1-audit$/, push, "audits-only check before the push");
  assert.ok(count(w, /gh pr view 3/) >= 2, "checks read again after the push");
});

test("resume with a local commit ahead and a file outside audits/: nothing pushed, failed", async () => {
  const s = resumable("pr-audit", { prs: RESUME_PRS(3, null), round: roundJson(1, { stop: "reached" }) });
  const w = world(s, { script: [aheadOnce], rangeFiles: { [`origin/main...${AUDIT(1)}`]: ["src/x.ts"] }, prs: { 3: { head: AUDIT(1), views: ["green"] } } });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /outside audits\/ \(src\/x\.ts\); nothing pushed/);
  assert.equal(count(w, /gh pr merge/), 0);
});

// ---- the last window: a state that landed stale after the squash (parallel runs) ----

const TIP = "tip1";
const RECON_WT = (s, n = 1) => path.join(s.dir, `wt-r${n}-reconcile`);
const REPAIR = `improve/${LOOP_ID}/r1-reconcile`;
const tipIs = { match: /rev-parse origin\/main$/, result: { stdout: `${TIP}\n` }, times: 99 };
/** `git ls-tree` of the tip: these report names are in audits/. */
const tipHas = (...names) => ({
  match: new RegExp(`ls-tree --name-only -z ${TIP} audits/$`),
  result: { stdout: nulEnded(names.map((n) => `audits/${n}`)) },
  times: 99,
});
/** `git show <ref>:audits/<file>` answers `json`. */
const showing = (ref, file, json) => ({
  match: new RegExp(`show ${ref}:audits/${file.replace(/\./g, "\\.")}$`),
  result: { stdout: JSON.stringify(json) },
  times: 99,
});
const runWith = (runId, basis) => ({ schema: 1, runId, ...(basis ? { state: { basis } } : {}) });
const ledger = (entries, runs = {}) => ({ schema: 1, scope: "s", lastFull: null, runs, entries });
const entry = (run) => ({ run, version: "v", template: "t", tier: "deep" });
/** `git diff --cached --name-only` in the repair worktree: what reconcile staged. */
const staged = (...files) => ({ match: /diff --cached --name-only -z/, result: { stdout: nulEnded(files) }, times: 99 });
const stale = (name = REACHED) => [tipIs, tipHas(name), showing(TIP, name, runWith("A", ["Z"]))];
const snapshots = (w) => [...w.contents].map((c) => JSON.parse(c));

test("after an audits-PR merge a stale stored state at the tip opens a reconcile-only audits PR, merged, then step.checked", async () => {
  const s = setup();
  const w = world(s, { script: [...stale(), reconciled(), staged(`audits/${REACHED}`)], sessions: [writes(roundJson(1, { stop: "reached" }))] });
  const loop = await drive(s, w, { watch: true });
  assert.equal(loop.outcome, "reached", loop.reason);
  assert.equal(reconcileCalls(w).length, 1);
  assert.equal(
    reconcileCalls(w)[0],
    `node ${path.join(path.dirname(LOOP_MJS), "..", "audit", "reconcile-land.mjs")} --repo ${RECON_WT(s)}` +
      ` --record audits/${REACHED} --default ${TIP} --landing h0`,
  );
  assert.match(prCreates(w)[1], new RegExp(`--head ${REPAIR}`));
  assert.equal(count(w, /gh pr merge 11 --squash/), 1);
  assertOrder(w, /gh pr merge 10 --squash/, /reconcile-land/);
  assertOrder(w, /reconcile-land/, /gh pr merge 11 --squash/);
  assertOrder(w, new RegExp(`worktree add --detach ${RECON_WT(s)} ${TIP}$`), /reconcile-land/, "the repair worktree is made from the tip");
  const snaps = snapshots(w).map((l) => l.step);
  assert.ok(snaps.some((st) => st?.repair && !st.checked), "the repair is on the step while it runs, unchecked");
  assert.ok(snaps.some((st) => st?.checked === true), "step.checked saved after the check");
  assert.ok(count(w, /commit -m chore\(audit\): reconcile/) >= 1);
  assert.equal(fs.existsSync(RECON_WT(s)), false);
});

test("a loop that ends in round 2 before any PR: round 1's merged repair PR is neither in its rounds entry nor in a lastStep, by decision", async () => {
  const s = setup();
  const w = world(s, { script: [...stale(), reconciled(), staged(`audits/${REACHED}`)], sessions: [writes(roundJson(1, { run: REACHED })), writesRaw(2)] });
  const loop = await drive(s, w, { watch: true });
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /^round 2 session: the session left no valid round\.json/);
  const repairs = snapshots(w).map((l) => l.step?.repair?.prs.audit).filter(Boolean);
  assert.equal(repairs.at(-1)?.number, 11);
  assert.equal(typeof repairs.at(-1).pulled, "boolean", "it merged before round 1 ended");
  assert.deepEqual([loop.rounds[0].prs.audit.number, loop.rounds[0].prs.fix.number], [10, 12]);
  assert.equal("lastStep" in loop, false);
  assert.doesNotMatch(JSON.stringify(loop), /pull\/11\b/);
  assert.doesNotMatch(loop.reason, /may have been opened/);
});

test("the post-merge check fails on an audits/coverage.json at the tip that is not JSON; the PR is already merged, nothing repaired", async () => {
  const s = setup();
  const script = [
    tipIs,
    tipHas(REACHED),
    showing(TIP, REACHED, runWith("A", ["A"])),
    { match: new RegExp(`show ${TIP}:audits/coverage\\.json$`), result: { stdout: "{ not json" }, times: 99 },
  ];
  const w = world(s, { script, sessions: [writes(roundJson(1, { stop: "reached" }))] });
  const loop = await drive(s, w, { watch: true });
  assert.equal(loop.outcome, "failed");
  assert.ok(loop.reason.includes(`audits/coverage.json at ${TIP} is not JSON; the PR is already merged, nothing repaired`), loop.reason);
  assert.equal(reconcileCalls(w).length, 0);
  assert.equal(count(w, /gh pr merge 11/), 0, "no repair PR");
});

test("a report at the tip that is not JSON is passed over by the post-merge check: the loop goes on, nothing repaired", async () => {
  const s = setup();
  const script = [
    tipIs,
    tipHas(RUN(5), REACHED),
    { match: new RegExp(`show ${TIP}:audits/${RUN(5)}$`), result: { stdout: "{ not json" }, times: 99 },
    showing(TIP, REACHED, runWith("A", ["A"])),
  ];
  const w = world(s, { script, sessions: [writes(roundJson(1, { stop: "reached" }))] });
  const loop = await drive(s, w, { watch: true });
  assert.equal(loop.outcome, "reached", loop.reason);
  assert.equal(count(w, new RegExp(`show ${TIP}:audits/${RUN(5)}$`)), 1, "the broken report was read");
  assert.equal(reconcileCalls(w).length, 0);
  assert.ok(snapshots(w).some((l) => l.step?.checked === true));
});

test("another run landed after the squash commit: the check reads the tip, and the repair is reconciled against the tip as --default", async () => {
  const s = setup();
  const tipLedger = ledger({ "b.js": { tests: entry("T") } }, { T: {} });
  const headLedger = ledger({ "a.js": { docs: entry("A") } }, { A: {} });
  const script = [
    tipIs,
    tipHas(REACHED, RUN(5)),
    showing(TIP, REACHED, runWith("A", ["A", "T"])),
    showing(TIP, RUN(5), runWith("T", ["A", "T"])),
    showing(TIP, "coverage.json", tipLedger),
    showing("h0", "coverage.json", headLedger),
    reconciled(),
    staged("audits/coverage.json"),
  ];
  const w = world(s, { script, sessions: [writes(roundJson(1, { stop: "reached" }))] });
  const loop = await drive(s, w, { watch: true });
  assert.equal(loop.outcome, "reached", loop.reason);
  assert.equal(reconcileCalls(w).length, 1, "the stored state is fine; the ledger is missing the PR's entries");
  assert.ok(reconcileCalls(w)[0].endsWith(`--default ${TIP} --landing h0`));
  assert.equal(count(w, /gh pr merge 11 --squash/), 1);
});

test("a consistent default branch: no reconcile, no PR, the worktree removed, step.checked true", async () => {
  const s = setup();
  const w = world(s, { script: [tipIs, tipHas(REACHED), showing(TIP, REACHED, runWith("A", ["A"]))], sessions: [writes(roundJson(1, { stop: "reached" }))] });
  const loop = await drive(s, w, { watch: true });
  assert.equal(loop.outcome, "reached", loop.reason);
  assert.equal(reconcileCalls(w).length, 0);
  assert.equal(prCreates(w).length, 1);
  assert.equal(count(w, /gh pr merge/), 1);
  assert.equal(count(w, new RegExp(`worktree remove --force ${RECON_WT(s)}$`)), 1);
  assert.ok(snapshots(w).some((l) => l.step?.checked === true));
});

test("a repair whose reconcile stages nothing: no commit, no PR, step.checked true", async () => {
  const s = setup();
  const w = world(s, { script: [...stale(), reconciled(), staged()], sessions: [writes(roundJson(1, { stop: "reached" }))] });
  const loop = await drive(s, w, { watch: true });
  assert.equal(loop.outcome, "reached", loop.reason);
  assert.equal(reconcileCalls(w).length, 1);
  assert.equal(count(w, /commit -m/), 0);
  assert.equal(prCreates(w).length, 1);
  assert.equal(count(w, /gh pr merge/), 1);
  assert.ok(snapshots(w).some((l) => l.step?.checked === true));
});

test("a driver killed after the merge and before step.checked runs the check on resume", async () => {
  const s = resumable("pr-audit", { prs: RESUME_PRS(3, null), round: roundJson(1, { stop: "reached" }) });
  const w = world(s, { script: [...stale(), reconciled(), staged(`audits/${REACHED}`)], prs: { 3: { head: AUDIT(1), views: ["merged"] } } });
  const loop = await drive(s, w, { watch: true });
  assert.equal(loop.outcome, "reached", loop.reason);
  assert.equal(count(w, /gh pr merge 3/), 0);
  assert.equal(reconcileCalls(w).length, 1);
  assert.equal(count(w, /gh pr merge 10 --squash/), 1, "the repair PR (the fake numbers it 10)");
});

test("a driver killed during the repair leaves its worktree behind: resume removes it before making it again", async () => {
  const s = resumable("pr-audit", { prs: RESUME_PRS(3, null), round: roundJson(1, { stop: "reached" }) });
  fs.mkdirSync(RECON_WT(s));
  fs.writeFileSync(path.join(RECON_WT(s), "left.txt"), "x");
  const w = world(s, { script: [...stale(), reconciled(), staged(`audits/${REACHED}`)], prs: { 3: { head: AUDIT(1), views: ["merged"] } } });
  const loop = await drive(s, w, { watch: true });
  assert.equal(loop.outcome, "reached", loop.reason);
  assertOrder(w, new RegExp(`worktree remove --force ${RECON_WT(s)}$`), new RegExp(`worktree add --detach ${RECON_WT(s)} ${TIP}$`));
  assert.equal(count(w, /gh pr merge 10 --squash/), 1);
});

test("a driver killed after the repair commit (step.repair, no PR saved): no second check, the committed repair branch is pushed and its PR looked up", async () => {
  const repair = { prs: { audit: null, fix: null } };
  const s = resumable("pr-audit", { prs: RESUME_PRS(3, null), round: roundJson(1, { stop: "reached" }), extra: { repair } });
  const w = world(s, { script: stale(), prs: { 3: { head: AUDIT(1), views: ["merged"] } } });
  const loop = await drive(s, w, { watch: true });
  assert.equal(loop.outcome, "reached", loop.reason);
  assert.equal(count(w, /ls-tree/), 0, "the check does not run again");
  assert.equal(reconcileCalls(w).length, 0);
  assert.equal(count(w, new RegExp(`switch -C ${REPAIR}`)), 0, "the committed repair branch is not rebuilt");
  assert.ok(index(w, new RegExp(`gh pr list --head ${REPAIR}`)) >= 0, "the repair PR is looked up before one is opened");
  assert.equal(count(w, /gh pr merge 10 --squash/), 1);
  assert.ok(snapshots(w).some((l) => l.step?.checked === true));
});

test("a driver killed while the repair PR waits (step.repair.prs.audit set): no second check or PR, the recorded PR is merged", async () => {
  const repair = { prs: { audit: { number: 8, url: "https://github.com/o/r/pull/8" }, fix: null } };
  const s = resumable("pr-audit", { prs: RESUME_PRS(3, null), round: roundJson(1, { stop: "reached" }), extra: { repair } });
  const w = world(s, { script: stale(), prs: { 3: { head: AUDIT(1), views: ["merged"] }, 8: { head: REPAIR, views: ["green"] } } });
  const loop = await drive(s, w, { watch: true });
  assert.equal(loop.outcome, "reached", loop.reason);
  assert.equal(count(w, /ls-tree/), 0);
  assert.equal(reconcileCalls(w).length, 0);
  assert.equal(prCreates(w).length, 0);
  assert.equal(count(w, /gh pr merge 8 --squash/), 1);
});

test("resume with step.checked already true: the check does not run again", async () => {
  const s = resumable("pr-audit", { prs: RESUME_PRS(3, null), round: roundJson(1, { stop: "reached" }), extra: { checked: true } });
  const w = world(s, { script: stale(), prs: { 3: { head: AUDIT(1), views: ["merged"] } } });
  const loop = await drive(s, w, { watch: true });
  assert.equal(loop.outcome, "reached", loop.reason);
  assert.equal(count(w, /ls-tree/), 0);
  assert.equal(reconcileCalls(w).length, 0);
});

test("the repair's reconcile-land exiting 1 or 2 fails the loop, the PR already merged, nothing repaired, step never checked", async () => {
  for (const [status, what] of [[1, "reconcile refused"], [2, "reconcile failed (exit 2)"]]) {
    const s = setup();
    const w = world(s, { script: [...stale(), reconciled(REACHED, { status, stderr: "bad record\n" }), staged(`audits/${REACHED}`)], sessions: [writes(roundJson(1, { stop: "reached" }))] });
    const loop = await drive(s, w, { watch: true });
    assert.equal(loop.outcome, "failed", `exit ${status}`);
    assert.ok(loop.reason.includes(`round 1 pr-audit (PR #10): ${what}: bad record; the PR is already merged, nothing repaired`), loop.reason);
    assert.equal(count(w, /diff --cached --name-only -z/), 0, "a failed repair is never read as staged changes");
    assert.equal(count(w, /commit -m chore\(audit\): reconcile/), 0);
    assert.equal(count(w, /gh pr merge 11/), 0, "no repair PR");
    assert.ok(!snapshots(w).some((l) => l.step?.checked === true), "step.checked is never saved over a failed repair");
  }
});

test("the repair's own merge is not checked again (single level)", async () => {
  const s = setup();
  const w = world(s, { script: [...stale(), reconciled(), staged(`audits/${REACHED}`)], sessions: [writes(roundJson(1, { stop: "reached" }))] });
  await drive(s, w, { watch: true });
  assert.equal(count(w, /ls-tree/), 1);
});

test("the ledger check refusing (scope differs) fails the loop, saying the PR is already merged", async () => {
  const s = setup();
  const script = [
    tipIs,
    tipHas(REACHED),
    showing(TIP, REACHED, runWith("A", ["A"])),
    showing(TIP, "coverage.json", ledger({})),
    showing("h0", "coverage.json", { ...ledger({}), scope: "other" }),
  ];
  const w = world(s, { script, sessions: [writes(roundJson(1, { stop: "reached" }))] });
  const loop = await drive(s, w, { watch: true });
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /round 1 pr-audit \(PR #10\): reconcile refused: scope differs \(s vs other\); the PR is already merged, nothing repaired/);
});

test("Measure with no run, resumed after its audits PR merged: the check names the one record the branch adds and repairs", async () => {
  const s = measureLoop({ step: { at: "pr-audit", prs: { audit: { number: 10, url: "https://github.com/acme/widgets/pull/10" } } } });
  const { run, ...rest } = MEASURE_JSON;
  void run;
  fs.writeFileSync(path.join(s.dir, "measure.json"), JSON.stringify(rest));
  const name = "2026-12-09-audit.json";
  const w = world(s, {
    prs: { 10: { head: `measure/${MEASURE_ID}`, views: ["merged"] } },
    rangeFiles: { [`origin/main...measure/${MEASURE_ID}`]: [`audits/${name}`, "audits/2026-12-09-audit.md"] },
    script: [...stale(name), reconciled(name), staged("audits/coverage.json")],
  });
  const loop = await drive(s, w, { watch: true });
  assert.equal(loop.outcome, "merged", loop.reason);
  assert.equal(count(w, /ls-tree/), 1, "the check runs");
  assert.ok(reconcileCalls(w)[0].includes(`--record audits/${name}`), reconcileCalls(w).join("\n"));
});

test("Measure: a stale tip opens measure/<loopId>-reconcile", async () => {
  const s = measureLoop();
  const w = world(s, { script: [...stale("2026-12-04-audit.json"), reconciled("2026-12-04-audit.json"), staged("audits/coverage.json")] });
  const loop = await drive(s, w, { watch: true });
  assert.equal(loop.outcome, "merged", loop.reason);
  assert.match(prCreates(w)[1], new RegExp(`--head measure/${MEASURE_ID}-reconcile`));
  assert.ok(reconcileCalls(w)[0].includes("--record audits/2026-12-04-audit.json"));
  assert.equal(count(w, /gh pr merge 11 --squash/), 1);
});

/** `runner` with `hook(line)` called before each call. */
const hooked = (w, hook) => {
  const run = w.runner;
  w.runner = (cmd, args) => {
    hook([cmd, ...args].join(" "));
    return run(cmd, args);
  };
  return w;
};
const landsRepair = () => [...stale(), reconciled(), staged(`audits/${REACHED}`)];

test("the local repair branch is deleted once its PR has merged, for a loop and for a Measure", async () => {
  const s = setup();
  const w = world(s, { script: landsRepair(), sessions: [writes(roundJson(1, { stop: "reached" }))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "reached", loop.reason);
  assert.equal(count(w, /gh pr merge 11 --squash/), 1);
  assert.equal(count(w, new RegExp(`switch -C ${REPAIR}$`)), 1);
  assert.equal(w.localBranches.has(REPAIR), false);

  const m = measureLoop();
  const wm = world(m, { script: [...stale("2026-12-04-audit.json"), reconciled("2026-12-04-audit.json"), staged("audits/coverage.json")] });
  assert.equal((await drive(m, wm)).outcome, "merged");
  assert.equal(count(wm, new RegExp(`switch -C measure/${MEASURE_ID}-reconcile$`)), 1);
  assert.deepEqual([...wm.localBranches], []);
});

test("the local repair branch of a reconcile that staged nothing is deleted", async () => {
  const s = setup();
  const w = world(s, { script: [...stale(), reconciled(), staged()], sessions: [writes(roundJson(1, { stop: "reached" }))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "reached", loop.reason);
  assert.equal(count(w, new RegExp(`switch -C ${REPAIR}$`)), 1);
  assert.equal(w.localBranches.has(REPAIR), false);
});

test("a repair branch with a commit that was not merged stays, and a warning names it", async () => {
  const s = setup();
  const w = hooked(world(s, { script: landsRepair(), sessions: [writes(roundJson(1, { stop: "reached" }))] }), (line) => {
    if (/gh pr merge 11/.test(line)) w.heads[REPAIR] = "extra";
  });
  const warnings = [];
  const loop = await drive(s, w, { warn: (m) => warnings.push(m) });
  assert.equal(loop.outcome, "reached", loop.reason);
  assert.equal(w.localBranches.has(REPAIR), true);
  assert.equal(warnings.filter((m) => m.includes(REPAIR)).length, 1, warnings.join("\n"));
});

test("the branch of a refused repair stays: it holds what was not landed", async () => {
  const s = setup();
  const script = [...stale(), reconciled(REACHED, { status: 1, stderr: "bad record\n" })];
  const w = world(s, { script, sessions: [writes(roundJson(1, { stop: "reached" }))] });
  assert.equal((await drive(s, w)).outcome, "failed");
  assert.equal(w.localBranches.has(REPAIR), true);
});

test("a driver killed between saving step.checked and deleting the repair branch resumes without an error", async () => {
  const s = setup();
  const file = path.join(s.dir, "loop.json");
  let killed;
  const w = hooked(world(s, { script: landsRepair(), sessions: [writes(roundJson(1, { stop: "reached" }))] }), (line) => {
    if (killed || !line.endsWith(`refs/heads/${REPAIR}`)) return;
    killed = fs.readFileSync(file, "utf8");
    assert.equal(fs.existsSync(RECON_WT(s)), false, "the worktree that has the branch checked out is gone by now");
  });
  assert.equal((await drive(s, w)).outcome, "reached");
  assert.equal(JSON.parse(killed).step.checked, true, "saved before the branch goes");

  fs.writeFileSync(file, killed);
  const again = world(s, { localBranches: [REPAIR], prs: { 10: { head: AUDIT(1), views: ["merged"] } } });
  const loop = await drive(s, again);
  assert.equal(loop.outcome, "reached", loop.reason);
  assert.equal(count(again, /gh pr merge/), 0);
});

// ---- the resolve session (spec 4.4) ----

const RESOLVE_WHERE = "round 1 resolve (PR #11)";

test("a fix-branch update conflict spawns one resolve session; a valid pass with a finished merge is pushed and checks resume", async () => {
  const s = setup({ maxRounds: 1 });
  const w = world(s, {
    views: { fix: ["behind", "green"] },
    conflicts: ["src/a.ts"],
    script: [CONFLICT, NO_MERGE_HEAD],
    sessions: [writes(roundJson(1)), resolveSession(1), finalSession(2)],
  });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "budget", loop.reason);
  assert.equal(w.sessions[1].prompt, `/improve-round docs resolve round 1 loop ${s.dir}`);
  assert.equal(w.sessions[1].name, `improve ${LOOP_ID} r1 resolve`);
  assert.equal(path.basename(w.sessions[1].outFile), "r1-resolve.jsonl");
  assert.equal(count(w, /^session .*resolve/), 1);
  assert.equal(count(w, /merge --abort/), 0, "the stopped merge is left for the session");
  const spawn = index(w, /^session \/improve-round docs resolve/);
  assert.ok(w.calls.slice(spawn).some((c) => new RegExp(`push origin ${FIX(1)}$`).test(c)), "the driver pushes the resolved branch");
  assert.equal(count(w, /gh pr merge 11 --squash/), 1);
});

test("GitHub reports the fix PR conflicted → the same resolve session", async () => {
  const s = setup({ maxRounds: 1 });
  const w = world(s, {
    views: { fix: ["dirty", "green"] },
    script: [CONFLICT, NO_MERGE_HEAD],
    sessions: [writes(roundJson(1)), resolveSession(1), finalSession(2)],
  });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "budget", loop.reason);
  assert.equal(w.sessions[1].prompt, `/improve-round docs resolve round 1 loop ${s.dir}`);
  const spawn = index(w, /^session \/improve-round docs resolve/);
  assertOrder(w, /merge --no-edit origin\/main/, /^session \/improve-round docs resolve/, "the driver starts the merge before the session");
  assert.ok(w.calls.slice(spawn).some((c) => new RegExp(`push origin ${FIX(1)}$`).test(c)));
  assert.equal(count(w, /gh pr merge 11 --squash/), 1);
});

test("a second conflict on the same PR: still conflicted after the resolve session (src/a.ts); PR left open", async () => {
  const s = setup({ maxRounds: 1 });
  const w = world(s, {
    views: { fix: ["dirty", "dirty"] },
    conflicts: ["src/a.ts"],
    script: [{ match: /merge --no-commit --no-ff origin\/main/, result: { status: 1, stderr: "CONFLICT" } }, CONFLICT, NO_MERGE_HEAD],
    sessions: [writes(roundJson(1)), resolveSession(1)],
  });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.equal(loop.reason.split("; worktree kept")[0], "round 1 pr-fix (PR #11): still conflicted after the resolve session (src/a.ts); PR left open");
  assert.equal(count(w, /^session .*resolve/), 1, "one resolve session per PR");
  assert.equal(count(w, /gh pr merge/) - count(w, /gh pr merge 10/), 0);
});

for (const [name, opts, want, setupWorld] of [
  ["no file", { write: false }, `${RESOLVE_WHERE}: no valid resolve-r1.json (`, null],
  ["an invalid file", { raw: JSON.stringify({ schema: 1, round: 1, checks: null, note: "x" }) }, `${RESOLVE_WHERE}: no valid resolve-r1.json (`, null],
  [
    "a fail report",
    { result: "fail", tail: "1 failing\nTests: 3 failed" },
    `${RESOLVE_WHERE}: the resolve session reports fail (pnpm test): Tests: 3 failed; nothing pushed, PR left open`,
    null,
  ],
  ["a merge left unfinished", {}, `${RESOLVE_WHERE}: the resolve session left the merge unfinished; nothing pushed, PR left open`, "merge-head"],
  [
    "a changed audits/ file",
    { touch: ["audits/x.json"] },
    `${RESOLVE_WHERE}: the resolve session changed audits/ (audits/x.json); nothing pushed, PR left open`,
    null,
  ],
]) {
  test(`resolve session with ${name}: failed, nothing pushed, the PR left open`, async () => {
    const s = setup({ maxRounds: 1 });
    const w = world(s, {
      views: { fix: ["behind", "green"] },
      conflicts: ["src/a.ts"],
      script: [CONFLICT, ...(setupWorld === "merge-head" ? [{ ...NO_MERGE_HEAD, result: { status: 0, stdout: "deadbeef\n" } }] : [NO_MERGE_HEAD])],
      sessions: [writes(roundJson(1)), resolveSession(1, opts)],
    });
    const loop = await drive(s, w);
    assert.equal(loop.outcome, "failed");
    assert.ok(loop.reason.startsWith(want), loop.reason);
    const spawn = index(w, /^session \/improve-round docs resolve/);
    assert.equal(w.calls.slice(spawn).filter((c) => new RegExp(`push origin ${FIX(1)}$`).test(c)).length, 0, "nothing pushed after the session");
    assert.equal(count(w, /gh pr (merge|close) 11/), 0);
  });
}

test("resolve session that aborted the merge (no MERGE_HEAD, the default branch not in the fix branch): left the merge unfinished, nothing pushed", async () => {
  const s = setup({ maxRounds: 1 });
  const notIn = { match: new RegExp(`merge-base --is-ancestor origin/main ${FIX(1)}$`), result: { status: 1 }, times: 99 };
  const w = world(s, {
    views: { fix: ["behind", "green"] },
    conflicts: ["src/a.ts"],
    script: [CONFLICT, NO_MERGE_HEAD, notIn],
    sessions: [writes(roundJson(1)), resolveSession(1)],
  });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.ok(loop.reason.startsWith(`${RESOLVE_WHERE}: the resolve session left the merge unfinished; nothing pushed, PR left open`), loop.reason);
  const spawn = index(w, /^session \/improve-round docs resolve/);
  assert.equal(w.calls.slice(spawn).filter((c) => new RegExp(`push origin ${FIX(1)}$`).test(c)).length, 0);
});

test("resolve-r1.json naming another round: failed, nothing pushed, the PR left open", async () => {
  const s = setup({ maxRounds: 1 });
  const report = JSON.stringify({ schema: 1, round: 2, checks: { command: "pnpm test", result: "pass", tail: "" }, note: "x" });
  const w = world(s, {
    views: { fix: ["behind", "green"] },
    conflicts: ["src/a.ts"],
    script: [CONFLICT, NO_MERGE_HEAD],
    sessions: [writes(roundJson(1)), resolveSession(1, { raw: report })],
  });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.ok(loop.reason.startsWith(`${RESOLVE_WHERE}: resolve-r1.json names round 2; nothing pushed, PR left open`), loop.reason);
  const spawn = index(w, /^session \/improve-round docs resolve/);
  assert.ok(spawn >= 0, "the resolve session ran");
  assert.equal(w.calls.slice(spawn).filter((c) => / push /.test(c)).length, 0, "nothing pushed after the session");
  assert.equal(count(w, /gh pr (merge|close) 11/), 0);
});

test("resume at pr-audit with MERGE_HEAD left by a killed reconcile: the merge is aborted before the switch, then the reconcile reruns clean", async () => {
  const s = resumable("pr-audit", { prs: RESUME_PRS(3, null), round: roundJson(1, { stop: "reached" }), extra: { run: REACHED, reconciles: 1 } });
  const mergeHead = { match: /rev-parse -q --verify MERGE_HEAD/, result: { status: 0, stdout: "deadbeef\n" }, times: 1 };
  const w = world(s, { script: [mergeHead, moved(), reconciled()], prs: { 3: { head: AUDIT(1), views: ["green"] } } });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "reached", loop.reason);
  assertOrder(w, /merge --abort/, /switch /, "the stopped merge is aborted before the switch");
  assertOrder(w, /reset --hard/, /switch /);
  assert.equal(reconcileCalls(w).length, 1, "the reconcile reruns");
  assertOrder(w, /merge --abort/, /reconcile-land/);
});

test("resume at resolve: the resolve session reruns from a clean merge, then the push and the wait", async () => {
  const s = resumable("resolve", { prs: RESUME_PRS(null, 7), round: roundJson(1, { reused: true }), extra: { resolved: true } });
  const w = world(s, {
    prs: { 7: { head: FIX(1), views: ["dirty", "green"] } },
    script: [CONFLICT, NO_MERGE_HEAD],
    sessions: [resolveSession(1), finalSession(2)],
  });
  const loop = await drive(s, w);
  assert.equal(w.sessions.filter((o) => /resolve/.test(o.prompt)).length, 1);
  assert.match(w.sessions[0].prompt, /resolve round 1/);
  assertOrder(w, /merge --abort/, /switch /, "a leftover merge is aborted before the switch");
  assertOrder(w, /merge --no-edit origin\/main/, /^session .*resolve round 1/, "the merge is started again before the session");
  assert.equal(count(w, new RegExp(`push origin ${FIX(1)}$`)), 1);
  assert.equal(count(w, /gh pr merge 7 --squash/), 1, loop.reason);
});

test("resumed at resolve, a pending first poll (GitHub recomputing mergeability), then conflicted: the killed resolve session reruns", async () => {
  const s = resumable("resolve", { prs: RESUME_PRS(null, 7), round: roundJson(1, { reused: true }), extra: { resolved: true } });
  const w = world(s, {
    prs: { 7: { head: FIX(1), views: ["pending", "dirty", "green"] } },
    script: [CONFLICT, NO_MERGE_HEAD],
    sessions: [resolveSession(1), finalSession(2)],
  });
  const loop = await drive(s, w);
  assert.equal(w.sessions.filter((o) => /resolve/.test(o.prompt)).length, 1, "the resolve session reruns");
  assertOrder(w, /merge --no-edit origin\/main/, /^session .*resolve round 1/, "the merge is started again before the session");
  assert.equal(count(w, new RegExp(`push origin ${FIX(1)}$`)), 1);
  assert.equal(count(w, /gh pr merge 7 --squash/), 1, loop.reason);
});

test("resumed at resolve, a behind update that merges clean, then conflicted: no second resolve session, still conflicted after the resolve session", async () => {
  const s = resumable("resolve", { prs: RESUME_PRS(null, 7), round: roundJson(1, { reused: true }), extra: { resolved: true } });
  const w = world(s, {
    prs: { 7: { head: FIX(1), views: ["behind", "dirty"] } },
    conflicts: ["src/a.ts"],
    script: [{ match: /merge --no-commit --no-ff origin\/main/, result: { status: 1, stderr: "CONFLICT" } }, NO_MERGE_HEAD],
    sessions: [resolveSession(1)],
  });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /pr-fix \(PR #7\): still conflicted after the resolve session \(src\/a\.ts\)/);
  assert.equal(w.sessions.filter((o) => /resolve/.test(o.prompt)).length, 0, "no resolve session runs");
});

// ---- realInstall and spawnDetachedDriver (real processes, none of them gh, git push or a driver that outlives the test) ----

test("realInstall without a lockfile is a no-op success", async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "rinst-"));
  assert.deepEqual(await realInstall(d), { status: 0, stdout: "", stderr: "" });
});

test("realInstall runs the lockfile's manager in the dir and returns its status and output", async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "rinst-"));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "rinst-bin-"));
  fs.writeFileSync(path.join(d, "package-lock.json"), "{}");
  const fake = (code) => {
    fs.writeFileSync(path.join(bin, "npm"), `#!/bin/sh\necho "ran in $(pwd) with $*"\necho oops >&2\nexit ${code}\n`, { mode: 0o755 });
  };
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${oldPath}`;
  try {
    fake(0);
    const ok0 = await realInstall(d);
    assert.equal(ok0.status, 0);
    assert.match(ok0.stdout, new RegExp(`ran in .*${path.basename(d)} with ci`));
    assert.match(ok0.stderr, /oops/);
    fake(3);
    assert.equal((await realInstall(d)).status, 3);
  } finally {
    process.env.PATH = oldPath;
  }
});

test("spawnDetachedDriver returns the child's pid and the driver.log it appends to; a dir with no loop.json makes the child exit at once", async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "spawn-drv-"));
  const { pid, logFile } = spawnDetachedDriver(d);
  try {
    assert.ok(Number.isInteger(pid) && pid > 0);
    assert.equal(logFile, path.join(d, "logs", "driver.log"));
    assert.ok(fs.existsSync(logFile));
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const until = Date.now() + 15_000;
    while (alive() && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    assert.equal(alive(), false, "the stand-in driver found no loop.json and exited");
    assert.match(fs.readFileSync(logFile, "utf8"), /loop\.json|ENOENT|no such|not found/i);
  } finally {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already exited */
    }
  }
});

// Provisional score: a target met on a read share under the threshold ends the loop `provisional`, never `reached`.
const PROV = RUN(8);
const provRecords = (score, share) => ({ ...RECORDS(), [PROV]: record(score, ["b"], "still-open", share) });
const provRounds = (extra = {}) => [writes(roundJson(1)), writes(roundJson(2, { stop: "provisional", run: PROV, ...extra }))];

test("the round prompt reads read <pct> from the loop's recorded readPct", async () => {
  const s = setup({ readPct: 70 });
  const w = world(s, { sessions: [writes(roundJson(1, { stop: "reached" }))] });
  await drive(s, w);
  assert.equal(w.sessions[0].prompt, `/improve-round docs round 1 of 3 target 100 read 70 loop ${s.dir}`);
});

test("a valid provisional round ends the loop provisional with the share in the reason", async () => {
  const s = setup({ target: 90 });
  const w = world(s, { records: provRecords(94, 0.35), sessions: provRounds() });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "provisional");
  assert.equal(loop.reason, "round 2 met the target at 94, but only 35% of docs's files are read (firm at 80%)");
});

test("provisional reason floors the share and names the recorded threshold", async () => {
  const s = setup({ target: 90, readPct: 70 });
  let loop = await drive(s, world(s, { records: provRecords(94, 0.35), sessions: provRounds() }));
  assert.equal(loop.outcome, "provisional");
  assert.match(loop.reason, /\(firm at 70%\)$/);
  const s2 = setup({ target: 90 });
  loop = await drive(s2, world(s2, { records: provRecords(94, 0.797), sessions: provRounds() }));
  assert.match(loop.reason, /only 79% of/);
});

test("a provisional round on a record without a ledger ends provisional, reason names the missing ledger", async () => {
  const s = setup({ target: 90 });
  const loop = await drive(s, world(s, { records: provRecords(94, null), sessions: provRounds() }));
  assert.equal(loop.outcome, "provisional");
  assert.equal(loop.reason, "round 2 met the target at 94, but docs has no coverage ledger (firm at 80%)");
});

test("provisional while the record's share is firm: failed, nothing pushed", async () => {
  const s = setup({ target: 90 });
  const w = world(s, { records: provRecords(94, 0.9), sessions: provRounds() });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /provisional/);
  assert.match(loop.reason, /nothing pushed/);
  onlyRoundOneLanded(w);
});

test("provisional below the target: failed, nothing pushed", async () => {
  const s = setup({ target: 90 });
  const w = world(s, { records: provRecords(85, 0.35), sessions: provRounds() });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /nothing pushed/);
  onlyRoundOneLanded(w);
});

test("reached on a low read share: failed, the message names share and threshold, nothing pushed", async () => {
  const s = setup();
  const w = world(s, { records: { ...RECORDS(), [REACHED]: record(100, ["b"], "still-open", 0.35) }, sessions: [writes(roundJson(1, { stop: "reached" }))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /35%/);
  assert.match(loop.reason, /80%/);
  assert.match(loop.reason, /nothing pushed/);
  nothingLanded(w);
});

test("reached on a record without a ledger: failed, names no coverage ledger, nothing pushed", async () => {
  const s = setup();
  const w = world(s, { records: { ...RECORDS(), [REACHED]: record(100, ["b"], "still-open", null) }, sessions: [writes(roundJson(1, { stop: "reached" }))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /no coverage ledger/);
  assert.match(loop.reason, /nothing pushed/);
  nothingLanded(w);
});

test("a low share under a lower threshold: reached is accepted", async () => {
  const s = setup({ readPct: 30 });
  const w = world(s, { records: { ...RECORDS(), [REACHED]: record(100, ["b"], "still-open", 0.35) }, sessions: [writes(roundJson(1, { stop: "reached" }))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "reached");
});

test("the final audit ending provisional gives a reason starting the final audit met the target at", async () => {
  const s = setup({ maxRounds: 1, target: 90 });
  const w = world(s, { records: provRecords(94, 0.35), sessions: [writes(roundJson(1)), writes(roundJson(2, { stop: "provisional", run: PROV }))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "provisional");
  assert.match(loop.reason, /^the final audit met the target at 94/);
});

// ---- evidence links: a round that used a deep report links its round to the report's evidence id (audit-observability spec §3.3 step 5) ----

const E_A = "0f8e2c1a-7b3d-4c5e-9a1b-2c3d4e5f6a7b";
const E_B = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
/** `rec` as a deep report with an evidence id (and the scope every run record carries). */
const evid = (rec, e, scope = ".") => ({ ...rec, evidenceId: e, scope });
const amOf = (s) => path.join(s.root, "am");
/** The round packages the driver staged under the test's own AM_HOME, by name, with their facts. */
const links = (s) =>
  Object.fromEntries(
    listPackages(amOf(s)).pending
      .filter((p) => p.kind === "round")
      .map((p) => [p.name.replace(`round-${LOOP_ID}-`, ""), JSON.parse(fs.readFileSync(path.join(amOf(s), "coverage", "pending", p.name, "facts.json"), "utf8"))]),
  );
const link = (n, e, over = {}) => ({ loop_id: LOOP_ID, n, e, reused: false, final: false, session_id: null, ...over });
/** A session handler that reports its id (as claude's init event does) before it runs `handler`. */
const as = (id, handler) => async (o, w) => {
  o.onSession(id);
  return handler(o, w);
};
const normal = (w, s) => w.calls.map((c) => c.replaceAll(s.root, "<root>"));

test("one deep report reused by a later round: two round links, one evidence id, the reuse keeps the producing audit's session; nothing else changes", async () => {
  const records = (evidence) => ({ ...RECORDS(), [RUN(1)]: evidence ? evid(record(80, ["a", "b"]), E_A) : record(80, ["a", "b"]) });
  const sessions = () => [as("S1", writes(roundJson(1))), as("S2", writes(roundJson(2, { stop: "reached", run: RUN(1), reused: true })))];
  const sBare = setup({ target: 80 });
  const wBare = world(sBare, { records: records(false), sessions: sessions() });
  const bare = await drive(sBare, wBare);
  assert.deepEqual(links(sBare), {}, "a record without an evidence id (a valid older report) links nothing");

  const s = setup({ target: 80 });
  const w = world(s, { records: records(true), sessions: sessions() });
  const warnings = [];
  const loop = await drive(s, w, { warn: (m) => warnings.push(m) });
  assert.equal(loop.outcome, "reached", loop.reason);
  assert.deepEqual(links(s), { 1: link(1, E_A, { session_id: "S1" }), 2: link(2, E_A, { reused: true, session_id: "S1" }) });
  assert.deepEqual(warnings, []);
  assert.deepEqual(loop.rounds.map((r) => [r.evidenceId, r.auditSession]), [[E_A, "S1"], [E_A, undefined]], "the reusing round's own session is not an audit session");
  const saved = [...w.contents].map((c) => JSON.parse(c)).filter((l) => l.step?.round === 2 && l.status === "measuring");
  assert.ok(saved.length && saved.every((l) => l.step.auditSession === undefined), "a reusing round's session is never kept as its audit session");
  // The link changes no merge, stop, cleanup or score decision: same outcome, reason, rounds and git/gh/session calls as without an evidence id.
  const plain = (rounds) => rounds.map(({ evidenceId, auditSession, ...rest }) => rest);
  assert.deepEqual([loop.outcome, loop.reason, plain(loop.rounds)], [bare.outcome, bare.reason, plain(bare.rounds)]);
  assert.deepEqual(normal(w, s), normal(wBare, sBare));
  assert.equal(fs.existsSync(path.join(s.dir, "wt-r1")), false, "a finished round's worktree is removed, the link names no path");
  assert.doesNotMatch(JSON.stringify(links(s)), new RegExp(s.root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("the final audit-only round is linked with final true and its own session", async () => {
  const s = setup({ maxRounds: 1 });
  const records = { ...RECORDS(), [RUN(1)]: evid(record(80, ["a", "b"]), E_A), [RUN(2)]: evid(record(95, ["b"], "still-open"), E_B) };
  const w = world(s, { records, sessions: [as("S1", writes(roundJson(1))), as("S2", finalSession(2))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "budget");
  assert.deepEqual(links(s), { 1: link(1, E_A, { session_id: "S1" }), 2: link(2, E_B, { final: true, session_id: "S2" }) });
});

test("the CI-fix and resolve sessions never become the round's audit session", async () => {
  const s = setup({ maxRounds: 1 });
  const records = { ...RECORDS(), [RUN(1)]: evid(record(80, ["a", "b"]), E_A), [RUN(2)]: evid(record(95, ["b"], "still-open"), E_B) };
  const w = world(s, {
    records,
    views: { fix: ["red", "behind", "green"] },
    conflicts: ["src/a.ts"],
    script: [CONFLICT, NO_MERGE_HEAD],
    sessions: [as("S-audit", writes(roundJson(1))), as("S-ci", ciFix(1)), as("S-resolve", resolveSession(1)), as("S-final", finalSession(2))],
  });
  const loop = await drive(s, w, { watch: true });
  assert.equal(loop.outcome, "budget", loop.reason);
  assert.equal(count(w, /^session .*ci-fix/), 1);
  assert.equal(count(w, /^session .*resolve/), 1);
  assert.deepEqual(links(s), { 1: link(1, E_A, { session_id: "S-audit" }), 2: link(2, E_B, { final: true, session_id: "S-final" }) });
  const saved = [...w.contents].map((c) => JSON.parse(c).step?.auditSession).filter(Boolean);
  assert.ok(saved.includes("S-audit") && !saved.includes("S-ci") && !saved.includes("S-resolve"), "auditSession in loop.json is the round's own session only");
});

test("a session that reports no id leaves session_id null", async () => {
  const s = setup();
  const w = world(s, { records: { ...RECORDS(), [REACHED]: evid(record(100, ["b"], "still-open"), E_A) }, sessions: [writes(roundJson(1, { stop: "reached" }))] });
  await drive(s, w);
  assert.deepEqual(links(s), { 1: link(1, E_A) });
});

test("a round resumed with resume-audit keeps the session that ran the audit, not the one that skipped it", async () => {
  const s = resumable("session", { round: null, extra: { auditSession: "S-audit" } });
  const w = world(s, {
    records: { ...RECORDS(), [REACHED]: evid(record(100, ["b"], "still-open"), E_A) },
    localBranches: [AUDIT(1)],
    auditFiles: [`audits/${REACHED}`],
    sessions: [as("S-resumed", writes(roundJson(1, { stop: "reached" })))],
  });
  const loop = await drive(s, w);
  assert.match(w.sessions[0].prompt, new RegExp(`resume-audit ${REACHED}$`));
  assert.deepEqual([loop.rounds[0].auditSession, loop.rounds[0].session], ["S-audit", "S-resumed"]);
  assert.deepEqual(links(s), { 1: link(1, E_A, { session_id: "S-audit" }) });
});

test("a killed driver resumed after the session keeps the audit session it saved; one resumed at the session takes the new session's id", async () => {
  const rec = { ...RECORDS(), [RUN(1)]: evid(record(80, ["a", "b"]), E_A), [RUN(2)]: evid(record(95, ["b"], "still-open"), E_B) };
  const a = resumable("pr-fix", { prs: RESUME_PRS(3, 7), extra: { auditSession: "S-saved" } });
  const wa = world(a, { records: rec, prs: { 7: { head: FIX(1), views: ["merged"] } }, sessions: [as("S-final", finalSession(2))] });
  await drive(a, wa);
  assert.equal(wa.sessions.length, 1, "no second round session for round 1");
  assert.deepEqual(links(a), { 1: link(1, E_A, { session_id: "S-saved" }), 2: link(2, E_B, { final: true, session_id: "S-final" }) });

  const b = resumable("session", { round: null, extra: { auditSession: "S-dead" } });
  const wb = world(b, { records: { ...RECORDS(), [REACHED]: evid(record(100, ["b"], "still-open"), E_A) }, sessions: [as("S-new", writes(roundJson(1, { stop: "reached" })))] });
  await drive(b, wb);
  assert.deepEqual(links(b), { 1: link(1, E_A, { session_id: "S-new" }) });

  const c = resumable("session", { round: null, extra: { auditSession: "S-dead" } });
  const wc = world(c, { records: { ...RECORDS(), [REACHED]: evid(record(100, ["b"], "still-open"), E_A) }, sessions: [writes(roundJson(1, { stop: "reached" }))] });
  await drive(c, wc);
  assert.deepEqual(links(c), { 1: link(1, E_A) }, "a dead session's id is not carried over to a new audit that reported none");
});

test("a resume after a reconcile renamed the record reads the renamed file: another run holding the old name cannot take the link", async () => {
  const s = resumable("pr-audit", { prs: RESUME_PRS(3, null), round: roundJson(1, { stop: "reached" }), extra: { run: MOVED_RUN, auditSession: "S1" } });
  const records = { ...RECORDS(), [REACHED]: evid(record(100, ["b"], "still-open"), E_B), [MOVED_RUN]: evid(record(100, ["b"], "still-open"), E_A) };
  const w = world(s, { records, prs: { 3: { head: AUDIT(1), views: ["merged"] } } });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "reached", loop.reason);
  assert.equal(loop.rounds[0].run, MOVED_RUN);
  assert.deepEqual(links(s), { 1: link(1, E_A, { session_id: "S1" }) });
});

test("a reused record that predates the loop (no earlier round audited it) links with no session; a round that audited a different record does not lend its session", async () => {
  const s = setup({ target: 80 });
  const records = { ...RECORDS(), [RUN(1)]: evid(record(80, ["a", "b"]), E_A), [REACHED]: evid(record(100, ["b"], "still-open"), E_B) };
  const w = world(s, { records, sessions: [as("S1", writes(roundJson(1))), as("S2", writes(roundJson(2, { stop: "reached", reused: true })))] });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "reached", loop.reason);
  assert.deepEqual(links(s), { 1: link(1, E_A, { session_id: "S1" }), 2: link(2, E_B, { reused: true, session_id: null }) });
});

test("an unwritable queue or a missing integration only warns: the round's result is untouched", async () => {
  const records = { ...RECORDS(), [REACHED]: evid(record(100, ["b"], "still-open"), E_A) };
  const run = async (over) => {
    const s = setup();
    const w = world(s, { records, sessions: [writes(roundJson(1, { stop: "reached" }))] });
    const warnings = [];
    const loop = await drive(s, w, { warn: (m) => warnings.push(m), ...over });
    return { loop, warnings, s };
  };
  const bare = setup();
  const wBare = world(bare, { sessions: [writes(roundJson(1, { stop: "reached" }))] });
  const base = await drive(bare, wBare);

  const missing = await run({ loadEvidence: () => Promise.reject(Object.assign(new Error("Cannot find module '/x/evidence.mjs'"), { code: "ERR_MODULE_NOT_FOUND" })) });
  const plain = (rounds) => rounds.map(({ evidenceId, auditSession, ...rest }) => rest);
  assert.deepEqual([missing.loop.outcome, missing.loop.reason, plain(missing.loop.rounds)], [base.outcome, base.reason, plain(base.rounds)]);
  assert.equal(missing.loop.rounds[0].evidenceId, E_A);
  assert.deepEqual(missing.warnings, ["round 1's evidence link was not staged: the evidence integration is not installed"]);

  const throwing = await run({ loadEvidence: async () => ({ linkRound: () => { throw new Error("evidence package: boom\nsecond line"); } }) });
  assert.equal(throwing.loop.outcome, "reached");
  assert.deepEqual(throwing.warnings, ["round 1's evidence link was not staged: evidence package: boom"]);

  const noExport = await run({ loadEvidence: async () => ({}) });
  assert.equal(noExport.loop.outcome, "reached");
  assert.equal(noExport.warnings.length, 1);
});

test("a record without an evidence id never loads the integration and warns nothing", async () => {
  const s = setup();
  const w = world(s, { sessions: [writes(roundJson(1, { stop: "reached" }))] });
  const warnings = [];
  const loop = await drive(s, w, { warn: (m) => warnings.push(m), loadEvidence: () => assert.fail("loaded without an evidence id") });
  assert.equal(loop.outcome, "reached");
  assert.deepEqual(warnings, []);
});

test("a record whose evidence id is not a UUID links nothing and warns nothing", async () => {
  const s = setup();
  const w = world(s, { records: { ...RECORDS(), [REACHED]: evid(record(100, ["b"], "still-open"), "not-a-uuid") }, sessions: [writes(roundJson(1, { stop: "reached" }))] });
  const loop = await drive(s, w, { loadEvidence: () => assert.fail("loaded without a valid evidence id") });
  assert.equal(loop.outcome, "reached");
  assert.deepEqual(links(s), {});
});

// ---- whose PR the driver lands ----

const listed = (...prs) => ({ match: /^gh pr list /, result: { stdout: JSON.stringify(prs) } });
const prUrl = (n) => `https://github.com/acme/widgets/pull/${n}`;
const fixCreates = (w) => count(w, new RegExp(`gh pr create .*--head ${FIX(1)} `));
const killedBeforePrSaved = () => resumable("pr-fix", { round: roundJson(1, { reused: true }) });

test("resume before the PR was saved: this repo's own open PR for the branch is picked up, none is created", async () => {
  const s = killedBeforePrSaved();
  const own = { number: 7, url: prUrl(7), isCrossRepository: false, baseRefName: "main" };
  const w = world(s, { script: [listed(own)], prs: { 7: { head: FIX(1), views: ["green"] } }, sessions: [finalSession(2)] });
  const loop = await drive(s, w);
  assert.equal(fixCreates(w), 0);
  assert.equal(loop.rounds[0].prs.fix.number, 7);
  assert.equal(count(w, /gh pr merge 7 --squash/), 1);
});

for (const [name, other] of [
  ["a fork's PR with the same branch name", { isCrossRepository: true, baseRefName: "main" }],
  ["a PR of the branch into another base", { isCrossRepository: false, baseRefName: "release" }],
]) {
  test(`resume before the PR was saved: ${name} is never picked up, the driver opens its own`, async () => {
    const s = killedBeforePrSaved();
    const script = [listed({ number: 7, url: prUrl(7), ...other })];
    const w = world(s, { script, prs: { 7: { head: FIX(1), views: ["green"] } }, sessions: [finalSession(2)] });
    const loop = await drive(s, w);
    assert.equal(count(w, /gh pr (view|merge) 7/), 0);
    assert.equal(fixCreates(w), 1);
    assert.equal(loop.rounds[0].prs.fix.number, 10);
  });
}

test("a recorded PR that comes from a fork is never merged: failed", async () => {
  const s = resumable("pr-fix", { prs: RESUME_PRS(null, 7), round: roundJson(1, { reused: true }) });
  const w = world(s, { prs: { 7: { head: FIX(1), views: [{ ...VIEW.green, isCrossRepository: true }] } } });
  const loop = await drive(s, w);
  assert.equal(loop.outcome, "failed");
  assert.match(loop.reason, /PR #7\): the PR comes from another repository; not merged/);
  assert.equal(count(w, /gh pr merge/), 0);
});

test("the merge names the commit whose checks were seen green", async () => {
  const s = resumable("pr-fix", { prs: RESUME_PRS(null, 7), round: roundJson(1, { reused: true }) });
  const w = world(s, { prs: { 7: { head: FIX(1), views: [{ ...VIEW.green, headRefOid: "seen-green" }] } }, sessions: [finalSession(2)] });
  await drive(s, w);
  assert.equal(count(w, /^gh pr merge 7 --squash --match-head-commit seen-green$/), 1);
});
