const well = () => document.querySelector<HTMLElement>('.main');

/** Where the page is scrolled to. Which element scrolls depends on the width (the well beside the rail, the page on a phone), so both are kept. */
export type PageScroll = { well: number; page: number };
export const PAGE_TOP: PageScroll = { well: 0, page: 0 };

export const readScroll = (): PageScroll => ({ well: well()?.scrollTop ?? 0, page: document.documentElement.scrollTop });

export function writeScroll(at: PageScroll): void {
  const main = well();
  if (main) main.scrollTop = at.well;
  document.documentElement.scrollTop = at.page;
}

let left = PAGE_TOP;

/** Goes to the top for another page, keeping where this one was left. */
export function leavePage(): void {
  left = readScroll();
  writeScroll(PAGE_TOP);
}

/** Where the last page was left, for a view that puts it back when the reader returns. */
export const leftAt = (): PageScroll => left;
