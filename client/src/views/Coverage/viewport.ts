/** Where the line explorer's box stands over the file, and where a key or a jump goes from there: plain arithmetic on pixels and lines. */

/** A row's height, fixed so that any line's place is known without drawing the ones before it. LineExplorer.css says the same. */
export const ROW = 20;

/** `top` is the scroll offset and `view` the visible height, both in pixels; `lines` is the file's length. */
export type Box = { top: number; view: number; lines: number };

/** How many whole rows fit, at least one. */
export const wholeRows = (view: number): number => Math.max(1, Math.floor(view / ROW));

/**
 * Where a key or a jump starts: `cursor`, the active line `on` while the whole of it is on screen, else `whole`, the first line shown whole.
 *
 * Seen is seen in pixels: the box is rarely a whole number of rows, and the line brought to its bottom edge leaves a part of one at the top. A pixel of
 * slack for a zoomed scroll position.
 */
export function cursorOf({ top, view, lines }: Box, on: number | null): { cursor: number | null; whole: number } {
  const whole = Math.min(lines, Math.ceil((top - 1) / ROW) + 1);
  const cursor = on !== null && (on - 1) * ROW >= top - 1 && on * ROW <= top + view + 1 ? on : null;
  return { cursor, whole };
}

/** The passage a "Next" button goes to, out of `starts` in file order; undefined when there is none that way. */
export function jumpTarget(starts: number[], way: 'up' | 'down', box: Box, on: number | null): number | undefined {
  const { cursor, whole } = cursorOf(box, on);
  return way === 'up' ? [...starts].reverse().find((l) => l < (cursor ?? whole)) : starts.find((l) => l > (cursor ?? whole - 1));
}

/** The scroll offset that just shows the line; null when the whole of it is on screen. */
export function revealTop({ top, view }: Box, line: number): number | null {
  const y = (line - 1) * ROW;
  return y < top ? y : y + ROW > top + view ? y + ROW - view : null;
}

/** The line a step key goes to, held inside the file; null for a key that is no step. */
export function keyLine(key: string, box: Box, on: number | null): number | null {
  const { cursor, whole } = cursorOf(box, on);
  const from = cursor ?? whole;
  const page = wholeRows(box.view);
  const steps: Record<string, number> = {
    ArrowDown: cursor === null ? whole : from + 1,
    ArrowUp: cursor === null ? whole : from - 1,
    PageDown: from + page,
    PageUp: from - page,
    Home: 1,
    End: box.lines
  };
  return key in steps ? Math.min(Math.max(steps[key], 1), Math.max(box.lines, 1)) : null;
}
