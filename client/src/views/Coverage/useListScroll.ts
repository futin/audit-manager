import { useLayoutEffect, useRef } from 'react';
import { leftAt, writeScroll, type PageScroll } from '../../lib/scroll';

/**
 * Puts a list's scroll position back on the way out of one of its files. `list` names the list (its own address): another run's or another filter's opens at
 * the top, as every page does (`useRoute`).
 */
export function useListScroll(view: 'list' | 'file' | 'other', list: string) {
  /** The list on screen, while one is. */
  const shown = useRef<string | undefined>(undefined);
  /** The list the open file was reached from, and where it was left. */
  const saved = useRef<{ list: string; at: PageScroll } | undefined>(undefined);
  useLayoutEffect(() => {
    if (view === 'file') {
      if (shown.current !== undefined) saved.current = { list: shown.current, at: leftAt() };
      shown.current = undefined;
      return;
    }
    if (view === 'list' && saved.current?.list === list) writeScroll(saved.current.at);
    saved.current = undefined;
    shown.current = view === 'list' ? list : undefined;
  }, [view, list]);
}
