import type { Box, RunView } from '../../../../shared/types';

const LIVE_STATES: Box['state'][] = ['starting', 'waiting', 'auditing', 'improving'];

/** A box of a run that is still going: the ended ones (reached, failed, opened, ...) do not hold the repo. */
export const isLive = (b: Box | null | undefined): b is Box => !!b && LIVE_STATES.includes(b.state);

/**
 * Whether a launch the server never confirmed was taken, read off the run view held before the POST and the one after: every dimension of its claim
 * (`launchClaim`) is busy now and was free before, or, for a whole-repo claim (null), a run is live now and none was. With no view before (the read on open
 * failed) the board cannot tell, so the answer is no.
 */
export function launchTaken(claim: string[] | null, before: RunView | null | undefined, after: RunView): boolean {
  if (!before) return false;
  if (claim === null) return after.live && !before.live;
  return claim.every((d) => d in after.busy.dims && !(d in before.busy.dims));
}

/** A run's time as the box shows it: whole minutes ("24 min", "1 h 5 min"), "<1 min" under one; null without a start. `to` is the ended boxes’ stop. */
export function elapsedText(from: string | null, to: string | null, now: number): string | null {
  if (!from) return null;
  const start = Date.parse(from);
  const stop = to ? Date.parse(to) : now;
  if (Number.isNaN(start) || Number.isNaN(stop)) return null;
  const min = Math.max(0, Math.floor((stop - start) / 60_000));
  if (min < 1) return '<1 min';
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ''}`;
}
