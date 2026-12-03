import { useRef, useState } from 'react';

import type { Counts } from '../../../../shared/types';
import { formatDay } from '../../lib/dates';
import { gradeClass } from '../../lib/grades';
import { ageOf, ageText } from './age';
import type { StateData } from './StateView';

type Entry = StateData['dims'][string];

/** The score bar's fill class: the grade chip's colour family. */
const BAR: Record<string, string> = { gG: 'sv-bG', gC: 'sv-bC', gD: 'sv-bD', gE: 'sv-bE', gF: 'sv-bF', gN: 'sv-bN' };

/**
 * `/audit <dim>` copied to the clipboard. The same for a scoped registry entry: SKILL.md's invocation grammar has no scope token, a scoped audit is
 * run from inside its folder.
 */
function CommandChip({ dim }: { dim: string }) {
  const command = `/audit ${dim}`;
  const ref = useRef<HTMLButtonElement>(null);
  const [failed, setFailed] = useState(false);
  // The clipboard API exists only on a secure origin, and the tailnet URL is plain HTTP: select the text so the user can copy it by hand.
  const fallback = () => {
    setFailed(true);
    const selection = window.getSelection();
    if (ref.current && selection) {
      selection.removeAllRanges();
      const range = document.createRange();
      range.selectNodeContents(ref.current);
      selection.addRange(range);
    }
  };
  const copy = () => {
    if (!navigator.clipboard) return fallback();
    navigator.clipboard.writeText(command).then(() => setFailed(false), fallback);
  };
  return (
    <button ref={ref} type="button" className="sv-cmd" title={failed ? 'Copy failed: the command is selected, press Ctrl+C' : 'Copy the command'} onClick={copy}>
      <svg className="i" viewBox="0 0 16 16" aria-hidden="true">
        <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
        <path d="M10.5 5.5v-2a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2" />
      </svg>
      {command}
    </button>
  );
}

const SEV = [
  ['C', 'Critical', 'c'],
  ['I', 'Important', 'i'],
  ['M', 'Minor', '']
] as const;

/** The Open row: the dimension's open C / I / M on the newest record, linking to that record's Run page. */
function OpenRow({ open, href }: { open: Counts; href?: string }) {
  return (
    <a className="sv-line xs" href={href} title="Open findings of this dimension, on the newest run">
      <span className="sv-lab">Open</span>
      <span className="sv-sev">
        {SEV.map(([k, title, cls]) => (
          <span key={k} className={`sv-sv ${open[k] === 0 ? 'z' : cls}`} title={title}>
            {open[k]} {k}
          </span>
        ))}
      </span>
      <span className="rv-sp" />
      <span className="muted">›</span>
    </a>
  );
}

type Props = {
  dim: string;
  /** The state's entry; null when nobody has requested the dimension yet. */
  entry: Entry;
  heldBy: string | null;
  overall: number | null;
  openHref?: string;
  staleDays: number;
  today: string;
};

/** One dimension of the State view: its latest measurement, why it does not apply, or that nobody has measured it yet. */
export function DimensionCard({ dim, entry, heldBy, overall, openHref, staleDays, today }: Props) {
  const name = <h3 className="sv-name">{dim}</h3>;
  if (entry === null || entry.status === 'not-applicable') {
    const applies = entry === null;
    return (
      <div className={`sv-card ${applies ? 'unreq' : 'off'}`}>
        <div className="sv-top">{name}</div>
        <div className="sv-na">
          <span className="sm sv-na-title">{applies ? 'not measured yet' : 'not measured'}</span>
          {!applies && <span className="xs muted">{entry.reason}</span>}
        </div>
        {applies && <CommandChip dim={dim} />}
      </div>
    );
  }

  const age = ageOf(entry.runDay, today);
  const stale = age > staleDays;
  const cls = gradeClass(entry.grade);
  const pct = entry.readShare === null ? null : Math.round(entry.readShare * 100);
  return (
    <div className={`sv-card${stale ? ' stale' : ''}`}>
      <div className="sv-top">
        {name}
        <span className="rv-sp" />
        {stale ? <span className="pill a">stale · {age} d</span> : heldBy === dim && overall !== null && <span className="pill sv-k">caps overall at {overall}</span>}
      </div>
      <div className="sv-body">
        <div className="sv-head">
          <span className={`gr sv-lg ${cls}${stale ? ' sv-stale' : ''}`}>{entry.grade}</span>
          <span className="sv-score">{entry.score}</span>
          <span className="rv-sp" />
          <span className="pill sv-k">{entry.depth}</span>
          <span className="xs muted sv-day">{formatDay(entry.runDay, today)}</span>
        </div>
        <span className="sv-bar" role="img" aria-label={`score ${entry.score}`}>
          <i className={BAR[cls]} style={{ width: `${Math.max(0, Math.min(100, entry.score))}%` }} />
        </span>
        <div className="sv-tiles">
          <div className={`sv-tile${stale ? ' warn' : ''}`}>
            <b>{ageText(age)}</b>
            <span>since measured</span>
          </div>
          <div className="sv-tile" title="Files in this dimension's scope that changed since it was measured, of all files in its scope">
            <b>
              {entry.changedSince === null ? '–' : entry.changedSince}
              {entry.changedSince !== null && entry.inScope !== null && <i> of {entry.inScope}</i>}
            </b>
            <span>files changed</span>
          </div>
        </div>
        <div className="sv-line xs" title="Coverage ledger: share of this dimension's files the auditors have read">
          <span className="sv-lab">Ledger</span>
          {pct === null ? (
            <span className="muted">no coverage ledger</span>
          ) : (
            <>
              <span className="sv-bar sv-grow">
                <i className="sv-bL" style={{ width: `${pct}%` }} />
              </span>
              <span className="sv-read">{pct}% read</span>
            </>
          )}
        </div>
        <OpenRow open={entry.open} href={openHref} />
        <CommandChip dim={dim} />
      </div>
    </div>
  );
}
