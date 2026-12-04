import { gradeClass } from '../lib/grades';

type Props = { score: number | null; grade?: string | null; variant?: 'grade' | 'ledger'; label?: string; className?: string };

/**
 * A 6 px score bar: the fill is the score's share of 100, clamped, in the grade chip's colour family; the `ledger` variant fills in ink. With `label` it
 * is an image named by it.
 */
export function ScoreBar({ score, grade, variant = 'grade', label, className }: Props) {
  const width = Math.max(0, Math.min(100, score ?? 0));
  // gG → bG and so on: the bar fill classes mirror the chip classes.
  const fill = variant === 'ledger' ? 'bL' : `b${gradeClass(grade).slice(1)}`;
  return (
    <span className={className ? `bar ${className}` : 'bar'} {...(label === undefined ? {} : { role: 'img', 'aria-label': label })}>
      <i className={fill} style={{ width: `${width}%` }} />
    </span>
  );
}
