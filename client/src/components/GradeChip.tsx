import { gradeClass } from '../lib/grades';

const SIZE = { sm: 'sm', md: '', big: 'big' } as const;

type Props = { grade: string | null | undefined; size?: 'sm' | 'md' | 'big'; kept?: boolean; className?: string };

/**
 * A letter-grade chip on the shell's `.gr` classes, coloured by `gradeClass`. `kept` outlines it: the score was kept, not measured by this run. No grade
 * draws the empty chip `–`.
 */
export function GradeChip({ grade, size = 'md', kept, className }: Props) {
  const cls = ['gr', SIZE[size], gradeClass(grade), kept && 'kept', className].filter(Boolean).join(' ');
  return <span className={cls}>{grade || '–'}</span>;
}
