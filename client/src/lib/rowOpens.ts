import type { KeyboardEvent, MouseEvent } from 'react';

/**
 * Whether a click or key press on a row that holds a link is meant for the row. Not when it started on the link or a button, which do their own work, and not
 * with a modifier key: Ctrl, Cmd and Shift open the link elsewhere, and the reader's own page stays where it is. Of the keys, only Enter opens a row.
 */
export function opensRow(event: MouseEvent | KeyboardEvent): boolean {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return false;
  if ('key' in event && event.key !== 'Enter') return false;
  return (event.target as Element).closest('a, button') === null;
}
