// The provisional-score rule, the board's twin of `skills/improve/read-share.mjs` (shared/ and skills/ import nothing from each other): keep the two in step.
// `test/client/provisional.test.ts` runs both over every share and threshold and fails when they disagree.

/**
 * The share as the whole percent the board shows: rounded to per-mille first (kills float drift), then floored.
 * `shownPct(0.7996)` is 80 and `shownPct(0.7994)` is 79, so the label and `isProvisional` agree at the edge.
 */
export const shownPct = (share: number): number => Math.floor(Math.round(share * 1000) / 10);

// Why: a high score over a thin read only means the unread files were not looked at. The share is compared as an integer per-mille, so the gate and
// the label (shownPct) are derived from the same rounding and cannot disagree.
/** True when the score is provisional: no read share recorded, or its per-mille is under `firmPct` * 10. */
export const isProvisional = (share: number | null, firmPct: number): boolean => share === null || Math.round(share * 1000) < firmPct * 10;
