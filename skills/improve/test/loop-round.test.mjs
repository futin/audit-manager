// The outcome reason sentences loop.json carries and the board shows: reasonOf in loop-round.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { reasonOf } from "../loop-round.mjs";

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
