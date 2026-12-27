import type { StateData } from './StateView';

/** Input tokens one file costs an audit, as an estimate: the newest records put a deep run at roughly 100–140k input tokens per file read. */
export const TOKENS_PER_FILE = 120_000;

export type Estimate = {
  /** Files the run hands to the auditors; null when a selected dimension lacks the number (the tile reads "—"). */
  files: number | null;
  /** Files in the selected dimensions' scope; null when any is unknown. */
  total: number | null;
  /** Files changed since the dimensions were measured; null when any is unknown. */
  changed: number | null;
  /** `TOKENS_PER_FILE` × `files`; null with it. */
  tokens: number | null;
};

const sum = (xs: (number | null)[]): number | null => (xs.some((x) => x === null) ? null : xs.reduce<number>((n, x) => n + (x ?? 0), 0));

/**
 * What a Measure run would read, summed over the selected dimensions that already have a measurement (one never measured has no counts to add; Quick,
 * Deep and full are board-run spec §8's "Estimates"). Quick: in-scope counts. Deep: changed since + importers + the 15% sample + the backfill of files without
 * valid coverage (`StateCard.buckets`), at most the dimension's scope, because a changed file can be an unread one too; one dimension without those counts
 * (an imported record has none) leaves the files unknown. Deep with full: every file in scope. A script dimension (`scriptDims`) adds 0 files: no agent reads
 * any for it.
 */
export function estimate(state: StateData, selected: string[] | null, dims: string[], scriptDims: string[], depth: 'quick' | 'deep', full: boolean): Estimate {
  const names = selected ?? dims;
  const cards = names.flatMap((d) => {
    const e = state.dims[d];
    return e && e.status === 'measured' ? [{ ...e, script: scriptDims.includes(d) }] : [];
  });
  const total = cards.length === 0 ? null : sum(cards.map((c) => (c.script ? 0 : c.inScope)));
  const changed = cards.length === 0 ? null : sum(cards.map((c) => c.changedSince));
  let files: number | null;
  if (cards.length === 0) files = null;
  else if (depth === 'quick' || full) files = total;
  else {
    files = sum(
      cards.map((c) => {
        if (c.script) return 0;
        if (c.changedSince === null || c.buckets === null) return null;
        const { dependents, sample, backfill } = c.buckets;
        return Math.min(c.changedSince + dependents + sample + backfill, c.inScope ?? Infinity);
      })
    );
  }
  return { files, total, changed, tokens: files === null ? null : files * TOKENS_PER_FILE };
}
