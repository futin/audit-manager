import { sortRows, vsPrior } from '../../client/src/lib/rows';
import type { RowSummary } from '../../shared/types';

type Overall = { grade: string | null; score: number | null };

/** A row whose state overall is `{ grade, score }`, with `prior` as the overall of the state after the record before the newest. */
function ok(name: string, grade: string | null, c = 0, i = 0, runId = '20261101T000000Z', score: number | null = null, prior: Overall | null = null): RowSummary {
  return {
    id: name,
    name,
    path: `/p/${name}`,
    scope: '',
    state: 'ok',
    latest: { runId, runDay: '2026-11-01', mode: { tier: 'deep', label: 'full', fullDims: [] }, overall: { grade, score, heldBy: null, regraded: null }, grades: {}, open: { C: c, I: i, M: 0 } },
    hasPrior: prior !== null,
    repoState: { overall: { grade, score, heldBy: null }, dims: {}, lastMeasured: { runDay: '2026-11-01', modeLabel: 'deep · full', dims: null }, prior, delta: prior && prior.score !== null && score !== null ? score - prior.score : null },
    runCount: 1,
    mdOnly: 0,
    unreadable: []
  } as RowSummary;
}
function other(name: string, state: 'no-run-record' | 'folder-not-found'): RowSummary {
  return { id: name, name, path: `/p/${name}`, scope: '', state, latest: null, hasPrior: false, repoState: null, runCount: 0, mdOnly: 0, unreadable: [] };
}

const names = (rows: RowSummary[]) => rows.map((r) => r.name);

describe('sortRows', () => {
  const rows = [
    ok('alpha', 'B', 0, 1, '20261129T100000Z', 80),
    ok('beta', 'F', 0, 0, '20261130T100000Z', 20),
    ok('gamma', 'B', 1, 0, '20261101T100000Z', 80),
    ok('delta', null, 0, 0, '20261120T100000Z', null),
    other('eps', 'no-run-record'),
    other('zeta', 'folder-not-found'),
    other('aaa', 'no-run-record')
  ];

  it('worst: lowest score first, ties by open Critical then Important, no score after the best, then the unaudited groups', () => {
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

describe('worst-first by score', () => {
  it('lowest score first, null scores last, then the unaudited groups', () => {
    const rows = [ok('a', 'C', 0, 0, 'r', 65), ok('b', 'B', 0, 0, 'r', 78), ok('c', 'A', 0, 0, 'r', 93), ok('n', null, 0, 0, 'r', null), ok('e', 'E', 0, 0, 'r', 52), other('z', 'no-run-record')];
    expect(names(sortRows(rows, 'worst'))).toEqual(['e', 'a', 'b', 'c', 'n', 'z']);
  });
  it('equal scores tie on open Critical, then Important, then name', () => {
    const rows = [ok('b', 'C', 0, 1, 'r', 65), ok('a', 'C', 0, 1, 'r', 65), ok('c', 'C', 0, 2, 'r', 65), ok('d', 'C', 1, 0, 'r', 65)];
    expect(names(sortRows(rows, 'worst'))).toEqual(['d', 'c', 'a', 'b']);
  });
});

describe("worst-first reads the state's overall", () => {
  it("puts state overall 60 above 86 whatever the newest run's own overall says", () => {
    const sixty = ok('sixty', 'C', 0, 0, 'r', 60);
    sixty.latest!.overall = { grade: 'A', score: 95, heldBy: null, regraded: null };
    const eightySix = ok('eighty-six', 'B', 0, 0, 'r', 86);
    eightySix.latest!.overall = { grade: 'E', score: 40, heldBy: null, regraded: null };
    expect(names(sortRows([eightySix, sixty], 'worst'))).toEqual(['sixty', 'eighty-six']);
  });
});

describe('vsPrior', () => {
  const withPrior = (grade: string | null, score: number | null, priorGrade: string | null, priorScore: number | null): RowSummary =>
    ok('x', grade, 0, 0, 'r', score, { grade: priorGrade, score: priorScore });
  it('better score is up', () => expect(vsPrior(withPrior('C', 65, 'D', 52))).toEqual({ text: '↑ D 52 → C 65', dir: 'up' }));
  it('worse score is down', () => expect(vsPrior(withPrior('C', 65, 'B', 76))).toEqual({ text: '↓ B 76 → C 65', dir: 'down' }));
  it('same score is eq', () => expect(vsPrior(withPrior('B', 82, 'B', 82))).toEqual({ text: '= B 82', dir: 'eq' }));
  it('a move inside one letter is up', () => expect(vsPrior(withPrior('D', 52, 'D', 46))).toEqual({ text: '↑ D 46 → D 52', dir: 'up' }));
  // `delta` is null when either side has no score or the repo has one record: the column then shows nothing.
  it('no prior score shows nothing', () => expect(vsPrior(withPrior('D', 52, null, null))).toBeNull());
  it('no score now shows nothing', () => expect(vsPrior(withPrior(null, null, 'D', 52))).toBeNull());
  it('neither side scored shows nothing', () => expect(vsPrior(withPrior(null, null, null, null))).toBeNull());
  it('a repo with one record shows nothing', () => expect(vsPrior(ok('x', 'B', 0, 0, 'r', 80))).toBeNull());
  it('a row without a state shows nothing', () => expect(vsPrior(other('x', 'no-run-record'))).toBeNull());
});
