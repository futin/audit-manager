import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { REPO_ROOT, loadSkill } from '../../server/src/skill/skill';

const FIXTURE = join(REPO_ROOT, 'skills/audit/test/fixture-report/run.json');

describe('skill bridge', () => {
  const fixture = () => JSON.parse(readFileSync(FIXTURE, 'utf8')) as Record<string, unknown>;

  it('loads the skill and exposes the dimensions in the skill order', async () => {
    const skill = await loadSkill();
    expect(skill.DIMENSIONS).toEqual(['architecture', 'fe-be', 'db', 'runtime', 'tests', 'docs', 'bugs', 'security']);
  });

  it('validates the skill fixture run record as clean', async () => {
    const skill = await loadSkill();
    expect(skill.validateRun(fixture())).toEqual([]);
  });

  it('reports a schema other than 1', async () => {
    const skill = await loadSkill();
    expect(skill.validateRun({ ...fixture(), schema: 2 })).toContain('schema must be 1, got 2');
  });

  it('exposes the register module', async () => {
    const skill = await loadSkill();
    expect(skill.register.entryName('/a/b/apps/web', 'apps/web')).toBe('b › apps/web');
  });

  it('exposes the grade functions', async () => {
    const { grade } = await loadSkill();
    expect(grade.gradeDimension({ C: 1, I: 0, M: 0, loc: 100000 })).toEqual({ score: 50, grade: 'D' });
    expect(typeof grade.overallOf).toBe('function');
  });

  it("passes grade.mjs's BANDS through unchanged", async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const importEsm = require(join(REPO_ROOT, 'server/src/skill/import-esm.cjs')) as (url: string) => Promise<{ BANDS: unknown }>;
    const { BANDS } = await importEsm(pathToFileURL(join(REPO_ROOT, 'skills/audit/grade.mjs')).href);
    expect((await loadSkill()).grade.BANDS).toEqual(BANDS);
  });

  it('memoises: a second call returns the same object', async () => {
    expect(await loadSkill()).toBe(await loadSkill());
  });
});
