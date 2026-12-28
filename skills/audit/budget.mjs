export const SHARD_TARGET_LINES = 4000;
export const MAX_SHARDS = 9;
export const CEILING_LINES = MAX_SHARDS * SHARD_TARGET_LINES;
export const BACKFILL_RESERVE_LINES = 6000;
export const SAMPLE_FRACTION = 0.15;
/**
 * The bytes of a docs file that count as one line of its budget. Prose lines run long (79 bytes on average), so by line count a docs shard held about 1.5
 * times the text of any other. 52 is the mean `Read` line of the other dimensions over the 6 deep runs of 2026-12-24 to 12-27; a full shard is then about
 * 208 KB.
 */
export const DOCS_BYTES_PER_LINE = 52;

/** The buckets an auditor is handed, in the order a file is looked up in them. */
export const DISPATCHED_BUCKETS = Object.freeze(["changed", "dependents", "unread", "stale", "sample"]);
/** Every bucket of a deep dimension: the dispatched ones, then what is left for a later run. `PLAN_BUCKETS` in shared/coverage.ts is the board's copy. */
export const PLAN_BUCKETS = Object.freeze([...DISPATCHED_BUCKETS, "deferred", "skipped"]);

const nonHit = (rel, { grep, hits }) => grep && !hits.has(rel);

/** `{ <rel>: n }`: the lines each docs file is charged as, its bytes over `DOCS_BYTES_PER_LINE` rounded up, never less than the lines it has. */
export function docsLines(files, lines, bytes) {
  return Object.fromEntries(files.map((rel) => [rel, Math.max(lines[rel] ?? 0, Math.ceil((bytes[rel] ?? 0) / DOCS_BYTES_PER_LINE))]));
}

export function fileCost(rel, scope) {
  return nonHit(rel, scope) ? 0 : Math.min(scope.lines[rel] ?? 0, SHARD_TARGET_LINES);
}

// Keep paths contiguous. Use uncapped lines here so even a zero-line file cannot join an oversized file.
// The caller trims the pick order if packing needs more than MAX_SHARDS.
export function buildShards(scope) {
  const shards = [];
  const extra = [];
  let used = 0;
  for (const rel of [...scope.files].sort()) {
    if (nonHit(rel, scope)) {
      extra.push(rel);
      continue;
    }
    const size = scope.lines[rel] ?? 0;
    if (!shards.length || used + size > SHARD_TARGET_LINES) {
      shards.push([]);
      used = 0;
    }
    shards.at(-1).push(rel);
    used += size;
  }
  if (extra.length) shards[0] = (shards[0] ?? []).concat(extra);
  return shards;
}

export function pickReadSet(scope) {
  const out = Object.fromEntries(PLAN_BUCKETS.map((bucket) => [bucket, []]));
  const picks = [];
  const extras = [];
  let used = 0;

  function queue(keys) {
    const pending = [];
    for (const key of keys) {
      for (const rel of scope[key]) {
        if (nonHit(rel, scope)) {
          extras.push(rel);
          out[key].push(rel);
        } else pending.push({ key, rel });
      }
    }
    return pending;
  }

  function take(item, limit) {
    const cost = fileCost(item.rel, scope);
    if (used + cost > limit) return false;
    used += cost;
    picks.push(item);
    return true;
  }

  function pass(items, limit) {
    const stop = items.findIndex((item) => !take(item, limit));
    return stop < 0 ? [] : items.slice(stop);
  }

  const urgent = queue(["changed", "dependents"]);
  const backfill = queue(["unread", "stale"]);
  const pending = pass(urgent, CEILING_LINES - (backfill.length ? BACKFILL_RESERVE_LINES : 0));
  const remaining = pass(backfill, CEILING_LINES).concat(pass(pending, CEILING_LINES));
  out.deferred = remaining.map(({ rel }) => rel);

  const target = scope.samplePool.reduce((sum, rel) => sum + (scope.lines[rel] ?? 0), 0) * SAMPLE_FRACTION;
  let sampled = 0;
  for (const rel of scope.samplePool) {
    if (sampled >= target || !take({ key: "sample", rel }, CEILING_LINES)) break;
    sampled += scope.lines[rel] ?? 0;
  }

  let shards;
  for (;;) {
    const files = extras.concat(picks.map(({ rel }) => rel));
    shards = buildShards({ ...scope, files });
    if (shards.length <= MAX_SHARDS) break;
    const { key, rel } = picks.pop();
    if (key !== "sample") out.deferred.push(rel);
  }
  for (const { key, rel } of picks) out[key].push(rel);
  out.skipped = scope.samplePool.slice(out.sample.length);
  for (const list of Object.values(out)) list.sort();
  return { ...out, shards };
}
