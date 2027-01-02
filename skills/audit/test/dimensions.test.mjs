import assert from "node:assert/strict";
import { test } from "node:test";

import { DIMENSIONS, dimensionRank, inDimensionOrder } from "../dimensions.mjs";

test("dimensionRank is the place in DIMENSIONS, and an unknown name ranks after every one of them", () => {
  assert.deepEqual(DIMENSIONS.map(dimensionRank), DIMENSIONS.map((_, i) => i));
  assert.equal(dimensionRank("performance"), DIMENSIONS.length);
  assert.equal(dimensionRank(undefined), DIMENSIONS.length);
});

test("inDimensionOrder puts unknown names last in the order given, drops duplicates and leaves its input alone", () => {
  const given = ["zzz", "security", "bugs", "aaa", "bugs"];
  assert.deepEqual(inDimensionOrder(given), ["bugs", "security", "zzz", "aaa"]);
  assert.deepEqual(given, ["zzz", "security", "bugs", "aaa", "bugs"]);
});
