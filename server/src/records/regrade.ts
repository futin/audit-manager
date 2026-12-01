import type { DimensionResult, Grade, Run } from '../../../shared/types';
import type { Skill } from '../skill/skill';

const isNum = (v: unknown): v is number => typeof v === 'number';
/** A recorded count: a whole number, zero or more. Anything else counts as not recorded. */
const isCount = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;
const hasKey = (o: object | undefined, k: string): boolean => o !== undefined && Object.prototype.hasOwnProperty.call(o, k);

/**
 * The denominator for a dimension's Minor term: the source LOC (docs LOC for `docs`) when above 0; for an imported record only, the total LOC as the
 * fallback; otherwise none.
 */
function denominator(run: Run, dim: string): number | undefined {
  const loc = run.census?.loc;
  if (!loc) return undefined;
  const own = dim === 'docs' ? loc.docs : loc.source;
  if (isNum(own) && own > 0) return own;
  if (run.imported && isNum(loc.total) && loc.total > 0) return loc.total;
  return undefined;
}

/**
 * Scores a record the skill never scored, in memory, with the skill's own formula (`grade.mjs`, through the bridge). A record that carries scores
 * (`overall.score` and a `score` on every ran dimension, null allowed) is returned as is; anything else is regraded whole, and `regraded.printed`
 * keeps the letter the record itself printed. Pure: the input is never mutated.
 */
export function regrade(run: Run, skill: Pick<Skill, 'grade' | 'DIMENSIONS'>): { run: Run; regraded?: { printed: string | null } } {
  const recorded = hasKey(run.overall, 'score') && run.dims.run.every((d) => hasKey(run.dimensions[d], 'score'));
  if (recorded) return { run };

  const dimensions: Record<string, DimensionResult> = { ...run.dimensions };
  const entries: [string, number][] = [];
  for (const dim of skill.DIMENSIONS) {
    if (!run.dims.run.includes(dim)) continue;
    const d = run.dimensions[dim];
    if (!d || !isCount(d.C) || !isCount(d.I) || !isCount(d.M)) {
      const { note: _note, ...rest } = d ?? ({} as DimensionResult);
      dimensions[dim] = { ...rest, grade: null, score: null } as DimensionResult;
      continue;
    }
    const { score, grade } = skill.grade.gradeDimension({ C: d.C, I: d.I, M: d.M, loc: denominator(run, dim) });
    const { note: _note, ...rest } = d;
    dimensions[dim] = { ...rest, score, grade: grade as Grade };
    entries.push([dim, score]);
  }
  const { overallScore, overall, heldBy } = skill.grade.overallOf(entries);
  return {
    run: {
      ...run,
      dimensions,
      overall: { grade: overall as Grade | null, bump: false, score: overallScore, ...(heldBy ? { heldBy } : {}) }
    },
    regraded: { printed: run.overall?.grade ?? null }
  };
}
