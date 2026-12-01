import { sortRows, vsPrior } from '../../client/src/lib/rows';
import type { RowSummary } from '../../shared/types';

function ok(name: string, grade: string | null, c = 0, i = 0, runId = '20261101T000000Z'): RowSummary {
  return {
    id: name,
    name,
    path: `/p/${name}`,
    scope: '',
    state: 'ok',
    latest: { runId, runDay: '2026-11-01', mode: { tier: 'deep', label: 'full', fullDims: [] }, overall: { grade, score: null, heldBy: null, regraded: null }, grades: {}, open: { C: c, I: i, M: 0 } },
    hasPrior: false,
    priorGrade: null, priorScore: null,
    runCount: 1,
    mdOnly: 0,
    unreadable: []
  } as RowSummary;
}
function other(name: string, state: 'no-run-record' | 'folder-not-found'): RowSummary {
  return { id: name, name, path: `/p/${name}`, scope: '', state, latest: null, hasPrior: false, priorGrade: null, priorScore: null, runCount: 0, mdOnly: 0, unreadable: [] };
}

const names = (rows: RowSummary[]) => rows.map((r) => r.name);

describe('sortRows', () => {
  const rows = [
    ok('alpha', 'B', 0, 1, '20261129T100000Z'),
    ok('beta', 'F', 0, 0, '20261130T100000Z'),
    ok('gamma', 'B', 1, 0, '20261101T100000Z'),
    ok('delta', null, 0, 0, '20261120T100000Z'),
    other('eps', 'no-run-record'),
    other('zeta', 'folder-not-found'),
    other('aaa', 'no-run-record')
  ];

  it('worst: F first, ties by open Critical then Important, no grade after A, then the unaudited groups', () => {
    expect(names(sortRows(rows, 'worst'))).toEqual(['beta', 'gamma', 'alpha', 'delta', 'aaa', 'eps', 'zeta']);
  });
  it('name: alphabetical, unaudited groups still last', () => {
    expect(names(sortRows(rows, 'name'))).toEqual(['alpha', 'beta', 'delta', 'gamma', 'aaa', 'eps', 'zeta']);
  });
  it('newest: latest runId descending', () => {
    expect(names(sortRows(rows, 'newest'))).toEqual(['beta', 'alpha', 'delta', 'gamma', 'aaa', 'eps', 'zeta']);
  });
  it('does not mutate its input', () => {
    const before = names(rows);
    sortRows(rows, 'name');
    expect(names(rows)).toEqual(before);
  });
});

describe('vsPrior', () => {
  const withPrior = (grade: string | null, prior: string | null): RowSummary => ({ ...ok('x', grade), hasPrior: true, priorGrade: prior });
  it('better grade is up', () => expect(vsPrior(withPrior('C', 'D'))).toEqual({ text: '↑ D → C', dir: 'up' }));
  it('worse grade is down', () => expect(vsPrior(withPrior('C', 'B'))).toEqual({ text: '↓ B → C', dir: 'down' }));
  it('same grade is eq', () => expect(vsPrior(withPrior('B', 'B'))).toEqual({ text: '= B', dir: 'eq' }));
  it('no prior is first record', () => expect(vsPrior(ok('x', 'B'))).toEqual({ text: 'first record', dir: 'first' }));
  it('a null grade shows a dash and ranks below F', () => {
    expect(vsPrior(withPrior(null, 'F'))).toEqual({ text: '↓ F → –', dir: 'down' });
    expect(vsPrior(withPrior('F', null))).toEqual({ text: '↑ – → F', dir: 'up' });
  });
});
