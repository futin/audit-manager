import { buildTrends } from '../../server/src/rows/trends';
import type { Finding, Run, RunRecord } from '../../shared/types';
import { baseRun, runAt } from '../fixtures';

const DIMS = ['architecture', 'fe-be', 'db', 'runtime', 'tests', 'docs', 'bugs', 'security'];
const rec = (run: Run, runDay = run.runId.slice(0, 4) + '-' + run.runId.slice(4, 6) + '-' + run.runId.slice(6, 8)): RunRecord => ({
  file: `${runDay}-audit.json`,
  runDay,
  run
});
const withDims = (runId: string, ran: string[], grades: Record<string, 'A' | 'B' | 'C' | 'D' | 'F'>): Run => {
  const run = runAt(runId);
  run.dims = { run: ran, skipped: [] };
  run.dimensions = Object.fromEntries(Object.entries(grades).map(([d, grade]) => [d, { grade, C: 0, I: 0, M: 0 }]));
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
      rec(withDims('20261101T090000-aaaaaaa', ['fe-be'], { 'fe-be': 'C' })),
      rec(withDims('20261102T090000-bbbbbbb', ['docs'], { docs: 'A' })),
      rec(withDims('20261103T090000-ccccccc', ['fe-be', 'security'], { 'fe-be': 'B', security: 'A' }))
    ];
    const t = buildTrends(runs, { last: 'all' }, DIMS, 0, 0);
    expect(t.columns.map((c) => c.grades['fe-be'])).toEqual([
      { grade: 'C', carried: false },
      { grade: 'C', carried: true },
      { grade: 'B', carried: false }
    ]);
    expect(t.columns.map((c) => c.grades.security)).toEqual([
      { grade: null, carried: false },
      { grade: null, carried: false },
      { grade: 'A', carried: false }
    ]);
    expect(t.columns.map((c) => c.grades.docs)).toEqual([
      { grade: null, carried: false },
      { grade: 'A', carried: false },
      { grade: 'A', carried: true }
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
    expect(t.columns[0].grades['fe-be']).toEqual({ grade: null, carried: false });
  });

  it('aging order', () => {
    const run = runAt('20261130T090000-aaaaaaa');
    run.findings = [
      finding('a', 'new', 'Minor', '2026-11-27'),
      finding('b', 'still-open', 'Minor', '2026-11-20'),
      finding('c', 'carried-unchanged', 'Critical', '2026-11-27'),
      finding('d', 'resolved', 'Critical', '2026-11-01'),
      finding('e', 'refuted', 'Critical', '2026-11-01')
    ];
    const t = buildTrends([rec(run)], { last: 'all' }, DIMS, 0, 0);
    expect(t.aging.map((a) => a.id)).toEqual(['b', 'c', 'a']);
    expect(t.aging[0]).toMatchObject({ runId: run.runId, firstSeen: '2026-11-20', claim: 'b', status: 'still-open' });
  });

  it('aging caps at 10 from 12 open findings', () => {
    const run = runAt('20261130T090000-aaaaaaa');
    run.findings = Array.from({ length: 12 }, (_, i) => finding(`f${i}`, 'new', 'Minor', `2026-11-${String(10 + i).padStart(2, '0')}`));
    const t = buildTrends([rec(run)], { last: 'all' }, DIMS, 0, 0);
    expect(t.aging).toHaveLength(10);
    expect(t.aging[0].id).toBe('f0');
  });

  it('newest counts', () => {
    const t = buildTrends([rec(baseRun())], { last: 'all' }, DIMS, 2, 3);
    expect(t.newest).toEqual({ new: 3, resolved: 2, refuted: 1 });
    expect(t).toMatchObject({ mdOnly: 2, unreadable: 3, total: 1 });
  });

  it('no runs gives no columns', () => {
    expect(buildTrends([], { last: 'all' }, DIMS, 0, 0)).toEqual({ total: 0, mdOnly: 0, unreadable: 0, columns: [], newest: null, aging: [] });
  });
});
