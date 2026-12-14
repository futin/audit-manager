// The provisional-score rule: a dimension's score is provisional when too little of it was actually read. Built-ins only.

/** The default firm threshold, in whole percent of the dimension's coverage-ledger read share. */
export const DEFAULT_READ_PCT = 80;

/** The share as the whole percent the board shows: floored, with a nudge so 0.29 * 100 (28.999...) still reads 29. */
export const shownPct = (share) => Math.floor(share * 100 + 1e-9);

// Why: a high score over a thin read only means the unread files were not looked at. Comparing the shown whole percent, not the raw share, keeps the
// board's label and this gate from disagreeing at the edge (a "57%" dimension must be firm at a 57 threshold).
/** True when the score is provisional: no read share recorded, or its shown percent is under `firmPct`. */
export const isProvisional = (share, firmPct) => share === null || shownPct(share) < firmPct;

/** `run.dimensions[dim].buckets.readShare` when it is a finite number, else null. */
export function dimReadShare(run, dim) {
  const share = run?.dimensions?.[dim]?.buckets?.readShare;
  return typeof share === "number" && Number.isFinite(share) ? share : null;
}
