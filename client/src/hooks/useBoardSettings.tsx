import { useCallback, useState } from 'react';
import type { BoardSettings } from '../../../shared/types';
import { getJson, sendJson } from '../lib/api';

/** The server-side board settings (`GET`/`PUT /api/settings`). `load` rethrows so the shell can tell an unreachable API from a good answer. */
export function useBoardSettings() {
  const [settings, setSettings] = useState<BoardSettings | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setSettings(await getJson<BoardSettings>('/api/settings'));
  }, []);

  /** A failed save leaves `settings` at the last saved value and sets `error` to the API's message. */
  const save = useCallback(async (patch: Partial<BoardSettings>) => {
    try {
      setSettings(await sendJson<BoardSettings>('PUT', '/api/settings', patch));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save settings.');
    }
  }, []);

  return { settings, save, error, load };
}
