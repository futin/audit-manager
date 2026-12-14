import type { ReactElement } from 'react';

import { isProvisional, shownPct } from '../../../shared/provisional';
import { ScoreBar } from './ScoreBar';
import { Tip } from './Tip';

type Props = {
  /** The firm threshold in whole percent (the Settings value): the bar's tick, and the `provisional ·` before a share under it. */
  firmPct: number;
  /** Share of the dimension's files the auditors have read, 0–1; null when there is no coverage ledger. */
  share: number | null;
  read?: number;
  inScope?: number;
  tip?: string;
  /** A native title, as StatTile's: only with no `tip`. */
  title?: string;
};

const count = (n: number | undefined) => (n === undefined ? '–' : String(n));

/**
 * Coverage from the ledger, as Run's report-card cell: `<read> of <inScope> files`, `<pct>%`, a bar with a tick at the firm threshold; a provisional share
 * is marked `provisional ·` (amber). A null share reads "provisional · no coverage ledger". (State's card draws the ledger as ReadShareBar.)
 */
export function Ledger({ share, firmPct, read, inScope, tip, title }: Props) {
  const pct = share === null ? null : shownPct(share);
  const prov = isProvisional(share, firmPct);
  const native = tip ? undefined : title;
  let el: ReactElement;
  if (pct === null) {
    el = (
      <span className="led-none" title={native}>
        <span className="sv-provw">provisional ·</span> no coverage ledger
      </span>
    );
  } else {
    el = (
      <div className="led" title={native}>
        <div className="led-row">
          <b>{count(read)}</b> <span className="led-none">of {count(inScope)} files</span>
          <span className="led-sp" />
          {prov && <span className="sv-provw">provisional ·</span>}
          <b className="led-pct">{pct}%</b>
        </div>
        <span className="led-tw">
          <ScoreBar score={pct} variant="ledger" />
          <span className="led-tick" style={{ left: `${firmPct}%` }} />
        </span>
      </div>
    );
  }
  return tip ? <Tip text={tip}>{el}</Tip> : el;
}
