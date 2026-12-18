import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { DIMENSIONS } from "../dimensions.mjs";
import {
  EXCERPT_FIELDS, TAGS_PARAGRAPH, TESTS_TRIM_NOTE, assembleDispatch, censusExcerpt, knownFindingLines,
  ledgerFileList, selectKnown, serializeExcerpt, stem, trimCoverage,
} from "../dispatch.mjs";

const dimensionsMd = fs.readFileSync(new URL("../references/dimensions.md", import.meta.url), "utf8");

test("runtime and security keep only mapped paths, git and relevant errors", () => {
  const census = {
    git: true, meta: { churnTop: ["x"], entryPoints: ["main"] }, db: { deps: ["sqlite"] }, boundary: { beDirs: ["server"] },
    security: { x: 1 }, errors: { meta: "failed", docs: "missing" },
  };
  assert.deepEqual(censusExcerpt(census, "runtime"), {
    git: true, meta: census.meta, db: { deps: ["sqlite"] }, boundary: { beDirs: ["server"] }, errors: { meta: "failed" },
  });
  assert.deepEqual(censusExcerpt(census, "security"), {
    git: true, security: { x: 1 }, meta: { entryPoints: ["main"] }, errors: { meta: "failed" },
  });
  assert.deepEqual(censusExcerpt({ git: false, deadCode: { tools: {} }, errors: { meta: "missing" } }, "bugs"),
    { git: false, errors: { meta: "missing" } });
});

const docs = { docs: ["README.md"], plan: { count: 1 }, planError: "invalid" };
test("the docs excerpt carries docs.plan and docs.planError alongside docs.docs", () => {
  assert.deepEqual(EXCERPT_FIELDS.docs, ["docs.docs", "docs.plan", "docs.planError"]);
  assert.deepEqual(censusExcerpt({ docs }, "docs"), { docs });
});

test("serializeExcerpt fences one-space JSON with each array object on one line", () => {
  assert.equal(serializeExcerpt({ tests: { coverage: [{ path: "a", state: "below" }, { path: "b", state: "covered" }] } }), [
    "```json", "{", ' "tests": {', '  "coverage": [', '   {"path":"a","state":"below"},', '   {"path":"b","state":"covered"}', "  ]", " }", "}", "```",
  ].join("\n"));
});

test("stem folds case and stops at the basename's first dot", () => {
  assert.equal(stem("test/client/date-picker.test.tsx"), "date-picker");
  assert.equal(stem("skills/audit/scope.mjs"), "scope");
  assert.equal(stem("src/Foo.spec.ts"), "foo");
});

const coverage = ["foo", "listed", "bar", "cited", "other"].map((name) => ({ path: `src/${name}.mjs` }));
const listed = ["src/listed.mjs", "test/x/Foo.test.mjs", "test/fixtures/bar.test.mjs"];
test("trimCoverage keeps listed sources, test pairs and known files in census order, excluding fixture pairs", () => {
  assert.deepEqual(trimCoverage(coverage, listed, ["src/cited.mjs"]), { rows: [coverage[0], coverage[1], coverage[3]], kept: 3, total: 5 });
});

test("a test-only shard keeps every same-stem source across directories", () => {
  const rows = [{ path: "a/foo.js" }, { path: "b/Foo.ts" }];
  assert.deepEqual(trimCoverage(rows, ["foo.test.ts", "none.spec.js"], []).rows, rows);
});

const finding = { id: "a", severity: "Important", dimensions: ["tests", "bugs"], file: "src/a.mjs", line: 12, claim: "a | b `c|d`", evidence: "x | y" };
const prior = [finding, ...["b", "c", "d"].map((id) => ({ ...finding, id, claim: id, evidence: "" }))];
const route = { route: "auditor", dim: "tests", id: "a" };

test("selectKnown preserves route order, broadcasts unsharded findings and selects shard 1 for a plain dispatch", () => {
  const routes = [{ ...route, id: "b", shard: 2 }, route, { ...route, id: "c", shard: 1 }, { ...route, id: "d", dim: "bugs" }];
  assert.deepEqual(selectKnown(routes, prior, "tests", 2, 2), [prior[1], finding]);
  assert.deepEqual(selectKnown(routes, prior, "tests", 1, 2), [finding, prior[2]]);
  assert.deepEqual(selectKnown(routes, prior, "tests", 1, 1), [finding, prior[2]]);
  assert.throws(() => selectKnown([route], [], "tests", 1, 1), /prior has no finding a/);
});

test("known findings escape pipes outside code in claims only, with defaults for empty evidence and no routes", () => {
  assert.equal(knownFindingLines(prior.slice(0, 2)), "Important | tests+bugs | src/a.mjs:12 | a \\| b `c|d` | x | y\nImportant | tests+bugs | src/a.mjs:12 | b | -");
  assert.equal(knownFindingLines([]), "none");
  assert.equal(knownFindingLines(selectKnown([{ ...route, route: "census" }], prior, "tests", 1, 1)), "none");
});

test("the trim note and ledger instructions preserve the auditor's exact paragraphs", () => {
  assert.equal(TESTS_TRIM_NOTE, [
    "> `tests.coverage` above is cut to this shard: it keeps the rows for your listed files, for the sources your listed test files pair with by name, and",
    "> for your known findings' files (`kept` of `total` rows). A file on your list that `tests.coverage` does not list is outside the tests-sync plan, as",
    "> the template says. Files off your list are not your scope.",
  ].join("\n"));
  assert.equal(TAGS_PARAGRAPH(2, 1), [
    "> The tags say why each file is on your list. Read every `[changed]` file whole.",
    "> Read each `[dependents]` file for its relation to a change in something it imports, tests or documents.",
    "> After `[changed]` and `[dependents]`, read each `[backfill]` file whole like `[changed]` because this run needs a review at this version and rubric.",
    "> Read `[sample]` files as a fresh look at code reviewed before. 2 more files have valid coverage and are off your list.",
    "> 1 more files are deferred to a later run and are not on your list. Do not go looking for either group.",
    "> When your reading budget runs out first, stop there: files you did not reach are picked up by a later run.",
  ].join("\n"));
});

test("ledgerFileList tags only this shard's paths and reports skipped and deferred counts", () => {
  const scope = {
    changed: ["a"], dependents: ["e"], unread: ["u"], stale: ["b"], sample: ["c"], skipped: ["s1", "s2"], deferred: ["d1"],
    shards: [["a", "e", "u"], ["b", "c"]],
  };
  assert.equal(ledgerFileList(scope, 1, "deep"),
    "Tier: deep\n#### Resolved file list (3 files)\na  [changed]\ne  [dependents]\nu  [backfill]\n\n" + TAGS_PARAGRAPH(2, 1));
  assert.equal(ledgerFileList(scope, 2, "deep"),
    "Tier: deep\n#### Resolved file list (2 files)\nb  [backfill]\nc  [sample]\n\n" + TAGS_PARAGRAPH(2, 1));
  assert.equal(ledgerFileList({ shards: [] }, 1, "deep"), "Tier: deep\nthe census found no signals");
});

const pieces = {
  repo: "/repo", tier: "deep", dim: "tests", k: 1, m: 1, conventions: "none written", dimensionsMd,
  excerpt: "EXCERPT", fileList: "LIST $&", known: "KNOWN", codegraph: false,
};
const graphLine = "This repo has a CodeGraph index. Before grep or reading a file to find a symbol, its callers or a call path, " +
  "run `codegraph explore \"<symbols or question>\" -p /repo` (Bash) — one call returns the symbols' source plus who calls them. " +
  "Use grep for literal strings, Read for a line range you already know.";

for (const dim of DIMENSIONS) {
  test(`assembleDispatch places all three splices in the real ${dim} template and isolates its headings`, () => {
    const text = assembleDispatch({ ...pieces, dim });
    const frame = `Repo: /repo\nTier: deep\nDimension: ${dim}\n`;
    assert.ok(text.startsWith(frame + "\n### Documented conventions — NOT defects\nnone written\n\n## Severity rubric\n"));
    assert.deepEqual(text.match(/^## .+$/gm), ["## Severity rubric", `## ${dim}`]);
    assert.match(text, /^\*The orchestrator inserts the actual JSON excerpt[^\n]*\nparagraph\.\*\n\nEXCERPT\n/m);
    assert.match(text, /^\*The orchestrator tells you which tier[^\n]*\n[^\n]*\nfor context\.\*\n\nLIST \$&\n\n- Quick tier/m);
    assert.match(text, /^\*The orchestrator inserts this dimension's known findings[^\n]*\nthis paragraph\.\*\n\nKNOWN\n/m);
    assert.doesNotMatch(text, /^Shard \d+ of \d+|CodeGraph/m);
    const shard = assembleDispatch({ ...pieces, dim, k: 2, m: 3, codegraph: true });
    assert.ok(shard.startsWith(frame + "Shard 2 of 3\n"));
    assert.ok(shard.endsWith(graphLine + "\n"));
  });
}

test("a missing known-findings placeholder names the broken template", () => {
  const broken = dimensionsMd.replaceAll("*The orchestrator inserts this dimension's known findings", "*Missing");
  assert.throws(() => assembleDispatch({ ...pieces, dimensionsMd: broken }), /template tests has no known findings placeholder/);
});
