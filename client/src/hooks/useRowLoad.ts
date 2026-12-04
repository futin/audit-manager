import { useEffect, useState } from 'react';
import { isAbort } from '../lib/api';

/** What a row view has to draw from: the loaded value or the error, for the current key only. */
export type RowLoad<T> = { loaded: T } | { error: Error };

type Held<T> = ({ loaded: T } | { error: Error }) & { key: string };

/**
 * One row view's server data (the State, Run and Trends views): calls `load` whenever `key` or `runSet` changes while `enabled`, and answers the result
 * for the current `key`, or null until there is one.
 *
 * - `key` names what is shown (the row, plus the run or range). A new key hides the old answer at once.
 * - `runSet` is a refetch trigger only (the row's latest run id and run count): a re-audit refetches, but the old answer stays on screen until the new one
 *   lands, so a refreshed rows list never blanks the page.
 * - `load` must read nothing that `key` does not encode: it is not a dependency, so a new closure per render never refetches.
 *
 * A superseded load is aborted in the cleanup, its `AbortError` is dropped, and the `live` flag stops any late answer from landing (an answer can resolve
 * between the abort and its check). A rejection that is not an `Error` is wrapped in one.
 */
export function useRowLoad<T>(key: string, enabled: boolean, runSet: string, load: (signal: AbortSignal) => Promise<T>): RowLoad<T> | null {
  const [held, setHeld] = useState<Held<T> | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const ctl = new AbortController();
    load(ctl.signal).then(
      (loaded) => live && setHeld({ key, loaded }),
      (error: unknown) => live && !isAbort(error) && setHeld({ key, error: error instanceof Error ? error : new Error(String(error)) })
    );
    return () => {
      live = false;
      ctl.abort();
    };
    // `load` reads only what `key` encodes (see above), so it is left out on purpose.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled, runSet]);

  if (!enabled || !held || held.key !== key) return null;
  return 'error' in held ? { error: held.error } : { loaded: held.loaded };
}
