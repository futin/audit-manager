// The provisional-score rule: a dimension's score is provisional when too little of it was actually read. Built-ins only.
// The board's twin is `shared/provisional.ts` (shared/ and skills/ import nothing from each other): keep the two in step. `test/client/provisional.test.ts`
// runs both over every share and threshold and fails when they disagree.

/** The default firm threshold, in whole percent of the dimension's coverage-ledger read share. */
export const DEFAULT_READ_PCT = 80;

/** The share as the whole percent the board shows: rounded to per-mille first (kills float drift), then floored. */
export const shownPct = (share) => Math.floor(Math.round(share * 1000) / 10);

// Why: a high score over a thin read only means the unread files were not looked at. The share is compared as an integer per-mille, so the gate and
// the board's label (shownPct) are derived from the same rounding and cannot disagree at the edge.
/** True when the score is provisional: no read share recorded, or its per-mille is under `firmPct` * 10. */
export const isProvisional = (share, firmPct) => share === null || Math.round(share * 1000) < firmPct * 10;

/** `run.dimensions[dim].buckets.readShare` when it is a finite number, else null. */
export function dimReadShare(run, dim) {
  const share = run?.dimensions?.[dim]?.buckets?.readShare;
  return typeof share === "number" && Number.isFinite(share) ? share : null;
}
