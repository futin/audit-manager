import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRequest } from "../request.mjs";

const ok = (tokens, dimension, score, grade, source, maxRounds, readPct = 80) =>
  assert.deepEqual(parseRequest(tokens), { dimension, target: { score, grade, source, readPct }, maxRounds });

test("defaults: target 100 / A, 3 rounds", () => ok(["tests"], "tests", 100, "A", "default", 3));
test("target letter", () => ok(["docs", "to", "B"], "docs", 75, "B", "typed", 3));
test("target score", () => ok(["docs", "to", "85"], "docs", 85, "B", "typed", 3));
test("target letter is case-insensitive", () => ok(["docs", "to", "a"], "docs", 90, "A", "typed", 3));
test("max alone", () => assert.equal(parseRequest(["security", "max", "2"]).maxRounds, 2));
test("max before to", () => ok(["docs", "max", "2", "to", "C"], "docs", 60, "C", "typed", 2));
test("to before max", () => ok(["docs", "to", "C", "max", "5"], "docs", 60, "C", "typed", 5));

test("read <pct> is recorded as target.readPct, in any position", () => {
  ok(["architecture", "to", "90", "read", "70"], "architecture", 90, "A", "typed", 3, 70);
  ok(["docs", "read", "100", "max", "2"], "docs", 100, "A", "default", 2, 100);
  ok(["docs", "read", "1"], "docs", 100, "A", "default", 3, 1);
});

const bad = (tokens, re) => {
  const r = parseRequest(tokens);
  assert.equal(typeof r.error, "string", JSON.stringify(tokens));
  assert.match(r.error, re);
};
for (const t of ["F", "G", "0", "101", "7.5"]) test(`target ${t} rejected`, () => bad(["docs", "to", t], /target must be a letter A–E or a score 1–100/));
for (const m of ["0", "6"]) test(`max ${m} rejected`, () => bad(["docs", "max", m], /max must be 1–5/));
test("unknown dimension", () => bad(["perf"], /dimension must be one of .*architecture.*docs/));
test("stray token", () => bad(["docs", "fast"], /usage: /i));
test("empty input", () => bad([], /dimension must be one of/));
test("missing target value", () => bad(["docs", "to"], /target must be/));
test("missing max value", () => bad(["docs", "max"], /max must be 1–5/));
test("repeated keyword", () => bad(["docs", "max", "2", "max", "3"], /usage: /i));
test("repeated to keyword", () => bad(["docs", "to", "B", "to", "C"], /usage: /i));

for (const t of [["read", "0"], ["read", "101"], ["read", "x"], ["read"], ["read", "70", "read", "80"], ["read", "7.5"]]) {
  test(`${t.join(" ")} rejected`, () => bad(["docs", ...t], /read must be an integer from 1 to 100|usage: /i));
}
test("read without a value names the read rule", () => bad(["docs", "read"], /read must be an integer from 1 to 100/));
test("measure read 70 stays refused as an unknown dimension", () => bad(["measure", "read", "70"], /unknown dimension "read"/));

test("measure: the /audit words in any order", () => {
  assert.deepEqual(parseRequest(["measure", "deep", "serial", "full", "tests,docs"]), { kind: "measure", depth: "deep", serial: true, full: true, dims: ["tests", "docs"] });
  assert.deepEqual(parseRequest(["measure"]), { kind: "measure", depth: "quick", serial: false, full: false, dims: null });
  assert.deepEqual(parseRequest(["measure", "docs", "deep"]), { kind: "measure", depth: "deep", serial: false, full: false, dims: ["docs"] });
});
test("measure: a repeated dimension name is listed once", () => {
  assert.deepEqual(parseRequest(["measure", "tests,tests,docs,tests"]).dims, ["tests", "docs"]);
});
test("measure: full without deep, an unknown token, an unknown dimension, a second dimension list", () => {
  assert.deepEqual(parseRequest(["measure", "full"]), { error: "full needs deep: only a deep audit reads the coverage ledger" });
  bad(["measure", "fast"], /unknown dimension "fast"/);
  bad(["measure", "tests,nope"], /unknown dimension "nope"/);
  bad(["measure", "tests", "docs"], /unexpected "docs"/);
  bad(["measure", "--trusted"], /unexpected "--trusted"/);
});

test("the ends of each range are accepted: to 1, to 100, letter E, max 1", () => {
  ok(["docs", "to", "1"], "docs", 1, "F", "typed", 3);
  ok(["docs", "to", "100"], "docs", 100, "A", "typed", 3);
  ok(["docs", "to", "E"], "docs", 30, "E", "typed", 3);
  ok(["docs", "max", "1"], "docs", 100, "A", "default", 1);
});

test("dependencies is a dimension like the others, for a loop and for a Measure", () => {
  ok(["dependencies", "to", "80"], "dependencies", 80, "B", "typed", 3);
  assert.deepEqual(parseRequest(["measure", "deep", "dependencies"]), { kind: "measure", depth: "deep", serial: false, full: false, dims: ["dependencies"] });
});
