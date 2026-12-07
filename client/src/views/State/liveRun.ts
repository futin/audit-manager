import type { Box, RunView } from '../../../../shared/types';

const LIVE_STATES: Box['state'][] = ['starting', 'waiting', 'auditing', 'improving'];

/** A box of a run that is still going: the ended ones (reached, failed, opened, ...) do not hold the repo. */
export const isLive = (b: Box | null | undefined): b is Box => !!b && LIVE_STATES.includes(b.state);

/** The `run-live` message: what a greyed Run says on hover (board-run spec §5, §8). Null when nothing is live. `<what>` is the server's; `A run` only
 *  guards a server that sends `live` without it. */
export function runLiveNote(view: RunView | null): string | null {
  return view?.live ? `${view.what ?? 'A run'} is running on this repo: one run at a time` : null;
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
