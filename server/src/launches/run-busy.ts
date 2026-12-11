/** The run view's `busy` block and every run-live sentence the board speaks (the `run-live` launch gate and the greyed Run hovers use the same words, so
 *  they never disagree). Pure: the holders come from the skill's `isRepoBusy`, and its per-dimension sentence (`oneRunPerDimension`) is passed in, so this
 *  file imports nothing from the skill. */
import type { RunBusy } from '../../../shared/types';

/** One live run holding the repo, as `isRepoBusy` lists it. */
export type Holder = { what: string; dims: string[]; launchId?: string; loopId?: string };

const names = (holders: Holder[]): string[] => (holders.length === 0 ? ['A run'] : holders.map((h) => h.what));
const are = (n: number) => (n === 1 ? 'is' : 'are');

/** Why a whole-repo run (and the Run button, when nothing can start) waits: every holder, named. */
export function repoBusyText(holders: Holder[]): string {
  const list = names(holders);
  return `${list.join(', ')} ${are(list.length)} running on this repo: a whole-repo run waits until nothing runs`;
}

/** Why a launch of several dimensions waits: one audit of several dimensions at a time. */
export const severalText = (what: string): string => `${what} is running on this repo: one audit of several dimensions at a time`;

/** Why a live run cannot be dismissed. */
export const dismissText = (what: string): string => `${what} is still running: only a run that has stopped can be dismissed`;

/** The first holder that claims more than one dimension, in `holders` order. */
export const severalHolder = (holders: Holder[]): Holder | null => holders.find((h) => h.dims.length > 1) ?? null;

export type BusyInput = {
  live: boolean;
  holders: Holder[];
  dimensions: readonly string[];
  applicable: readonly string[];
  perDim: (busy: { holders: Holder[] }, dims: string[]) => string;
};

/** `busy.repo` is non-null exactly when `live`; `dims` has one entry per applicable dimension some holder claims (DIMENSIONS order); `several` names the
 *  multi-dimension holder, if any. A view that is not live says nothing, whatever the gate found. */
export function busyOf(input: BusyInput): RunBusy {
  if (!input.live) return { repo: null, dims: {}, several: null };
  const dims: Record<string, string> = {};
  for (const d of input.dimensions) {
    if (!input.applicable.includes(d)) continue;
    const claiming = input.holders.filter((h) => h.dims.includes(d));
    if (claiming.length > 0) dims[d] = input.perDim({ holders: claiming }, [d]);
  }
  const several = severalHolder(input.holders);
  return { repo: repoBusyText(input.holders), dims, several: several ? severalText(several.what) : null };
}
