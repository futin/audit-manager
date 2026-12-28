// pairs.mjs — which two shards one auditor can read together (`/audit deep paired`), and the keys that name a shard or a pair of them.
//
// A key is a dispatch file's own suffix: `bugs`, or `bugs-2of3` when the dimension has several shards. A pair key is `<keyA>+<keyB>`, A first in DIMENSIONS
// order. Only architecture, fe-be and bugs pair: the other dimensions' lists do not bound what their auditors read. The pairs are a pure function of
// scope.json, which is written once per run, so a resumed run computes the same ones. No file access.
//
// Library: import { pairShards, pairOf, plannedShard, ownPaths, blockHeader, splitKey, parseKey } from "./pairs.mjs"

import { SHARD_TARGET_LINES } from "./budget.mjs";
import { DIMENSIONS, tierOf } from "./dimensions.mjs";

/** The dimensions whose shards may pair, in DIMENSIONS order. */
export const PAIR_DIMENSIONS = Object.freeze(DIMENSIONS.filter((dim) => ["architecture", "fe-be", "bugs"].includes(dim)));
/** The most lines two lists that differ may hold together. Lists of the same files have no limit: the pair reads no more than one auditor would. */
export const PAIR_MAX_LINES = Math.round(SHARD_TARGET_LINES * 1.1);

/** `{ dim, k }` of a dispatch key: `db-2of3` is dimension db, shard 2; a plain `docs` is the whole dimension (k null). */
export function parseKey(key) {
  const m = /^(.+)-(\d+)of(\d+)$/.exec(key);
  return m ? { dim: m[1], k: Number(m[2]) } : { dim: key, k: null };
}

/** The one or two plain keys of a `--dim` value. Throws on an empty part, more than two parts, or two parts of one dimension. */
export function splitKey(key) {
  const parts = String(key).split("+");
  if (parts.length > 2 || parts.includes("") || (parts.length === 2 && parseKey(parts[0]).dim === parseKey(parts[1]).dim)) {
    throw new Error(`not a dispatch key or a pair of them: ${key}`);
  }
  return parts;
}

/** The header line of a shard's block in a reply and in findings-raw.md. */
export const blockHeader = ({ dim, k, m }) => (m > 1 ? `### ${dim} · shard ${k}/${m}` : `### ${dim}`);

/** Every shard of `dim` in scope.json as `{ dim, k, m, key, paths }`; none for a dimension without planned shards. */
function shardsOf(scope, dim) {
  const shards = scope.dims?.[dim]?.shards ?? [];
  const m = shards.length;
  return shards.map((paths, i) => ({ dim, k: i + 1, m, key: m > 1 ? `${dim}-${i + 1}of${m}` : dim, paths }));
}

function describe(scope, a, b) {
  const inA = new Set(a.paths);
  const inB = new Set(b.paths);
  const shared = a.paths.filter((rel) => inB.has(rel));
  const onlyA = a.paths.filter((rel) => !inB.has(rel));
  const onlyB = b.paths.filter((rel) => !inA.has(rel));
  const size = (paths) => paths.reduce((n, rel) => n + (scope.lines?.[rel] ?? 0), 0);
  const half = ({ dim, k, m, key }) => ({ dim, k, m, key });
  const sharedLines = size(shared);
  return { pair: { key: `${a.key}+${b.key}`, a: half(a), b: half(b), shared, onlyA, onlyB, lines: sharedLines + size(onlyA) + size(onlyB) }, sharedLines };
}

/** The pair two shard keys make, in pairShards' shape whether or not they would pair, or null when scope.json has no such two shards. */
export function pairOf(scope, keyA, keyB) {
  const find = (key) => shardsOf(scope, parseKey(key).dim).find((s) => s.key === key);
  const a = find(keyA);
  const b = find(keyB);
  return a && b && a.dim !== b.dim ? describe(scope, a, b).pair : null;
}

/**
 * The shard a plain key names as `{ dim, k, m, key }`, or null when scope.json plans no such shard. A dimension whose shards the ledger did not plan (the quick
 * tier, a fallback by directory, an empty scope) is split by hand if at all, so there a numbered key brings its own `m`.
 */
export function plannedShard(scope, key) {
  const { dim } = parseKey(key);
  if (!Object.hasOwn(scope.dims ?? {}, dim)) return null;
  if (scope.dims[dim]?.shards?.length) {
    const found = shardsOf(scope, dim).find((s) => s.key === key);
    return found ? { dim, k: found.k, m: found.m, key } : null;
  }
  if (key === dim) return { dim, k: 1, m: 1, key };
  const [k, m] = key.slice(dim.length + 1).split("of").map(Number);
  return !scope.dims[dim]?.shards && k >= 1 && k <= m ? { dim, k, m, key } : null;
}

/** The paths only the other half lists. Half `a` or `b` of `pair` was told not to judge them, so a read of one earns that half no credit. */
export function ownPaths(pair, half) {
  return new Set(half === "a" ? pair.onlyB : pair.onlyA);
}

/**
 * The pairs of a deep run's shards, in dimension order, then shard order, of their first half. Two shards may pair when they list the same files, or when at
 * least 80% of the lines of both lists together are shared and those lines are at most PAIR_MAX_LINES. The best shared ratio is taken first, then the most
 * shared lines, then the earlier shards; each shard is in one pair at most.
 * @param {object} scope a parsed scope.json
 * @returns {{ key: string, a: { dim: string, k: number, m: number, key: string }, b: { dim: string, k: number, m: number, key: string },
 *   shared: string[], onlyA: string[], onlyB: string[], lines: number }[]}
 */
export function pairShards(scope) {
  if (tierOf(scope) !== "deep") return [];
  const shards = PAIR_DIMENSIONS.flatMap((dim) => shardsOf(scope, dim)).filter((s) => s.paths.length);
  const candidates = [];
  shards.forEach((a, i) => shards.forEach((b, j) => {
    if (j <= i || a.dim === b.dim) return;
    const { pair, sharedLines } = describe(scope, a, b);
    const same = !pair.onlyA.length && !pair.onlyB.length;
    // Whole numbers only: 0.8 and 1.1 have no exact binary value, and the limits are inclusive.
    if (!same && (pair.lines === 0 || pair.lines > PAIR_MAX_LINES || sharedLines * 5 < pair.lines * 4)) return;
    candidates.push({ pair, i, j, sharedLines, ratio: same ? 1 : sharedLines / pair.lines });
  }));
  // `shards` is in dimension and shard order, so its indexes break the last ties.
  candidates.sort((x, y) => y.ratio - x.ratio || y.sharedLines - x.sharedLines || x.i - y.i || x.j - y.j);
  const taken = new Set();
  const picked = [];
  for (const c of candidates) {
    if (taken.has(c.i) || taken.has(c.j)) continue;
    taken.add(c.i).add(c.j);
    picked.push(c);
  }
  return picked.sort((x, y) => x.i - y.i).map((c) => c.pair);
}
