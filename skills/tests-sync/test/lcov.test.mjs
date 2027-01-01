import assert from "node:assert/strict";
import { test } from "node:test";
import { formatRanges, parseLcov, reduceCoverage } from "../tools/lcov.mjs";

const ROOT = "/repo";

function rec(file, body) {
  return `SF:${file}\n${body.join("\n")}\nend_of_record\n`;
}

test("formatRanges sorts, dedupes and collapses runs", () => {
  assert.equal(formatRanges([40, 12, 13, 14, 77, 78, 79, 80, 15, 16, 17, 18]), "12-18,40,77-80");
  assert.equal(formatRanges([]), "");
  assert.equal(formatRanges([3, 3, 4]), "3-4");
});

test("one file: line and branch counts, a hit line with an untaken branch is uncovered", () => {
  const parsed = parseLcov(rec("src/a.js", ["DA:1,1", "DA:2,0", "DA:3,0", "DA:5,1", "BRDA:5,0,0,1", "BRDA:5,0,1,-"]), ROOT);
  const out = reduceCoverage([parsed], ["src/a.js"]);
  assert.deepEqual(out["src/a.js"], { loaded: true, lines: [2, 4], branches: [1, 2], uncovered: "2-3,5" });
});

test("all lines hit with one untaken branch lists that line", () => {
  const parsed = parseLcov(rec("src/a.js", ["DA:6,1", "DA:7,1", "BRDA:7,0,0,1", "BRDA:7,0,1,0"]), ROOT);
  assert.equal(reduceCoverage([parsed], ["src/a.js"])["src/a.js"].uncovered, "7");
});

test("records in one text are not merged", () => {
  const text = rec("src/a.js", ["DA:1,1", "DA:2,0"]) + rec("src/b.js", ["DA:1,0", "DA:2,0", "DA:3,1"]);
  const out = reduceCoverage([parseLcov(text, ROOT)], ["src/a.js", "src/b.js"]);
  assert.deepEqual(out["src/a.js"].lines, [1, 2]);
  assert.deepEqual(out["src/b.js"].lines, [1, 3]);
});

test("a repeated DA line within a file takes the max", () => {
  const parsed = parseLcov(rec("src/a.js", ["DA:1,0", "DA:1,4"]), ROOT);
  assert.equal(parsed.get("src/a.js").lines.get(1), 4);
});

test("a file recorded twice in one text is one file: the hits of both records are kept", () => {
  const first = rec("src/a.js", ["DA:1,1", "DA:2,0", "BRDA:1,0,0,1", "BRDA:1,0,1,0"]);
  const second = rec("src/a.js", ["DA:1,0", "DA:2,3", "DA:3,0", "BRDA:1,0,0,0", "BRDA:1,0,1,2"]);
  const out = reduceCoverage([parseLcov(first + second, ROOT)], ["src/a.js"])["src/a.js"];
  assert.deepEqual(out, { loaded: true, lines: [2, 3], branches: [2, 2], uncovered: "3" });
});

test("union across suites: a line hit by any suite, a branch taken by any suite that numbers branches alike", () => {
  const a = parseLcov(rec("src/a.js", ["DA:2,0", "BRDA:4,0,0,0"]), ROOT);
  const b = parseLcov(rec("src/a.js", ["DA:2,3", "BRDA:4,0,0,2"]), ROOT);
  assert.deepEqual(reduceCoverage([a, b], ["src/a.js"])["src/a.js"], { loaded: true, lines: [1, 1], branches: [1, 1], uncovered: "" });
});

test("suites that number a file's branches differently are not unioned: the group with the best ratio stands", () => {
  // V8 (node --test) and Jest instrument the same file with different blocks; a plain union would read 3 of 6.
  const v8 = parseLcov(rec("src/a.js", ["BRDA:4,0,0,1", "BRDA:4,0,1,1", "BRDA:9,1,0,0"]), ROOT);
  const jest = parseLcov(rec("src/a.js", ["BRDA:4,7,0,1", "BRDA:4,7,1,0", "BRDA:9,8,0,0"]), ROOT);
  for (const order of [[v8, jest], [jest, v8]]) {
    const out = reduceCoverage(order, ["src/a.js"])["src/a.js"];
    assert.deepEqual(out.branches, [2, 3]);
    assert.equal(out.uncovered, "9");
  }
});

test("branch groups tie on ratio: the one with more branches found stands", () => {
  const small = parseLcov(rec("src/a.js", ["BRDA:1,0,0,1", "BRDA:1,0,1,0"]), ROOT);
  const big = parseLcov(rec("src/a.js", ["BRDA:1,5,0,1", "BRDA:1,5,1,0", "BRDA:2,6,0,1", "BRDA:2,6,1,0"]), ROOT);
  assert.deepEqual(reduceCoverage([small, big], ["src/a.js"])["src/a.js"].branches, [2, 4]);
});

test("SF forms: absolute, ./-relative and root-relative all key the same; outside gitRoot is dropped", () => {
  for (const sf of [`${ROOT}/src/a.js`, "./src/a.js", "src/a.js"]) {
    assert.deepEqual([...parseLcov(rec(sf, ["DA:1,1"]), ROOT).keys()], ["src/a.js"], sf);
  }
  assert.equal(parseLcov(rec("/elsewhere/x.js", ["DA:1,1"]), ROOT).size, 0);
  assert.equal(parseLcov(rec("../x.js", ["DA:1,1"]), ROOT).size, 0);
});

test("a source in no suite is not loaded", () => {
  const out = reduceCoverage([parseLcov(rec("src/a.js", ["DA:1,1"]), ROOT)], ["src/missing.js"]);
  assert.deepEqual(out["src/missing.js"], { loaded: false, lines: [0, 0], branches: [0, 0], uncovered: "" });
});

test("a loaded file with no DA lines has found 0", () => {
  const out = reduceCoverage([parseLcov(rec("src/a.js", []), ROOT)], ["src/a.js"]);
  assert.deepEqual(out["src/a.js"], { loaded: true, lines: [0, 0], branches: [0, 0], uncovered: "" });
});

test("CRLF line endings parse", () => {
  const text = rec("src/a.js", ["DA:1,1", "DA:2,0"]).replace(/\n/g, "\r\n");
  assert.deepEqual(reduceCoverage([parseLcov(text, ROOT)], ["src/a.js"])["src/a.js"].lines, [1, 2]);
});

test("a missing final end_of_record still keeps the last record", () => {
  const text = "SF:src/a.js\nDA:1,1\nDA:2,0\nend_of_record\nSF:src/b.js\nDA:1,1\nDA:2,1";
  const out = reduceCoverage([parseLcov(text, ROOT)], ["src/a.js", "src/b.js"]);
  assert.deepEqual(out["src/b.js"].lines, [2, 2]);
});

test("a parsed path not in sources is dropped", () => {
  const out = reduceCoverage([parseLcov(rec("src/a.js", ["DA:1,1"]) + rec("src/x.js", ["DA:1,1"]), ROOT)], ["src/a.js"]);
  assert.deepEqual(Object.keys(out), ["src/a.js"]);
});

test("a suite reporting 0 branches for a file never beats one that reports some, in either order", () => {
  const bare = parseLcov(rec("src/a.js", ["DA:1,1"]), ROOT);
  const instrumented = parseLcov(rec("src/a.js", ["DA:1,1", "BRDA:1,0,0,0", "BRDA:1,0,1,-"]), ROOT);
  for (const order of [[bare, instrumented], [instrumented, bare]]) {
    assert.deepEqual(reduceCoverage(order, ["src/a.js"])["src/a.js"].branches, [0, 2]);
  }
});
