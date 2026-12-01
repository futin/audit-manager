import { buildTrends } from '../../server/src/rows/trends';
import { OPEN_STATUSES, openCounts } from '../../shared/derive';
import type { Finding, Run, RunRecord } from '../../shared/types';
import { baseRun, runAt } from '../fixtures';

const DIMS = ['architecture', 'fe-be', 'db', 'runtime', 'tests', 'docs', 'bugs', 'security'];
const rec = (run: Run, runDay = run.runId.slice(0, 4) + '-' + run.runId.slice(4, 6) + '-' + run.runId.slice(6, 8)): RunRecord => ({
  file: `${runDay}-audit.json`,
  runDay,
  run
});
const withDims = (runId: string, ran: string[], grades: Record<string, 'A' | 'B' | 'C' | 'D' | 'E' | 'F'>, scores: Record<string, number> = {}): Run => {
  const run = runAt(runId);
  run.dims = { run: ran, skipped: [] };
  run.dimensions = Object.fromEntries(Object.entries(grades).map(([d, grade]) => [d, { grade, score: scores[d] ?? null, C: 0, I: 0, M: 0 }]));
  return run;
};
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
      rec(withDims('20261101T090000-aaaaaaa', ['fe-be'], { 'fe-be': 'C' }, { 'fe-be': 65 })),
      rec(withDims('20261102T090000-bbbbbbb', ['docs'], { docs: 'A' }, { docs: 95 })),
      rec(withDims('20261103T090000-ccccccc', ['fe-be', 'security'], { 'fe-be': 'B', security: 'A' }, { 'fe-be': 80, security: 91 }))
    ];
    const t = buildTrends(runs, { last: 'all' }, DIMS, 0, 0);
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
    const t = buildTrends(ids.map((id) => rec(runAt(id))), { last: 5 }, DIMS, 0, 0);
    expect(t.columns.map((c) => c.runId)).toEqual(ids.slice(2));
    expect(t.total).toBe(7);
    expect(t.columns.filter((c) => c.runDay === '2026-11-29')).toHaveLength(2);
  });

  it('from/to inclusive', () => {
    const runs = ['20261101T090000-aaaaaaa', '20261115T090000-bbbbbbb', '20261130T090000-ccccccc'].map((id) => rec(runAt(id)));
    const t = buildTrends(runs, { from: '2026-11-15', to: '2026-11-30' }, DIMS, 0, 0);
    expect(t.columns.map((c) => c.runDay)).toEqual(['2026-11-15', '2026-11-30']);
  });

  it('carry starts inside the range', () => {
    const runs = [
      rec(withDims('20261101T090000-aaaaaaa', ['fe-be'], { 'fe-be': 'C' })),
      rec(withDims('20261102T090000-bbbbbbb', ['docs'], { docs: 'A' }))
    ];
    const t = buildTrends(runs, { last: 1 }, DIMS, 0, 0);
    expect(t.columns[0].grades['fe-be']).toEqual({ grade: null, score: null, carried: false });
  });

  it('aging order', () => {
    const run = runAt('20261130T090000-aaaaaaa');
    run.findings = [
      finding('a', 'new', 'Minor', '2026-11-27'),
      finding('b', 'still-open', 'Minor', '2026-11-20'),
      finding('c', 'carried-unchanged', 'Critical', '2026-11-27'),
      finding('d', 'resolved', 'Critical', '2026-11-01'),
      finding('e', 'refuted', 'Critical', '2026-11-01'),
      finding('f', 'carried-not-run', 'Important', '2026-11-27')
    ];
    const t = buildTrends([rec(run)], { last: 'all' }, DIMS, 0, 0);
    // `carried-not-run` is still open: its dimension did not run, so nothing resolved it.
    expect(t.aging.map((a) => a.id)).toEqual(['b', 'c', 'f', 'a']);
    expect(t.aging[0]).toMatchObject({ runId: run.runId, firstSeen: '2026-11-20', claim: 'b', status: 'still-open' });
  });

  it('aging holds exactly the OPEN_STATUSES findings, agreeing with openCounts', () => {
    const run = runAt('20261130T090000-aaaaaaa');
    const statuses: Finding['status'][] = ['new', 'still-open', 'carried-unchanged', 'carried-not-run', 'resolved', 'refuted'];
    run.findings = statuses.map((s) => finding(s, s, 'Minor', '2026-11-27'));
    const t = buildTrends([rec(run)], { last: 'all' }, DIMS, 0, 0);
    expect(new Set(t.aging.map((a) => a.status))).toEqual(new Set(statuses.filter((s) => OPEN_STATUSES.has(s))));
    expect(t.aging).toHaveLength(openCounts(run.findings).M);
  });

  it('aging caps at 10 from 12 open findings', () => {
    const run = runAt('20261130T090000-aaaaaaa');
    run.findings = Array.from({ length: 12 }, (_, i) => finding(`f${i}`, 'new', 'Minor', `2026-11-${String(10 + i).padStart(2, '0')}`));
    const t = buildTrends([rec(run)], { last: 'all' }, DIMS, 0, 0);
    expect(t.aging).toHaveLength(10);
    expect(t.aging[0].id).toBe('f0');
  });

  it('a range starting mid-history carries nothing in from before it, and the first column carries no score', () => {
    const runs = [
      rec(withDims('20261101T090000-aaaaaaa', ['fe-be'], { 'fe-be': 'C' }, { 'fe-be': 65 })),
      rec(withDims('20261102T090000-bbbbbbb', ['docs'], { docs: 'A' }, { docs: 95 })),
      rec(withDims('20261103T090000-ccccccc', ['fe-be'], { 'fe-be': 'B' }, { 'fe-be': 80 })),
      rec(withDims('20261104T090000-ddddddd', ['security'], { security: 'A' }, { security: 91 }))
    ];
    const t = buildTrends(runs, { from: '2026-11-02', to: '2026-11-04' }, DIMS, 0, 0);
    expect(t.columns.map((c) => c.grades['fe-be'])).toEqual([
      { grade: null, score: null, carried: false },
      { grade: 'B', score: 80, carried: false },
      { grade: 'B', score: 80, carried: true }
    ]);
    expect(t.columns.map((c) => c.grades.docs)).toEqual([
      { grade: 'A', score: 95, carried: false },
      { grade: 'A', score: 95, carried: true },
      { grade: 'A', score: 95, carried: true }
    ]);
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
    const t = buildTrends([rec(older), rec(newer)], { last: 'all' }, DIMS, 2, 3);
    expect(t.columns.map((c) => [c.added, c.resolved])).toEqual([
      [3, 2],
      [1, 4]
    ]);
    expect(t).toMatchObject({ mdOnly: 2, unreadable: 3, total: 2 });
    expect(t).not.toHaveProperty('newest');
  });

  it('overallScore comes from the record and regraded only from a regraded record', () => {
    const scored = runAt('20261101T090000-aaaaaaa');
    scored.overall = { grade: 'D', bump: false, score: 52, heldBy: 'bugs' };
    const unscored = runAt('20261102T090000-bbbbbbb');
    unscored.overall = { grade: 'A', bump: false, score: 92 };
    const t = buildTrends([rec(scored), { ...rec(unscored), regraded: { printed: 'B' } }], { last: 'all' }, DIMS, 0, 0);
    expect(t.columns.map((c) => [c.overall, c.overallScore, c.regraded])).toEqual([
      ['D', 52, false],
      ['A', 92, true]
    ]);
  });

  it('no runs gives no columns', () => {
    expect(buildTrends([], { last: 'all' }, DIMS, 0, 0)).toEqual({ total: 0, mdOnly: 0, unreadable: 0, columns: [], aging: [] });
  });
});
