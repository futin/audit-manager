// dimensions.mjs — the skill's dimension list, mirroring references/dimensions.md (the auditors' contract, which stays the source of truth for what each
// dimension covers). A leaf with no imports, so the board can load it without pulling in the census.

// "runtime" exists because a deep audit once graded db C and missed 8 production issues (unbounded WAL, uncached 40 s reads, whole-table backfill): no
// dimension owned runtime behaviour and auditors judged cost at fixture size, so the census gives db/runtime the data scale (db.dataFiles) to judge against.

/** Every dimension, in the report's order (SKILL.md §4 "Rank"). */
export const DIMENSIONS = ["architecture", "fe-be", "db", "runtime", "tests", "docs", "bugs", "security"];
/** Dimensions whose deep rule greps the whole repo; their scope is all source plus fixed sets, and `hits` are the files they must read. */
export const GREP_DIMENSIONS = ["db", "runtime", "security"];
