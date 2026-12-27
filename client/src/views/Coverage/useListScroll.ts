import { useLayoutEffect, useRef } from 'react';
import { PAGE_TOP, readScroll, writeScroll, type PageScroll } from '../../lib/scroll';

/**
 * Keeps a list's scroll position while one of its files is open, and puts it back on the way out of the file. `list` names the list (its own address):
 * another run's or another filter's opens at the top. By the time a file is drawn the list is gone and the browser has already clamped the position, so it is
 * taken while the list still stands: as the reader scrolls, when the list is opened or changed in place, and as the address changes.
 */
export function useListScroll(view: 'list' | 'file' | 'other', list: string) {
  const saved = useRef<{ list: string; at: PageScroll }>();
  const left = useRef(false);
  useLayoutEffect(() => {
    if (view === 'file') {
      left.current = true;
      writeScroll(PAGE_TOP);
      return;
    }
    const back = left.current;
    left.current = false;
    if (view !== 'list') return;
    if (back) writeScroll(saved.current?.list === list ? saved.current.at : PAGE_TOP);
    const keep = () => {
      saved.current = { list, at: readScroll() };
    };
    keep();
    window.addEventListener('scroll', keep, true);
    // A scroll is told of only at the browser's next frame, which leaving can beat. Capturing, so this runs before the listener that draws the next view.
    window.addEventListener('hashchange', keep, true);
    return () => {
      window.removeEventListener('scroll', keep, true);
      window.removeEventListener('hashchange', keep, true);
    };
  }, [view, list]);
}
