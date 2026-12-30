import { cursorOf, jumpTarget, keyLine, revealTop, wholeRows, type Box } from '../../client/src/views/Coverage/viewport';

/** 25 whole rows and 7 px of the next one. */
const at = (top: number, lines = 200): Box => ({ top, view: 507, lines });

describe('wholeRows', () => {
  it.each([
    [507, 25],
    [600, 30],
    [500, 25],
    [19, 1],
    [0, 1],
  ])('a box of %i px holds %i', (view, rows) => {
    expect(wholeRows(view)).toBe(rows);
  });
});

describe('cursorOf', () => {
  it.each([
    [0, null, null, 1, 'nothing active'],
    [0, 25, 25, 1, 'the last whole row'],
    [0, 26, null, 1, 'only 7 px of it show'],
    [1, 1, 1, 1, 'one pixel of slack at the top'],
    [2, 1, null, 2, 'past the slack at the top'],
    [13, 26, 26, 2, 'brought to the bottom edge'],
    [12, 26, 26, 2, 'one pixel of slack at the bottom'],
    [11, 26, null, 2, 'past the slack at the bottom'],
    [21, null, null, 2, 'slack for the first whole line'],
    [22, null, null, 3, 'past the slack for the first whole line'],
    [3493, 200, 200, 176, 'the end of the file'],
  ])('at %i px with line %s active: cursor %s, first whole line %i (%s)', (top, on, cursor, whole, _why) => {
    expect(cursorOf(at(top), on)).toEqual({ cursor, whole });
  });
  it('a file shorter than the box', () => {
    expect(cursorOf(at(0, 3), 3)).toEqual({ cursor: 3, whole: 1 });
  });
});

describe('revealTop', () => {
  it.each([
    [0, 1, null],
    [0, 25, null],
    [0, 26, 13],
    [0, 27, 33],
    [13, 1, 0],
    [13, 2, null],
    [13, 26, null],
    [33, 2, 20],
    [0, 200, 3493],
  ])('from %i px, line %i: %s', (top, line, next) => {
    expect(revealTop(at(top), line)).toBe(next);
  });
});

describe('jumpTarget', () => {
  it.each([
    ['down', 0, null, 10, 'the first one'],
    ['down', 0, 10, 30, 'the active line itself is left'],
    ['up', 0, 10, undefined, 'none above'],
    ['down', 13, 26, 30, 'from the line at the bottom edge'],
    ['up', 13, 26, 10, 'from the line at the bottom edge'],
    ['down', 180, null, 10, 'the first whole line itself counts'],
    ['up', 180, null, undefined, 'and is not above itself'],
    ['down', 200, null, 30, 'line 10 is off screen'],
    ['up', 600, null, 30, 'the nearest above'],
    ['down', 1980, 100, undefined, 'none below'],
    ['down', 0, 150, 10, 'the active line is off screen, so the box decides'],
  ] as const)('%s from %i px with line %s active: %s (%s)', (way, top, on, line, _why) => {
    expect(jumpTarget([10, 30, 100], way, at(top), on)).toBe(line);
  });
  it('goes nowhere without passages', () => {
    expect(jumpTarget([], 'down', at(0), 1)).toBeUndefined();
  });
});

describe('keyLine', () => {
  it.each([
    ['ArrowDown', 0, null, 1],
    ['ArrowUp', 0, null, 1],
    ['ArrowDown', 0, 25, 26],
    ['ArrowDown', 13, 26, 27],
    ['ArrowUp', 13, 26, 25],
    ['ArrowUp', 0, 1, 1],
    ['ArrowDown', 3493, 200, 200],
    ['ArrowDown', 33, 2, 3],
    ['ArrowUp', 33, 2, 3],
    ['PageDown', 0, 1, 26],
    ['PageDown', 13, 26, 51],
    ['PageUp', 13, 20, 1],
    ['PageDown', 3493, 190, 200],
    ['PageDown', 33, null, 28],
    ['PageUp', 1000, null, 26],
    ['Home', 3493, 200, 1],
    ['End', 0, 1, 200],
    ['Enter', 0, 1, null],
  ])('%s from %i px with line %s active: %s', (key, top, on, line) => {
    expect(keyLine(key, at(top), on)).toBe(line);
  });
});
