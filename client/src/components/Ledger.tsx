import type { ReactElement } from 'react';

import { ScoreBar } from './ScoreBar';
import { Tip } from './Tip';

type Props = {
  layout: 'line' | 'cell';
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
 * Coverage from the ledger. `line` is State's row: "Ledger", a bar, `N% read`. `cell` is Run's report-card cell: `<read> of <inScope> files`, `<pct>%`, a
 * bar. A null share reads "no coverage ledger" in either.
 */
export function Ledger({ layout, share, read, inScope, tip, title }: Props) {
  const pct = share === null ? null : Math.round(share * 100);
  const native = tip ? undefined : title;
  let el: ReactElement;
  if (layout === 'line') {
    el = (
      <div className="led-line" title={native}>
        <span className="led-lab">Ledger</span>
        {pct === null ? (
          <span className="led-none">no coverage ledger</span>
        ) : (
          <>
            <ScoreBar score={pct} variant="ledger" className="led-grow" />
            <span className="led-read">{pct}% read</span>
          </>
        )}
      </div>
    );
  } else if (pct === null) {
    el = (
      <span className="led-none" title={native}>
        no coverage ledger
      </span>
    );
  } else {
    el = (
      <div className="led" title={native}>
        <div className="led-row">
          <b>{count(read)}</b> <span className="led-none">of {count(inScope)} files</span>
          <span className="led-sp" />
          <b className="led-pct">{pct}%</b>
        </div>
        <ScoreBar score={pct} variant="ledger" />
      </div>
    );
  }
  return tip ? <Tip text={tip}>{el}</Tip> : el;
}
