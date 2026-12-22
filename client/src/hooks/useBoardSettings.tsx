import { useCallback, useRef, useState } from 'react';
import { SETTINGS_SOURCE_HEADER, type SettingsSource } from '../../../shared/settings';
import type { BoardSettings } from '../../../shared/types';
import { getJson, sendJson } from '../lib/api';

const sourceOf = (headers: Headers): SettingsSource => (headers.get(SETTINGS_SOURCE_HEADER) === 'defaults' ? 'defaults' : 'database');

/**
 * The server-side board settings (`GET`/`PUT /api/settings`). `source` says whether they are the stored ones or the defaults the server answers before it has
 * read its database; it is `null` exactly while `settings` is. `load` rethrows so the shell can tell an unreachable API from a good answer.
 */
export function useBoardSettings() {
  const [settings, setSettings] = useState<BoardSettings | null>(null);
  const [source, setSource] = useState<SettingsSource | null>(null);
  const [error, setError] = useState<string | null>(null);

  /** How many saves have been asked for, and how many of them have not finished yet. */
  const begun = useRef(0);
  const pending = useRef(0);

  /** How many reads have been asked for, and which of them is the newest whose answer was applied. */
  const asked = useRef(0);
  const applied = useRef(0);

  /**
   * A read that overlaps a save may carry the values from before it, so its answer is dropped: the save's own answer is the newer one. A read that answers
   * after a later one did is dropped too.
   */
  const load = useCallback(async () => {
    const pendingAtStart = pending.current > 0;
    const begunAtStart = begun.current;
    const mine = ++asked.current;
    let from: SettingsSource = 'database';
    const next = await getJson<BoardSettings>('/api/settings', { onHeaders: (h) => (from = sourceOf(h)) });
    if (pendingAtStart || begun.current !== begunAtStart || mine < applied.current) return;
    applied.current = mine;
    setSettings(next);
    setSource(from);
  }, []);

  /** The tail of the save queue: each save waits for the previous one's response to be applied before its own `PUT` goes out. */
  const tail = useRef<Promise<void>>(Promise.resolve());

  /**
   * Saves run one at a time in the order they were made, so the server applies the patches in that order and the last response applied is the stored state
   * (overlapping `PUT`s could otherwise land in either order and leave the control on a stale value). A failed save leaves `settings` at the last saved
   * value and sets `error` to the API's message; it never blocks the queue, and a later success clears `error`.
   */
  const save = useCallback((patch: Partial<BoardSettings>): Promise<void> => {
    begun.current += 1;
    pending.current += 1;
    const run = async () => {
      try {
        let from: SettingsSource = 'database';
        setSettings(await sendJson<BoardSettings>('PUT', '/api/settings', patch, { onHeaders: (h) => (from = sourceOf(h)) }));
        setSource(from);
        setError(null);
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Could not save settings.');
      } finally {
        pending.current -= 1;
      }
    };
    tail.current = tail.current.then(run);
    return tail.current;
  }, []);

  return { settings, source, save, error, load };
}
