import { useEffect, useRef, useState } from 'react';
import type { CoverageCurrent, CoverageFile, CoverageFiles, CoverageNext, CoverageStatus, CoverageSummary } from '../../../shared/coverage';
import { ApiError, getCoverage, isAbort } from '../lib/api';
import { queryString } from '../lib/route';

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
  /** Appends the next page: of the files list, of a file's events, or of the plan's transitions. */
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

/**
 * One coverage GET. A new request (row, run, filters) hides the old answer at once and aborts it, so a late answer never lands. `refresh` refetches without
 * hiding what is shown (a new audit of the repo), and starts a files list again from its first page.
 */
export function useCoverage<K extends CoverageKind, R extends (K extends 'next' ? string : string | null)>(
  kind: K, rowId: string, runId: R, filters: CoverageParams = {}, { enabled = true, refresh = '' }: { enabled?: boolean; refresh?: string } = {}
): CoverageLoad<CoverageAnswer<K, R>> {
  type T = CoverageAnswer<K, R>;
  const url = coveragePath(kind, rowId, runId, filters);
  const [held, setHeld] = useState<Held<T> | null>(null);
  const [attempt, setAttempt] = useState(0);
  // The current request's controller: a further page belongs to it and dies with it.
  const live = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const ctl = new AbortController();
    live.current = ctl;
    setHeld((h) => (h?.url === url && worthKeeping(h.data) ? { ...h, error: null, more: false, failedMore: false } : null));
    getCoverage<T>(url, { signal: ctl.signal }).then(
      (data) => !ctl.signal.aborted && setHeld({ url, data, error: null, more: false, failedMore: false }),
      (e: unknown) => !ctl.signal.aborted && !isAbort(e) &&
        setHeld((h) => ({ url, data: h?.url === url ? h.data : null, error: asError(e), more: false, failedMore: false }))
    );
    return () => ctl.abort();
  }, [url, enabled, refresh, attempt]);

  const current = enabled && held?.url === url ? held : null;

  const loadMore = () => {
    const ctl = live.current;
    const first = current?.data as Paged | null | undefined;
    if (kind === 'summary' || !ctl || !first || current!.more) return;
    const next = coveragePath(kind, rowId, runId, { ...filters, offset: listOf(first).length });
    setHeld({ ...current!, error: null, more: true, failedMore: false });
    // The page joins only the items its offset was counted from: a refresh or a Retry that answered meanwhile has started the list again.
    const settle = (then: Omit<Held<T>, 'url' | 'more'>) =>
      setHeld((h) => (h?.url === url && h.data === first ? { url, more: false, ...then } : h));
    getCoverage<typeof first>(next, { signal: ctl.signal }).then(
      (page) => {
        if (ctl.signal.aborted) return;
        // A page the server could not read replaces the list with its typed state: its empty items must not pass for the end of it.
        const data = (isReadable(page.status) ? joined(first, page) : page) as T;
        settle({ data, error: null, failedMore: false });
      },
      (e: unknown) => {
        if (!ctl.signal.aborted && !isAbort(e)) settle({ data: first as T, error: asError(e), failedMore: true });
      }
    );
  };

  const retry = () => (current?.failedMore ? loadMore() : setAttempt((n) => n + 1));

  return { data: current?.data ?? null, error: current?.error ?? null, loadingMore: current?.more ?? false, loadMore, retry };
}
