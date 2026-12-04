import { useCallback, useEffect, useRef, useState } from 'react';
import type { Box, RunView } from '../../../shared/types';
import { getLive } from '../lib/api';

/** How often a live run's view is refetched (board-run spec §6 "Refresh"). */
export const LIVE_POLL_MS = 5000;

/**
 * The open repo's run view: read on open, again whenever the tab becomes visible or `trigger` changes, and every 5 s while the view says a run is live
 * (nothing is polled otherwise). A failed read keeps what was shown: the run view is an addition to the page, not a reason to blank it. `drop` removes
 * the boxes of a dismissed run at once, before the next read confirms it. `reload` reads at once: a launch that just succeeded needs it, since an idle
 * view does not poll.
 */
export function useLiveRun(rowId: string, enabled: boolean, trigger: string): { view: RunView | null; drop: (launchId: string) => void; reload: () => void } {
  const [held, setHeld] = useState<{ rowId: string; view: RunView } | null>(null);
  const seq = useRef(0);
  const ctl = useRef<AbortController | null>(null);

  const load = useCallback(() => {
    ctl.current?.abort();
    const mine = ++seq.current;
    const c = new AbortController();
    ctl.current = c;
    getLive(rowId, { signal: c.signal }).then(
      (view) => mine === seq.current && setHeld({ rowId, view }),
      () => undefined
    );
  }, [rowId]);

  useEffect(() => {
    if (!enabled) return;
    load();
    const visible = () => document.visibilityState === 'visible' && load();
    document.addEventListener('visibilitychange', visible);
    return () => {
      document.removeEventListener('visibilitychange', visible);
      seq.current++;
      ctl.current?.abort();
    };
  }, [enabled, load, trigger]);

  const view = held && held.rowId === rowId ? held.view : null;
  const polling = enabled && view?.live === true;
  useEffect(() => {
    if (!polling) return;
    const t = setInterval(load, LIVE_POLL_MS);
    return () => clearInterval(t);
  }, [polling, load]);

  const drop = useCallback((launchId: string) => {
    setHeld((h) => {
      if (!h) return h;
      const gone = (b: Box | null) => b !== null && b.launchId === launchId;
      const dims = Object.fromEntries(Object.entries(h.view.dims).filter(([, b]) => !gone(b)));
      return { rowId: h.rowId, view: { ...h.view, repo: gone(h.view.repo) ? null : h.view.repo, dims } };
    });
  }, []);

  return { view, drop, reload: load };
}
