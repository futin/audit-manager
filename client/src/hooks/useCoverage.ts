import { useEffect, useRef, useState } from 'react';
import type { CoverageCurrent, CoverageFile, CoverageFiles, CoverageNext, CoverageStatus, CoverageSummary } from '../../../shared/coverage';
import { ERROR_CODES } from '../../../shared/errors';
import { ApiError, getCoverage, isAbort, isRefusal } from '../lib/api';
import { queryString } from '../lib/route';
import { useRetryWhenVisible } from './useRetryWhenVisible';

export type CoverageKind = 'summary' | 'files' | 'file' | 'next';
/** The request's query: unset, empty and false fields are not sent, `true` is sent as 1. */
export type CoverageParams = Record<string, string | number | boolean | undefined>;

/** `runId` null asks the current-coverage routes, whose summary is another type; they have no `next`, which is always one run's. */
export type CoverageAnswer<K extends CoverageKind, R extends string | null> = K extends 'summary'
  ? R extends null ? CoverageCurrent : CoverageSummary
  : K extends 'files' ? CoverageFiles : K extends 'file' ? CoverageFile : CoverageNext;

export type CoverageLoad<T> = {
  /** The answer for the current request, typed non-ingested ones included, with every page loaded so far. Null until there is one. */
  data: T | null;
  error: Error | null;
  loadingMore: boolean;
  /**
   * Appends the next page: of the files list, of a file's events, or of the plan's transitions. A list whose own re-read failed or is still under way is out
   * of date, so no page is joined to it: that re-read is asked for again, or waited for, and starts the list again.
   */
  loadMore(): void;
  /** Asks again for what failed: the next page if that is what was refused, else the request itself, keeping what it holds meanwhile. */
  retry(): void;
};

/** A 503 (`busy`, `unavailable`, `not-configured`): the database cannot answer now, and it says why. */
export const isUnavailable = (error: Error | null): error is ApiError => error instanceof ApiError && error.status === 503;

/** Whether an answer's numbers mean anything (`shared/coverage.ts` on `status`). */
export const isReadable = (status: CoverageStatus): boolean => status === 'ok' || status === 'partial';

function coveragePath(kind: CoverageKind, rowId: string, runId: string | null, params: CoverageParams): string {
  const run = runId === null ? 'current' : encodeURIComponent(runId);
  return `/api/rows/${encodeURIComponent(rowId)}/coverage/${run}${kind === 'summary' ? '' : `/${kind}`}${queryString(params)}`;
}

type Held<T> = { url: string; data: T | null; error: Error | null; more: boolean; failedMore: boolean };

/** Kept while asking again only when it has numbers: an old “pending” or the like would pass for the new request's answer. */
const worthKeeping = (data: unknown) => data !== null && isReadable((data as { status: CoverageStatus }).status);

type Paged = CoverageFiles | CoverageFile | CoverageNext;

/** The answer's paged list: the files list itself, a file's events, the plan's transitions. */
const listOf = (data: Paged): unknown[] => ('transitions' in data ? data.transitions.items : 'events' in data ? data.events.items : data.items);

/** A further page's answer with the items already loaded ahead of its own. */
function joined<T extends Paged>(first: T, page: T): T {
  const items = [...listOf(first), ...listOf(page)];
  if ('transitions' in page) return { ...page, transitions: { ...page.transitions, items } };
  return 'events' in page ? { ...page, events: { ...page.events, items } } : { ...page, items };
}

const asError = (e: unknown) => (e instanceof Error ? e : new Error(String(e)));

/** How long after an answer that is still on its way (`pending`, a 503) landed it is asked for again: the first time, then twice as long each time… */
export const COVERAGE_REASK_MS = 5000;
/** …up to this. */
export const COVERAGE_REASK_MAX_MS = 60_000;

/**
 * One coverage GET. A new request (row, run, filters) hides the old answer at once and aborts it, so a late answer never lands. `refresh` refetches without
 * hiding what is shown (a new audit of the repo), and starts a files list again from its first page.
 *
 * An answer that will be another one shortly is asked for again by itself: `COVERAGE_REASK_MS` after a `pending` or a 503 landed, then after twice the last
 * wait, never more than `COVERAGE_REASK_MAX_MS`, for as long as it takes; and at once when the tab becomes visible, as after any other failure
 * (`useRetryWhenVisible`). A new request, one of the reader's and a tab becoming visible start the waits anew. A held `pending` goes on being asked for when a
 * re-ask fails, unless it is refused (a 4xx). A server with no database (`not-configured`) has none until it is started again, so no wait runs for it. Such a
 * request is quiet: what is drawn, a notice and its error included, stays until the new answer lands. It never starts while another request of the hook is in
 * flight nor in a hidden tab, and a request of the reader's takes its place.
 *
 * Pages are joined only when they are of the same evidence (`snapshot`): a further page of another one is dropped, `onRestart` is called for whatever else the
 * caller draws of that evidence, and the list is asked for again from its first page, its rows staying and `loadingMore` true until that answer lands.
 */
export function useCoverage<K extends CoverageKind, R extends (K extends 'next' ? string : string | null)>(
  kind: K, rowId: string, runId: R, filters: CoverageParams = {},
  { enabled = true, refresh = '', onRestart }: { enabled?: boolean; refresh?: string; onRestart?: () => void } = {}
): CoverageLoad<CoverageAnswer<K, R>> {
  type T = CoverageAnswer<K, R>;
  const url = coveragePath(kind, rowId, runId, filters);
  const [held, setHeld] = useState<Held<T> | null>(null);
  // The requests in flight, each null once it settles, and never both: a further page is asked for only once `first` has settled, and a new `first` aborts it.
  const first = useRef<AbortController | null>(null);
  const further = useRef<AbortController | null>(null);
  /** The requests the clock has made in a row: what the next wait is counted from. */
  const reasked = useRef(0);
  const restarted = useRef(onRestart);
  restarted.current = onRestart;

  const ask = (quiet: boolean) => {
    if (!enabled) return;
    first.current?.abort();
    further.current?.abort();
    further.current = null;
    const ctl = new AbortController();
    first.current = ctl;
    if (!quiet) setHeld((h) => (h?.url === url && worthKeeping(h.data) ? { ...h, error: null, more: false, failedMore: false } : null));
    getCoverage<T>(url, { signal: ctl.signal }).then(
      (data) => {
        if (ctl.signal.aborted) return;
        first.current = null;
        setHeld({ url, data, error: null, more: false, failedMore: false });
      },
      (e: unknown) => {
        if (ctl.signal.aborted || isAbort(e)) return;
        first.current = null;
        setHeld((h) => ({ url, data: h?.url === url ? h.data : null, error: asError(e), more: false, failedMore: false }));
      }
    );
  };

  useEffect(() => {
    reasked.current = 0;
    ask(false);
    return () => {
      first.current?.abort();
      further.current?.abort();
      first.current = further.current = null;
    };
    // `ask` reads only what `url` and `enabled` say, so it is left out on purpose.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, enabled, refresh]);

  const current = enabled && held?.url === url ? held : null;

  const askMore = (quiet: boolean) => {
    const loaded = current?.data as Paged | null | undefined;
    if (kind === 'summary' || !loaded || current!.more) return;
    further.current?.abort();
    const ctl = new AbortController();
    further.current = ctl;
    const next = coveragePath(kind, rowId, runId, { ...filters, offset: listOf(loaded).length });
    if (!quiet) setHeld({ ...current!, error: null, more: true, failedMore: false });
    // Not aborted, so no refresh or Retry has begun meanwhile: what is held is still the list the page's offset was counted from.
    const settle = (then: Omit<Held<T>, 'url' | 'more'>, more = false) => {
      further.current = null;
      setHeld({ url, more, ...then });
    };
    getCoverage<typeof loaded>(next, { signal: ctl.signal }).then(
      (page) => {
        if (ctl.signal.aborted) return;
        if (isReadable(page.status) && page.snapshot !== loaded.snapshot) {
          settle({ data: loaded as T, error: null, failedMore: false }, true);
          restarted.current?.();
          ask(true);
          return;
        }
        // A page the server could not read replaces the list with its typed state: its empty items must not pass for the end of it.
        const data = (isReadable(page.status) ? joined(loaded, page) : page) as T;
        settle({ data, error: null, failedMore: false });
      },
      (e: unknown) => {
        if (!ctl.signal.aborted && !isAbort(e)) settle({ data: loaded as T, error: asError(e), failedMore: true });
      }
    );
  };

  const loadMore = () => {
    if (kind === 'summary' || !current?.data || current.more) return;
    reasked.current = 0;
    if (current.error && !current.failedMore) ask(false);
    if (first.current) setHeld((h) => (h?.url === url ? { ...h, more: true } : h));
    else askMore(false);
  };

  const again = (quiet: boolean) => (current?.failedMore ? askMore(quiet) : ask(quiet));
  const askQuietly = () => {
    if (first.current || further.current) return false;
    again(true);
    return true;
  };

  const pending = (current?.data as { status: CoverageStatus } | null | undefined)?.status === 'pending';
  const error = current?.error ?? null;
  // A failure that is no answer (an unreachable API, a 500) leaves a held `pending` as it was; a refusal is one, and waits for the reader.
  const waiting = error ? isUnavailable(error) || (pending && !isRefusal(error)) : pending;
  const clocked = waiting && !(isUnavailable(error) && error.code === ERROR_CODES.dbNotConfigured);
  useRetryWhenVisible(waiting || error !== null, () => {
    reasked.current = 0;
    askQuietly();
  });

  const quietly = useRef(askQuietly);
  quietly.current = askQuietly;
  useEffect(() => {
    if (!clocked) {
      reasked.current = 0;
      return;
    }
    // One shot per answer: `current` is a new object whenever one lands, so the next wait is counted from there.
    const timer = setTimeout(() => {
      if (document.visibilityState !== 'hidden' && quietly.current()) reasked.current++;
    }, Math.min(COVERAGE_REASK_MS * 2 ** reasked.current, COVERAGE_REASK_MAX_MS));
    return () => clearTimeout(timer);
  }, [current, clocked]);

  return {
    data: current?.data ?? null,
    error,
    loadingMore: current?.more ?? false,
    loadMore,
    retry: () => {
      reasked.current = 0;
      again(false);
    }
  };
}
