import assert from "node:assert/strict";
import { test } from "node:test";
import { buildShards, fileCost, pickReadSet } from "../budget.mjs";

const repeat = (n, size) => Array(n).fill(size);
function fixture({ changed = [], dependents = [], unread = [], stale = [], samplePool = [] }) {
  const lines = {};
  let i = 0;
  function files(sizes) {
    return sizes.map((size) => {
      const rel = "f" + String(++i).padStart(3, "0");
      lines[rel] = size;
      return rel;
    });
  }
  return {
    lines, changed: files(changed), dependents: files(dependents), unread: files(unread), stale: files(stale), samplePool: files(samplePool),
  };
}

test("cost caps huge files and excludes non-hits, empty and missing files", () => {
  const lines = { huge: 13000, hit: 9000, other: 9000, empty: 0 };
  assert.deepEqual(["huge", "empty", "missing"].map((f) => fileCost(f, { lines })), [6000, 0, 0]);
  const grep = { lines, grep: true, hits: new Set(["hit"]) };
  assert.deepEqual(["hit", "other"].map((f) => fileCost(f, grep)), [6000, 0]);
  assert.deepEqual(buildShards({ files: [], lines }), []);
});

for (const [waiting, deps, backfill] of [[5, 5, 3], [1, 7, 1]]) {
  test("reserve and return unused lines with " + waiting + " unread", () => {
    const input = fixture({ changed: repeat(10, 2000), dependents: repeat(10, 2000), unread: repeat(waiting, 2000) });
    const result = pickReadSet(input);
    assert.deepEqual(result.changed, input.changed);
    assert.deepEqual(result.dependents, input.dependents.slice(0, deps));
    assert.deepEqual(result.unread, input.unread.slice(0, backfill));
    assert.deepEqual(result.deferred, [...input.dependents.slice(deps), ...input.unread.slice(backfill)]);
  });
}

for (const [name, sizes, count] of [
  ["no reserve without backfill", repeat(20, 2000), 18],
  ["exact ceiling", repeat(6, 6000), 6],
  ["fill final shard", [...repeat(5, 6000), 5000, 1000], 7],
  ["never skip ahead", [...repeat(5, 6000), 5000, 2000, 500], 6],
  ["fragmentation gives back last pick", repeat(7, 3500), 6],
]) {
  test(name, () => {
    const input = fixture({ changed: sizes });
    if (sizes[0] === 3500) input.changed.reverse();
    const result = pickReadSet(input);
    assert.deepEqual(result.changed, input.changed.slice(0, count).sort());
    assert.deepEqual(result.deferred, input.changed.slice(count).sort());
    assert.equal(result.shards.length, 6);
  });
}

test("huge file sits alone and costs one shard", () => {
  const input = fixture({ changed: [13000, 1000] });
  assert.deepEqual(pickReadSet(input).shards, [["f001"], ["f002"]]);
  assert.equal(input.changed.reduce((sum, f) => sum + fileCost(f, input), 0), 7000);
});

test("sample includes crossing file unless cost or fragmentation blocks it", () => {
  for (const [pool, n] of [[repeat(10, 100), 2], [[5], 1], [[], 0]]) {
    const input = fixture({ samplePool: pool });
    assert.deepEqual(pickReadSet(input).sample, input.samplePool.slice(0, n));
  }
  for (const changed of [[...repeat(5, 6000), 5900], repeat(6, 5900)]) {
    const input = fixture({ changed, samplePool: [200] });
    const result = pickReadSet(input);
    assert.deepEqual(result.sample, []);
    assert.deepEqual(result.skipped, input.samplePool);
    assert.deepEqual(result.deferred, []);
  }
});

test("grep charges hits only and samples non-hits by lines in shard one", () => {
  const input = fixture({ changed: [...repeat(7, 6000), ...repeat(50, 1000)], samplePool: repeat(20, 100) });
  const result = pickReadSet({ ...input, grep: true, hits: new Set(input.changed.slice(0, 7)) });
  assert.deepEqual(result.deferred, ["f007"]);
  assert.deepEqual(result.sample, input.samplePool.slice(0, 3));
  assert.deepEqual(result.skipped, input.samplePool.slice(3));
  assert.deepEqual(result.shards[0], ["f001", ...input.changed.slice(7), ...result.sample]);
  assert.equal(result.shards.length, 6);
  assert.deepEqual(buildShards({ ...input, files: ["f008"], grep: true, hits: new Set() }), [["f008"]]);
});

test("seeded fixtures partition scope deterministically within both budgets", () => {
  let seed = 42;
  const rand = (n) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n);
  const sizes = () => Array.from({ length: rand(31) }, () => rand(15001));
  for (let i = 0; i < 200; i++) {
    const input = fixture({ changed: sizes(), dependents: sizes(), unread: sizes(), stale: sizes(), samplePool: sizes() });
    const result = pickReadSet(input);
    assert.deepEqual(pickReadSet(input), result);
    const { changed, dependents, unread, stale, sample, skipped, deferred, shards } = result;
    const picked = [...changed, ...dependents, ...unread, ...stale, ...sample];
    assert.deepEqual(shards.flat().sort(), picked.sort());
    assert.deepEqual([...picked, ...skipped, ...deferred].sort(), Object.keys(input.lines).sort());
    assert.ok(shards.length <= 6);
    assert.ok(picked.reduce((n, f) => n + Math.min(input.lines[f], 6000), 0) <= 36000);
    for (const shard of shards) assert.ok(shard.length === 1 || shard.reduce((n, f) => n + input.lines[f], 0) <= 6000);
  }
});
