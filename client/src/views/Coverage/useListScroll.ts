import { useLayoutEffect, useRef } from 'react';

const well = () => document.querySelector<HTMLElement>('.main');
const read = () => ({ well: well()?.scrollTop ?? 0, page: document.documentElement.scrollTop });
function write(at: { well: number; page: number }) {
  const main = well();
  if (main) main.scrollTop = at.well;
  document.documentElement.scrollTop = at.page;
}

/**
 * Keeps the list's scroll position while one of its files is open, and puts it back on the way out of the file. Which element scrolls depends on the width
 * (the well beside the rail, the page on a phone), so both are kept. The position is taken as the reader scrolls: by the time the file is drawn the list
 * is gone and the browser has already clamped it.
 */
export function useListScroll(view: 'list' | 'file' | 'other') {
  const saved = useRef<ReturnType<typeof read>>();
  const left = useRef(false);
  useLayoutEffect(() => {
    if (view === 'file') {
      left.current = true;
      write({ well: 0, page: 0 });
      return;
    }
    const back = left.current;
    left.current = false;
    if (view !== 'list') return;
    if (back && saved.current) write(saved.current);
    const keep = () => {
      saved.current = read();
    };
    window.addEventListener('scroll', keep, true);
    return () => window.removeEventListener('scroll', keep, true);
  }, [view]);
}
