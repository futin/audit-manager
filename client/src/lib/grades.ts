export type GradeClass = 'gG' | 'gC' | 'gD' | 'gE' | 'gF' | 'gN';

const CLASS_BY_GRADE: Record<string, GradeClass> = { A: 'gG', B: 'gG', C: 'gC', D: 'gD', E: 'gE', F: 'gF' };

/** The chip class for a letter grade; anything that is not A–F (no grade yet) gets the empty chip. */
export function gradeClass(grade: string | null | undefined): GradeClass {
  return (grade && CLASS_BY_GRADE[grade]) || 'gN';
}
