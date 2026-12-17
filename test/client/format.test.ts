import { compactNumber, dayTime, runTime } from '../../client/src/lib/format';

describe('compactNumber', () => {
  it('prints small numbers whole and larger ones with one decimal', () => {
    const cases: [number, string][] = [[0, '0'], [950, '950'], [999, '999'], [1000, '1.0K'], [66683, '66.7K'], [999949, '999.9K'], [999950, '1.0M'], [1000000, '1.0M'], [17300000, '17.3M']];
    for (const [n, out] of cases) expect(compactNumber(n)).toBe(out);
  });
});

// `runTime` and `dayTime` print local time, and the expectations below are Berlin's (CET in winter, CEST in summer). `pnpm test:app` sets TZ; this fails
// with a plain message, instead of a puzzling time mismatch, when the suite is run in another zone.
describe('test timezone', () => {
  it('runs in Europe/Berlin', () => {
    expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe('Europe/Berlin');
    expect(new Date('2026-01-15T12:00:00Z').getTimezoneOffset()).toBe(-60);
    expect(new Date('2026-07-15T12:00:00Z').getTimezoneOffset()).toBe(-120);
  });
});

describe('runTime', () => {
  it('reads the UTC stamp as local HH:MM', () => {
    expect(runTime('20261129T101500-f791402', false)).toBe('11:15');
    expect(runTime('20260715T101500-abc1234', false)).toBe('12:15');
    expect(runTime('20261129T233000-abc1234', false)).toBe('00:30');
  });
  it('keeps the time of a git run in the first minute after midnight UTC', () => {
    expect(runTime('20261129T000012-abc1234', false)).toBe('01:00');
  });
  it('keeps the time of a real run outside git, the first minute after midnight UTC included', () => {
    // The API says whether a record was imported; the id's shape is no evidence: a real non-git run at 00:00:42 UTC has the imported records' shape.
    expect(runTime('20261129T101500-nogit', false)).toBe('11:15');
    expect(runTime('20261210T000042-nogit', false)).toBe('01:00');
  });
  it('is null for an imported record, whatever its id', () => {
    for (const id of ['20261210T000042-nogit', '20261129T000001-nogit', '20261129T101500-abc1234']) expect(runTime(id, true)).toBeNull();
  });
  it('is null for a malformed id, imported or not', () => {
    for (const id of ['garbage', '20261129T1015-abc1234']) {
      expect(runTime(id, false)).toBeNull();
      expect(runTime(id, true)).toBeNull();
    }
  });
});

describe('dayTime', () => {
  it('adds the time to the day', () => {
    expect(dayTime('2026-11-29', '20261129T101500-f791402', false, '2026-11-30')).toBe('29 Nov 11:15');
    expect(dayTime('2026-11-29', '20261129T000012-nogit', false, '2026-11-30')).toBe('29 Nov 01:00');
  });
  it('shows the day alone for an imported run', () => {
    expect(dayTime('2026-11-29', '20261129T000012-nogit', true, '2026-11-30')).toBe('29 Nov');
  });
});
