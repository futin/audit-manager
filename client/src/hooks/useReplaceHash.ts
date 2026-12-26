import { useCallback, useEffect, useRef } from 'react';

/** The least time between two writes of the address. Chromium accepts 200 in 10 s and silently ignores the rest; a held key repeats 30 times a second. */
export const ADDRESS_EVERY_MS = 200;

/**
 * Replaces the address (never a new history entry) for a caller that may ask once per key repeat. A write goes out at once when the last one is
 * `ADDRESS_EVERY_MS` old; until then only the newest is kept, and it goes out when that time is over. One that is still waiting is dropped on unmount and when
 * someone else changes the address, so it never undoes a link, a filter or Back.
 */
export function useReplaceHash(): {
  replace(href: string): void;
  /** Whether the address is still the one this hook wrote last, so a caller that is ahead of it does not take it for a move. */
  isOwn(): boolean;
} {
  // The address as read back after the newest write: the browser may encode it differently from the `href`.
  const written = useRef<string | null>(null);
  const waiting = useRef<{ href: string; over: string }>();
  const timer = useRef<number>();

  const isOwn = useCallback(() => window.location.hash === written.current, []);
  const replace = useCallback((href: string) => {
    const write = (to: string) => {
      window.location.replace(to);
      written.current = window.location.hash;
      timer.current = window.setTimeout(() => {
        timer.current = undefined;
        const next = waiting.current;
        waiting.current = undefined;
        // `hashchange` comes a task after the change it tells of, so the address is looked at here too.
        if (next && window.location.hash === next.over) write(next.href);
      }, ADDRESS_EVERY_MS);
    };
    if (timer.current === undefined) write(href);
    else waiting.current = { href, over: window.location.hash };
  }, []);

  useEffect(() => {
    const onHash = () => {
      if (isOwn()) return;
      // Coming back to the written address later is a move as well.
      written.current = null;
      waiting.current = undefined;
    };
    window.addEventListener('hashchange', onHash);
    return () => {
      window.removeEventListener('hashchange', onHash);
      window.clearTimeout(timer.current);
      timer.current = undefined;
      waiting.current = undefined;
    };
  }, [isOwn]);

  return { replace, isOwn };
}
