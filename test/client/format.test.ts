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
    expect(runTime('20261129T101500-f791402')).toBe('11:15');
    expect(runTime('20260715T101500-abc1234')).toBe('12:15');
    expect(runTime('20261129T233000-abc1234')).toBe('00:30');
  });
  it('keeps the time of a git run in the first minute after midnight UTC', () => {
    // Only `-nogit` ids stamped 00:00:xx are imported records; a git run at that time is real.
    expect(runTime('20261129T000012-abc1234')).toBe('01:00');
  });
  it('keeps the time of a run outside git', () => {
    expect(runTime('20261129T101500-nogit')).toBe('11:15');
  });
  it('is null for imported and malformed ids', () => {
    for (const id of ['20261129T000001-nogit', '20261129T000012-nogit', 'garbage', '20261129T1015-abc1234']) expect(runTime(id)).toBeNull();
  });
});

describe('dayTime', () => {
  it('adds the time to the day', () => {
    expect(dayTime('2026-11-29', '20261129T101500-f791402', '2026-11-30')).toBe('29 Nov 11:15');
  });
  it('shows the day alone for an imported run', () => {
    expect(dayTime('2026-11-29', '20261129T000012-nogit', '2026-11-30')).toBe('29 Nov');
  });
});
