import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyPr, failingChecks, repoHasChecks, repoSlug } from "../github.mjs";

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

test("a check with no __typename: context and no status is a status context (state decides), anything else is a check run", () => {
  const bare = (context, state) => ({ context, state, targetUrl: `https://ctx/${context}` });
  assert.equal(classifyPr(view({ statusCheckRollup: [bare("c", "PENDING")] })), "pending");
  assert.equal(classifyPr(view({ statusCheckRollup: [bare("c", "SUCCESS")] })), "green");
  assert.equal(classifyPr(view({ statusCheckRollup: [bare("c", "FAILURE")] })), "red");
  assert.deepEqual(failingChecks(view({ statusCheckRollup: [bare("c", "ERROR")] })), [{ name: "c", link: "https://ctx/c" }]);
  // a context key alongside a status is a check run: its conclusion decides, not `state`
  assert.equal(classifyPr(view({ statusCheckRollup: [{ context: "x", state: "FAILURE", status: "COMPLETED", conclusion: "SUCCESS" }] })), "green");
});

test("an empty or missing rollup is none, never green", () => {
  assert.equal(classifyPr(view({ statusCheckRollup: [] })), "none");
  assert.equal(classifyPr({ state: "OPEN", mergeStateStatus: "CLEAN" }), "none");
});

test("an empty rollup keeps the merge-state precedence: merged, conflicted, behind and UNKNOWN win over none", () => {
  assert.equal(classifyPr(view({ mergeStateStatus: "UNKNOWN", statusCheckRollup: [] })), "pending");
  assert.equal(classifyPr(view({ state: "MERGED", statusCheckRollup: [] })), "merged");
  assert.equal(classifyPr(view({ mergeStateStatus: "DIRTY", statusCheckRollup: [] })), "conflicted");
  assert.equal(classifyPr(view({ mergeStateStatus: "BEHIND", statusCheckRollup: [] })), "behind");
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

test("repoSlug accepts an origin URL without .git, with a trailing slash, or both, and keeps dots inside the repo name", () => {
  const r = (url) => () => ({ status: 0, stdout: url + "\n", stderr: "" });
  assert.equal(repoSlug(r("https://github.com/acme/widgets"), "/d"), "acme/widgets");
  assert.equal(repoSlug(r("https://github.com/acme/widgets/"), "/d"), "acme/widgets");
  assert.equal(repoSlug(r("https://github.com/acme/widgets.git/"), "/d"), "acme/widgets");
  assert.equal(repoSlug(r("git@github.com:acme/widgets"), "/d"), "acme/widgets");
  assert.equal(repoSlug(r("ssh://git@github.com/acme/widgets.git"), "/d"), "acme/widgets");
  assert.equal(repoSlug(r("https://github.com/acme/my.app.git"), "/d"), "acme/my.app");
  assert.equal(repoSlug(r("https://github.com/acme"), "/d"), null);
});

/** A runner answering the three `gh api` reads of repoHasChecks from `answers` (path suffix → result), recording each call. */
function apiRunner(answers) {
  const calls = [];
  const runner = (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    const key = Object.keys(answers).find((k) => args[1]?.endsWith(k));
    const a = key === undefined ? { status: 1, stdout: "" } : answers[key];
    return { stderr: "", ...a, stdout: typeof a.stdout === "string" ? a.stdout : JSON.stringify(a.stdout) };
  };
  return { runner, calls };
}
const count = (n) => ({ status: 0, stdout: { total_count: n } });

test("repoHasChecks: a workflow is enough, and nothing more is read", () => {
  const r = apiRunner({ "/actions/workflows": count(2) });
  assert.equal(repoHasChecks(r.runner, "/d", "acme/widgets", "main"), true);
  assert.deepEqual(r.calls, ["gh api repos/acme/widgets/actions/workflows"]);
});

test("repoHasChecks: no workflow but a check run, or a commit status, on the default branch's head is true", () => {
  const runs = apiRunner({ "/actions/workflows": count(0), "/check-runs": count(1) });
  assert.equal(repoHasChecks(runs.runner, "/d", "acme/widgets", "main"), true);
  assert.deepEqual(runs.calls.at(-1), "gh api repos/acme/widgets/commits/main/check-runs");
  assert.equal(runs.calls.length, 2);
  const status = apiRunner({ "/actions/workflows": count(0), "/check-runs": count(0), "/status": count(1) });
  assert.equal(repoHasChecks(status.runner, "/d", "acme/widgets", "main"), true);
  assert.deepEqual(status.calls.at(-1), "gh api repos/acme/widgets/commits/main/status");
});

test("repoHasChecks: all three read and zero is false", () => {
  const r = apiRunner({ "/actions/workflows": count(0), "/check-runs": count(0), "/status": count(0) });
  assert.equal(repoHasChecks(r.runner, "/d", "acme/widgets", "main"), false);
  assert.equal(r.calls.length, 3);
});

test("repoHasChecks: a failed call or unparseable JSON is null (unknown)", () => {
  assert.equal(repoHasChecks(apiRunner({ "/actions/workflows": { status: 1, stdout: "" } }).runner, "/d", "acme/widgets", "main"), null);
  const garbled = apiRunner({ "/actions/workflows": count(0), "/check-runs": { status: 0, stdout: "<html>rate limited</html>" } });
  assert.equal(repoHasChecks(garbled.runner, "/d", "acme/widgets", "main"), null);
});

test("repoHasChecks: a parseable answer with no numeric total_count is null (unknown), not zero", () => {
  assert.equal(repoHasChecks(apiRunner({ "/actions/workflows": { status: 0, stdout: "{}" } }).runner, "/d", "acme/widgets", "main"), null);
  const later = apiRunner({ "/actions/workflows": count(0), "/check-runs": { status: 0, stdout: JSON.stringify({ total_count: "3" }) } });
  assert.equal(repoHasChecks(later.runner, "/d", "acme/widgets", "main"), null);
});
