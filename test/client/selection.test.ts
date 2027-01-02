import { NO_SELECTION, nextSelection, type SelectionEvent } from '../../client/src/views/Coverage/selection';

// The rule alone: which line is active and what is selected after a run of events, in a file of 200 lines. That the keys, the pointer and the address each send
// the right event is `coverage-lines.test.tsx`'s.

const LINES = 200;
const after = (events: SelectionEvent[]) => events.reduce((state, event) => nextSelection(state, event, LINES), NO_SELECTION);

const move = (line: number): SelectionEvent => ({ type: 'move', line });
const extend = (line: number, from: number): SelectionEvent => ({ type: 'extend', line, from });
const select = (lo: number, hi: number): SelectionEvent => ({ type: 'select', range: { lo, hi } });
const press = (line: number): SelectionEvent => ({ type: 'press', line, shift: false });
const shiftPress = (line: number): SelectionEvent => ({ type: 'press', line, shift: true });
const drag = (line: number): SelectionEvent => ({ type: 'drag', line });
const address = (line: number, lo?: number, hi?: number): SelectionEvent => ({
  type: 'address', line, range: lo === undefined || hi === undefined ? null : { lo, hi }
});
const release: SelectionEvent = { type: 'release' };
const clear: SelectionEvent = { type: 'clear' };

type Case = [what: string, events: SelectionEvent[], active: number, lo: number, hi: number];
const CASES: Case[] = [
  ['Shift and a key with nothing selected starts at the line it left', [move(100), extend(101, 100)], 101, 100, 101],
  ['a Shift-press with nothing selected starts at the active line', [move(100), shiftPress(105), release], 105, 100, 105],
  ['a Shift-press after a clear selects its own line', [select(10, 12), clear, shiftPress(20), release], 20, 20, 20],
  ['a Shift-press after a clear and a move starts at the active line', [select(10, 12), clear, move(21), shiftPress(25), release], 25, 21, 25],
  ['a filter that names the same line after a clear is no move', [select(10, 12), clear, address(10), shiftPress(20), release], 20, 20, 20],
  ['an address that moves the line after a clear is one', [select(10, 12), clear, address(15), shiftPress(20), release], 20, 15, 20],
  ['a cleared start is not taken for that of a range that ends there', [select(10, 20), clear, address(10, 5, 10), shiftPress(30), release], 30, 5, 30],
  ['a clear during a drag leaves the drag its start', [select(3, 4), press(10), clear, drag(14), release], 14, 10, 14],
  ['a range from the address is extended from its first line', [address(20, 18, 20), extend(21, 20)], 21, 18, 21],
  ['a move away keeps the selection and its start', [select(10, 12), move(100), extend(101, 100)], 101, 10, 101],
  ['a Shift-press above the start turns the selection round', [select(10, 12), shiftPress(5), release], 5, 5, 10],
  ['a range past the end of the file is cut to it by the next move', [address(500, 190, 500), move(3)], 3, 190, 200]
];

describe('where a selection starts and ends', () => {
  it.each(CASES)('%s', (_what, events, active, lo, hi) => {
    const state = after(events);
    expect({ active: state.active, chosen: state.chosen, drag: state.drag }).toEqual({ active, chosen: { lo, hi }, drag: null });
  });

  it('a drag or a release with no press before it returns the same state', () => {
    const state = after([select(10, 12)]);
    expect(nextSelection(state, drag(20), LINES)).toBe(state);
    expect(nextSelection(state, release, LINES)).toBe(state);
  });
});
