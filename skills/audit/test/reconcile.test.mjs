import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import "./tmp-cleanup.mjs";
import { recheckStatus, routePriors } from "../reconcile.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "reconcile.mjs");

const dimOf = ({ changed = [], dependents = [], sample = [], skipped = [], reason, shards, mode = "delta" } = {}) => ({
  mode, ...(reason ? { reason } : {}), ledger: shards !== null, hits: [], changed, dependents, sample, skipped,
  shards: shards !== undefined ? shards : [[...changed, ...dependents, ...sample].sort()], sampleOldest: null,
});
/** Scope whose versions are "v:<rel>" for every rel listed in `files`. */
const scopeOf = (dims, files) => ({
  runId: "20261130T090503-abc1234", commit: "abc1234", date: "2026-11-30", dirty: false,
  versions: Object.fromEntries(files.map((f) => [f, `v:${f}`])), bytes: {}, lines: {}, tpl: {}, dims,
});
/** A prior finding citing `paths` at their current version ("v:<rel>") unless `v` overrides. */
const finding = (id, dimensions, paths, { severity = "Important", v } = {}) => ({
  id, dimensions, severity, file: paths[0], line: 3, cited: paths.map((p) => ({ path: p, v: v ?? `v:${p}` })),
});
const route = (findings, scope, full = false) => routePriors({ priorRun: { findings }, scope, full });

test("every cited file skipped → carried-unchanged", () => {
  const scope = scopeOf({ bugs: dimOf({ skipped: ["a.ts", "b.ts"], sample: ["c.ts"] }) }, ["a.ts", "b.ts", "c.ts"]);
  assert.deepEqual(route([finding("F1", ["bugs"], ["a.ts", "b.ts"])], scope), [{ id: "F1", route: "carried-unchanged", dim: "bugs" }]);
});

test("one cited evidence file in changed → auditor", () => {
  const scope = scopeOf({ bugs: dimOf({ skipped: ["a.ts"], changed: ["b.ts"] }) }, ["a.ts", "b.ts"]);
  assert.deepEqual(route([finding("F1", ["bugs"], ["a.ts", "b.ts"])], scope), [{ id: "F1", route: "auditor", dim: "bugs", shard: 1 }]);
});

test("cited file itself in sample → auditor, shard = the shard holding it", () => {
  const scope = scopeOf({ bugs: dimOf({ sample: ["a.ts", "z.ts"], shards: [["z.ts"], ["a.ts"]] }) }, ["a.ts", "z.ts"]);
  assert.deepEqual(route([finding("F1", ["bugs"], ["a.ts"])], scope), [{ id: "F1", route: "auditor", dim: "bugs", shard: 2 }]);
});

test("cited file in dependents (fix landed in a callee) → auditor", () => {
  const scope = scopeOf({ bugs: dimOf({ dependents: ["a.ts"], changed: ["callee.ts"] }) }, ["a.ts", "callee.ts"]);
  assert.deepEqual(route([finding("F1", ["bugs"], ["a.ts"])], scope), [{ id: "F1", route: "auditor", dim: "bugs", shard: 1 }]);
});

test("cited file deleted → recheck; outside the dimension's scope → recheck; a Minor follows the same routes", () => {
  const scope = scopeOf({ bugs: dimOf({ skipped: ["a.ts"] }) }, ["a.ts", "docs/x.md"]);
  assert.deepEqual(
    route([
      finding("F1", ["bugs"], ["a.ts", "gone.ts"]),
      finding("F2", ["bugs"], ["docs/x.md"]),
      finding("F3", ["bugs"], ["gone.ts"], { severity: "Minor" }),
      finding("F4", ["bugs"], ["a.ts"], { severity: "Minor" }),
    ], scope),
    [
      { id: "F1", route: "recheck", dim: "bugs" },
      { id: "F2", route: "recheck", dim: "bugs" },
      { id: "F3", route: "recheck", dim: "bugs" },
      { id: "F4", route: "carried-unchanged", dim: "bugs" },
    ],
  );
});

test("skipped file whose cited version differs from the current one → recheck, never carried", () => {
  const scope = scopeOf({ bugs: dimOf({ skipped: ["a.ts"] }) }, ["a.ts"]);
  assert.deepEqual(route([finding("F1", ["bugs"], ["a.ts"], { v: "older" })], scope), [{ id: "F1", route: "recheck", dim: "bugs" }]);
});

test("priorRun null → []; a version-less prior (markdown only) → every finding auditor, shard of its file else 1", () => {
  const scope = scopeOf({ bugs: dimOf({ skipped: ["a.ts"], sample: ["b.ts", "c.ts"], shards: [["c.ts"], ["b.ts"]] }) }, ["a.ts", "b.ts", "c.ts"]);
  assert.deepEqual(routePriors({ priorRun: null, scope, full: false }), []);
  const bare = (id, file) => ({ id, dimensions: ["bugs"], severity: "Important", file, line: 1, cited: [{ path: file }] });
  assert.deepEqual(route([bare("F1", "b.ts"), bare("F2", "a.ts")], scope), [
    { id: "F1", route: "auditor", dim: "bugs", shard: 2 },
    { id: "F2", route: "auditor", dim: "bugs", shard: 1 },
  ]);
});

test("a prior with no cited paths, empty or absent, is routed by its own file", () => {
  const scope = scopeOf({ bugs: dimOf({ changed: ["a.ts", "b.ts"], shards: [["b.ts"], ["a.ts"]] }) }, ["a.ts", "b.ts"]);
  const { cited, ...absent } = finding("F2", ["bugs"], ["a.ts"]);
  assert.deepEqual(route([{ ...absent, id: "F1", cited: [] }, absent], scope), [
    { id: "F1", route: "auditor", dim: "bugs", shard: 2 },
    { id: "F2", route: "auditor", dim: "bugs", shard: 2 },
  ]);
});

test("full: true → every finding auditor", () => {
  const scope = scopeOf({ bugs: dimOf({ skipped: ["a.ts"], changed: ["b.ts"] }) }, ["a.ts", "b.ts"]);
  assert.deepEqual(route([finding("F1", ["bugs"], ["a.ts"]), finding("F2", ["bugs"], ["gone.ts"])], scope, true), [
    { id: "F1", route: "auditor", dim: "bugs", shard: 1 },
    { id: "F2", route: "auditor", dim: "bugs", shard: 1 },
  ]);
});

test("recheckStatus maps UPHELD → still-open, REFUTED → resolved, anything else throws", () => {
  assert.equal(recheckStatus("UPHELD"), "still-open");
  assert.equal(recheckStatus("REFUTED"), "resolved");
  assert.throws(() => recheckStatus("MAYBE"), /verdict/);
});

test("two-dimension finding db+bugs: skipped in both → carried; skipped in db, sample in bugs → auditor bugs", () => {
  const both = scopeOf({ db: dimOf({ skipped: ["q.ts"] }), bugs: dimOf({ skipped: ["q.ts"] }) }, ["q.ts"]);
  assert.deepEqual(route([finding("F1", ["db", "bugs"], ["q.ts"])], both), [{ id: "F1", route: "carried-unchanged", dim: "db" }]);
  const split = scopeOf({ db: dimOf({ skipped: ["q.ts"] }), bugs: dimOf({ sample: ["q.ts"] }) }, ["q.ts"]);
  assert.deepEqual(route([finding("F1", ["db", "bugs"], ["q.ts"])], split), [{ id: "F1", route: "auditor", dim: "bugs", shard: 1 }]);
});

test("two-dimension finding db+bugs, both ran: skipped in db but out of bugs' scope → recheck, never carried", () => {
  // Carrying needs every dimension that ran to have skipped the file; one that no longer holds it in scope must re-check it.
  const left = scopeOf({ db: dimOf({ skipped: ["q.ts"] }), bugs: dimOf({}) }, ["q.ts"]);
  assert.deepEqual(route([finding("F1", ["db", "bugs"], ["q.ts"])], left), [{ id: "F1", route: "recheck", dim: "db" }]);
});

test("db+bugs where only db ran: routed by db alone; neither ran → carried-not-run", () => {
  const scope = scopeOf({ db: dimOf({ skipped: ["q.ts"] }) }, ["q.ts"]);
  assert.deepEqual(route([finding("F1", ["db", "bugs"], ["q.ts"]), finding("F2", ["security"], ["q.ts"])], scope), [
    { id: "F1", route: "carried-unchanged", dim: "db" },
    { id: "F2", route: "carried-not-run", dim: "security" },
  ]);
});

test("quick tier and census-unavailable dimensions (shards null) → every prior auditor, none recheck", () => {
  const quick = scopeOf({ bugs: dimOf({ mode: "full", reason: "quick tier", shards: null }) }, ["a.ts"]);
  assert.deepEqual(route([finding("F1", ["bugs"], ["a.ts"]), finding("F2", ["bugs"], ["gone.ts"])], quick), [
    { id: "F1", route: "auditor", dim: "bugs" },
    { id: "F2", route: "auditor", dim: "bugs" },
  ]);
  const unavailable = scopeOf({ security: dimOf({ mode: "full", reason: "census unavailable", shards: null }) }, ["a.ts"]);
  assert.deepEqual(route([finding("F1", ["security"], ["gone.ts"])], unavailable), [{ id: "F1", route: "auditor", dim: "security" }]);
});

test("resolved and refuted priors are not routed", () => {
  const scope = scopeOf({ bugs: dimOf({ skipped: ["a.ts"] }) }, ["a.ts"]);
  const done = { ...finding("F1", ["bugs"], ["a.ts"]), status: "resolved" };
  const refuted = { ...finding("F2", ["bugs"], ["a.ts"]), status: "refuted" };
  assert.deepEqual(route([done, refuted, { ...finding("F3", ["bugs"], ["a.ts"]), status: "still-open" }], scope), [
    { id: "F3", route: "carried-unchanged", dim: "bugs" },
  ]);
});

test("a prior with no status (a record from before statuses) is routed, and every open status is routed", () => {
  const scope = scopeOf({ bugs: dimOf({ skipped: ["a.ts"] }) }, ["a.ts"]);
  const priors = [undefined, "new", "still-open", "carried-unchanged", "carried-not-run"].map((status, i) => {
    const f = finding(`F${i + 1}`, ["bugs"], ["a.ts"]);
    return status === undefined ? f : { ...f, status };
  });
  assert.deepEqual(route(priors, scope).map((r) => r.id), ["F1", "F2", "F3", "F4", "F5"]);
});

test("CLI: --prior writes priors-routed.json equal to routePriors; without --prior writes []", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reconcile-"));
  const scope = scopeOf({ bugs: dimOf({ skipped: ["a.ts"], changed: ["b.ts"] }) }, ["a.ts", "b.ts"]);
  fs.writeFileSync(path.join(dir, "scope.json"), JSON.stringify(scope));
  const priorRun = { runId: "r0", findings: [finding("F1", ["bugs"], ["a.ts"]), finding("F2", ["bugs"], ["b.ts"]), finding("F3", ["bugs"], ["gone.ts"])] };
  const priorFile = path.join(dir, "prior.json");
  fs.writeFileSync(priorFile, JSON.stringify(priorRun));

  let r = spawnSync(process.execPath, [CLI, "--state", dir, "--prior", priorFile], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const written = JSON.parse(fs.readFileSync(path.join(dir, "priors-routed.json"), "utf8"));
  assert.deepEqual(written, routePriors({ priorRun, scope, full: false }));
  assert.deepEqual(written.map((x) => x.route), ["carried-unchanged", "auditor", "recheck"]);

  r = spawnSync(process.execPath, [CLI, "--state", dir], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "priors-routed.json"), "utf8")), []);
});

test("CLI: a scope whose dims all have reason requested routes as --full — a prior on a skipped file goes to the auditor, not carried", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reconcile-"));
  const scope = scopeOf({ bugs: dimOf({ mode: "full", reason: "requested", skipped: ["a.ts"], changed: ["b.ts"] }) }, ["a.ts", "b.ts"]);
  fs.writeFileSync(path.join(dir, "scope.json"), JSON.stringify(scope));
  const priorRun = { runId: "r0", findings: [finding("F1", ["bugs"], ["a.ts"])] };
  const priorFile = path.join(dir, "prior.json");
  fs.writeFileSync(priorFile, JSON.stringify(priorRun));

  const r = spawnSync(process.execPath, [CLI, "--state", dir, "--prior", priorFile], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const written = JSON.parse(fs.readFileSync(path.join(dir, "priors-routed.json"), "utf8"));
  assert.deepEqual(written, routePriors({ priorRun, scope, full: true }));
  assert.deepEqual(written.map((x) => x.route), ["auditor"]);
  assert.notDeepEqual(written, routePriors({ priorRun, scope, full: false }));
});

test("a routed prior carries its firstSeen, else the prior run's date, so run.json keeps the first sighting", () => {
  const scope = scopeOf({ bugs: dimOf({ skipped: ["a.ts"] }) }, ["a.ts"]);
  const seen = { ...finding("F1", ["bugs"], ["a.ts"]), firstSeen: "2026-11-01" };
  const fresh = finding("F2", ["bugs"], ["gone.ts"]);
  assert.deepEqual(routePriors({ priorRun: { date: "2026-11-27", findings: [seen, fresh] }, scope, full: false }), [
    { id: "F1", route: "carried-unchanged", dim: "bugs", firstSeen: "2026-11-01" },
    { id: "F2", route: "recheck", dim: "bugs", firstSeen: "2026-11-27" },
  ]);
});

test("CLI: an unknown flag or a flag missing its value → exit 2 with usage", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reconcile-"));
  for (const args of [["--state", dir, "--bogus", "x"], ["--state", dir, "--prior"]]) {
    const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
    assert.equal(r.status, 2, args.join(" "));
    assert.match(r.stderr, /^usage: reconcile\.mjs/);
  }
});

// --- docs-sync routes: `census` (keyed priors) and `left-scope` (docs priors on a doc the plan does not list) ----------------------------------------

const keyed = (id, extra = {}) => ({ ...finding(id, ["docs"], ["docs/a.md"], { severity: "Minor" }), key: "docs-sync:docs/a.md", ...extra });
const planCensus = (planned = ["docs/overview.md"]) => ({
  scope: {},
  docs: { docs: planned.map((p) => ({ path: p })), plan: { path: "docs/.docs-sync.yml", layout: "standard-1", planned: planned.length, outOfScope: 0, violations: [] } },
});
const docsRuns = (files = ["docs/a.md", "docs/overview.md"]) => scopeOf({ docs: dimOf({ changed: files }) }, files);
const quickDocs = (files = ["docs/a.md"]) => scopeOf({ docs: dimOf({ reason: "quick tier", shards: null, mode: "full" }) }, files);
const routeWith = (findings, scope, census, full = false) => routePriors({ priorRun: { findings }, scope, full, census });
const routesOf = (out) => out.map(({ route, dim }) => ({ route, dim }));

test("docs-sync: a keyed prior goes to the census script though its doc is in changed", () => {
  assert.deepEqual(routesOf(routeWith([keyed("F-1")], docsRuns(), planCensus())), [{ route: "census", dim: "docs" }]);
});

test("docs-sync: a keyed prior goes to the census script when docs did not run", () => {
  const scope = scopeOf({ bugs: dimOf({ changed: ["a.ts"] }) }, ["a.ts"]);
  assert.deepEqual(routesOf(routeWith([keyed("F-1")], scope, planCensus())), [{ route: "census", dim: "docs" }]);
});

test("docs-sync: a keyed prior goes to the census script under --full and on the quick tier", () => {
  assert.deepEqual(routesOf(routeWith([keyed("F-1")], docsRuns(), planCensus(), true)), [{ route: "census", dim: "docs" }]);
  assert.deepEqual(routesOf(routeWith([keyed("F-1")], quickDocs(), planCensus())), [{ route: "census", dim: "docs" }]);
});

test("routes a keyed prior by its key prefix, not its dimensions", () => {
  const prior = (key) => ({ ...keyed("F-1"), key, dimensions: ["docs"] });
  const tests = [{ route: "census", dim: "tests" }];
  assert.deepEqual(routesOf(routeWith([prior("tests-sync:src/a.js")], docsRuns(), planCensus())), tests);
  const noTests = scopeOf({ bugs: dimOf({ changed: ["a.ts"] }) }, ["a.ts"]);
  assert.deepEqual(routesOf(routeWith([prior("tests-sync:src/a.js")], noTests, planCensus())), tests);
  assert.deepEqual(routesOf(routeWith([prior("tests-sync:src/a.js")], docsRuns(), planCensus(), true)), tests);
  assert.deepEqual(routesOf(routeWith([prior("docs-sync:docs/a.md")], docsRuns(), planCensus())), [{ route: "census", dim: "docs" }]);
});

test("docs-sync: a resolved keyed prior is not routed", () => {
  assert.deepEqual(routeWith([keyed("F-1", { status: "resolved" })], docsRuns(), planCensus()), []);
});

const docsPrior = (file, dimensions = ["docs"]) => finding("F-9", dimensions, [file], { severity: "Minor" });

for (const file of ["docs/superpowers/specs/x.md", "docs/DESIGN.md"]) {
  test(`docs-sync: an unkeyed docs prior on ${file}, not planned, leaves the docs scope`, () => {
    assert.deepEqual(routesOf(routeWith([docsPrior(file)], docsRuns([file, "docs/overview.md"]), planCensus())), [{ route: "left-scope", dim: "docs" }]);
  });
}

for (const [name, prior, census] of [
  ["a planned doc", docsPrior("docs/overview.md"), planCensus()],
  ["a docs+bugs prior", docsPrior("docs/superpowers/specs/x.md", ["docs", "bugs"]), planCensus()],
  ["a docs prior on code", docsPrior("skills/audit/census.mjs"), planCensus()],
  ["a census with no plan", docsPrior("docs/superpowers/specs/x.md"), { scope: {}, docs: { docs: [] } }],
]) {
  test(`docs-sync: ${name} routes as it would without the census`, () => {
    const files = [prior.file, "docs/overview.md"];
    const scope = scopeOf({ docs: dimOf({ changed: files }), bugs: dimOf({ changed: files }) }, files);
    const out = routeWith([prior], scope, census);
    assert.deepEqual(out, routePriors({ priorRun: { findings: [prior] }, scope, full: false }));
    assert.notEqual(out[0].route, "left-scope");
  });
}

test("docs-sync: an unkeyed docs prior on an unplanned doc is carried-not-run when docs does not run", () => {
  const scope = scopeOf({ bugs: dimOf({ changed: ["a.ts"] }) }, ["a.ts"]);
  assert.deepEqual(routesOf(routeWith([docsPrior("docs/superpowers/specs/x.md")], scope, planCensus())), [{ route: "carried-not-run", dim: "docs" }]);
});

test("docs-sync: left-scope works under --full and on the quick tier", () => {
  const unplanned = docsRuns(["docs/DESIGN.md", "docs/overview.md"]);
  assert.deepEqual(routesOf(routeWith([docsPrior("docs/DESIGN.md")], unplanned, planCensus(), true)), [{ route: "left-scope", dim: "docs" }]);
  assert.deepEqual(routesOf(routeWith([docsPrior("docs/DESIGN.md")], quickDocs(["docs/DESIGN.md"]), planCensus())), [{ route: "left-scope", dim: "docs" }]);
});

test("docs-sync CLI: reads census.json beside scope.json and routes census and left-scope with firstSeen", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-reconcile-"));
  fs.writeFileSync(path.join(dir, "scope.json"), JSON.stringify(docsRuns(["docs/a.md", "docs/superpowers/specs/x.md"])));
  fs.writeFileSync(path.join(dir, "census.json"), JSON.stringify(planCensus(["docs/a.md"])));
  const priorFile = path.join(dir, "prior.json");
  const prior = { date: "2026-11-20", findings: [keyed("F-1", { firstSeen: "2026-11-01" }), docsPrior("docs/superpowers/specs/x.md")] };
  fs.writeFileSync(priorFile, JSON.stringify(prior));
  const r = spawnSync(process.execPath, [CLI, "--state", dir, "--prior", priorFile], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "priors-routed.json"), "utf8")), [
    { id: "F-1", route: "census", dim: "docs", firstSeen: "2026-11-01" },
    { id: "F-9", route: "left-scope", dim: "docs", firstSeen: "2026-11-20" },
  ]);
});

test("deferred evidence precedes recheck, full and missing versions, but yields to dispatch and census", () => {
  const bugs = { ...dimOf({ shards: [["u"], ["s"]] }), deferred: ["a"], unread: ["u"], stale: ["s"] };
  const scope = scopeOf({ bugs, docs: { ...dimOf({ skipped: ["a"] }), deferred: ["d.md"] } }, ["a", "u", "s", "d.md"]);
  const prior = finding("F", ["docs", "bugs"], ["a"]);
  const carried = [{ id: "F", route: "carried-deferred", dim: "bugs" }];
  assert.deepEqual(route([prior], scope), carried);
  assert.deepEqual(route([prior], scope, true), carried);
  assert.deepEqual(route([{ ...prior, cited: [{ path: "a" }] }], scope), carried);
  assert.deepEqual(route([finding("F", ["bugs"], ["a", "u"])], scope), [{ id: "F", route: "auditor", dim: "bugs", shard: 1 }]);
  assert.deepEqual(route([finding("F", ["bugs"], ["s"])], scope), [{ id: "F", route: "auditor", dim: "bugs", shard: 2 }]);
  assert.equal(route([finding("F", ["tests"], ["a"])], scope)[0].route, "carried-not-run");
  assert.equal(route([{ ...finding("F", ["docs"], ["d.md"]), key: "docs-sync:d.md" }], scope)[0].route, "census");
  scope.dims.docs = dimOf({ shards: null });
  assert.equal(route([prior], scope)[0].route, "auditor");
});

test("CLI: a script dimension beside full ones keeps the run full; alone it is not a full run", () => {
  const script = { ...dimOf({ mode: "full", reason: "script-filed", shards: null }), inScope: ["package.json"] };
  const requested = dimOf({ mode: "full", reason: "requested", skipped: ["a.ts"], changed: ["b.ts"] });
  const routeCli = (dims, findings) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reconcile-"));
    fs.writeFileSync(path.join(dir, "scope.json"), JSON.stringify(scopeOf(dims, ["a.ts", "b.ts"])));
    fs.writeFileSync(path.join(dir, "prior.json"), JSON.stringify({ runId: "r0", findings }));
    const r = spawnSync(process.execPath, [CLI, "--state", dir, "--prior", path.join(dir, "prior.json")], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(fs.readFileSync(path.join(dir, "priors-routed.json"), "utf8")).map(({ route, dim }) => [route, dim]);
  };
  assert.deepEqual(routeCli({ bugs: requested, dependencies: script }, [finding("F1", ["bugs"], ["a.ts"])]), [["auditor", "bugs"]]);
  assert.deepEqual(routeCli({ dependencies: script }, [finding("F1", ["bugs"], ["a.ts"])]), [["carried-not-run", "bugs"]]);
});

test("an unkeyed prior is never routed to an auditor of a script dimension: there is none", () => {
  const script = { ...dimOf({ mode: "full", reason: "script-filed", shards: null }), inScope: ["package.json"] };
  const out = route([finding("F1", ["dependencies"], ["package.json"]), finding("F2", ["dependencies", "bugs"], ["a.ts"])],
    scopeOf({ bugs: dimOf({ skipped: ["a.ts"] }), dependencies: script }, ["a.ts", "package.json"]));
  assert.deepEqual(out.map(({ route: r, dim }) => [r, dim]), [["carried-not-run", "dependencies"], ["carried-unchanged", "bugs"]]);
});

/** Runs the CLI over a prior whose one finding has `id`, closed so that no route is what refuses it. */
function reconciled(id) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-reconcile-id-"));
  fs.writeFileSync(path.join(dir, "scope.json"), JSON.stringify(scopeOf({ bugs: dimOf({ changed: ["a.ts"] }) }, ["a.ts"])));
  const priorFile = path.join(dir, "prior.json");
  fs.writeFileSync(priorFile, JSON.stringify({ findings: [{ ...finding(id, ["bugs"], ["a.ts"]), status: "resolved" }] }));
  const r = spawnSync(process.execPath, [CLI, "--state", dir, "--prior", priorFile], { encoding: "utf8" });
  return { ...r, routed: fs.existsSync(path.join(dir, "priors-routed.json")) };
}

test("CLI: a prior finding id with whitespace or a control character, empty or not a string, stops the command", () => {
  const refusal = "reconcile: the prior report has a finding id with characters that are not allowed: ";
  for (const [id, shown] of [
    ["F-1\nX /tmp/evil.md", "F-1\\nX /tmp/evil.md"], ["F 1", "F 1"], ["F-\u00851", "F-\\u00851"], ["F-\u20281", "F-\\u20281"], ["F\t1", "F\\u00091"],
    ["F\u001b[2J\u007f1", "F\\u001b[2J\\u007f1"], [`F ${"a".repeat(100)}`, `F ${"a".repeat(78)}`],
    ["", ""], [7, "7"], [undefined, "undefined"],
  ]) {
    const r = reconciled(id);
    assert.deepEqual([r.status, r.stderr, r.routed], [1, `${refusal}${shown}\n`, false], shown);
  }
});

test("CLI: the ids the records use are accepted", () => {
  for (const id of ["F-20260101T090000-abc1234-1", "F-20260101T090000-nogit-1"]) {
    const r = reconciled(id);
    assert.deepEqual([r.status, r.stderr, r.routed], [0, "", true], id);
  }
});
