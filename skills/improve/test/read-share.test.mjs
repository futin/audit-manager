import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_READ_PCT, dimReadShare, isProvisional, shownPct } from "../read-share.mjs";

test("isProvisional: the share shown as a whole percent is compared with the firm threshold", () => {
  const rows = [
    [0.35, 80, true],
    [0.8, 80, false],
    [0.799, 80, true],
    [1, 100, false],
    [0.999, 100, true],
    [null, 80, true],
    [0, 60, true],
    [0.29, 29, false],
    [0.57, 57, false],
    [0.58, 58, false],
    [0.7996, 80, false],
    [0.7994, 80, true],
  ];
  for (const [share, pct, want] of rows) assert.equal(isProvisional(share, pct), want, `${share} @ ${pct}`);
});

test("shownPct floors to a whole percent without float drift", () => {
  for (const [share, want] of [[0.35, 35], [0.799, 79], [0.29, 29], [0.57, 57], [1, 100], [0.7996, 80], [0.7994, 79]]) assert.equal(shownPct(share), want, String(share));
});

test("dimReadShare reads buckets.readShare, else null", () => {
  assert.equal(dimReadShare({ dimensions: { docs: { buckets: { readShare: 0.35 } } } }, "docs"), 0.35);
  assert.equal(dimReadShare({ dimensions: { docs: { score: 90 } } }, "docs"), null);
  assert.equal(dimReadShare({ dimensions: { docs: { buckets: { readShare: "x" } } } }, "docs"), null);
  assert.equal(dimReadShare({ dimensions: {} }, "docs"), null);
  assert.equal(dimReadShare({}, "docs"), null);
});

test("DEFAULT_READ_PCT is 80", () => assert.equal(DEFAULT_READ_PCT, 80));
