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
   * Appends the next page: of the files list, of a file's events, or of the plan's transitions. A list whose own re-read failed or is still under way may be
   * out of date, so no page is joined to it: that re-read is asked for again, or waited for, and starts the list again. Only a quiet one that finds the same
   * evidence leaves the list as it is, and the page is then asked for.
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

/** `owed`: a quiet request for it met a 503 that will pass. The answer held says nothing of it, and it is asked for again by the clock. */
type Held<T> = { url: string; data: T | null; error: Error | null; more: boolean; failedMore: boolean; owed?: boolean };

/** Kept while asking again only when it has numbers: an old “pending” or the like would pass for the new request's answer. */
const worthKeeping = (data: unknown) => data !== null && isReadable((data as { status: CoverageStatus }).status);

type Paged = CoverageFiles | CoverageFile | CoverageNext;

/** The answer's paged list: the files list itself, a file's events, the plan's transitions. */
const listOf = (data: Paged): unknown[] => ('transitions' in data ? data.transitions.items : 'events' in data ? data.events.items : data.items);

function withItems<T extends Paged>(data: T, items: unknown[]): T {
  if ('transitions' in data) return { ...data, transitions: { ...data.transitions, items } };
  return 'events' in data ? { ...data, events: { ...data.events, items } } : { ...data, items };
}

/** A further page's answer with the items already loaded ahead of its own. */
const joined = <T extends Paged>(first: T, page: T): T => withItems(page, [...listOf(first), ...listOf(page)]);

/** A list's first page read again, with the items loaded behind the old one. Null unless both name the same evidence: only then is it still the same list. */
function continued<T extends Paged>(held: T, fresh: T): T | null {
  if (!isReadable(held.status) || !isReadable(fresh.status) || fresh.snapshot === undefined || fresh.snapshot !== held.snapshot) return null;
  return withItems(fresh, [...listOf(fresh), ...listOf(held).slice(listOf(fresh).length)]);
}

/** Whether the answer will be another one by itself: its own evidence waits to be ingested, or a summary names an audit or an update that does. */
function isAwaited(kind: CoverageKind, data: unknown): boolean {
  if (data === null) return false;
  if ((data as { status: CoverageStatus }).status === 'pending') return true;
  if (kind !== 'summary') return false;
  const summary = data as CoverageCurrent | CoverageSummary;
  return summary.runs.missing.some((r) => r.state === 'pending') || ('update' in summary && summary.update?.state === 'pending');
}

/** A server with no database has none until it is started again. */
const willPass = (error: ApiError) => error.code !== ERROR_CODES.dbNotConfigured;

const asError = (e: unknown) => (e instanceof Error ? e : new Error(String(e)));

/** How long after an answer that is still on its way (`isAwaited`, a 503) landed it is asked for again: the first time, then twice as long each time… */
export const COVERAGE_REASK_MS = 5000;
/** …up to this. */
export const COVERAGE_REASK_MAX_MS = 60_000;

/**
 * One coverage GET. A new request (row, run, filters) hides the old answer at once and aborts it, so a late answer never lands. `refresh` refetches without
 * hiding what is shown (a new audit of the repo), and starts a files list again from its first page.
 *
 * The tab becoming visible asks again, whatever the answer held (`useRetryWhenVisible`), so no page has to know in which ways its numbers can change. An answer
 * that will be another one shortly is also asked for by the clock: `COVERAGE_REASK_MS` after a `pending`, a summary that names a waiting audit or update, or a
 * 503 landed, then after twice the last wait, never more than `COVERAGE_REASK_MAX_MS`, for as long as it takes. A new request, one of the reader's and a tab
 * becoming visible start the waits anew. An answer that waits goes on being asked for when a re-ask fails, unless it is refused (a 4xx). A server with no
 * database (`not-configured`) has none until it is started again, so no wait runs for it.
 *
 * `evidence` is the `snapshot` of the page's summary, for the lists beside it: only the summary is asked by the clock, so its new evidence is what tells them.
 * An answer of another snapshot is asked for again when it was requested before that evidence was known. One requested since is as new as the summary, so two
 * answers never chase each other, and one that covers less than the summary (one audit's plan) is left alone.
 *
 * All of these requests are quiet: what is drawn, a notice and its error included, stays until the new answer lands. The loaded pages stay behind it when it is
 * of the same evidence. A good answer stays as it is when the request meets a 503, which adds no error of its own and is asked for again by the clock. A quiet
 * request never starts while another request of the hook is in flight, nor by the clock in a hidden tab, and a request of the reader's takes its place.
 *
 * While `shown` is false the answer is behind another page: it is kept, and none of these quiet requests is made for it. Once it is shown again, one is made if
 * the tab became visible meanwhile, its evidence is compared with the summary's, and the waits start anew. A new request and a `refresh` ask as ever.
 *
 * Pages are joined only when they are of the same evidence (`snapshot`): a further page of another one is dropped, `onRestart` is called for whatever else the
 * caller draws of that evidence, and the list is asked for again from its first page, its rows staying and `loadingMore` true until that answer lands.
 */
export function useCoverage<K extends CoverageKind, R extends (K extends 'next' ? string : string | null)>(
  kind: K, rowId: string, runId: R, filters: CoverageParams = {},
  { enabled = true, shown = true, refresh = '', evidence, onRestart }:
    { enabled?: boolean; shown?: boolean; refresh?: string; evidence?: string; onRestart?: () => void } = {}
): CoverageLoad<CoverageAnswer<K, R>> {
  type T = CoverageAnswer<K, R>;
  const url = coveragePath(kind, rowId, runId, filters);
  const [held, setHeld] = useState<Held<T> | null>(null);
  // The requests in flight, each null once it settles, and never both: a further page is asked for only once `first` has settled, and a new `first` aborts it.
  const first = useRef<AbortController | null>(null);
  const further = useRef<AbortController | null>(null);
  /** The requests the clock has made in a row: what the next wait is counted from. */
  const reasked = useRef(0);
  /** The evidence that was known when the newest first page was asked for. */
  const askedKnowing = useRef(evidence);
  /** The tab became visible while the answer was not shown, and nothing has asked for it since. */
  const missed = useRef(false);
  /** “Show more” was pressed while a quiet request was in flight. */
  const wanted = useRef(false);
  const restarted = useRef(onRestart);
  restarted.current = onRestart;
  const newest = useRef(held);
  newest.current = held;

  const ask = (quiet: boolean) => {
    if (!enabled) return;
    first.current?.abort();
    further.current?.abort();
    further.current = null;
    const ctl = new AbortController();
    first.current = ctl;
    askedKnowing.current = evidence;
    wanted.current = false;
    missed.current = false;
    if (!quiet) setHeld((h) => (h?.url === url && worthKeeping(h.data) ? { ...h, error: null, more: false, failedMore: false } : null));
    getCoverage<T>(url, { signal: ctl.signal }).then(
      (data) => {
        if (ctl.signal.aborted) return;
        first.current = null;
        const before = newest.current?.url === url ? newest.current.data : null;
        const same = quiet && kind !== 'summary' && before ? continued(before as Paged, data as Paged) : null;
        if (same && wanted.current) askMore(false, same);
        else setHeld({ url, data: (same as T | null) ?? data, error: null, more: false, failedMore: false });
      },
      (e: unknown) => {
        if (ctl.signal.aborted || isAbort(e)) return;
        first.current = null;
        const error = asError(e);
        setHeld((h) => {
          // Nobody asked, and what is drawn is good, an earlier failure beside it included. With `more` the reader does wait for it, and a 503 already shown
          // is replaced by the newer one.
          if (quiet && h?.url === url && !isUnavailable(h.error) && !h.more && worthKeeping(h.data) && isUnavailable(error)) return { ...h, owed: willPass(error) };
          return { url, data: h?.url === url ? h.data : null, error, more: false, failedMore: false };
        });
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
    // `ask` reads only what `url`, `enabled` and `evidence` say, and new evidence has its own effect below, so both are left out on purpose.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, enabled, refresh]);

  const current = enabled && held?.url === url ? held : null;

  function askMore(quiet: boolean, loaded: Paged) {
    further.current?.abort();
    const ctl = new AbortController();
    further.current = ctl;
    const next = coveragePath(kind, rowId, runId, { ...filters, offset: listOf(loaded).length });
    if (!quiet) setHeld({ url, data: loaded as T, error: null, more: true, failedMore: false });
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
  }

  const loadMore = () => {
    if (kind === 'summary' || !current?.data || current.more) return;
    reasked.current = 0;
    if (current.error && !current.failedMore) ask(false);
    if (first.current) {
      wanted.current = true;
      setHeld((h) => (h?.url === url ? { ...h, more: true } : h));
    } else askMore(false, current.data as Paged);
  };

  const again = (quiet: boolean) => (current?.failedMore ? askMore(quiet, current.data as Paged) : ask(quiet));
  const askQuietly = () => {
    if (first.current || further.current) return false;
    again(true);
    return true;
  };

  const awaited = isAwaited(kind, current?.data ?? null);
  const error = current?.error ?? null;
  // A failure that is no answer (an unreachable API, a 500) leaves an answer that waits as it was; a refusal is one, and waits for the reader. `owed` came
  // after whatever error is held.
  const clocked = current?.owed === true || (error ? (isUnavailable(error) ? willPass(error) : awaited && !isRefusal(error)) : awaited);
  useRetryWhenVisible(current !== null, () => {
    reasked.current = 0;
    if (shown) askQuietly();
    else missed.current = true;
  });

  const quietly = useRef(askQuietly);
  quietly.current = askQuietly;
  // Ahead of the evidence's effect, which then finds this request in flight.
  useEffect(() => {
    if (!shown || !missed.current) return;
    missed.current = false;
    quietly.current();
  }, [shown]);
  useEffect(() => {
    if (!clocked || !shown) {
      reasked.current = 0;
      return;
    }
    // One shot per answer: `current` is a new object whenever one lands, so the next wait is counted from there.
    const timer = setTimeout(() => {
      if (document.visibilityState !== 'hidden' && quietly.current()) reasked.current++;
    }, Math.min(COVERAGE_REASK_MS * 2 ** reasked.current, COVERAGE_REASK_MAX_MS));
    return () => clearTimeout(timer);
  }, [current, clocked, shown]);

  const snapshot = (current?.data as { snapshot?: string } | null | undefined)?.snapshot;
  useEffect(() => {
    if (!shown || evidence === undefined || snapshot === undefined || snapshot === evidence || askedKnowing.current === evidence) return;
    // One in flight is looked at when it lands: `current` is a new object then.
    if (!first.current && !further.current) ask(true);
    // `ask` reads only what `url`, `enabled` and `evidence` say, so it is left out on purpose.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current, snapshot, evidence, shown]);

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
