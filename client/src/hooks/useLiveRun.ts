import { useCallback, useEffect, useRef, useState } from 'react';
import type { Box, RunView } from '../../../shared/types';
import { getLive, isAbort } from '../lib/api';

/** How often a live run's view is refetched (board-run spec §6 "Refresh"). */
export const LIVE_POLL_MS = 5000;

/**
 * The open repo's run view: read on open, again whenever the tab becomes visible or `trigger` changes, and every 5 s while the view says a run is live or the
 * newest read failed (nothing is polled otherwise) and the tab is not hidden: a tick in a hidden tab does nothing, and showing the tab again reads at once. A
 * poll tick that finds a read still in flight does nothing too, so a read slower than 5 s lands instead of being aborted by the next tick; the read on open, on
 * `trigger`, on the tab becoming visible and by `reload` supersedes one in flight, since each is a fresh demand. A failed read keeps what was shown: the run
 * view is an addition to the page, not a reason to blank it; it is retried every 5 s until one lands, even while idle (but not while the tab is hidden), and a
 * superseded (aborted) read is not a failure. `drop` removes the boxes of a dismissed run at once, before the next read confirms it. `reload` reads at once: a
 * launch that just succeeded needs it, since an idle view does not poll, and so does a dismissal that failed, since the run may be gone already.
 */
export function useLiveRun(rowId: string, enabled: boolean, trigger: string): { view: RunView | null; drop: (launchId: string) => void; reload: () => void } {
  const [held, setHeld] = useState<{ rowId: string; view: RunView } | null>(null);
  // The row whose newest read failed, keyed like `held` so one repo's failure never drives another's polling.
  const [failed, setFailed] = useState<string | null>(null);
  const seq = useRef(0);
  // The read in flight; null once it settles. Only the newest read's settling clears it.
  const ctl = useRef<AbortController | null>(null);

  const load = useCallback(() => {
    ctl.current?.abort();
    const mine = ++seq.current;
    const c = new AbortController();
    ctl.current = c;
    getLive(rowId, { signal: c.signal })
      .then(
        (view) => {
          if (mine !== seq.current) return;
          setHeld({ rowId, view });
          setFailed(null);
        },
        (e: unknown) => {
          if (mine === seq.current && !isAbort(e)) setFailed(rowId);
        }
      )
      .finally(() => {
        if (ctl.current === c) ctl.current = null;
      });
  }, [rowId]);

  /** A poll tick: start a read only when none is in flight and the tab is not hidden (showing it again reads at once). */
  const poll = useCallback(() => {
    if (ctl.current === null && document.visibilityState !== 'hidden') load();
  }, [load]);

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
  const polling = enabled && (view?.live === true || failed === rowId);
  useEffect(() => {
    if (!polling) return;
    const t = setInterval(poll, LIVE_POLL_MS);
    return () => clearInterval(t);
  }, [polling, poll]);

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
