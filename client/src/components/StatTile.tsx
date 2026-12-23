import type { ReactNode } from 'react';

import { Tip } from './Tip';

type Props = {
  value: ReactNode;
  /** Muted text after the value (the mocks' `<i>`), e.g. `of 212`. */
  suffix?: ReactNode;
  label: string;
  /** A Tip on the tile; the label is then dotted-underlined. */
  tip?: string;
  /** For a long tip inside a scroller: Tip's `float`, so the bubble stays on screen. A tile whose tip comes later sets it from the start and is not remounted. */
  float?: boolean;
  /** A native title, for a tile with no Tip (State keeps its own). Ignored when `tip` is given. */
  title?: string;
  /** Makes the whole tile a link; the label then ends in ` ›`. */
  href?: string;
  newTab?: boolean;
  warn?: boolean;
  /** `board` (grey, the default) for a tile on a white pane, `white` for one on the grey board. */
  tone?: 'board' | 'white';
  className?: string;
};

/** A stat tile: big value over a small label (the mocks' `.st`). */
export function StatTile({ value, suffix, label, tip, float, title, href, newTab, warn, tone = 'board', className }: Props) {
  const cls = ['st', tone === 'white' && 'w', warn && 'warn', className].filter(Boolean).join(' ');
  const body = (
    <>
      <b>
        {value}
        {suffix !== undefined && suffix !== null && <i> {suffix}</i>}
      </b>
      <span className={tip ? 'dotted' : undefined}>{href ? `${label} ›` : label}</span>
    </>
  );
  const native = tip ? undefined : title;
  const tile = href ? (
    <a className={cls} href={href} title={native} {...(newTab ? { target: '_blank', rel: 'noopener noreferrer' } : {})}>
      {body}
    </a>
  ) : (
    <div className={cls} title={native}>
      {body}
    </div>
  );
  return tip || float ? <Tip text={tip} float={float}>{tile}</Tip> : tile;
}
