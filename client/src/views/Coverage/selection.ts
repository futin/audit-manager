import { between, type Selection } from './lines';

/** Which line of the line explorer is active and which lines are selected, and where a selection that is extended starts: plain rules on lines, no React. */

/** What the explorer knows of its selection. The lines are as given, maybe past the end of the file: `lineIn` and `rangeIn` say what they mean in it. */
export type SelectionState = {
  /** The line the keys go on from; null before there is one. */
  active: number | null;
  chosen: Selection | null;
  /** Where the selection was begun, which is what Shift extends it from. It says nothing without a selection: `startOf` is where one begins then. */
  anchor: number | null;
  /** The selection was cleared, and nothing has moved since: a Shift-press then selects its own line, not from the active one. */
  cleared: boolean;
  /** The lines of a drag over the line numbers that is not released yet. */
  drag: Selection | null;
  /** The line the pointer last picked: the keys go on from there once the drag ends. */
  picked: number;
};

export type SelectionEvent =
  /** The address names this line and range now, by someone else's hand. */
  | { type: 'address'; line: number | null; range: Selection | null }
  /** Moved to a line, by a jump or a plain key: the selection stays. */
  | { type: 'move'; line: number }
  /** These lines were selected outright: “Go to line”, Enter or Space. */
  | { type: 'select'; range: Selection }
  /** Shift and a key went to `line`; `from` is the line it started at. */
  | { type: 'extend'; line: number; from: number }
  /** The pointer went down on a line number. */
  | { type: 'press'; line: number; shift: boolean }
  /** The pointer is over a line; nothing unless a press came before it. */
  | { type: 'drag'; line: number }
  | { type: 'release' }
  | { type: 'clear' };

export const NO_SELECTION: SelectionState = { active: null, chosen: null, anchor: null, cleared: false, drag: null, picked: 1 };

/** The line held inside a file of `lines` lines: one named past the end is the last one. */
export const clampLine = (line: number, lines: number): number => Math.min(Math.max(line, 1), Math.max(lines, 1));

/** The line in the file; null for none, and while the file has no lines. */
export const lineIn = (line: number | null, lines: number): number | null => (line === null || lines === 0 ? null : clampLine(line, lines));

/** The range in the file; null for none, and while the file has no lines. */
export const rangeIn = (range: Selection | null, lines: number): Selection | null =>
  range === null || lines === 0 ? null : between(clampLine(range.lo, lines), clampLine(range.hi, lines));

/** The one place that says where a selection starts that is about to be extended: where it was begun, or at `other` when there is none. */
const startOf = ({ chosen, anchor }: SelectionState, lines: number, other: number): number =>
  rangeIn(chosen, lines) !== null && anchor !== null ? anchor : other;

/** The state after one event, in a file of `lines` lines. */
export function nextSelection(state: SelectionState, event: SelectionEvent, lines: number): SelectionState {
  const { active, anchor, drag } = state;
  const on = lineIn(active, lines);
  switch (event.type) {
    case 'address': {
      const { line, range } = event;
      // The known start may belong to a selection the address never got to. A drag under way keeps its own.
      const known = drag !== null || (range !== null && (anchor === range.lo || anchor === range.hi));
      return {
        ...state,
        active: line,
        chosen: range,
        // A filter names the same line as before: that is no move.
        cleared: state.cleared && range === null && line === active,
        anchor: known ? anchor : (range?.lo ?? null)
      };
    }
    case 'move':
      return { ...state, active: event.line, chosen: rangeIn(state.chosen, lines), cleared: false };
    case 'select':
      return { ...state, active: event.range.lo, chosen: event.range, anchor: event.range.lo, cleared: false };
    case 'extend': {
      const start = startOf(state, lines, event.from);
      return { ...state, active: event.line, chosen: between(start, event.line), anchor: start, cleared: false };
    }
    case 'press': {
      const { line, shift } = event;
      const start = shift ? startOf(state, lines, state.cleared || on === null ? line : on) : line;
      return { ...state, anchor: start, drag: between(start, line), picked: line };
    }
    case 'drag':
      // A press sets the start, and nothing takes it away while the drag lasts.
      return drag === null ? state : { ...state, drag: between(anchor!, event.line), picked: event.line };
    case 'release':
      return drag === null ? state : { ...state, active: state.picked, chosen: drag, drag: null, cleared: false };
    case 'clear':
      // The next extension starts anew, so the start goes too, or an address that names a selection ending on that line would take the old one for its own.
      // A drag under way keeps its own.
      return { ...state, active: on, chosen: null, cleared: true, anchor: drag === null ? null : anchor };
  }
}
