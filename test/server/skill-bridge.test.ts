import { execSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { PLAN_BUCKETS } from '../../shared/coverage';
import { OPEN_STATUSES } from '../../shared/derive';
import { REPO_ROOT, findRepoRoot, loadSkill } from '../../server/src/skill/skill';

const FIXTURE = join(REPO_ROOT, 'skills/audit/test/fixture-report/run.json');

describe('skill bridge', () => {
  const fixture = () => JSON.parse(readFileSync(FIXTURE, 'utf8')) as Record<string, unknown>;

  it('finds the repo root by its pnpm-workspace.yaml marker, from any depth below it', () => {
    const root = mkdtempSync(join(tmpdir(), 'am-root-'));
    writeFileSync(join(root, 'pnpm-workspace.yaml'), '');
    const deep = join(root, 'dist', 'server', 'src', 'skill');
    mkdirSync(deep, { recursive: true });
    expect(findRepoRoot(deep)).toBe(root);
    rmSync(root, { recursive: true, force: true });
  });

  it('throws when no folder up to the filesystem root holds the marker', () => {
    expect(() => findRepoRoot('/')).toThrow('cannot locate the audit-manager repo root from /');
  });

  it('loads the skill and exposes the dimensions in the skill order', async () => {
    const skill = await loadSkill();
    expect(skill.DIMENSIONS).toEqual(['architecture', 'fe-be', 'db', 'runtime', 'tests', 'docs', 'bugs', 'security', 'dependencies']);
  });

  it('exposes the grep dimensions, whose unmatched files are listed instead of read', async () => {
    const skill = await loadSkill();
    expect(skill.GREP_DIMENSIONS).toEqual(['db', 'runtime', 'security']);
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
    expect(skill.register.registryFile({ AM_HOME: '/x' })).toBe('/x/registry.json');
    const missing = join(mkdtempSync(join(tmpdir(), 'am-reg-')), 'nope', 'registry.json');
    expect(skill.register.readRegistry(missing)).toEqual({ registry: { schema: 1, repos: [] } });
  });

  it('the committed register.d.mts is what `types:skill` generates from register.mjs', () => {
    // Only the tsc segment, with its --outDir swapped for a fresh tmpdir: the copy step after `&&` would overwrite the committed file and hide drift.
    const script = (JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts['types:skill'];
    const tscSegment = script.split('&&')[0].trim();
    expect(tscSegment).toMatch(/^tsc .*--outDir \S+/);
    const out = mkdtempSync(join(tmpdir(), 'am-dts-'));
    try {
      execSync(tscSegment.replace(/--outDir \S+/, `--outDir ${JSON.stringify(out)}`), {
        cwd: REPO_ROOT,
        env: { ...process.env, PATH: `${join(REPO_ROOT, 'node_modules/.bin')}:${process.env.PATH ?? ''}` },
        stdio: 'pipe'
      });
      expect(readFileSync(join(out, 'register.d.mts'), 'utf8')).toBe(readFileSync(join(REPO_ROOT, 'skills/audit/register.d.mts'), 'utf8'));
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it('skill.ts loads the dimensions leaf, never census.mjs, and types register without a double cast', () => {
    const src = readFileSync(join(REPO_ROOT, 'server/src/skill/skill.ts'), 'utf8');
    expect(src).not.toContain('census.mjs');
    expect(src).not.toContain('as unknown as');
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

  it('exposes the report file-name grammar', async () => {
    const skill = await loadSkill();
    expect(skill.parseReportName('2026-12-01-audit-2.json')).toEqual({ date: '2026-12-01', n: 2, spelling: 'canonical', ext: 'json' });
    expect(skill.parseReportName('2026-12-01-2-audit-3.json')).toBeNull();
  });

  it("run-schema.mjs's open statuses are the board's OPEN_STATUSES", async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const importEsm = require(join(REPO_ROOT, 'server/src/skill/import-esm.cjs')) as (url: string) => Promise<{ OPEN_STATUSES: ReadonlySet<string> }>;
    const schema = await importEsm(pathToFileURL(join(REPO_ROOT, 'skills/audit/run-schema.mjs')).href);
    expect([...schema.OPEN_STATUSES].sort()).toEqual([...OPEN_STATUSES].sort());
  });

  it("budget.mjs's plan buckets are the board's PLAN_BUCKETS, in order", async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const importEsm = require(join(REPO_ROOT, 'server/src/skill/import-esm.cjs')) as (url: string) => Promise<{ PLAN_BUCKETS: readonly string[] }>;
    const budget = await importEsm(pathToFileURL(join(REPO_ROOT, 'skills/audit/budget.mjs')).href);
    expect([...budget.PLAN_BUCKETS]).toEqual([...PLAN_BUCKETS]);
  });

  it('memoises: a second call returns the same object', async () => {
    expect(await loadSkill()).toBe(await loadSkill());
  });

  it('exposes the state module', async () => {
    const skill = await loadSkill();
    expect(skill.state.stateOf([])).toBeNull();
    const run = fixture() as never;
    const { run: graded } = skill.state.regradeRun(run);
    const state = skill.state.applyRun(null, graded);
    expect(state.basis).toEqual([graded.runId]);
    expect(typeof skill.state.measuredAll(state, graded)).toBe('boolean');
    expect(skill.state.validateState({ ...graded, state: { ...state, basis: ['nope'] } })[0]).toContain('state.basis');
  });

  it('exposes the launch-record read cache: two empty maps', async () => {
    const cache = (await loadSkill()).launch.newReadCache();
    expect(Object.keys(cache).sort()).toEqual(['launches', 'loops']);
    // Not toBeInstanceOf(Map): the skill's ESM may load in another realm under Jest.
    expect(Object.prototype.toString.call(cache.launches)).toBe('[object Map]');
    expect(Object.prototype.toString.call(cache.loops)).toBe('[object Map]');
    expect(cache.launches.size + cache.loops.size).toBe(0);
  });
});
