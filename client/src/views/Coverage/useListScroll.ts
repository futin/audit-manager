import { useLayoutEffect, useRef } from 'react';

const well = () => document.querySelector<HTMLElement>('.main');
const TOP = { well: 0, page: 0 };
const read = () => ({ well: well()?.scrollTop ?? 0, page: document.documentElement.scrollTop });
function write(at: { well: number; page: number }) {
  const main = well();
  if (main) main.scrollTop = at.well;
  document.documentElement.scrollTop = at.page;
}

/**
 * Keeps a list's scroll position while one of its files is open, and puts it back on the way out of the file. `list` names the list (its own address):
 * another run's or another filter's opens at the top. Which element scrolls depends on the width (the well beside the rail, the page on a phone), so both
 * are kept. By the time a file is drawn the list is gone and the browser has already clamped the position, so it is taken while the list still stands: as the
 * reader scrolls, when the list is opened or changed in place, and as the address changes.
 */
export function useListScroll(view: 'list' | 'file' | 'other', list: string) {
  const saved = useRef<{ list: string; at: ReturnType<typeof read> }>();
  const left = useRef(false);
  useLayoutEffect(() => {
    if (view === 'file') {
      left.current = true;
      write(TOP);
      return;
    }
    const back = left.current;
    left.current = false;
    if (view !== 'list') return;
    if (back) write(saved.current?.list === list ? saved.current.at : TOP);
    const keep = () => {
      saved.current = { list, at: read() };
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
