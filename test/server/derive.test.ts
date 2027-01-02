import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadSkill } from '../../server/src/skill/skill';
import { addDays, countNewParts, daysBetween, inputTokensOf, isDay, isNotRequested, modeOf, newParts, OPEN_STATUSES, openCounts, openCountsFor, tierMode } from '../../shared/derive';
import type { Finding, FindingStatus, Run } from '../../shared/types';
import { REPO_ROOT } from '../../server/src/skill/skill';
import { baseRun, makeHome, makeRepo, strippedRun } from '../fixtures';
import { readRow } from '../../server/src/records/reader';

const entry = (path: string) => ({ id: 'x', path, scope: '.', name: 'n', registeredAt: 'x', updatedAt: 'x' });

describe('derive', () => {
  let dims: readonly string[];
  beforeAll(async () => {
    dims = (await loadSkill()).DIMENSIONS;
  });

  it('isDay accepts only real calendar days and never throws', () => {
    expect(isDay('2026-11-30')).toBe(true);
    expect(isDay('2024-02-29')).toBe(true);
    for (const s of ['2026-13-01', '2026-11-99', '2026-00-10', '2026-02-30', '2025-02-29', '26-11-30', '2026-11-30T00:00:00Z', '']) {
      expect(() => isDay(s)).not.toThrow();
      expect(isDay(s)).toBe(false);
    }
  });

  it('open counts for a dimension count a finding on every dimension it names, open statuses only', () => {
    const run = baseRun();
    run.findings.find((f) => f.status === 'carried-unchanged')!.dimensions = ['docs', 'runtime'];
    expect(openCountsFor(run.findings, 'runtime')).toEqual({ C: 0, I: 0, M: 3 });
    expect(openCountsFor(run.findings, 'docs')).toEqual({ C: 0, I: 0, M: 2 });
    expect(openCountsFor(run.findings, 'bugs')).toEqual({ C: 0, I: 0, M: 0 });
  });

  it('open counts count a two-dimension finding once and include carried-not-run', () => {
    const run = baseRun();
    expect(openCounts(run.findings)).toEqual({ C: 0, I: 1, M: 5 });
    run.findings.find((f) => f.status === 'carried-unchanged')!.dimensions = ['docs', 'runtime'];
    expect(openCounts(run.findings)).toEqual({ C: 0, I: 1, M: 5 });
    const closed = run.findings.filter((f) => f.status === 'resolved' || f.status === 'refuted');
    expect(openCounts(closed)).toEqual({ C: 0, I: 0, M: 0 });
  });

  const ALL_STATUSES: FindingStatus[] = ['new', 'still-open', 'carried-unchanged', 'carried-deferred', 'carried-not-run', 'resolved', 'refuted'];

  it('OPEN_STATUSES is exactly the five open statuses', () => {
    expect(new Set(OPEN_STATUSES)).toEqual(new Set(['new', 'still-open', 'carried-unchanged', 'carried-deferred', 'carried-not-run']));
  });

  it('open counts one Minor per status as five', () => {
    const findings = ALL_STATUSES.map((status, i) => ({ id: `f${i}`, severity: 'Minor' as const, dimensions: ['docs'], status }));
    expect(openCounts(findings)).toEqual({ C: 0, I: 0, M: 5 });
  });

  describe('mode labels', () => {
    const withMode = (mode: Run['mode'], tier: Run['tier'] = 'deep'): Run => ({ ...baseRun(), mode, tier });
    const all = (m: 'delta' | 'full', reason?: string) =>
      Object.fromEntries(['fe-be', 'runtime', 'docs', 'security'].map((d) => [d, { mode: m, ...(reason ? { reason } : {}) }]));

    it('base fixture is incremental with a note on the full dimension', () => {
      const m = modeOf(baseRun(), dims);
      expect(m.label).toBe('incremental');
      expect(tierMode(m)).toBe('deep · incremental');
      expect(m.fullDims).toEqual([{ dim: 'security', reason: 'census unavailable for security' }]);
    });
    it('all delta is incremental with no full dimension', () => {
      const m = modeOf(withMode(all('delta') as Run['mode']), dims);
      expect(m.label).toBe('incremental');
      expect(m.fullDims).toEqual([]);
    });
    it('all full is full, every dimension with its reason', () => {
      const m = modeOf(withMode(all('full', 'requested') as Run['mode']), dims);
      expect(tierMode(m)).toBe('deep · full');
      expect(m.fullDims).toEqual(Object.keys(all('full')).sort((a, b) => dims.indexOf(a) - dims.indexOf(b)).map((dim) => ({ dim, reason: 'requested' })));
    });
    it('quick tier has no label', () => {
      const m = modeOf(withMode(all('full', 'quick tier') as Run['mode'], 'quick'), dims);
      expect(m.label).toBeNull();
      expect(tierMode(m)).toBe('quick');
    });
    it('empty mode on deep has no label', () => {
      const m = modeOf(withMode({}), dims);
      expect(m.label).toBeNull();
      expect(tierMode(m)).toBe('deep');
    });
    it('full dimensions are named in DIMENSIONS order', () => {
      const mode = { security: { mode: 'full', reason: 'r1' }, db: { mode: 'full', reason: 'r2' }, docs: { mode: 'delta' } } as Run['mode'];
      expect(modeOf(withMode(mode), dims).fullDims).toEqual([{ dim: 'db', reason: 'r2' }, { dim: 'security', reason: 'r1' }]);
    });
    it('a full dimension without a reason has none', () => {
      const mode = { db: { mode: 'full' }, docs: { mode: 'delta' } } as Run['mode'];
      expect(modeOf(withMode(mode), dims).fullDims).toEqual([{ dim: 'db' }]);
    });
  });

  it('daysBetween across DST', () => {
    expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe('Europe/Berlin');
    expect(daysBetween('2026-10-20', '2026-10-30')).toBe(10);
    expect(daysBetween('2026-03-25', '2026-04-01')).toBe(7);
    expect(daysBetween('2026-11-30', '2026-11-30')).toBe(0);
    expect(addDays('2026-10-24', 2)).toBe('2026-10-26');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
  });

  it('stripped record', async () => {
    const m = modeOf(strippedRun(), dims);
    expect(m).toEqual({ tier: null, label: null, fullDims: [] });
    expect(tierMode(m)).toBe('–');
    expect(openCounts(strippedRun().findings)).toEqual({ C: 0, I: 0, M: 1 });
    const root = makeHome();
    const path = makeRepo(root, 'r', [{ file: '2026-11-30-audit.json', run: strippedRun() }]);
    const row = readRow(entry(path), await loadSkill());
    expect(row.state).toBe('ok');
    expect(row.unreadable).toEqual([]);
  });
});

describe('modeOf with a malformed mode map', () => {
  it('skips a null entry instead of throwing', () => {
    const run = { tier: 'deep', mode: { architecture: null, docs: { mode: 'full' } } } as unknown as Parameters<typeof modeOf>[0];
    expect(() => modeOf(run, ['architecture', 'docs'])).not.toThrow();
    expect(modeOf(run, ['architecture', 'docs'])).toEqual({ tier: 'deep', label: 'incremental', fullDims: [{ dim: 'docs' }] });
  });

  it('isNotRequested is a trimmed, case-insensitive match and agrees with the skill constant', () => {
    expect(isNotRequested('not requested')).toBe(true);
    expect(isNotRequested(' Not Requested ')).toBe(true);
    expect(isNotRequested('no datastore in scope')).toBe(false);
    expect(isNotRequested('')).toBe(false);
    // The bridge does not expose the constant and a text read needs no ESM loader in Jest.
    const src = readFileSync(join(REPO_ROOT, 'skills/audit/run-schema.mjs'), 'utf8');
    const literal = /NOT_REQUESTED = "([^"]+)"/.exec(src)?.[1];
    expect(literal).toBeDefined();
    expect(isNotRequested(literal as string)).toBe(true);
  });

  it('inputTokensOf sums auditors and skeptics input, null without a cost', () => {
    expect(inputTokensOf(baseRun())).toBe(1200);
    expect(inputTokensOf({ ...baseRun(), cost: null })).toBeNull();
    const { cost: _cost, ...noCost } = baseRun();
    expect(inputTokensOf(noCost as Run)).toBeNull();
  });

  it('countNewParts counts new findings only, a keyed one as script-filed and the rest by origin; newParts is null without any origin', () => {
    const f = (over: Partial<Finding>): Finding => ({ id: 'x', status: 'new', severity: 'Minor', dimensions: ['docs'], ...over });
    const findings = [f({ origin: 'introduced' }), f({ origin: 'older' }), f({ key: 'deps-behind' }), f({}), f({ status: 'still-open', origin: 'older' })];
    expect(countNewParts(findings)).toEqual({ introduced: 1, older: 1, script: 1, undated: 1 });
    expect(newParts(findings)).toEqual({ introduced: 1, older: 1, script: 1, undated: 1 });
    expect(newParts([f({}), f({ key: 'deps-behind' }), f({ status: 'still-open', origin: 'older' })])).toBeNull();
    expect(newParts([])).toBeNull();
  });
});
