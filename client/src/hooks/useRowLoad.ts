import { useCallback, useEffect, useState } from 'react';
import { isAbort, isRefusal } from '../lib/api';
import { useRetryWhenVisible } from './useRetryWhenVisible';

type Failure = { error: Error; retry: () => void };
/**
 * What a row view has to draw from, for the current key only: the loaded value, or the error and a way to load again. `stale` is set on a loaded value while
 * the newest load for it has failed: the view keeps the value and says so beside it.
 */
export type RowLoad<T> = { loaded: T; stale?: Failure } | Failure;

/** `good` is the newest answer for `key`; `error` is set while the newest load for it has failed, whether or not there is a `good` to go on showing. */
type Held<T> = { key: string; good: { loaded: T } | null; error: Error | null };

/**
 * One view's server data (a repo's pages, the registered repos in Settings, one file's source): calls `load` whenever `key` or `runSet` changes while
 * `enabled`, and answers the result for the current `key`, or null until there is one.
 *
 * - `key` names what is shown (the row, plus the run or range). A new key hides the old answer at once.
 * - `runSet` is a refetch trigger only (for a repo's page, the row's latest run id and run count): a re-audit refetches, but the old answer stays on screen
 *   until the new one lands, so a refreshed rows list never blanks the page. It stays too when that refetch fails, with the failure as `stale`, unless the API
 *   refused it (a 4xx): then what was shown is gone, a removed run for one, and the error takes its place.
 * - `load` must read nothing that `key` does not encode: it is not a dependency, so a new closure per render never refetches.
 *
 * A failed load is not the end of the page: the error comes with a `retry`, and while the newest load for the key has failed, kept answer or not, the tab
 * becoming visible loads again. A load that succeeded or is in flight is not repeated. With nothing good held, the answer is null while a load runs again, as
 * on the first one.
 *
 * A superseded load, a retry included, is aborted in the cleanup, its `AbortError` is dropped, and the `live` flag stops any late answer from landing (an
 * answer can resolve between the abort and its check). A rejection that is not an `Error` is wrapped in one.
 */
export function useRowLoad<T>(key: string, enabled: boolean, runSet: string, load: (signal: AbortSignal) => Promise<T>): RowLoad<T> | null {
  const [held, setHeld] = useState<Held<T> | null>(null);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const ctl = new AbortController();
    // This load replaces a failed one: no error, and so no Retry, while it runs.
    setHeld((h) => (h?.key === key && h.error ? { ...h, error: null } : h));
    load(ctl.signal).then(
      (loaded) => live && setHeld({ key, good: { loaded }, error: null }),
      (e: unknown) => {
        if (!live || isAbort(e)) return;
        const error = e instanceof Error ? e : new Error(String(e));
        setHeld((h) => ({ key, good: h?.key === key && !isRefusal(error) ? h.good : null, error }));
      }
    );
    return () => {
      live = false;
      ctl.abort();
    };
    // `load` reads only what `key` encodes (see above), so it is left out on purpose.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled, runSet, attempt]);

  const current = enabled && held?.key === key ? held : null;
  useRetryWhenVisible(current !== null && current.error !== null, retry);

  if (!current) return null;
  const failure = current.error && { error: current.error, retry };
  return current.good ? { ...current.good, ...(failure ? { stale: failure } : {}) } : failure;
}
