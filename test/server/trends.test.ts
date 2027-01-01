import { buildTrends } from '../../server/src/rows/trends';
import { OPEN_STATUSES, openCounts } from '../../shared/derive';
import type { Finding, Run, RunRecord } from '../../shared/types';
import { loadSkill } from '../../server/src/skill/skill';
import type { Skill } from '../../server/src/skill/skill';
import { measuredRun, runAt } from '../fixtures';

let skill: Skill;
beforeAll(async () => {
  skill = await loadSkill();
});
const rec = (run: Run, runDay = run.runId.slice(0, 4) + '-' + run.runId.slice(4, 6) + '-' + run.runId.slice(6, 8)): RunRecord => ({
  file: `${runDay}-audit.json`,
  runDay,
  run
});
const withScores = (runId: string, scores: Record<string, number>, skipped: { dim: string; reason: string }[] = []): Run => measuredRun(runId, scores, skipped);
const finding = (id: string, status: Finding['status'], severity: Finding['severity'], firstSeen: string): Finding => ({
  id,
  status,
  severity,
  dimensions: ['fe-be'],
  firstSeen,
  claim: id
});

describe('buildTrends', () => {
  it('carried grade', () => {
    const runs = [
      rec(withScores('20261101T090000-aaaaaaa', { 'fe-be': 65 })),
      rec(withScores('20261102T090000-bbbbbbb', { docs: 95 })),
      rec(withScores('20261103T090000-ccccccc', { 'fe-be': 80, security: 91 }))
    ];
    const t = buildTrends(runs, { last: 'all' }, skill, 0, 0);
    expect(t.columns.map((c) => c.grades['fe-be'])).toEqual([
      { grade: 'C', score: 65, carried: false },
      { grade: 'C', score: 65, carried: true },
      { grade: 'B', score: 80, carried: false }
    ]);
    expect(t.columns.map((c) => c.grades.security)).toEqual([
      { grade: null, score: null, carried: false },
      { grade: null, score: null, carried: false },
      { grade: 'A', score: 91, carried: false }
    ]);
    expect(t.columns.map((c) => c.grades.docs)).toEqual([
      { grade: null, score: null, carried: false },
      { grade: 'A', score: 95, carried: false },
      { grade: 'A', score: 95, carried: true }
    ]);
  });

  it('last=5 counts runs, not days', () => {
    const ids = [
      '20261124T090000-aaaaaaa',
      '20261125T090000-bbbbbbb',
      '20261126T090000-ccccccc',
      '20261127T090000-ddddddd',
      '20261128T090000-eeeeeee',
      '20261129T090000-fffffff',
      '20261129T150000-ggggggg'
    ];
    const t = buildTrends(ids.map((id) => rec(runAt(id))), { last: 5 }, skill, 0, 0);
    expect(t.columns.map((c) => c.runId)).toEqual(ids.slice(2));
    expect(t.total).toBe(7);
    expect(t.columns.filter((c) => c.runDay === '2026-11-29')).toHaveLength(2);
  });

  it('from/to inclusive', () => {
    const runs = ['20261101T090000-aaaaaaa', '20261115T090000-bbbbbbb', '20261130T090000-ccccccc'].map((id) => rec(runAt(id)));
    const t = buildTrends(runs, { from: '2026-11-15', to: '2026-11-30' }, skill, 0, 0);
    expect(t.columns.map((c) => c.runDay)).toEqual(['2026-11-15', '2026-11-30']);
  });

  it('a range showing only the newest two of four runs carries a dimension last measured before it', () => {
    const runs = [
      rec(withScores('20261101T090000-aaaaaaa', { 'fe-be': 65 })),
      rec(withScores('20261102T090000-bbbbbbb', { docs: 95 })),
      rec(withScores('20261103T090000-ccccccc', { security: 91 })),
      rec(withScores('20261104T090000-ddddddd', { docs: 96 }))
    ];
    const t = buildTrends(runs, { last: 2 }, skill, 0, 0);
    expect(t.columns.map((c) => c.grades['fe-be'])).toEqual([
      { grade: 'C', score: 65, carried: true },
      { grade: 'C', score: 65, carried: true }
    ]);
    expect(t.columns.map((c) => c.grades.docs)).toEqual([
      { grade: 'A', score: 95, carried: true },
      { grade: 'A', score: 96, carried: false }
    ]);
  });

  it('a not-applicable dimension has no grade, is not carried and says why', () => {
    const runs = [
      rec(withScores('20261101T090000-aaaaaaa', { 'fe-be': 65 }, [{ dim: 'db', reason: 'no database in this repo' }])),
      rec(withScores('20261102T090000-bbbbbbb', { docs: 95 }))
    ];
    const t = buildTrends(runs, { last: 'all' }, skill, 0, 0);
    expect(t.columns.map((c) => c.grades.db)).toEqual([
      { grade: null, score: null, carried: false, notApplicable: { reason: 'no database in this repo' } },
      { grade: null, score: null, carried: false, notApplicable: { reason: 'no database in this repo' } }
    ]);
  });

  it('aging order', () => {
    const run = runAt('20261130T090000-aaaaaaa');
    run.findings = [
      finding('a', 'new', 'Minor', '2026-11-27'),
      finding('b', 'still-open', 'Minor', '2026-11-20'),
      finding('c', 'carried-unchanged', 'Critical', '2026-11-27'),
      finding('d', 'resolved', 'Critical', '2026-11-01'),
      finding('e', 'refuted', 'Critical', '2026-11-01'),
      finding('f', 'carried-not-run', 'Important', '2026-11-27'),
      finding('g', 'still-open', 'Minor', '2026-11-27')
    ];
    const t = buildTrends([rec(run)], { last: 'all' }, skill, 0, 0);
    // `carried-not-run` is still open: its dimension did not run, so nothing resolved it. `a` and `g` tie on day and severity, so input order decides.
    expect(t.aging.map((a) => a.id)).toEqual(['b', 'c', 'f', 'a', 'g']);
    expect(t.aging[0]).toMatchObject({ runId: run.runId, firstSeen: '2026-11-20', claim: 'b', status: 'still-open' });
  });

  it('aging lists the findings of the newest run in the range, not of an older run or of one after it', () => {
    const runs = ['20261101T090000-aaaaaaa', '20261115T090000-bbbbbbb', '20261130T090000-ccccccc'].map((id, i) => {
      const run = runAt(id);
      run.findings = [finding(`f${i}`, 'still-open', 'Minor', '2026-10-01')];
      return rec(run);
    });
    const aging = (range: Parameters<typeof buildTrends>[1]) => buildTrends(runs, range, skill, 0, 0).aging.map((a) => [a.id, a.runId]);
    expect(aging({ last: 'all' })).toEqual([['f2', '20261130T090000-ccccccc']]);
    expect(aging({ last: 2 })).toEqual([['f2', '20261130T090000-ccccccc']]);
    expect(aging({ from: '2026-11-01', to: '2026-11-15' })).toEqual([['f1', '20261115T090000-bbbbbbb']]);
  });

  it('an aging item is the whole finding plus its run id', () => {
    const run = runAt('20261130T090000-aaaaaaa');
    // `Required`: a field added to `Finding` fails to compile here until this finding has it.
    const full: Required<Finding> = {
      id: 'a', severity: 'Minor', dimensions: ['tests', 'bugs'], status: 'new', reason: 'dimension not run', file: 'server/src/x.ts', line: 3, claim: 'c',
      evidence: 'e', failureScenario: 'fs', verification: 'v', firstSeen: '2026-11-20', cited: [{ path: 'server/src/x.ts', v: 'a1' }, { path: 'gone.ts' }],
      fix: 'fx', key: 'tests-sync:server/src/x.ts', origin: 'older', standsFor: 2
    };
    run.findings = [full];
    expect(buildTrends([rec(run)], { last: 'all' }, skill, 0, 0).aging).toEqual([{ ...full, runId: run.runId }]);
  });

  it("an aging item's run id and first-seen day are the resolved ones, whatever the finding itself carries", () => {
    const run = runAt('20261130T090000-aaaaaaa');
    const { firstSeen: _none, ...undated } = finding('a', 'new', 'Minor', '');
    run.findings = [{ ...undated, runId: 'another-run' } as Finding];
    expect(buildTrends([rec(run)], { last: 'all' }, skill, 0, 0).aging[0]).toMatchObject({ runId: run.runId, firstSeen: '2026-11-30' });
  });

  it.each<[string, Parameters<typeof buildTrends>[1], string | null]>([
    ['a range that leaves out the newest run', { from: '2026-11-01', to: '2026-11-10' }, '2026-11-10'],
    ['a range that holds the newest run', { from: '2026-11-01', to: '2026-11-12' }, null],
    ['every run', { last: 'all' }, null],
    ['the last two runs', { last: 2 }, null],
    ['a range with no run', { from: '2026-10-01', to: '2026-10-31' }, null]
  ])('agingAsOf: %s', (_name, range, day) => {
    const runs = ['20261101T090000-aaaaaaa', '20261110T090000-bbbbbbb', '20261112T090000-ccccccc'].map((id) => rec(runAt(id)));
    expect(buildTrends(runs, range, skill, 0, 0).agingAsOf).toBe(day);
  });

  it('aging holds exactly the OPEN_STATUSES findings, agreeing with openCounts', () => {
    const run = runAt('20261130T090000-aaaaaaa');
    const statuses: Finding['status'][] = ['new', 'still-open', 'carried-unchanged', 'carried-not-run', 'resolved', 'refuted'];
    run.findings = statuses.map((s) => finding(s, s, 'Minor', '2026-11-27'));
    const t = buildTrends([rec(run)], { last: 'all' }, skill, 0, 0);
    expect(new Set(t.aging.map((a) => a.status))).toEqual(new Set(statuses.filter((s) => OPEN_STATUSES.has(s))));
    expect(t.aging).toHaveLength(openCounts(run.findings).M);
  });

  it('aging caps at 10 from 12 open findings, keeping the oldest 10', () => {
    const run = runAt('20261130T090000-aaaaaaa');
    // Newest first, so cutting to 10 before sorting would keep f2…f11 and drop the two oldest.
    run.findings = Array.from({ length: 12 }, (_, i) => finding(`f${i}`, 'new', 'Minor', `2026-11-${String(10 + i).padStart(2, '0')}`)).reverse();
    const t = buildTrends([rec(run)], { last: 'all' }, skill, 0, 0);
    expect(t.aging.map((a) => a.id)).toEqual(Array.from({ length: 10 }, (_, i) => `f${i}`));
  });

  it('a range starting mid-history carries from before it, and each column shows the state after its run', () => {
    const runs = [
      rec(withScores('20261101T090000-aaaaaaa', { 'fe-be': 65 })),
      rec(withScores('20261102T090000-bbbbbbb', { docs: 95 })),
      rec(withScores('20261103T090000-ccccccc', { 'fe-be': 80 })),
      rec(withScores('20261104T090000-ddddddd', { security: 91 }))
    ];
    const t = buildTrends(runs, { from: '2026-11-02', to: '2026-11-04' }, skill, 0, 0);
    expect(t.columns.map((c) => c.grades['fe-be'])).toEqual([
      { grade: 'C', score: 65, carried: true },
      { grade: 'B', score: 80, carried: false },
      { grade: 'B', score: 80, carried: true }
    ]);
    expect(t.columns.map((c) => c.grades.docs)).toEqual([
      { grade: 'A', score: 95, carried: false },
      { grade: 'A', score: 95, carried: true },
      { grade: 'A', score: 95, carried: true }
    ]);
    expect(t.columns.map((c) => c.overallScore)).toEqual(runs.slice(1).map((r, i) => skill.state.stateAfter(runs.slice(0, i + 2), r.run.runId)?.overall.score));
  });

  it('columns count their own new and resolved findings', () => {
    const older = runAt('20261101T090000-aaaaaaa');
    older.findings = [
      finding('a', 'new', 'Minor', '2026-11-01'),
      finding('b', 'new', 'Minor', '2026-11-01'),
      finding('c', 'new', 'Critical', '2026-11-01'),
      finding('d', 'resolved', 'Minor', '2026-10-01'),
      finding('e', 'resolved', 'Minor', '2026-10-01'),
      finding('f', 'refuted', 'Minor', '2026-10-01')
    ];
    const newer = runAt('20261102T090000-bbbbbbb');
    newer.findings = [finding('g', 'new', 'Minor', '2026-11-02'), ...['h', 'i', 'j', 'k'].map((id) => finding(id, 'resolved', 'Minor', '2026-10-01'))];
    const t = buildTrends([rec(older), rec(newer)], { last: 'all' }, skill, 2, 3);
    expect(t.columns.map((c) => [c.added, c.resolved])).toEqual([
      [3, 2],
      [1, 4]
    ]);
    expect(t).toMatchObject({ mdOnly: 2, unreadable: 3, total: 2 });
    expect(t).not.toHaveProperty('newest');
  });

  it("a column's open counts and tier are its own run's, by severity, whatever the other runs hold", () => {
    const older = runAt('20261101T090000-aaaaaaa', { tier: 'deep' });
    older.findings = [
      finding('a', 'new', 'Critical', '2026-11-01'),
      finding('b', 'still-open', 'Important', '2026-11-01'),
      finding('c', 'carried-unchanged', 'Important', '2026-11-01'),
      finding('d', 'carried-not-run', 'Minor', '2026-11-01'),
      finding('e', 'new', 'Minor', '2026-11-01'),
      finding('f', 'new', 'Minor', '2026-11-01'),
      finding('g', 'resolved', 'Critical', '2026-10-01'),
      finding('h', 'refuted', 'Important', '2026-10-01')
    ];
    const newer = runAt('20261102T090000-bbbbbbb', { tier: 'quick' });
    newer.findings = [finding('i', 'still-open', 'Minor', '2026-11-01'), finding('a', 'resolved', 'Critical', '2026-11-01')];
    const untiered = runAt('20261103T090000-ccccccc', { tier: undefined, findings: [] });
    const t = buildTrends([rec(older), rec(newer), rec(untiered)], { last: 'all' }, skill, 0, 0);
    expect(t.columns.map((c) => [c.tier, c.open])).toEqual([
      ['deep', { C: 1, I: 2, M: 3 }],
      ['quick', { C: 0, I: 0, M: 1 }],
      [null, { C: 0, I: 0, M: 0 }]
    ]);
  });

  it('overall and overallScore are the state after that run, and regraded only marks a regraded record', () => {
    const first = withScores('20261101T090000-aaaaaaa', { 'fe-be': 50 });
    const second = withScores('20261102T090000-bbbbbbb', { docs: 95 });
    const recs = [rec(first), { ...rec(second), regraded: { printed: 'B' } }];
    const t = buildTrends(recs, { last: 'all' }, skill, 0, 0);
    const after = recs.map((r) => skill.state.stateAfter(recs, r.run.runId)!.overall);
    expect(t.columns.map((c) => [c.overall, c.overallScore, c.regraded])).toEqual([
      [after[0].grade, after[0].score, false],
      [after[1].grade, after[1].score, true]
    ]);
    expect(after[1].score).not.toBe(second.overall?.score);
  });

  it('no runs gives no columns', () => {
    expect(buildTrends([], { last: 'all' }, skill, 0, 0)).toEqual({ total: 0, mdOnly: 0, unreadable: 0, columns: [], aging: [], agingAsOf: null });
  });

  it('a column carries its input tokens, null without a cost', () => {
    const withCost = rec(measuredRun('20261101T090000-aaaaaaa', { docs: 80 }));
    const noCost = rec(measuredRun('20261102T090000-bbbbbbb', { docs: 80 }, [], { cost: null }));
    const { columns } = buildTrends([withCost, noCost], { last: 'all' }, skill, 0, 0);
    expect(columns.map((c) => c.inputTokens)).toEqual([1200, null]);
  });

  it('a column says whether its record was imported', () => {
    const real = rec(measuredRun('20261101T000042-nogit', { docs: 80 }));
    const imported = rec(measuredRun('20261102T090000-bbbbbbb', { docs: 80 }, [], { imported: { from: 'x.md', at: '2026-12-01' }, cost: null }));
    const { columns } = buildTrends([real, imported], { last: 'all' }, skill, 0, 0);
    expect(columns.map((c) => c.imported)).toEqual([false, true]);
  });

  it('an aging item carries the finding text it has, and no keys for what it lacks', () => {
    const full: Finding = {
      ...finding('F-full', 'still-open', 'Important', '2026-11-01'),
      evidence: 'ev',
      failureScenario: 'fs',
      verification: 'vf',
      fix: 'fx',
      cited: [{ path: 'a.ts', v: 'abc' }, { path: 'b.ts' }]
    };
    const bare = finding('F-bare', 'still-open', 'Minor', '2026-11-02');
    const run = measuredRun('20261103T090000-aaaaaaa', { docs: 80 }, [], { findings: [full, bare] });
    const { aging } = buildTrends([rec(run)], { last: 'all' }, skill, 0, 0);
    expect(aging[0]).toMatchObject({ id: 'F-full', evidence: 'ev', failureScenario: 'fs', verification: 'vf', fix: 'fx', cited: [{ path: 'a.ts', v: 'abc' }, { path: 'b.ts' }] });
    expect(aging[1].id).toBe('F-bare');
    for (const k of ['evidence', 'failureScenario', 'verification', 'fix', 'cited', 'key']) expect(k in aging[1]).toBe(false);
  });

  it("splits a column's new findings into the four parts, leaving `added` the total", () => {
    const run = runAt('20261130T090000-aaaaaaa');
    const make = (n: number, over: Partial<Finding>, status: Finding['status'] = 'new') =>
      Array.from({ length: n }, (_, i) => ({ ...finding(`${status}-${JSON.stringify(over)}-${i}`, status, 'Minor', '2026-11-30'), ...over }));
    // `still-open` findings carry an origin here only to show that they are never counted.
    run.findings = [
      ...make(1, { origin: 'introduced' }),
      ...make(26, { origin: 'older' }),
      ...make(3, { key: 'tests-sync:server/src/x.ts' }),
      ...make(2, {}),
      ...make(5, { origin: 'introduced' }, 'still-open'),
      ...make(4, { key: 'tests-stamp' }, 'still-open')
    ];
    const [column] = buildTrends([rec(run)], { last: 'all' }, skill, 0, 0).columns;
    expect(column.added).toBe(32);
    expect(column.addedParts).toEqual({ introduced: 1, older: 26, script: 3, undated: 2 });
  });

  it('gives no parts to a run whose new findings carry no origin', () => {
    const keyed = runAt('20261101T090000-aaaaaaa');
    keyed.findings = [{ ...finding('a', 'new', 'Minor', '2026-11-01'), key: 'tests-stamp' }];
    const old = runAt('20261102T090000-bbbbbbb');
    old.findings = [finding('b', 'new', 'Minor', '2026-11-02'), { ...finding('c', 'still-open', 'Minor', '2026-11-01'), origin: 'older' }];
    const empty = runAt('20261103T090000-ccccccc', { findings: [] });
    const { columns } = buildTrends([rec(keyed), rec(old), rec(empty)], { last: 'all' }, skill, 0, 0);
    expect(columns.map((c) => [c.added, c.addedParts])).toEqual([
      [1, null],
      [1, null],
      [0, null]
    ]);
  });

  it('an aging item carries how many files a grouped finding stands for', () => {
    const run = runAt('20261130T090000-aaaaaaa');
    run.findings = [{ ...finding('a', 'still-open', 'Minor', '2026-11-20'), key: 'tests-stamp', standsFor: 212 }, finding('b', 'still-open', 'Minor', '2026-11-21')];
    const { aging } = buildTrends([rec(run)], { last: 'all' }, skill, 0, 0);
    expect(aging[0]).toMatchObject({ id: 'a', standsFor: 212 });
    expect('standsFor' in aging[1]).toBe(false);
  });
});
