import { elapsedText } from '../../client/src/views/State/liveRun';

const T0 = '2026-12-04T09:00:00.000Z';
const at = (min: number, sec = 0) => Date.parse(T0) + min * 60_000 + sec * 1000;

describe('elapsedText', () => {
  it('reads "<1 min" under one minute', () => {
    expect(elapsedText(T0, null, at(0, 59))).toBe('<1 min');
    expect(elapsedText(T0, null, at(0))).toBe('<1 min');
  });

  it('reads whole minutes, then hours and minutes', () => {
    expect(elapsedText(T0, null, at(24, 30))).toBe('24 min');
    expect(elapsedText(T0, null, at(65))).toBe('1 h 5 min');
    expect(elapsedText(T0, null, at(120))).toBe('2 h');
  });

  it('stops at `to` for an ended box, whatever the clock says', () => {
    expect(elapsedText(T0, new Date(at(65)).toISOString(), at(500))).toBe('1 h 5 min');
  });

  it('is null without a start, or with a date it cannot parse', () => {
    expect(elapsedText(null, null, at(5))).toBeNull();
    expect(elapsedText('not a date', null, at(5))).toBeNull();
    expect(elapsedText(T0, 'yesterday-ish', at(5))).toBeNull();
  });
});
