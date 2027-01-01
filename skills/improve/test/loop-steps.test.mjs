// The driver's resumable steps called one at a time (loop-steps.mjs over a makeContext ctx), each from a `step` preset as a resumed loop.json holds it.
// A table-driven runner records every call and answers from a script; loop.test.mjs keeps covering the same steps end to end through runLoop.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import "../../audit/test/tmp-cleanup.mjs";
import { makeTmpRepo } from "../../audit/test/helpers.mjs";
import { identityOf } from "../../audit/identity.mjs";
import { makeContext } from "../loop-context.mjs";
import { Halt, Limited } from "../loop-errors.mjs";
import { SCHEMA, loopDir, readLoop, writeLoop } from "../loop-state.mjs";
import { MAX_RECONCILES, MAX_UPDATES, RECONCILE, auditsOnly, dropBranch, land, openPr, reconcileAudits, runCiFix, runResolve, writeCiLog } from "../loop-steps.mjs";
import { TIMEOUTS, cliMain, makeRunner, spawnDetachedDriver } from "../loop.mjs";

const LOOP_MJS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "loop.mjs");
const LOOP_ID = "20261217T090000-docs-abc1234";
const START = Date.parse("2026-12-17T09:00:00Z");
const RECORD = "2026-12-17-audit.json";
const AUDIT_B = `improve/${LOOP_ID}/r1-audit`;
const FIX_B = `improve/${LOOP_ID}/r1-fix`;
const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });

/**
 * A loop dir whose loop.json holds `step`, and a ctx over it. `script` entries `{ match, result, times }` answer the first matching call (`result` may
 * be a function of the call line); anything unmatched exits 0 with no output. `sessions` are handlers run in order, each returning extra spawn fields.
 * `warnings` collects what the step warned of.
 */
function harness({ step = {}, script = [], sessions = [], sleep = async () => {}, now = () => START } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "loopsteps-"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const dir = loopDir(path.join(root, "am"), LOOP_ID);
  writeLoop(dir, {
    schema: SCHEMA,
    loopId: LOOP_ID,
    repo,
    dimension: "docs",
    target: { score: 100, grade: "A", source: "default" },
    maxRounds: 3,
    status: "merging",
    rounds: [],
    startedAt: "2026-12-17T09:00:00.000Z",
    step,
  });
  const loop = readLoop(dir).loop;
  const calls = [];
  const table = script.map((e) => ({ times: 1, ...e }));
  const runner = async (cmd, args) => {
    const line = [cmd, ...args].join(" ");
    calls.push(line);
    const hit = table.find((e) => e.times > 0 && e.match.test(line));
    if (!hit) return ok();
    hit.times -= 1;
    return { status: 0, stdout: "", stderr: "", ...(typeof hit.result === "function" ? hit.result(line) : hit.result) };
  };
  const spawned = [];
  const queue = [...sessions];
  const spawnSession = async (o) => {
    spawned.push(o);
    calls.push(`session ${o.prompt}`);
    const h = queue.shift();
    if (!h) throw new Error(`unexpected session: ${o.prompt}`);
    return { status: 0, ...((await h(o)) ?? {}) };
  };
  const warnings = [];
  const ctx = makeContext({ dir, loop, runner, spawnSession, install: async () => ok(), now, sleep, warn: (m) => warnings.push(m) });
  ctx.def = "main";
  const wt = ctx.wtOf(1);
  return { ctx, dir, loop, step: loop.step, calls, spawned, warnings, wt, onDisk: () => readLoop(dir).loop };
}

const at = (calls, re) => calls.findIndex((c) => re.test(c));
const thrown = async (p) => {
  try {
    await p;
  } catch (e) {
    return e;
  }
  assert.fail("expected the step to throw");
};
const report = (dir, file, n, result = "pass") =>
  fs.writeFileSync(path.join(dir, file), JSON.stringify({ schema: 1, round: n, checks: { command: "pnpm test", result, tail: "" }, note: "kept both sides" }));
/** The default branch is merged in: `rev-parse MERGE_HEAD` finds nothing and origin/main is an ancestor of the branch. */
const MERGED = [{ match: /rev-parse -q --verify MERGE_HEAD/, result: { status: 1 }, times: 9 }];

/** The audits branch's head as git answers it: `from` until the reconcile commit, `to` after it. */
const headMoves = (from, to) => {
  let head = from;
  return [
    { match: /commit -m chore\(audit\): reconcile with main$/, result: () => ((head = to), {}) },
    { match: new RegExp(`rev-parse ${AUDIT_B}$`), result: () => ok(`${head}\n`), times: 9 },
  ];
};

// ---- reconcileAudits ----

test("reconcileAudits: at MAX_RECONCILES passes it halts failed naming the step and runs no git; under it the count is saved before the fetch", async () => {
  assert.equal(MAX_RECONCILES, 5);
  const capped = harness({ step: { reconciles: MAX_RECONCILES } });
  capped.ctx.where = "round 1 pr-audit (PR #10)";
  const e = await thrown(reconcileAudits(capped.ctx, capped.wt, AUDIT_B, capped.step, RECORD));
  assert.ok(e instanceof Halt);
  assert.equal(e.outcome, "failed");
  assert.equal(e.message, "round 1 pr-audit (PR #10): the default branch keeps moving (5 reconcile passes); PR left open");
  assert.equal(capped.calls.filter((c) => c.startsWith("git")).length, 0);

  let seenAtFetch;
  const h = harness({
    step: {},
    script: [{ match: /fetch origin$/, result: () => ((seenAtFetch = readLoop(h.dir).loop.step.reconciles), {}) }],
  });
  await reconcileAudits(h.ctx, h.wt, AUDIT_B, h.step, RECORD);
  assert.equal(h.step.reconciles, 1);
  assert.equal(seenAtFetch, 1);
});

test("reconcileAudits: a clean merge is held open until reconcile-land ran; the reconcile commit and the push come after it (#162)", async () => {
  const h = harness({ script: headMoves("sha1", "sha2") });
  assert.equal(await reconcileAudits(h.ctx, h.wt, AUDIT_B, h.step, RECORD), "sha2", "land waits for the pushed head, not the one before the merge");
  const merge = at(h.calls, /merge --no-commit --no-ff origin\/main$/);
  const land = h.calls.indexOf(`node ${RECONCILE} --repo ${h.wt} --record audits/${RECORD} --default origin/main --landing sha1`);
  const commit = at(h.calls, /commit -m chore\(audit\): reconcile with main$/);
  const push = at(h.calls, new RegExp(`push origin ${AUDIT_B}$`));
  assert.ok(merge >= 0 && land > merge && commit > land && push > commit, h.calls.join("\n"));
  assert.equal(at(h.calls, / commit /), commit, "no commit precedes the reconcile-land call");
});

test("reconcileAudits: a record reconcile-land moved becomes step.run, on disk too; empty stdout leaves step.run alone", async () => {
  const moved = harness({ script: [{ match: /reconcile-land\.mjs/, result: ok("record audits/2026-12-17-audit.md\n") }] });
  await reconcileAudits(moved.ctx, moved.wt, AUDIT_B, moved.step, RECORD);
  assert.equal(moved.step.run, "2026-12-17-audit.md");
  assert.equal(moved.onDisk().step.run, "2026-12-17-audit.md");

  const same = harness();
  await reconcileAudits(same.ctx, same.wt, AUDIT_B, same.step, RECORD);
  assert.equal(same.step.run, undefined);
  assert.equal(same.onDisk().step.run, undefined);
});

test("reconcileAudits: reconcile-land exit 1 is a refusal, exit 2 a failure; both abort the merge and leave the PR open", async () => {
  for (const [status, stderr, want] of [
    [1, "stale ledger", "round 1 pr-audit (PR #10): reconcile refused: stale ledger; PR left open"],
    [2, "unknown ref origin/main", "round 1 pr-audit (PR #10): reconcile failed (exit 2): unknown ref origin/main; PR left open"],
  ]) {
    const h = harness({ script: [{ match: /reconcile-land\.mjs/, result: { status, stderr } }] });
    h.ctx.where = "round 1 pr-audit (PR #10)";
    const e = await thrown(reconcileAudits(h.ctx, h.wt, AUDIT_B, h.step, RECORD));
    assert.ok(e instanceof Halt);
    assert.equal(e.message, want);
    assert.ok(at(h.calls, /merge --abort$/) > at(h.calls, /reconcile-land\.mjs/), h.calls.join("\n"));
    assert.equal(at(h.calls, / commit /), -1);
  }
});

test("reconcileAudits: a conflict outside audits/ aborts the merge and names the outside file; extra.conflicts is every conflicted path", async () => {
  const h = harness({
    script: [
      { match: /merge --no-commit --no-ff origin\/main$/, result: { status: 1, stderr: "CONFLICT (content)" } },
      { match: /diff --name-only -z --diff-filter=U$/, result: ok("audits/x.json\0src/a.js\0") },
    ],
  });
  h.ctx.where = "round 1 pr-audit (PR #10)";
  const e = await thrown(reconcileAudits(h.ctx, h.wt, AUDIT_B, h.step, RECORD));
  assert.ok(e instanceof Halt);
  assert.equal(e.message, `round 1 pr-audit (PR #10): merging origin/main into ${AUDIT_B} conflicts outside audits/ (src/a.js); PR left open`);
  assert.deepEqual(e.extra.conflicts, ["audits/x.json", "src/a.js"]);
  assert.ok(at(h.calls, /merge --abort$/) >= 0);
  assert.equal(at(h.calls, /reconcile-land\.mjs/), -1);
});

// ---- the driver's path lists ----

test("auditsOnly takes a non-ASCII report as one under audits/, and names a file outside as it is on disk", async () => {
  const branchHas = (out) => harness({ script: [{ match: new RegExp(`diff --name-only -z origin/main\\.\\.\\.${AUDIT_B}$`), result: ok(out) }] });
  const inside = branchHas("audits/café.md\0");
  await auditsOnly(inside.ctx, inside.wt, AUDIT_B);
  const outside = branchHas("audits/café.md\0src/é.js\0");
  outside.ctx.where = "round 1 pr-audit (PR #10)";
  const e = await thrown(auditsOnly(outside.ctx, outside.wt, AUDIT_B));
  assert.ok(e instanceof Halt);
  assert.equal(e.message, "round 1 pr-audit (PR #10): the audits branch changes files outside audits/ (src/é.js); nothing pushed, PR left open");
});

test("unmerged gives every conflicted path, untrimmed", async () => {
  const h = harness({ script: [{ match: /diff --name-only -z --diff-filter=U$/, result: ok("audits/x.json\0src/a.js\0 padded.md\0") }] });
  assert.deepEqual(await h.ctx.unmerged(h.wt), ["audits/x.json", "src/a.js", " padded.md"]);
});

// ---- runResolve ----

test("runResolve on resume: the resolve session is spawned once, and a finished pass merge is pushed and moves the step to pr-fix (#162)", async () => {
  const pr = { number: 11, url: "https://github.com/acme/widgets/pull/11" };
  const h = harness({
    step: { at: "resolve", resolved: true, session: "S-old" },
    script: [...MERGED, { match: new RegExp(`rev-parse ${FIX_B}$`), result: ok("bbb\n"), times: 9 }],
    sessions: [() => report(h.dir, "resolve-r1.json", 1)],
  });
  assert.equal(await runResolve(h.ctx, 1, h.wt, h.step, FIX_B, pr, false), "bbb", "land waits for the pushed head it returns");
  assert.equal(h.spawned.length, 1);
  assert.equal(h.spawned[0].prompt, `/improve-round docs resolve round 1 loop ${h.dir}`);
  assert.ok(at(h.calls, new RegExp(`push origin ${FIX_B}$`)) > at(h.calls, /^session /));
  assert.equal(h.step.at, "pr-fix");
  assert.equal(h.ctx.where, "round 1 pr-fix (PR #11)");
  assert.equal(h.onDisk().step.at, "pr-fix");
});

test("runResolve: a pass report over a merge still in progress halts with nothing pushed", async () => {
  const pr = { number: 11, url: "u" };
  const h = harness({
    step: { at: "pr-fix" },
    script: [{ match: /rev-parse -q --verify MERGE_HEAD/, result: ok("abc\n") }],
    sessions: [() => report(h.dir, "resolve-r1.json", 1)],
  });
  const e = await thrown(runResolve(h.ctx, 1, h.wt, h.step, FIX_B, pr, false));
  assert.ok(e instanceof Halt);
  assert.equal(e.message, "round 1 resolve (PR #11): the resolve session left the merge unfinished; nothing pushed, PR left open");
  assert.equal(at(h.calls, / push /), -1);
});

test("runResolve on resume: a pass report the killed session left is not read as the respawned session's", async () => {
  const h = harness({ step: { at: "resolve", resolved: true }, script: MERGED, sessions: [() => {}] });
  report(h.dir, "resolve-r1.json", 1);
  const e = await thrown(runResolve(h.ctx, 1, h.wt, h.step, FIX_B, { number: 11, url: "u" }, false));
  assert.ok(e instanceof Halt);
  assert.match(e.message, /^round 1 resolve \(PR #11\): no valid resolve-r1\.json \(.+\); nothing pushed, PR left open$/);
  assert.equal(at(h.calls, / push /), -1);
});

// ---- runCiFix ----

const VIEW = { state: "OPEN", statusCheckRollup: [] };

test("runCiFix on resume measures from the recorded ciBase, pushes a clean fix, clears ciBase and moves the step to pr-fix", async () => {
  const pr = { number: 12, url: "u" };
  let baseAtSession;
  const h = harness({
    step: { at: "ci-fix", ciFix: true, ciBase: "aaa" },
    script: [{ match: new RegExp(`rev-parse ${FIX_B}$`), result: ok("bbb\n"), times: 9 }],
    sessions: [
      () => {
        baseAtSession = readLoop(h.dir).loop.step.ciBase;
        report(h.dir, "ci-fix-r1.json", 1);
      },
    ],
  });
  const head = await runCiFix(h.ctx, 1, h.wt, h.step, FIX_B, pr, VIEW);
  assert.equal(baseAtSession, "aaa");
  assert.equal(at(h.calls, new RegExp(`rev-parse ${FIX_B}$`)) > at(h.calls, /^session /), true, "the branch is read only after the session");
  assert.ok(h.calls.some((c) => c.endsWith("diff --name-only -z aaa..bbb -- audits/")), h.calls.join("\n"));
  assert.ok(at(h.calls, new RegExp(`push origin ${FIX_B}$`)) >= 0);
  assert.equal(head, "bbb");
  assert.equal(h.step.ciBase, undefined);
  assert.equal(h.step.at, "pr-fix");
  assert.equal(h.onDisk().step.ciBase, undefined);
});

test("runCiFix on resume: a pass report the killed session left is not read as the respawned session's", async () => {
  const h = harness({
    step: { at: "ci-fix", ciFix: true, ciBase: "aaa" },
    // The killed session committed too, so its report would be enough to push.
    script: [{ match: new RegExp(`rev-parse ${FIX_B}$`), result: ok("bbb\n"), times: 9 }],
    sessions: [() => {}],
  });
  report(h.dir, "ci-fix-r1.json", 1);
  const e = await thrown(runCiFix(h.ctx, 1, h.wt, h.step, FIX_B, { number: 12, url: "u" }, VIEW));
  assert.ok(e instanceof Halt);
  assert.match(e.message, /^round 1 ci-fix \(PR #12\): no valid ci-fix-r1\.json \(.+\); nothing pushed, PR left open$/);
  assert.equal(at(h.calls, / push /), -1);
});

test("runCiFix on resume: the worktree is reset and cleaned before the session, so a killed one's uncommitted edits are not committed", async () => {
  const h = harness({
    step: { at: "ci-fix", ciFix: true, ciBase: "aaa" },
    script: [{ match: new RegExp(`rev-parse ${FIX_B}$`), result: ok("bbb\n"), times: 9 }],
    sessions: [() => report(h.dir, "ci-fix-r1.json", 1)],
  });
  await runCiFix(h.ctx, 1, h.wt, h.step, FIX_B, { number: 12, url: "u" }, VIEW);
  const session = at(h.calls, /^session /);
  for (const args of ["reset --hard", "clean -fd"]) {
    const call = h.calls.indexOf(`git -C ${h.wt} ${args}`);
    assert.ok(call >= 0 && call < session, `${args} before the session:\n${h.calls.join("\n")}`);
  }
});

test("runCiFix: a CI-fix commit that changes audits/ halts with nothing pushed", async () => {
  const pr = { number: 12, url: "u" };
  const h = harness({
    step: { at: "ci-fix", ciFix: true, ciBase: "aaa" },
    script: [
      { match: new RegExp(`rev-parse ${FIX_B}$`), result: ok("bbb\n"), times: 9 },
      { match: /diff --name-only -z aaa\.\.bbb -- audits\/$/, result: ok("audits/coverage.json\0") },
    ],
    sessions: [() => report(h.dir, "ci-fix-r1.json", 1)],
  });
  const e = await thrown(runCiFix(h.ctx, 1, h.wt, h.step, FIX_B, pr, VIEW));
  assert.ok(e instanceof Halt);
  assert.equal(e.message, "round 1 ci-fix (PR #12): the CI-fix commit changes audits/coverage.json; nothing pushed, PR left open");
  assert.equal(at(h.calls, / push /), -1);
});

test("a session the usage limit stopped is Limited, not a failure: no outcome is written", async () => {
  const pr = { number: 12, url: "u" };
  const h = harness({
    step: { at: "ci-fix", ciFix: true, ciBase: "aaa" },
    sessions: [() => ({ ended: { isError: true, apiError: "usage_limit_reached" } })],
  });
  const e = await thrown(runCiFix(h.ctx, 1, h.wt, h.step, FIX_B, pr, VIEW));
  assert.ok(e instanceof Limited);
  assert.ok(!(e instanceof Halt));
  assert.equal(h.onDisk().outcome, undefined);
});

// ---- land: a behind fix PR ----

const view = (mergeStateStatus) => ok(JSON.stringify({ state: "OPEN", mergeStateStatus, statusCheckRollup: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }], headRefOid: "aaa", isCrossRepository: false }));
const landFix = (h) => land(h.ctx, { n: 1, wt: h.wt, step: h.step, kind: "fix", text: { title: "t", body: "b" } });

test("land: a fix PR that is behind on every look fails after MAX_UPDATES branch updates, each counted on disk before it runs", async () => {
  assert.equal(MAX_UPDATES, 5);
  const seen = [];
  const h = harness({
    step: { at: "pr-fix", prs: { audit: null, fix: { number: 12, url: "u" } } },
    script: [
      ...MERGED,
      { match: /^gh pr view 12 /, result: view("BEHIND"), times: 99 },
      { match: /merge --no-edit origin\/main$/, result: () => (seen.push(readLoop(h.dir).loop.step.updates), {}), times: 99 },
    ],
  });
  const e = await thrown(landFix(h));
  assert.ok(e instanceof Halt);
  assert.equal(e.outcome, "failed");
  assert.equal(e.message, "round 1 pr-fix (PR #12): the default branch keeps moving (5 branch updates); PR left open");
  assert.deepEqual(seen, [1, 2, 3, 4, 5]);
});

test("land: a merged PR takes its update count with it, so the round's next PR starts from none", async () => {
  const h = harness({
    step: { at: "pr-fix", updates: 4, prs: { audit: null, fix: { number: 12, url: "u" } } },
    script: [...MERGED, { match: /^gh pr view 12 /, result: view("BEHIND") }, { match: /^gh pr view 12 /, result: view("CLEAN") }],
  });
  assert.equal(await landFix(h), "merged");
  assert.ok(h.calls.some((c) => c.startsWith("gh pr merge 12 ")));
  assert.equal(h.onDisk().step.updates, undefined);
});

// GitHub's first look after a push may still show the old head: what it says of that head must not be acted on again.
test("land: after a resolve push, a look that still shows the old head as conflicted is waited out, not read as a second conflict", async () => {
  const h = harness({
    step: { at: "pr-fix", prs: { audit: null, fix: { number: 12, url: "u" } } },
    script: [
      ...MERGED,
      { match: /^gh pr view 12 /, result: view("DIRTY"), times: 2 },
      { match: /^gh pr view 12 /, result: ok(view("CLEAN").stdout.replace("aaa", "bbb")), times: 9 },
      { match: new RegExp(`rev-parse ${FIX_B}$`), result: ok("bbb\n"), times: 9 },
    ],
    sessions: [() => report(h.dir, "resolve-r1.json", 1)],
  });
  assert.equal(await landFix(h), "merged");
  assert.equal(h.spawned.length, 1);
  assert.ok(h.calls.includes("gh pr merge 12 --squash --match-head-commit bbb"), h.calls.join("\n"));
});

test("land: after a reconcile push, a look that still shows the old head as green is waited out, not merged", async () => {
  const h = harness({
    step: { at: "pr-audit", prs: { audit: { number: 10, url: "u" }, fix: null } },
    script: [
      ...MERGED,
      { match: /^gh pr view 10 /, result: view("CLEAN"), times: 2 },
      { match: /^gh pr view 10 /, result: ok(view("CLEAN").stdout.replace("aaa", "bbb")), times: 9 },
      { match: /merge-base --is-ancestor origin\/main/, result: { status: 1 } },
      ...headMoves("aaa", "bbb"),
    ],
  });
  const text = { title: "t", body: "b" };
  assert.equal(await land(h.ctx, { n: 1, wt: h.wt, step: h.step, kind: "audit", text, record: RECORD, checkWindow: false }), "merged");
  assert.deepEqual(h.calls.filter((c) => c.startsWith("gh pr merge ")), ["gh pr merge 10 --squash --match-head-commit bbb"]);
});

/** A fix PR whose check is red while its workflow run 777 reads `statuses` in turn; the log is refused, as gh does, until the run has completed. */
const redRun = (statuses) => {
  const link = "https://github.com/acme/widgets/actions/runs/777/job/9";
  const checks = [{ name: "ci", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: link }];
  const red = ok(JSON.stringify({ state: "OPEN", mergeStateStatus: "BLOCKED", statusCheckRollup: checks, headRefOid: "aaa", isCrossRepository: false }));
  const left = [...statuses];
  const refused = { status: 1, stderr: "run 777 is still in progress; logs will be available when it is complete" };
  return [
    { match: /^gh run view 777 --json status$/, result: () => ok(JSON.stringify({ status: left.length > 1 ? left.shift() : left[0] })), times: 99 },
    { match: /^gh run view 777 --log-failed$/, result: () => (left[0] === "completed" ? ok("TypeError in server/app.ts") : refused), times: 99 },
    { match: /^gh pr view 12 /, result: red, times: 2 },
  ];
};
const CI_FIX_STEP = () => ({ at: "ci-fix", ciFix: true, prs: { audit: null, fix: { number: 12, url: "u" } } });

test("land resumed at ci-fix: a run still going is waited for before the CI-fix session starts, with the step kept at ci-fix on disk", async () => {
  const slept = [];
  let head = "aaa";
  const h = harness({
    step: CI_FIX_STEP(),
    script: [
      ...MERGED,
      ...redRun(["in_progress", "in_progress", "completed"]),
      { match: /^gh pr view 12 /, result: () => ok(view("CLEAN").stdout.replace("aaa", head)), times: 9 },
      { match: new RegExp(`rev-parse ${FIX_B}$`), result: () => ok(`${head}\n`), times: 9 },
    ],
    sessions: [
      () => {
        head = "bbb";
        report(h.dir, "ci-fix-r1.json", 1);
      },
    ],
    sleep: async (ms) => void slept.push([ms, readLoop(h.dir).loop.step.at]),
  });
  assert.equal(await land(h.ctx, { n: 1, wt: h.wt, step: h.step, kind: "fix", text: { title: "t", body: "b" }, resumedAt: "ci-fix" }), "merged");
  assert.deepEqual(slept.slice(0, 2), [[h.ctx.t.pollMs, "ci-fix"], [h.ctx.t.pollMs, "ci-fix"]]);
  assert.equal(h.spawned.length, 1);
  assert.equal(h.calls.filter((c) => c.endsWith("run view 777 --log-failed")).length, 1);
  assert.ok(at(h.calls, /^session /) > at(h.calls, /--log-failed$/));
  assert.match(fs.readFileSync(path.join(h.dir, "logs", "r1-ci.log"), "utf8"), /TypeError in server\/app\.ts/);
});

test("abandon stops the wait for a run still going: no log is asked for and no session starts", async () => {
  const h = harness({ step: CI_FIX_STEP(), script: [...MERGED, ...redRun(["in_progress"])], sleep: async () => void (h.ctx.stopping = true) });
  const e = await thrown(land(h.ctx, { n: 1, wt: h.wt, step: h.step, kind: "fix", text: { title: "t", body: "b" }, resumedAt: "ci-fix" }));
  assert.ok(e instanceof Halt);
  assert.equal(e.outcome, "stopped");
  assert.equal(at(h.calls, /--log-failed$/), -1);
  assert.equal(h.spawned.length, 0);
});

// ---- a remote call through an outage ----

const OFFLINE = { status: 1, stderr: "error connecting to api.github.com" };
const RETRY_WAITS = [5_000, 15_000, 30_000, 60_000, 120_000, 240_000];
const FIX_STEP = () => ({ at: "pr-fix", prs: { audit: null, fix: { number: 12, url: "u" } } });
const prView = (over) => ok(JSON.stringify({ ...JSON.parse(view("CLEAN").stdout), ...over }));
const count = (calls, re) => calls.filter((c) => re.test(c)).length;

test("a gh call that fails three times and then works: the step goes on, after waits of 5, 15 and 30 s, each repeat warned of", async () => {
  const slept = [];
  const h = harness({
    step: FIX_STEP(),
    script: [...MERGED, { match: /^gh pr view 12 /, result: OFFLINE, times: 3 }, { match: /^gh pr view 12 /, result: view("CLEAN"), times: 9 }],
    sleep: async (ms) => void slept.push(ms),
  });
  assert.equal(await landFix(h), "merged");
  assert.deepEqual(slept, [5_000, 15_000, 30_000]);
  assert.equal(h.warnings.length, 3);
  assert.match(h.warnings[1], /gh pr view .*attempt 2 of 7.*error connecting to api\.github\.com/);
});

test("a gh call that never works ends the loop after 7 attempts, saying how often and for how long", async () => {
  const slept = [];
  const script = [...MERGED, { match: /^gh pr view 12 /, result: OFFLINE, times: 99 }];
  const h = harness({ step: FIX_STEP(), script, sleep: async (ms) => void slept.push(ms) });
  const e = await thrown(landFix(h));
  assert.ok(e instanceof Halt);
  assert.equal(e.outcome, "failed");
  assert.equal(e.message, "round 1 pr-fix (PR #12): gh pr view failed 7 times in 8 min: error connecting to api.github.com");
  assert.equal(count(h.calls, /^gh pr view /), 7);
  assert.deepEqual(slept, RETRY_WAITS);
  assert.deepEqual([...TIMEOUTS.retryMs], RETRY_WAITS);
  assert.ok(Object.isFrozen(TIMEOUTS.retryMs));
});

test("git fetch, push and ls-remote wait out an outage; whether a call is remote is read from the command, not from the error", async () => {
  for (const args of [["fetch", "origin"], ["push", "origin", "b"], ["ls-remote", "--heads", "origin", "b"]]) {
    const h = harness({ script: [{ match: new RegExp(` ${args[0]} `), result: { status: 128, stderr: "fatal: x" }, times: 1 }] });
    await h.ctx.git(h.wt, ...args);
    assert.equal(h.calls.length, 2);
    assert.equal(h.ctx.awake(), 5_000, args[0]);
  }
  const local = harness({ script: [{ match: / show /, result: { status: 128, stderr: "Could not resolve host: github.com" }, times: 99 }] });
  const e = await thrown(local.ctx.git(local.wt, "show", "fetch"));
  assert.match(e.message, /git show fetch failed twice: Could not resolve host/);
  assert.equal(local.calls.length, 2);
  assert.equal(local.ctx.awake(), 0);
});

test("abandon during the wait before a repeat ends the loop stopped and starts no further call", async () => {
  const h = harness({
    step: FIX_STEP(),
    script: [...MERGED, { match: /^gh pr view 12 /, result: OFFLINE, times: 99 }],
    sleep: async () => void (h.ctx.stopping = true),
  });
  const e = await thrown(landFix(h));
  assert.ok(e instanceof Halt);
  assert.equal(e.outcome, "stopped");
  assert.equal(count(h.calls, /^gh /), 1);
});

test("openPr: a create whose answer was lost picks up the PR it opened, not a fork's of the same branch name, and creates no second one", async () => {
  const listed = [
    { number: 40, url: "https://github.com/evil/widgets/pull/40", isCrossRepository: true, baseRefName: "main" },
    { number: 41, url: "https://github.com/acme/widgets/pull/41", isCrossRepository: false, baseRefName: "main" },
  ];
  const h = harness({ script: [{ match: /^gh pr create /, result: OFFLINE }, { match: /^gh pr list /, result: ok(JSON.stringify(listed)), times: 9 }] });
  const pr = await openPr(h.ctx, h.wt, 1, FIX_B, { title: "t", body: "b" }, false);
  assert.deepEqual(pr, { number: 41, url: "https://github.com/acme/widgets/pull/41" });
  assert.equal(count(h.calls, /^gh pr create /), 1);
});

test("land: a merge that failed although GitHub merged ends merged with one merge call", async () => {
  const h = harness({
    step: FIX_STEP(),
    script: [
      ...MERGED,
      { match: /^gh pr view 12 /, result: view("CLEAN") },
      { match: /^gh pr view 12 /, result: prView({ state: "MERGED", mergeStateStatus: "UNKNOWN" }), times: 9 },
      { match: /^gh pr merge 12 /, result: OFFLINE, times: 9 },
    ],
  });
  const heads = [];
  const text = { title: "t", body: "b" };
  assert.equal(await land(h.ctx, { n: 1, wt: h.wt, step: h.step, kind: "fix", text, onMerged: (head) => heads.push(head) }), "merged");
  assert.equal(count(h.calls, /^gh pr merge /), 1);
  assert.deepEqual(heads, ["aaa"]);
});

test("land: a merge refused every time is tried 7 times, the PR read again before each, and ends the loop with the same reason text", async () => {
  const slept = [];
  const h = harness({
    step: FIX_STEP(),
    script: [
      ...MERGED,
      { match: /^gh pr view 12 /, result: view("CLEAN"), times: 99 },
      { match: /^gh pr merge 12 /, result: { status: 1, stderr: "base branch policy prohibits the merge" }, times: 99 },
    ],
    sleep: async (ms) => void slept.push(ms),
  });
  const e = await thrown(landFix(h));
  assert.equal(e.message, "round 1 pr-fix (PR #12): gh pr merge failed 7 times in 8 min: base branch policy prohibits the merge");
  assert.equal(count(h.calls, /^gh pr merge /), 7);
  assert.equal(count(h.calls, /^gh pr view /), 7);
  assert.deepEqual(slept, RETRY_WAITS);
});

test("land: a merge that fails while the default branch moves: the audits PR is reconciled before the merge is tried again", async () => {
  const h = harness({
    step: { at: "pr-audit", prs: { audit: { number: 10, url: "u" }, fix: null } },
    script: [
      ...MERGED,
      { match: /^gh pr view 10 /, result: view("CLEAN"), times: 99 },
      { match: /^gh pr merge 10 /, result: { status: 1, stderr: "Base branch was modified" } },
      { match: /merge-base --is-ancestor origin\/main/, result: ok() },
      { match: /merge-base --is-ancestor origin\/main/, result: { status: 1 } },
    ],
  });
  const text = { title: "t", body: "b" };
  assert.equal(await land(h.ctx, { n: 1, wt: h.wt, step: h.step, kind: "audit", text, record: RECORD, checkWindow: false }), "merged");
  const steps = h.calls.map((c) => (/^gh pr merge/.test(c) ? "merge" : /reconcile-land\.mjs/.test(c) ? "reconcile" : null)).filter(Boolean);
  assert.deepEqual(steps, ["merge", "reconcile", "merge"]);
});

test("deleteRemote: a delete that worked although its answer was lost is not repeated", async () => {
  const there = { match: / ls-remote --heads origin b$/, result: ok("aaa\trefs/heads/b\n") };
  const h = harness({ script: [{ ...there, times: 2 }, { match: / push origin --delete b$/, result: OFFLINE, times: 99 }] });
  await h.ctx.deleteRemote(h.wt, "b");
  assert.equal(count(h.calls, / push origin --delete b$/), 2);
  assert.equal(h.ctx.awake(), 5_000);
});

// ---- a machine suspended during a wait: the limits count the time the driver was awake ----

/** A clock that `sleep` moves on, and that jumps 60 min during the first sleep: the machine was suspended. `slept` holds what was asked for. */
function suspended(jumpMs = 60 * 60_000) {
  let now = START;
  const slept = [];
  const sleep = async (ms) => {
    slept.push(ms);
    now += ms + (slept.length === 1 ? jumpMs : 0);
  };
  return { slept, sleep, now: () => now };
}
const pollsOf = (n) => Array(n).fill(TIMEOUTS.pollMs);

test("land: 60 min asleep during the wait for checks costs one poll; without a sleep the wait still ends after 90", async () => {
  const c = suspended();
  const woke = harness({
    ...c, step: FIX_STEP(),
    script: [...MERGED, { match: /^gh pr view 12 /, result: view("UNKNOWN"), times: 2 }, { match: /^gh pr view 12 /, result: view("CLEAN"), times: 9 }],
  });
  assert.equal(await landFix(woke), "merged");
  assert.deepEqual(c.slept, pollsOf(2));

  const awake = suspended(0);
  const h = harness({ ...awake, step: FIX_STEP(), script: [...MERGED, { match: /^gh pr view 12 /, result: view("UNKNOWN"), times: 999 }] });
  assert.equal((await thrown(landFix(h))).message, "round 1 pr-fix (PR #12): checks timed out after 45 min; PR left open");
  assert.deepEqual(awake.slept, pollsOf(90));
});

test("land: 60 min asleep while a PR reports no checks costs one poll; without a sleep the wait still ends after 20", async () => {
  const none = prView({ statusCheckRollup: [] });
  const c = suspended();
  const woke = harness({
    ...c, step: FIX_STEP(),
    script: [...MERGED, { match: /^gh pr view 12 /, result: none, times: 2 }, { match: /^gh pr view 12 /, result: view("CLEAN"), times: 9 }],
  });
  assert.equal(await landFix(woke), "merged");
  assert.deepEqual(c.slept, pollsOf(2));

  const awake = suspended(0);
  const h = harness({ ...awake, step: FIX_STEP(), script: [...MERGED, { match: /^gh pr view 12 /, result: none, times: 999 }] });
  assert.match((await thrown(landFix(h))).message, /: no checks reported after 10 min; /);
  assert.deepEqual(awake.slept, pollsOf(20));
});

test("writeCiLog: 60 min asleep while a red run is still going costs one poll; without a sleep the wait still ends after 90", async () => {
  const detailsUrl = "https://github.com/acme/widgets/actions/runs/777/job/9";
  const red = { headRefOid: "aaa", statusCheckRollup: [{ name: "ci", status: "COMPLETED", conclusion: "FAILURE", detailsUrl }] };
  const c = suspended();
  const woke = harness({ ...c, script: redRun(["in_progress", "in_progress", "completed"]) });
  const file = path.join(woke.dir, "ci.log");
  await writeCiLog(woke.ctx, woke.wt, { number: 12 }, red, file);
  assert.match(fs.readFileSync(file, "utf8"), /TypeError in server\/app\.ts/);
  assert.deepEqual(c.slept, pollsOf(2));

  const awake = suspended(0);
  const h = harness({ ...awake, script: [{ match: /^gh run view 777 --json status$/, result: ok('{"status":"in_progress"}'), times: 999 }] });
  h.ctx.where = "round 1 ci-fix (PR #12)";
  const e = await thrown(writeCiLog(h.ctx, h.wt, { number: 12 }, red, file));
  assert.equal(e.message, "round 1 ci-fix (PR #12): run 777 still going after 45 min; PR left open");
  assert.deepEqual(awake.slept, pollsOf(90));
});

// ---- dropBranch, against real git ----

test("dropBranch deletes a branch at the given commit only; a moved or checked-out one stays with a warning, a missing one is a success", async () => {
  const { dir: repo } = makeTmpRepo({ git: true });
  const run = makeRunner(60_000);
  const git = (...args) => {
    const r = run("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const h = harness();
  h.loop.repo = repo;
  h.ctx.probe = async (cwd, ...args) => run("git", ["-C", cwd, ...args]);
  const has = (b) => git("branch", "--list", b) !== "";
  const sha = git("rev-parse", "HEAD");
  for (const b of ["same", "moved", "held"]) git("branch", b);
  git("worktree", "add", path.join(h.dir, "held"), "held");
  git("update-ref", "refs/heads/moved", git("commit-tree", "-m", "more", "-p", sha, `${sha}^{tree}`));

  await dropBranch(h.ctx, "same", sha);
  assert.equal(has("same"), false);
  await dropBranch(h.ctx, "gone", sha);
  assert.deepEqual(h.warnings, []);
  await dropBranch(h.ctx, "moved", sha);
  assert.equal(has("moved"), true);
  assert.equal(h.warnings.length, 1);
  assert.match(h.warnings[0], /branch moved .*not merged/);
  await dropBranch(h.ctx, "held", sha);
  assert.equal(has("held"), true);
  assert.match(h.warnings[1], /branch held /);
});

// ---- the context ----

test("ctx.where at the moment of failure names the step in the reason; describe drops -C <dir>", async () => {
  const h = harness({ script: [{ match: /^git -C \S+ status$/, result: { status: 1, stderr: "fatal: not a git repository" }, times: 2 }] });
  h.ctx.where = "round 3 pr-fix (PR #9)";
  const e = await thrown(h.ctx.git(h.wt, "status"));
  assert.ok(e instanceof Halt);
  assert.ok(e.message.startsWith("round 3 pr-fix (PR #9): git status failed twice:"), e.message);
  assert.ok(!e.message.includes(h.wt));
  assert.equal(h.calls.length, 2);
});

// ---- entry points ----

test("entry points still name loop.mjs: start's stopCommand and the detached driver's argv", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "loopsteps-start-"));
  const repoDir = path.join(root, "repo");
  const home = path.join(root, "am");
  fs.mkdirSync(path.join(repoDir, "audits"), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(repoDir, "audits", "2026-12-17-audit.json"), JSON.stringify({ state: { dims: { docs: { status: "measured" } } } }));
  fs.writeFileSync(path.join(home, "registry.json"), JSON.stringify({ schema: 1, repos: [{ name: "repo", path: identityOf(repoDir) }] }));
  const runner = (cmd, args) => {
    const line = args.join(" ");
    if (/remote get-url/.test(line)) return ok("git@github.com:acme/widgets.git\n");
    if (args[0] === "api") return ok(JSON.stringify({ allow_auto_merge: true }));
    if (/repo view/.test(line)) return ok(JSON.stringify({ defaultBranchRef: { name: "main" } }));
    if (/rev-parse/.test(line)) return ok("abc1234deadbeef\n");
    return ok();
  };
  const out = [];
  const err = [];
  const dead = () => {
    throw Object.assign(new Error("no such process"), { code: "ESRCH" });
  };
  const code = await cliMain(["start", "--repo", repoDir, "docs"], {
    env: { AM_HOME: home },
    kill: dead,
    runner,
    spawnDriver: () => ({ pid: 5, logFile: "x" }),
    log: (l) => out.push(l),
    error: (l) => err.push(l),
  });
  assert.equal(code, 0, err.join("\n"));
  const dir = out[0].replace(/^loop /, "");
  assert.match(readLoop(dir).loop.stopCommand, /^node .*\/skills\/improve\/loop\.mjs abandon --loop /);

  const spawnedWith = [];
  const fake = (cmd, args, opts) => (spawnedWith.push([cmd, ...args]), { pid: 77, unref: () => {}, opts });
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "loopsteps-driver-"));
  const r = spawnDetachedDriver(d, { spawn: fake });
  assert.equal(r.pid, 77);
  assert.deepEqual(spawnedWith, [[process.execPath, LOOP_MJS, "run", "--loop", d]]);
});
