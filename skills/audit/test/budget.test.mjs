import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CEILING_LINES, DOCS_BYTES_PER_LINE, MAX_SHARDS, SHARD_TARGET_LINES, buildShards, docsLines, fileCost, pickReadSet,
} from "../budget.mjs";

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

test("budget constants: 4,000-line shards, nine of them, so the per-dimension ceiling stays 36,000", () => {
  assert.deepEqual([SHARD_TARGET_LINES, MAX_SHARDS, CEILING_LINES], [4000, 9, 36000]);
});

test("cost caps huge files and excludes non-hits, empty and missing files", () => {
  const lines = { huge: 10000, hit: 9000, other: 9000, empty: 0 };
  assert.deepEqual(["huge", "empty", "missing"].map((f) => fileCost(f, { lines })), [4000, 0, 0]);
  const grep = { lines, grep: true, hits: new Set(["hit"]) };
  assert.deepEqual(["hit", "other"].map((f) => fileCost(f, grep)), [4000, 0]);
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

test("backfill picks every unread file before any stale one", () => {
  const input = fixture({ unread: repeat(5, 4000), stale: repeat(8, 4000) });
  const result = pickReadSet(input);
  assert.deepEqual(result.unread, input.unread);
  assert.deepEqual(result.stale, input.stale.slice(0, 4));
  assert.deepEqual(result.deferred, input.stale.slice(4));
});

for (const [name, sizes, count] of [
  ["no reserve without backfill", repeat(20, 2000), 18],
  ["exact ceiling", repeat(9, 4000), 9],
  ["ceiling defers the tenth file", repeat(10, 4000), 9],
  ["fill final shard", [...repeat(8, 4000), 3000, 1000], 10],
  ["never skip ahead", [...repeat(8, 4000), 3000, 2000, 500], 9],
  ["fragmentation gives back last pick", repeat(10, 3500), 9],
]) {
  test(name, () => {
    const input = fixture({ changed: sizes });
    if (sizes[0] === 3500) input.changed.reverse();
    const result = pickReadSet(input);
    assert.deepEqual(result.changed, input.changed.slice(0, count).sort());
    assert.deepEqual(result.deferred, input.changed.slice(count).sort());
    assert.equal(result.shards.length, 9);
  });
}

test("buildShards packs nine 4,000-line files into nine shards, and lets a 3,000 and a 1,000 share the last", () => {
  for (const sizes of [repeat(9, 4000), [...repeat(8, 4000), 3000, 1000]]) {
    const input = fixture({ changed: sizes });
    const shards = buildShards({ ...input, files: input.changed });
    assert.equal(shards.length, 9);
    if (sizes.length === 10) assert.deepEqual(shards.at(-1), input.changed.slice(8));
  }
});

test("huge file sits alone and costs one shard", () => {
  const input = fixture({ changed: [10000, 1000] });
  assert.deepEqual(pickReadSet(input).shards, [["f001"], ["f002"]]);
  assert.equal(input.changed.reduce((sum, f) => sum + fileCost(f, input), 0), 5000);
});

test("docs charge: a doc's bytes over 52, rounded up, and never less than its lines", () => {
  assert.equal(DOCS_BYTES_PER_LINE, 52);
  assert.deepEqual(docsLines(["a.md"], { "a.md": 100 }, { "a.md": 10400 }), { "a.md": 200 });
  assert.deepEqual(docsLines(["short.md"], { "short.md": 100 }, { "short.md": 2000 }), { "short.md": 100 });
  assert.deepEqual(docsLines(["up.md"], { "up.md": 1 }, { "up.md": 53 }), { "up.md": 2 });
  assert.deepEqual(docsLines(["empty.md"], { "empty.md": 0 }, { "empty.md": 0 }), { "empty.md": 0 });
  assert.deepEqual(docsLines(["unsized.md"], { "unsized.md": 70 }, {}), { "unsized.md": 70 });
  assert.deepEqual(docsLines(["a.md"], { "a.md": 1, "other.ts": 9 }, { "a.md": 1, "other.ts": 900 }), { "a.md": 1 }, "only the files asked for");
});

test("docs charge: six 1,000-line docs of 104,000 bytes fill three shards, where their line counts fill two", () => {
  const input = fixture({ unread: repeat(6, 1000) });
  const bytes = Object.fromEntries(input.unread.map((rel) => [rel, 104000]));
  assert.deepEqual(pickReadSet(input).shards.map((s) => s.length), [4, 2]);
  assert.deepEqual(pickReadSet({ ...input, lines: docsLines(input.unread, input.lines, bytes) }).shards.map((s) => s.length), [2, 2, 2]);
});

test("sample includes crossing file unless cost or fragmentation blocks it", () => {
  for (const [pool, n] of [[repeat(10, 100), 2], [[5], 1], [[], 0]]) {
    const input = fixture({ samplePool: pool });
    assert.deepEqual(pickReadSet(input).sample, input.samplePool.slice(0, n));
  }
  for (const changed of [[...repeat(8, 4000), 3900], repeat(9, 3900)]) {
    const input = fixture({ changed, samplePool: [200] });
    const result = pickReadSet(input);
    assert.deepEqual(result.sample, []);
    assert.deepEqual(result.skipped, input.samplePool);
    assert.deepEqual(result.deferred, []);
  }
});

test("grep charges hits only and samples non-hits by lines in shard one", () => {
  const input = fixture({ changed: [...repeat(10, 4000), ...repeat(50, 1000)], samplePool: repeat(20, 100) });
  const result = pickReadSet({ ...input, grep: true, hits: new Set(input.changed.slice(0, 10)) });
  assert.deepEqual(result.deferred, ["f010"]);
  assert.deepEqual(result.sample, input.samplePool.slice(0, 3));
  assert.deepEqual(result.skipped, input.samplePool.slice(3));
  assert.deepEqual(result.shards[0], ["f001", ...input.changed.slice(10), ...result.sample]);
  assert.equal(result.shards.length, 9);
  assert.deepEqual(buildShards({ ...input, files: ["f011"], grep: true, hits: new Set() }), [["f011"]]);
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
    assert.ok(shards.length <= 9);
    assert.ok(picked.reduce((n, f) => n + Math.min(input.lines[f], 4000), 0) <= 36000);
    for (const shard of shards) assert.ok(shard.length === 1 || shard.reduce((n, f) => n + input.lines[f], 0) <= 4000);
  }
});
