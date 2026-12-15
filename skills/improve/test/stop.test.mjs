import { test } from "node:test";
import assert from "node:assert/strict";
import { afterRound } from "../stop.mjs";

const round = (stop = null) => ({ schema: 1, round: 1, stop });
const call = (over = {}) => afterRound({ round: round(over.stop), n: 1, maxRounds: 3, fixCommits: 1, final: false, ...over, round: round(over.stop) });

test("stop reached is reached, no final audit", () => {
  assert.deepEqual(call({ stop: "reached" }), { outcome: "reached", needsFinalAudit: false });
});

test("needs-human with fix commits is pending a final audit; with none it is final", () => {
  assert.deepEqual(call({ stop: "needs-human", fixCommits: 2 }), { outcome: "needs-human", needsFinalAudit: true });
  assert.deepEqual(call({ stop: "needs-human", fixCommits: 0 }), { outcome: "needs-human", needsFinalAudit: false });
});

test("the last round with no stop and fix commits is budget pending; an earlier one continues", () => {
  assert.deepEqual(call({ n: 3 }), { outcome: "budget", needsFinalAudit: true });
  assert.deepEqual(call({ n: 2 }), { outcome: null, needsFinalAudit: false });
});

test("needs-human on the last round beats budget", () => {
  assert.deepEqual(call({ n: 3, stop: "needs-human" }), { outcome: "needs-human", needsFinalAudit: true });
});

test("the last round with no fix commits is stalled, not budget", () => {
  assert.deepEqual(call({ n: 3, fixCommits: 0 }), { outcome: "stalled", needsFinalAudit: false });
});

test("stop stalled, or no fix commits, is stalled", () => {
  assert.deepEqual(call({ stop: "stalled" }), { outcome: "stalled", needsFinalAudit: false });
  assert.deepEqual(call({ fixCommits: 0 }), { outcome: "stalled", needsFinalAudit: false });
});

test("otherwise the next round", () => {
  assert.deepEqual(call({ n: 1 }), { outcome: null, needsFinalAudit: false });
});

test("final session: only reached replaces the prior outcome", () => {
  for (const priorOutcome of ["budget", "needs-human"]) {
    const f = { n: 4, final: true, priorOutcome };
    assert.deepEqual(call({ ...f, stop: "reached" }), { outcome: "reached", needsFinalAudit: false });
    assert.deepEqual(call({ ...f, stop: "stalled" }), { outcome: priorOutcome, needsFinalAudit: false });
    assert.deepEqual(call({ ...f, stop: "needs-human" }), { outcome: priorOutcome, needsFinalAudit: false });
    assert.deepEqual(call({ ...f, stop: null, fixCommits: 0 }), { outcome: priorOutcome, needsFinalAudit: false });
  }
});

test("reached on the last round beats budget", () => {
  assert.deepEqual(call({ n: 3, stop: "reached" }), { outcome: "reached", needsFinalAudit: false });
});

test("stop provisional is provisional, not stalled, even with no fix commits", () => {
  assert.deepEqual(call({ stop: "provisional", fixCommits: 0 }), { outcome: "provisional", needsFinalAudit: false });
});

test("final session: provisional replaces the prior outcome, a null stop leaves it", () => {
  assert.deepEqual(call({ n: 4, final: true, priorOutcome: "budget", stop: "provisional" }), { outcome: "provisional", needsFinalAudit: false });
  assert.deepEqual(call({ n: 4, final: true, priorOutcome: "budget", stop: null }), { outcome: "budget", needsFinalAudit: false });
});
