// pct.mjs — whole-number percentages as the tests-sync checker counts and prints them. A leaf, so census-findings.mjs can print one without loading the checker.

/** Whole-number percentage, floored; `null` when `found` is 0 (nothing executable has no percentage). */
export function pct(hit, found) {
  return found > 0 ? Math.floor((100 * hit) / found) : null;
}

/** `"79%"`, or `"n/a"` when there is nothing to measure. */
export function fmtPct(hit, found) {
  const p = pct(hit, found);
  return p === null ? "n/a" : `${p}%`;
}
