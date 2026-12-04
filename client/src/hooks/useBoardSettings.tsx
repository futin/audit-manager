import { useCallback, useRef, useState } from 'react';
import type { BoardSettings } from '../../../shared/types';
import { getJson, sendJson } from '../lib/api';

/** The server-side board settings (`GET`/`PUT /api/settings`). `load` rethrows so the shell can tell an unreachable API from a good answer. */
export function useBoardSettings() {
  const [settings, setSettings] = useState<BoardSettings | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setSettings(await getJson<BoardSettings>('/api/settings'));
  }, []);

  /** The tail of the save queue: each save waits for the previous one's response to be applied before its own `PUT` goes out. */
  const tail = useRef<Promise<void>>(Promise.resolve());

  /**
   * Saves run one at a time in the order they were made, so the server merges the patches in that order and the last response applied is the file's state
   * (overlapping `PUT`s could otherwise land in either order and leave the control on a stale value). A failed save leaves `settings` at the last saved
   * value and sets `error` to the API's message; it never blocks the queue, and a later success clears `error`.
   */
  const save = useCallback((patch: Partial<BoardSettings>): Promise<void> => {
    const run = async () => {
      try {
        setSettings(await sendJson<BoardSettings>('PUT', '/api/settings', patch));
        setError(null);
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Could not save settings.');
      }
    };
    tail.current = tail.current.then(run);
    return tail.current;
  }, []);

  return { settings, save, error, load };
}
