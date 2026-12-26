// pairs.mjs — which shards of architecture, fe-be and bugs one auditor can read together, and the keys that name them.
import assert from "node:assert/strict";
import { test } from "node:test";

import { ownPaths, pairOf, pairShards, parseKey, splitKey } from "../pairs.mjs";

/** A deep scope.json: `lists` is each dimension's shards (or null), `lines` the size of every file. */
const scopeOf = (lists, lines, tier = "deep") => ({
  tier, lines, dims: Object.fromEntries(Object.entries(lists).map(([dim, shards]) => [dim, { reason: "requested", shards }])),
});
const keys = (scope) => pairShards(scope).map((p) => p.key);

test("identical single-shard lists pair, with their lines and nothing on one list only", () => {
  const scope = scopeOf({ architecture: [["a.js", "b.js"]], bugs: [["b.js", "a.js"]] }, { "a.js": 1000, "b.js": 500 });
  assert.deepEqual(pairShards(scope), [{
    key: "architecture+bugs", a: { dim: "architecture", k: 1, m: 1, key: "architecture" }, b: { dim: "bugs", k: 1, m: 1, key: "bugs" },
    shared: ["a.js", "b.js"], onlyA: [], onlyB: [], lines: 1500,
  }]);
});

test("near-equal lists pair from 80% shared lines on, and only up to 4,400 lines", () => {
  const near = (shared, onlyA, onlyB = 0) => scopeOf(
    { architecture: [["s.js", "a.js"]], bugs: [["b.js", "s.js"]] }, { "s.js": shared, "a.js": onlyA, "b.js": onlyB });
  assert.deepEqual(keys(near(800, 150, 50)), ["architecture+bugs"]);
  assert.deepEqual(keys(near(799, 150, 51)), []);
  assert.deepEqual(keys(near(4000, 200, 200)), ["architecture+bugs"]);
  assert.deepEqual(keys(near(4000, 200, 201)), []);
  const [pair] = pairShards(near(800, 150, 50));
  assert.deepEqual([pair.shared, pair.onlyA, pair.onlyB, pair.lines], [["s.js"], ["a.js"], ["b.js"], 1000]);
});

test("identical lists pair whatever their size", () => {
  assert.deepEqual(keys(scopeOf({ "fe-be": [["a.js"]], bugs: [["a.js"]] }, { "a.js": 12000 })), ["fe-be+bugs"]);
});

test("the highest shared ratio wins, and a shard is in one pair at most", () => {
  // architecture-1of2 (s, t, u) shares 850 of 1,000 lines with fe-be (s, t, x) and 900 of 1,000 with bugs (s, u, y).
  const scope = scopeOf(
    { architecture: [["s.js", "t.js", "u.js"], ["z.js"]], "fe-be": [["s.js", "t.js", "x.js"]], bugs: [["s.js", "u.js", "y.js"]] },
    { "s.js": 800, "t.js": 50, "u.js": 100, "x.js": 50, "y.js": 50, "z.js": 3000 },
  );
  assert.deepEqual(keys(scope), ["architecture-1of2+bugs"]);
});

test("the same list in all three dimensions pairs the first two and leaves bugs alone", () => {
  assert.deepEqual(keys(scopeOf({ architecture: [["a.js"]], "fe-be": [["a.js"]], bugs: [["a.js"]] }, { "a.js": 10 })), ["architecture+fe-be"]);
});

test("at the same ratio the candidate with more shared lines goes first", () => {
  // bugs could take either shard of architecture's or fe-be's list at ratio 0.9; the larger one is fe-be's.
  const scope = scopeOf(
    { architecture: [["s.js", "a.js"]], "fe-be": [["s.js", "t.js", "f.js"]], bugs: [["s.js", "t.js"]] },
    { "s.js": 900, "t.js": 90, "a.js": 10, "f.js": 110 },
  );
  assert.equal(990 / 1100, 900 / 1000);
  assert.deepEqual(keys(scope), ["fe-be+bugs"]);
});

test("pairs come in dimension order, then shard order, of their first half", () => {
  const scope = scopeOf(
    { bugs: [["c.js"], ["b.js"], ["a.js"]], "fe-be": [["c.js"]], architecture: [["a.js"], ["b.js"]] }, { "a.js": 10, "b.js": 500, "c.js": 900 });
  assert.deepEqual(keys(scope), ["architecture-1of2+bugs-3of3", "architecture-2of2+bugs-2of3", "fe-be+bugs-1of3"]);
});

test("nothing pairs: one dimension, empty lists, unmeasured files, another dimension, no ledger, the quick tier", () => {
  const lines = { "a.js": 100 };
  assert.deepEqual(keys(scopeOf({ bugs: [["a.js"], ["a.js"]] }, lines)), []);
  assert.deepEqual(keys(scopeOf({ architecture: [[]], bugs: [[]] }, lines)), []);
  assert.deepEqual(keys(scopeOf({ architecture: [], bugs: [] }, lines)), []);
  assert.deepEqual(keys(scopeOf({ architecture: [[]], bugs: [["x.js"]] }, lines)), []);
  assert.deepEqual(keys(scopeOf({ architecture: [["y.js"]], bugs: [["x.js"]] }, lines)), []);
  assert.deepEqual(keys(scopeOf({ security: [["a.js"]], bugs: [["a.js"]] }, lines)), []);
  assert.deepEqual(keys(scopeOf({ architecture: null, bugs: [["a.js"]] }, lines)), []);
  assert.deepEqual(keys(scopeOf({ architecture: [["a.js"]], bugs: [["a.js"]] }, lines, "quick")), []);
});

test("the pairs do not depend on the key order of scope.dims", () => {
  const lists = { architecture: [["a.js"], ["b.js"]], "fe-be": [["a.js"], ["b.js"]], bugs: [["b.js"], ["a.js"]] };
  const lines = { "a.js": 100, "b.js": 100 };
  const reversed = Object.fromEntries(Object.entries(lists).reverse());
  assert.deepEqual(pairShards(scopeOf(reversed, lines)), pairShards(scopeOf(lists, lines)));
});

test("ownPaths names what a half leaves out; pairOf describes two named shards, or null for one the scope does not have", () => {
  const scope = scopeOf({ architecture: [["s.js", "a.js"], ["z.js"]], bugs: [["b.js", "s.js"]] }, { "s.js": 800, "a.js": 50, "b.js": 50, "z.js": 1 });
  const pair = pairOf(scope, "architecture-1of2", "bugs");
  assert.deepEqual([...ownPaths(pair, "a")], ["b.js"]);
  assert.deepEqual([...ownPaths(pair, "b")], ["a.js"]);
  assert.deepEqual(pair, pairShards(scope)[0]);
  for (const [a, b] of [["architecture-3of3", "bugs"], ["architecture", "bugs"], ["architecture-1of2", "docs"], ["bugs", "bugs"]]) {
    assert.equal(pairOf(scope, a, b), null, `${a}+${b}`);
  }
});

test("splitKey and parseKey read plain and pair keys", () => {
  assert.deepEqual(splitKey("architecture-1of3+fe-be-1of2"), ["architecture-1of3", "fe-be-1of2"]);
  assert.deepEqual(splitKey("bugs"), ["bugs"]);
  assert.deepEqual(splitKey("architecture-1of3+fe-be-1of2").map(parseKey), [{ dim: "architecture", k: 1 }, { dim: "fe-be", k: 1 }]);
  assert.deepEqual(parseKey("docs"), { dim: "docs", k: null });
  for (const bad of ["a+b+c", "+bugs", "bugs+", "bugs-1of2+bugs-2of2"]) assert.throws(() => splitKey(bad), /dispatch key/, bad);
});
