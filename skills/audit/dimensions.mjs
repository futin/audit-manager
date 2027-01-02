// dimensions.mjs — the skill's dimension list, mirroring references/dimensions.md (the auditors' contract, which stays the source of truth for what each
// dimension covers) for every dimension but the script ones, which have no section there: no auditor reads for them. A leaf with no imports, so the board
// can load it without pulling in the census.

// "runtime" exists because a deep audit once graded db C and missed 8 production issues (unbounded WAL, uncached 40 s reads, whole-table backfill): no
// dimension owned runtime behaviour and auditors judged cost at fixture size, so the census gives db/runtime the data scale (db.dataFiles) to judge against.

/** Every dimension, in the report's order (SKILL.md §4 "Rank"). */
export const DIMENSIONS = ["architecture", "fe-be", "db", "runtime", "tests", "docs", "bugs", "security", "dependencies"];
/** A dimension's place in `DIMENSIONS`. A name it does not hold (from a record of another version) ranks after all of them. */
export const dimensionRank = (dim) => {
  const at = DIMENSIONS.indexOf(dim);
  return at < 0 ? DIMENSIONS.length : at;
};
/** `dims` in the report's order, each once; names `DIMENSIONS` does not hold come last, in the order given. */
export const inDimensionOrder = (dims) => [...new Set(dims)].sort((a, b) => dimensionRank(a) - dimensionRank(b));
/**
 * Dimensions whose deep rule greps the whole repo; their scope is all source plus fixed sets, and `hits` are the files they must read. An unmatched file
 * counts as reviewed once it was listed, but never as read. Only `db` is left: in `runtime` and `security` that kept the read share of a fully reviewed repo
 * below the firm threshold, and a missing authorization check or a blocked main thread holds no keyword, so both read their whole scope.
 */
export const GREP_DIMENSIONS = ["db"];
/**
 * Dimensions that re-read an unchanged file whole because something it imports, tests or documents changed: that can break the file's behaviour, its test or
 * its doc. It cannot change the file's place in the architecture, its side of the client/server contract or its own security, which the changed file's own
 * review covers, so those dimensions leave the file to the sample.
 */
export const DEPENDENTS_DIMENSIONS = ["db", "runtime", "tests", "docs", "bugs"];
/**
 * Dimensions a script measures whole, with no auditor: no dispatch file, no shards, no coverage-ledger entries. Editing dimensions.md to describe one would
 * change the rubric hash every ledger entry stores and force a full re-read of every repo, so SKILL.md describes them instead.
 */
export const SCRIPT_DIMENSIONS = ["dependencies"];
export const isScriptDim = (dim) => SCRIPT_DIMENSIONS.includes(dim);

/** The `reason` scope.json gives a dimension of a quick run. It is stored in the run record and printed in the report. */
export const QUICK_TIER = "quick tier";

/** The tier of the run a scope.json plans: its `tier`, or for one written before that field existed, "quick" when any dimension carries the quick reason. */
export const tierOf = (scope) => scope.tier ?? (Object.values(scope.dims).some((d) => d.reason === QUICK_TIER) ? "quick" : "deep");

/** Whether scope.json's `dims` are a `--full` run's: every dimension an auditor read was `requested`. A run of only script dimensions is not one. */
export function isFullRun(dims) {
  const audited = Object.entries(dims).filter(([dim]) => !isScriptDim(dim));
  return audited.length > 0 && audited.every(([, d]) => d.reason === "requested");
}
