// The outcome reason sentences loop.json carries and the board shows (reasonOf), a round's evidence link and the usage-limit wait, all in loop-round.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "../../audit/test/tmp-cleanup.mjs";
import { makeContext } from "../loop-context.mjs";
import { linkEvidence, reasonOf, waitOutLimit } from "../loop-round.mjs";
import { TIMEOUTS } from "../process.mjs";

const ctx = (maxRounds = 3) => ({ loop: { dimension: "docs", maxRounds, target: { score: 90 } } });
const ended = (score, final) => ({ round: {}, fixCommits: 1, entry: { score, ...(final ? { final: true } : {}) }, share: 1 });

test("reached on round N names the round and ends with the score and the target", () => {
  assert.equal(reasonOf(ctx(), "reached", ended(92), 2), "round 2 reached the target: score 92, target 90");
});

test("reached on the final audit names the final audit, not a round", () => {
  assert.equal(reasonOf(ctx(), "reached", ended(95, true), 4), "the final audit reached the target: score 95, target 90");
});

test("needs-human says a finding needs a person, with the score and the target", () => {
  assert.equal(reasonOf(ctx(), "needs-human", ended(70), 1), "a finding needs a person (a Critical, or every finding disputed or skipped): score 70, target 90");
});

test("budget counts the fix rounds: singular for one, plural for two, with the score and the target", () => {
  assert.equal(reasonOf(ctx(1), "budget", ended(80), 1), "1 fix round done: score 80, target 90");
  assert.equal(reasonOf(ctx(2), "budget", ended(85), 2), "2 fix rounds done: score 85, target 90");
});

// ---- linkEvidence: the round's evidence link, staged through the optional audit/evidence.mjs ----

const E = "0f8e2c1a-7b3d-4c5e-9a1b-2c3d4e5f6a7b";
function linkCtx(over = {}) {
  const calls = [];
  const warnings = [];
  const ctx = {
    loop: { loopId: "20261204T090000-docs-abc1234", repo: "/repos/demo", rounds: [] },
    dir: "/am/improve/20261204T090000-docs-abc1234",
    loadEvidence: async () => ({ linkRound: (a) => calls.push(a) }),
    warn: (m) => warnings.push(m),
    ...over,
  };
  return { ctx, calls, warnings };
}

test("linkEvidence passes the record's evidence id and scope, the loop's id and repo and AM_HOME as the loop directory's grandparent", async () => {
  const { ctx, calls } = linkCtx();
  await linkEvidence(ctx, { n: 2, final: true, round: { reused: false }, run: { evidenceId: E, scope: "packages/a" }, step: { auditSession: "S1" } });
  assert.deepEqual(calls, [{ repo: "/repos/demo", scope: "packages/a", e: E, loopId: "20261204T090000-docs-abc1234", n: 2, reused: false, final: true, sessionId: "S1", home: "/am" }]);
});

test("linkEvidence: a reused record keeps the session of the earlier round that audited it (null when none did), a missing auditSession is null, reused follows the validated boolean", async () => {
  const { ctx, calls } = linkCtx();
  const run = { evidenceId: E, scope: "." };
  await linkEvidence(ctx, { n: 3, final: false, round: { reused: true }, run, step: { auditSession: "S-reuse" } });
  ctx.loop.rounds.push({ n: 1, evidenceId: "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d", auditSession: "S-other" }, { n: 2, evidenceId: E, auditSession: "S-audit" });
  await linkEvidence(ctx, { n: 5, final: false, round: { reused: true }, run, step: {} });
  await linkEvidence(ctx, { n: 4, final: false, round: { reused: false }, run, step: {} });
  assert.deepEqual(calls.map((c) => [c.n, c.reused, c.sessionId]), [[3, true, null], [5, true, "S-audit"], [4, false, null]]);
});

test("linkEvidence does nothing, and loads nothing, without a UUID evidence id; a record with an id but no scope warns", async () => {
  const { ctx, calls, warnings } = linkCtx({ loadEvidence: async () => assert.fail("must not load") });
  for (const run of [{}, { evidenceId: undefined }, { evidenceId: 5 }, { evidenceId: "abc" }, null]) {
    await linkEvidence(ctx, { n: 1, final: false, round: { reused: false }, run, step: {} });
  }
  assert.deepEqual([calls, warnings], [[], []]);
  const withLoad = linkCtx();
  await linkEvidence(withLoad.ctx, { n: 1, final: false, round: { reused: false }, run: { evidenceId: E }, step: {} });
  assert.deepEqual(withLoad.calls, []);
  assert.equal(withLoad.warnings.length, 1);
});

// ---- waitOutLimit: the clock runs on while the machine is suspended, the driver's timers do not ----

const START = Date.parse("2026-12-04T09:00:00Z");
const HOUR = 60 * 60_000;

/** Waits out a limit that resets in 5 h; `tick(ms, nth)` is how far the clock moves during the nth sleep of `ms`. Returns the sleeps and the end time. */
async function waitOut(tick) {
  let now = START;
  const slept = [];
  const sleep = async (ms) => {
    slept.push(ms);
    assert.ok(slept.length < 5000, "the wait does not end");
    now += tick(ms, slept.length);
  };
  const ctx = makeContext({ dir: fs.mkdtempSync(path.join(os.tmpdir(), "limit-")), loop: { step: {} }, now: () => now, sleep });
  let until;
  ctx.save = () => (until ??= Date.parse(ctx.loop.step.waitUntil));
  await waitOutLimit(ctx, { resetsAt: START + 5 * HOUR, limitType: "five_hour", text: "limit" }, 1);
  assert.equal(until, START + 5 * HOUR + TIMEOUTS.limitMarginMs);
  assert.equal(ctx.loop.step.waitUntil, undefined);
  return { slept, late: now - until, total: slept.reduce((a, b) => a + b, 0) };
}

test("waitOutLimit: 4 h of a 5 h wait suspended: it ends within one poll of step.waitUntil, not 4 h after it", async () => {
  const { slept, late } = await waitOut((ms, nth) => ms + (nth === 1 ? 4 * HOUR : 0));
  assert.ok(late >= 0 && late <= TIMEOUTS.pollMs, `ended ${late / 60_000} min after waitUntil`);
  assert.ok(Math.max(...slept) <= TIMEOUTS.pollMs);
});

test("waitOutLimit: a clock that stands still, or is set back, ends the wait after the time that was left when it began", async () => {
  const left = 5 * HOUR + TIMEOUTS.limitMarginMs;
  assert.equal((await waitOut(() => 0)).total, left);
  assert.equal((await waitOut((ms, nth) => ms - (nth === 1 ? 3 * HOUR : 0))).total, left);
});
