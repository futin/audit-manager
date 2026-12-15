import { isProvisional, shownPct } from '../../shared/provisional';

describe('isProvisional', () => {
  it.each([
    [null, 80, true],
    [0.35, 80, true],
    [0.799, 80, true],
    [0, 60, true],
    [0.29, 29, false],
    [0.57, 57, false],
    [0.58, 58, false],
    [0, 80, true],
    [0.79, 80, true],
    [0.7994, 80, true],
    [0.7996, 80, false],
    [0.8, 80, false],
    [1, 80, false],
    [0.6, 60, false],
    [0.59, 60, true],
    [1, 100, false],
    [0.999, 100, true]
  ])('share %p at firm %p -> provisional %p', (share, firm, want) => {
    expect(isProvisional(share, firm)).toBe(want);
  });
});

describe('shownPct', () => {
  it.each([
    [0, 0],
    [0.35, 35],
    [0.799, 79],
    [0.29, 29],
    [0.57, 57],
    [0.5, 50],
    [0.79, 79],
    [0.7994, 79],
    [0.7996, 80],
    [0.8, 80],
    [1, 100]
  ])('share %p shows %p', (share, want) => {
    expect(shownPct(share)).toBe(want);
  });
});
