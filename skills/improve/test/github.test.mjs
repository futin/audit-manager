import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyPr, failingChecks, repoSlug } from "../github.mjs";

const run = (name, status, conclusion) => ({ __typename: "CheckRun", name, status, conclusion, detailsUrl: `https://ci/${name}` });
const ctx = (context, state) => ({ __typename: "StatusContext", context, state, targetUrl: `https://ctx/${context}` });
const view = (o = {}) => ({ state: "OPEN", mergeStateStatus: "CLEAN", statusCheckRollup: [run("ci / a", "COMPLETED", "SUCCESS")], ...o });

test("merged and closed beat everything", () => {
  assert.equal(classifyPr(view({ state: "MERGED", mergeStateStatus: "DIRTY" })), "merged");
  assert.equal(classifyPr(view({ state: "CLOSED", mergeStateStatus: "DIRTY" })), "closed");
});

test("DIRTY is conflicted, BEHIND is behind, UNKNOWN is pending", () => {
  assert.equal(classifyPr(view({ mergeStateStatus: "DIRTY" })), "conflicted");
  assert.equal(classifyPr(view({ mergeStateStatus: "BEHIND" })), "behind");
  assert.equal(classifyPr(view({ mergeStateStatus: "UNKNOWN" })), "pending");
});

test("precedence: conflicted > behind > red > pending > green", () => {
  const red = [run("x", "COMPLETED", "FAILURE")];
  assert.equal(classifyPr(view({ mergeStateStatus: "DIRTY", statusCheckRollup: red })), "conflicted");
  assert.equal(classifyPr(view({ mergeStateStatus: "BEHIND", statusCheckRollup: red })), "behind");
  assert.equal(classifyPr(view({ statusCheckRollup: [...red, run("y", "IN_PROGRESS", "")] })), "red");
});

test("checks: in-progress is pending, all green is green, tests-sync red is red", () => {
  const g = (n) => run(`ci / ${n}`, "COMPLETED", "SUCCESS");
  assert.equal(classifyPr(view({ statusCheckRollup: [g("a"), g("b"), g("c"), run("tests-sync / check", "IN_PROGRESS", "")] })), "pending");
  assert.equal(classifyPr(view({ statusCheckRollup: [g("a"), g("b"), g("c"), run("tests-sync / check", "COMPLETED", "SUCCESS")] })), "green");
  assert.equal(classifyPr(view({ statusCheckRollup: [g("a"), g("b"), g("c"), run("tests-sync / check", "COMPLETED", "FAILURE")] })), "red");
});

test("skipped and neutral are green; other conclusions are red", () => {
  assert.equal(classifyPr(view({ statusCheckRollup: [run("a", "COMPLETED", "SKIPPED"), run("b", "COMPLETED", "NEUTRAL")] })), "green");
  for (const c of ["CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE"]) {
    assert.equal(classifyPr(view({ statusCheckRollup: [run("a", "COMPLETED", c)] })), "red", c);
  }
});

test("status contexts: pending states, success, failure and error", () => {
  for (const s of ["PENDING", "EXPECTED", "WAITING", "REQUESTED"]) assert.equal(classifyPr(view({ statusCheckRollup: [ctx("c", s)] })), "pending", s);
  assert.equal(classifyPr(view({ statusCheckRollup: [ctx("c", "SUCCESS")] })), "green");
  assert.equal(classifyPr(view({ statusCheckRollup: [ctx("c", "FAILURE")] })), "red");
  assert.equal(classifyPr(view({ statusCheckRollup: [ctx("c", "ERROR")] })), "red");
});

test("an empty or missing rollup is pending, never green", () => {
  assert.equal(classifyPr(view({ statusCheckRollup: [] })), "pending");
  assert.equal(classifyPr({ state: "OPEN", mergeStateStatus: "CLEAN" }), "pending");
});

test("BLOCKED, CLEAN, UNSTABLE and HAS_HOOKS classify by the checks alone", () => {
  for (const m of ["BLOCKED", "CLEAN", "UNSTABLE", "HAS_HOOKS"]) assert.equal(classifyPr(view({ mergeStateStatus: m })), "green", m);
  assert.equal(classifyPr(view({ mergeStateStatus: "BLOCKED", statusCheckRollup: [run("a", "COMPLETED", "FAILURE")] })), "red");
});

test("failingChecks lists red checks with name and link", () => {
  const v = view({ statusCheckRollup: [run("ok", "COMPLETED", "SUCCESS"), run("bad", "COMPLETED", "FAILURE"), run("wait", "IN_PROGRESS", ""), ctx("s", "ERROR")] });
  assert.deepEqual(failingChecks(v), [
    { name: "bad", link: "https://ci/bad" },
    { name: "s", link: "https://ctx/s" },
  ]);
  assert.deepEqual(failingChecks({}), []);
});

test("repoSlug parses a github.com origin URL (https and ssh) or gives null", () => {
  const r = (url, status = 0) => () => ({ status, stdout: url + "\n", stderr: "" });
  assert.equal(repoSlug(r("https://github.com/acme/widgets.git"), "/d"), "acme/widgets");
  assert.equal(repoSlug(r("git@github.com:acme/widgets.git"), "/d"), "acme/widgets");
  assert.equal(repoSlug(r("https://gitlab.com/acme/widgets.git"), "/d"), null);
  assert.equal(repoSlug(r("", 128), "/d"), null);
});
