import { useCallback, useEffect, useRef, useState } from 'react';
import type { RowSummary } from '../../../shared/types';
import { isAbort, isRefusal } from '../lib/api';
import { useRetryWhenVisible } from './useRetryWhenVisible';

/**
 * When a repo's page loads again: the string changes when the row's set of runs does, as a new run moves the latest id and a removed older one the count. A
 * refetch trigger only, never part of a `key`, so what is shown stays until the new answer lands.
 */
export const runSetOf = (row: RowSummary | undefined): string => `${row?.latest?.runId}|${row?.runCount}`;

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
 * - `runSet` is a refetch trigger only (for a repo's page, `runSetOf` its row): a re-audit refetches, but the old answer stays on screen
 *   until the new one lands, so a refreshed rows list never blanks the page. It stays too when that refetch fails, with the failure as `stale`, unless the API
 *   refused it (a 4xx): then what was shown is gone, a removed run for one, and the error takes its place.
 * - `load` must read nothing that `key` does not encode: it is not a dependency, so a new closure per render never refetches.
 *
 * The tab becoming visible loads again, whatever the newest load for the key answered: no key says every way the data can change while nobody looks, and no
 * view has to remember it. It goes as a `runSet` refetch does. A load in flight is not repeated, nor a good answer that `isFinal` says cannot change.
 *
 * A failed load is not the end of the page: the error comes with a `retry`. With nothing good held, the answer is null while a load runs again, as on the first
 * one.
 *
 * A superseded load, a retry included, is aborted in the cleanup, its `AbortError` is dropped, and the `live` flag stops any late answer from landing (an
 * answer can resolve between the abort and its check). A rejection that is not an `Error` is wrapped in one.
 */
export function useRowLoad<T>(
  key: string, enabled: boolean, runSet: string, load: (signal: AbortSignal) => Promise<T>, isFinal: (loaded: T) => boolean = () => false
): RowLoad<T> | null {
  const [held, setHeld] = useState<Held<T> | null>(null);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  const inFlight = useRef(false);

  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const ctl = new AbortController();
    inFlight.current = true;
    // This load replaces a failed one: no error, and so no Retry, while it runs.
    setHeld((h) => (h?.key === key && h.error ? { ...h, error: null } : h));
    load(ctl.signal).then(
      (loaded) => {
        if (!live) return;
        inFlight.current = false;
        setHeld({ key, good: { loaded }, error: null });
      },
      (e: unknown) => {
        if (!live) return;
        inFlight.current = false;
        if (isAbort(e)) return;
        const error = e instanceof Error ? e : new Error(String(e));
        setHeld((h) => ({ key, good: h?.key === key && !isRefusal(error) ? h.good : null, error }));
      }
    );
    return () => {
      live = false;
      inFlight.current = false;
      ctl.abort();
    };
    // `load` reads only what `key` encodes (see above), so it is left out on purpose.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled, runSet, attempt]);

  const current = enabled && held?.key === key ? held : null;
  const final = current !== null && current.good !== null && current.error === null && isFinal(current.good.loaded);
  useRetryWhenVisible(current !== null && !final, () => {
    if (!inFlight.current) retry();
  });

  if (!current) return null;
  const failure = current.error && { error: current.error, retry };
  return current.good ? { ...current.good, ...(failure ? { stale: failure } : {}) } : failure;
}
