import { regrade } from '../../server/src/records/regrade';
import { loadSkill, type Skill } from '../../server/src/skill/skill';
import type { DimensionResult, Run } from '../../shared/types';
import { baseRun, strippedRun } from '../fixtures';

/** A run whose `dims.run` is `dims`, each with the given counts, no scores; census as given. */
function runWith(dims: Record<string, { C?: number; I?: number; M?: number }>, extra: Partial<Run> = {}): Run {
  const dimensions: Record<string, DimensionResult> = {};
  for (const [d, c] of Object.entries(dims)) dimensions[d] = { grade: 'F', C: c.C ?? 0, I: c.I ?? 0, M: c.M ?? 0 };
  return { ...strippedRun(), dims: { run: Object.keys(dims), skipped: [] }, dimensions, findings: [], overall: { grade: 'F', bump: false }, ...extra };
}

const withScores = (run: Run, scores: Record<string, number | null>, overall: number | null = null): Run => {
  const next = structuredClone(run);
  for (const [d, s] of Object.entries(scores)) next.dimensions[d] = { ...next.dimensions[d], score: s };
  next.overall = { grade: next.overall?.grade ?? null, bump: false, score: overall };
  return next;
};

describe('regrade', () => {
  let skill: Skill;
  beforeAll(async () => {
    skill = await loadSkill();
  });

  it('returns a record with scores as is, even when a stored score differs from the rule', () => {
    const run = withScores(runWith({ bugs: { C: 1 } }), { bugs: 60 }, 60);
    const out = regrade(run, skill);
    expect(out.regraded).toBeUndefined();
    expect(out.run).toBe(run);
    expect(out.run.dimensions.bugs.score).toBe(60);
  });

  it('treats an empty run with a null overall score as recorded', () => {
    const run = { ...strippedRun(), dims: { run: [], skipped: [] }, overall: { grade: null, bump: false, score: null } } as Run;
    const out = regrade(run, skill);
    expect(out.regraded).toBeUndefined();
    expect(out.run).toBe(run);
  });

  it('regrades a record with no score keys and remembers the printed letter', () => {
    const out = regrade(runWith({ bugs: { C: 1 }, docs: {} }, { census: { files: 1, loc: { total: 0, source: 100000, docs: 100000 }, topLanguages: [], deadCode: null, stamps: [] } }), skill);
    expect(out.regraded).toEqual({ printed: 'F' });
    expect(out.run.dimensions.bugs).toMatchObject({ score: 50, grade: 'D' });
    expect(out.run.dimensions.docs).toMatchObject({ score: 100, grade: 'A' });
    expect(out.run.overall).toEqual({ grade: 'C', bump: false, score: 65, heldBy: 'bugs' });
  });

  it('regrades the shared fixture as the spec lists it', () => {
    const out = regrade(baseRun(), skill);
    const d = out.run.dimensions;
    expect([d['fe-be'].score, d.runtime.score, d.docs.score, d.security.score]).toEqual([77, 97, 97, 100]);
    expect(d['fe-be'].grade).toBe('B');
    expect(out.run.overall).toEqual({ grade: 'A', bump: false, score: 92, heldBy: 'fe-be' });
    expect(out.regraded).toEqual({ printed: 'B' });
  });

  it('regrades whole when overall has a score but a ran dimension lacks one', () => {
    const run = runWith({ bugs: { C: 1 }, docs: {} });
    run.dimensions.bugs.score = 99;
    run.overall = { grade: 'A', bump: false, score: 99 };
    const out = regrade(run, skill);
    expect(out.regraded).toEqual({ printed: 'A' });
    expect(out.run.dimensions.bugs.score).toBe(50);
  });

  it('regrades whole when a ran dimension has scores but overall has none', () => {
    const run = runWith({ bugs: { C: 1 } });
    run.dimensions.bugs.score = 99;
    expect(regrade(run, skill).regraded).toEqual({ printed: 'F' });
  });

  it('prints null when the record has no overall', () => {
    const run = runWith({ bugs: { C: 1 } });
    delete run.overall;
    expect(regrade(run, skill).regraded).toEqual({ printed: null });
  });

  it('gives a ran dimension with no entry a null score and keeps it out of the overall', () => {
    const run = runWith({ docs: { I: 1 } });
    run.dims.run = ['fe-be', 'docs'];
    const alone = regrade(runWith({ docs: { I: 1 } }), skill);
    const out = regrade(run, skill);
    expect(out.run.dimensions['fe-be']).toMatchObject({ score: null, grade: null });
    expect(out.run.overall).toEqual(alone.run.overall);
  });

  it('keeps a dimension out when C, I or M is not a number', () => {
    const run = runWith({ docs: { I: 1 }, bugs: {} });
    (run.dimensions.bugs as unknown as Record<string, unknown>).M = null;
    expect(regrade(run, skill).run.dimensions.bugs).toMatchObject({ score: null, grade: null });
  });

  describe('denominators', () => {
    const loc = (l: { total?: number | null; source?: number | null; docs?: number | null }) =>
      ({ files: 1, loc: { total: null, source: null, docs: null, ...l }, topLanguages: [], deadCode: null, stamps: [] }) as unknown as Run['census'];
    const score = (run: Run, dim = 'bugs') => regrade(run, skill).run.dimensions[dim].score;

    it('native: source for every dimension, docs included', () => {
      const run = runWith({ bugs: { M: 10 }, docs: { M: 10 } }, { census: loc({ total: 1, source: 100000, docs: 200000 }) });
      expect(score(run, 'bugs')).toBe(91);
      expect(score(run, 'docs')).toBe(91);
    });

    it('imported falls back to total when source is null', () => {
      expect(score(runWith({ bugs: { M: 10 } }, { imported: { from: 'x', at: 'y' }, census: loc({ total: 100000 }) }))).toBe(91);
    });

    it('native with a null source has no denominator, whatever the total', () => {
      expect(score(runWith({ bugs: { M: 10 } }, { census: loc({ total: 100000 }) }))).toBe(100);
    });

    it('imported with loc null, or no census, gets no Minor term and does not throw', () => {
      const imported = { from: 'x', at: 'y' };
      expect(score(runWith({ bugs: { M: 10 } }, { imported, census: { loc: null } as unknown as Run['census'] }))).toBe(100);
      expect(score(runWith({ bugs: { M: 10 } }, { imported }))).toBe(100);
    });
  });

  it('drops a note the record had', () => {
    const run = runWith({ bugs: { C: 1 } });
    run.dimensions.bugs.note = 'old note';
    expect(regrade(run, skill).run.dimensions.bugs).not.toHaveProperty('note');
  });

  it('does not mutate its input', () => {
    const run = baseRun();
    const copy = structuredClone(run);
    regrade(run, skill);
    expect(run).toEqual(copy);
  });

  it.each([
    ['a negative count', { C: 0, I: -1, M: 0 }],
    ['a non-integer count', { C: 1.5, I: 0, M: 0 }]
  ])('leaves a dimension with %s unscored, without throwing', (_label, counts) => {
    const run = runWith({ bugs: counts });
    let out: ReturnType<typeof regrade> | undefined;
    expect(() => (out = regrade(run, skill))).not.toThrow();
    expect(out?.run.dimensions.bugs.score).toBeNull();
    expect(out?.run.dimensions.bugs.grade).toBeNull();
  });
});
