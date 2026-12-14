import { gradeClass } from '../lib/grades';
import { isProvisional, shownPct } from '../../../shared/provisional';

type Props = {
  /** Share of the dimension's files the auditors have read, 0–1; null when there is no coverage ledger. */
  share: number | null;
  /** The firm threshold in whole percent (the Settings value). */
  firmPct: number;
  grade: string | null;
  inScope: number | null;
};

/**
 * The State card's read-share bar: solid in the grade's colour for the read share, hatched for the unread rest (so the two differ by more than hue), and a
 * dark tick at the firm threshold. A null share is an empty track with no tick. The hover names the share and, when provisional, the threshold.
 */
export function ReadShareBar({ share, firmPct, grade, inScope }: Props) {
  const fillClass = `b${gradeClass(grade).slice(1)}`;
  const pct = share === null ? 0 : Math.max(0, Math.min(100, share * 100));
  const title =
    share === null
      ? undefined
      : `${shownPct(share)}% of ${inScope ?? '–'} files read; the score counts findings in read files only${isProvisional(share, firmPct) ? ` — provisional until ${firmPct}% are read` : ''}`;
  return (
    <div className="rsb" title={title}>
      <div className="rsb-track">
        <i className={`rsb-fill ${fillClass}`} style={{ width: `${pct}%` }} />
        <i className="rsb-unread" style={{ width: `${share === null ? 0 : 100 - pct}%` }} />
      </div>
      {share !== null && <span className="rsb-tick" style={{ left: `${firmPct}%` }} />}
    </div>
  );
}
