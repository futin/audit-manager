import { createContext, useContext, useSyncExternalStore } from 'react';
import { CONFIDENCES, CURRENT_SIGNALS, FILE_SORTS, SIGNAL_CODES, type Confidence, type CurrentSignal, type FileSort, type SignalCode } from '../../../shared/coverage';
import { isDay } from '../../../shared/derive';
import { BOARD_SETTING_VALUES } from '../../../shared/settings';
import type { BoardSettings } from '../../../shared/types';
import { TABS, type Tab } from './findings';
import { leavePage } from './scroll';

export type RangeValue = { preset: BoardSettings['trendsRange'] } | { from: string; to: string };

/** Coverage's list controls. */
export type CoverageQuery = { dim?: string; signal?: CurrentSignal; sort?: FileSort; q?: string };
/** Run › Reads' header filters and list controls. `shard` comes with `dim` and excludes `agent`. */
export type ReadsQuery = {
  dim?: string;
  shard?: number;
  agent?: string;
  confidence?: Confidence;
  attempts?: boolean;
  verification?: boolean;
  signal?: SignalCode;
  sort?: FileSort;
  q?: string;
};
const PLAN_BUCKETS = ['deferred', 'skipped'] as const;
/**
 * The Next run page's own filters, on `reads-next` and `coverage-next`. No `bucket` is the Picked tab. `planDim` narrows the plan's list; the `dim` beside it
 * on `reads-next` is the Reads list's filter, carried for the way back, and never reaches the plan.
 */
export type PlanQuery = { bucket?: (typeof PLAN_BUCKETS)[number]; planDim?: string };
/** Where the one-file page is: the version key, the line scrolled to and the selected range. */
export type FileAt = { v?: string; line?: number; lo?: number; hi?: number };

export type Route =
  | { view: 'overview'; sort?: BoardSettings['overviewSort'] }
  | { view: 'settings' }
  | { view: 'state'; rowId: string }
  /** `dim` and `tab` are the findings filter; a missing one is All dimensions and the tab the page opens on. */
  | { view: 'run'; rowId: string; runId?: string; findingId?: string; dim?: string; tab?: Tab }
  | { view: 'trends'; rowId: string; range?: RangeValue }
  | ({ view: 'coverage'; rowId: string } & CoverageQuery)
  | ({ view: 'coverage-next'; rowId: string } & PlanQuery)
  | ({ view: 'coverage-file'; rowId: string } & CoverageQuery & FileAt)
  | ({ view: 'reads'; rowId: string; runId: string } & ReadsQuery)
  | ({ view: 'reads-next'; rowId: string; runId: string } & ReadsQuery & PlanQuery)
  | ({ view: 'reads-file'; rowId: string; runId: string } & ReadsQuery & FileAt);

const PRESETS = BOARD_SETTING_VALUES.trendsRange;
const SORTS = BOARD_SETTING_VALUES.overviewSort;
const OVERVIEW: Route = { view: 'overview' };

function decode(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function parseRange(query: string): RangeValue | undefined {
  const params = new URLSearchParams(query);
  const preset = params.get('range');
  if (preset && (PRESETS as readonly string[]).includes(preset)) return { preset: preset as (typeof PRESETS)[number] };
  const from = params.get('from');
  const to = params.get('to');
  // Only a real, ordered pair is a custom range; anything else falls back to the Board setting's preset rather than a "Bad range." from the API.
  if (from && to && isDay(from) && isDay(to) && from <= to) return { from, to };
  return undefined;
}

/** The reader's Overview sort; anything but a shared value is no sort, so the saved setting applies rather than a broken route. */
function parseSort(query: string): BoardSettings['overviewSort'] | undefined {
  const sort = new URLSearchParams(query).get('sort');
  return sort && (SORTS as readonly string[]).includes(sort) ? (sort as (typeof SORTS)[number]) : undefined;
}

const oneOf = <T extends string>(value: string | null, allowed: readonly T[]): T | undefined => allowed.find((a) => a === value);
const matching = (value: string | null, shape: RegExp): string | undefined => (value !== null && shape.test(value) ? value : undefined);
const positive = (value: string | null): number | undefined => (value !== null && /^[1-9]\d{0,8}$/.test(value) ? Number(value) : undefined);
/** The object without its unset fields, so a route holds only what its hash carries. */
const set = <T extends object>(fields: T): T => Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) as T;

const DIM = /^[a-z][a-z-]*$/;
const AGENT = /^[\w.-]{1,200}$/;
const VERSION_KEY = /^[0-9a-f-]{36}:\d+$/;

function listQuery<S extends string>(params: URLSearchParams, signals: readonly S[]) {
  return {
    dim: matching(params.get('dim'), DIM),
    signal: oneOf(params.get('signal'), signals),
    sort: oneOf(params.get('sort'), FILE_SORTS),
    q: params.get('q') || undefined
  };
}

function readsQuery(params: URLSearchParams): ReadsQuery {
  const { dim, signal, sort, q } = listQuery(params, SIGNAL_CODES);
  const shard = dim === undefined ? undefined : positive(params.get('shard'));
  return set({
    dim,
    shard,
    agent: shard === undefined ? matching(params.get('agent'), AGENT) : undefined,
    confidence: oneOf(params.get('confidence'), CONFIDENCES),
    attempts: params.get('attempts') === '1' || undefined,
    verification: params.get('verification') === '1' || undefined,
    signal,
    sort,
    q
  });
}

const planQuery = (params: URLSearchParams): PlanQuery => set({ bucket: oneOf(params.get('bucket'), PLAN_BUCKETS), planDim: matching(params.get('planDim'), DIM) });

function fileAt(params: URLSearchParams): FileAt {
  const lo = positive(params.get('lo'));
  const hi = positive(params.get('hi'));
  const ordered = lo === undefined || hi === undefined || lo <= hi;
  return set({ v: matching(params.get('v'), VERSION_KEY), line: positive(params.get('line')), lo: ordered ? lo : undefined, hi: ordered ? hi : undefined });
}

/** The query in its one written order; unset fields are left out and `true` is `1`. */
export function queryString(fields: Record<string, string | number | boolean | undefined>): string {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(fields)) if (value !== undefined && value !== false && value !== '') params.set(name, value === true ? '1' : String(value));
  const text = params.toString();
  return text ? `?${text}` : '';
}

/**
 * `#/[?sort=worst|newest|name]`, `#/settings`, `#/r/<row>` (State), `#/r/<row>/run` (newest run), `#/r/<row>/run/<run>[/f/<finding>][?dim=…&tab=…]`,
 * `#/r/<row>/trends[?range=…|?from=…&to=…]`, `#/r/<row>/coverage[/next|/file]` and `#/r/<row>/run/<run>/reads[/next|/file]` with their queries; anything
 * else is the overview.
 */
export function parseRoute(hash: string): Route {
  const [path, query = ''] = hash.replace(/^#/, '').split('?', 2);
  const raw = path.split('/').slice(1);
  if (raw.length > 0 && raw[raw.length - 1] === '') raw.pop();
  const parts: string[] = [];
  for (const segment of raw) {
    const value = decode(segment);
    if (value === null || value === '') return OVERVIEW;
    parts.push(value);
  }
  if (parts.length === 0) {
    const sort = parseSort(query);
    return sort ? { view: 'overview', sort } : OVERVIEW;
  }
  if (parts.length === 1 && parts[0] === 'settings') return { view: 'settings' };
  if (parts[0] !== 'r' || parts.length < 2) return OVERVIEW;
  const rowId = parts[1];
  if (parts.length === 2) return { view: 'state', rowId };
  if (parts[2] === 'run' && parts.length === 3) return { view: 'run', rowId };
  if (parts[2] === 'trends' && parts.length === 3) {
    const range = parseRange(query);
    return range ? { view: 'trends', rowId, range } : { view: 'trends', rowId };
  }
  const params = new URLSearchParams(query);
  if (parts[2] === 'coverage') {
    if (parts.length === 3) return { view: 'coverage', rowId, ...set(listQuery(params, CURRENT_SIGNALS)) };
    if (parts.length === 4 && parts[3] === 'next') return { view: 'coverage-next', rowId, ...planQuery(params) };
    if (parts.length === 4 && parts[3] === 'file') return { view: 'coverage-file', rowId, ...fileAt(params), ...set(listQuery(params, CURRENT_SIGNALS)) };
  }
  if (parts[2] === 'run' && parts[4] === 'reads') {
    const runId = parts[3];
    if (parts.length === 5) return { view: 'reads', rowId, runId, ...readsQuery(params) };
    if (parts.length === 6 && parts[5] === 'next') return { view: 'reads-next', rowId, runId, ...readsQuery(params), ...planQuery(params) };
    if (parts.length === 6 && parts[5] === 'file') return { view: 'reads-file', rowId, runId, ...fileAt(params), ...readsQuery(params) };
  }
  const findings = set({ dim: matching(params.get('dim'), DIM), tab: oneOf(params.get('tab'), TABS) });
  if (parts[2] === 'run' && parts.length === 4) return { view: 'run', rowId, runId: parts[3], ...findings };
  if (parts[2] === 'run' && parts.length === 6 && parts[4] === 'f') return { view: 'run', rowId, runId: parts[3], findingId: parts[5], ...findings };
  return OVERVIEW;
}

/**
 * The reader's picked Overview sort, `null` until one is picked; `Shell` provides it. Every in-app link back to the Overview reads it through
 * `useOverviewHref`, so arriving there puts `?sort=` in the URL and a reload or a copied URL keeps the pick.
 */
export const OverviewSortContext = createContext<BoardSettings['overviewSort'] | null>(null);

/** The href of an in-app link to the Overview: `#/?sort=<pick>` once the reader picked a sort, the bare `#/` (the saved setting governs) before. */
export function useOverviewHref(): string {
  const sort = useContext(OverviewSortContext);
  return routeHref(sort ? { view: 'overview', sort } : { view: 'overview' });
}

const listFields = ({ dim, signal, sort, q }: CoverageQuery | ReadsQuery) => ({ dim, signal, sort, q });
const readsFields = ({ dim, shard, agent, confidence, attempts, verification, signal, sort, q }: ReadsQuery) =>
  ({ dim, shard, agent, confidence, attempts, verification, signal, sort, q });

const planFields = ({ bucket, planDim }: PlanQuery) => ({ bucket, planDim });

export function routeHref(route: Route): string {
  const e = encodeURIComponent;
  switch (route.view) {
    case 'overview':
      return route.sort ? `#/?sort=${route.sort}` : '#/';
    case 'settings':
      return '#/settings';
    case 'state':
      return `#/r/${e(route.rowId)}`;
    case 'run': {
      let href = `#/r/${e(route.rowId)}/run`;
      if (route.runId !== undefined) {
        href += `/${e(route.runId)}`;
        if (route.findingId !== undefined) href += `/f/${e(route.findingId)}`;
        href += queryString({ dim: route.dim, tab: route.tab });
      }
      return href;
    }
    case 'trends': {
      const href = `#/r/${e(route.rowId)}/trends`;
      if (!route.range) return href;
      if ('preset' in route.range) return `${href}?range=${route.range.preset}`;
      return `${href}?from=${route.range.from}&to=${route.range.to}`;
    }
    case 'coverage':
      return `#/r/${e(route.rowId)}/coverage${queryString(listFields(route))}`;
    case 'coverage-next':
      return `#/r/${e(route.rowId)}/coverage/next${queryString(planFields(route))}`;
    case 'coverage-file': {
      const at = { v: route.v, line: route.line, lo: route.lo, hi: route.hi };
      return `#/r/${e(route.rowId)}/coverage/file${queryString({ ...at, ...listFields(route) })}`;
    }
    case 'reads':
      return `#/r/${e(route.rowId)}/run/${e(route.runId)}/reads${queryString(readsFields(route))}`;
    case 'reads-next':
      return `#/r/${e(route.rowId)}/run/${e(route.runId)}/reads/next${queryString({ ...readsFields(route), ...planFields(route) })}`;
    case 'reads-file': {
      const at = { v: route.v, line: route.line, lo: route.lo, hi: route.hi };
      return `#/r/${e(route.rowId)}/run/${e(route.runId)}/reads/file${queryString({ ...at, ...readsFields(route) })}`;
    }
  }
}

/** Which page a route shows: the view, the repo, the run and, on a one-file page, the file version. Filters, ranges and lines move within a page. */
export function pageKey(route: Route): string {
  const { view, rowId, runId, v }: { view: Route['view']; rowId?: string; runId?: string; v?: string } = route;
  return JSON.stringify([view, rowId, runId, v]);
}

const hashOf = (url: string) => (url.includes('#') ? url.slice(url.indexOf('#')) : '');

/**
 * Another page (`pageKey`) opens at its top, on Back too. Every page is drawn into the one scroller, and a browser changes its position only by clamping it
 * when a layout finds the page shorter: a page that got its data before the next frame would open where the last one was left. The move is read from the event,
 * not from a page remembered here: the Run page names its run in its own address with `replaceState`, which is no move.
 */
function toTopOfAnother({ oldURL, newURL }: HashChangeEvent): void {
  if (pageKey(parseRoute(hashOf(oldURL))) !== pageKey(parseRoute(hashOf(newURL)))) leavePage();
}

function subscribe(onChange: () => void): () => void {
  // One listener for both: Chromium runs the window's listeners in the order they were added, capturing or not, and React may draw the next page as soon as one
  // returns. So the position is read while the old page still stands, and a page that sets one of its own as it is drawn (a list come back to from a file, a
  // run opened on its findings) has the last word.
  const onHash = (e: HashChangeEvent) => {
    toTopOfAnother(e);
    onChange();
  };
  window.addEventListener('hashchange', onHash);
  return () => window.removeEventListener('hashchange', onHash);
}

const hash = () => window.location.hash;

/**
 * The current route; re-renders on `hashchange`, with the scroll at the top when it names another page. Called once, by the shell: a second listener would
 * reset after the first had drawn the page.
 */
export function useRoute(): Route {
  // Parsing happens outside the store snapshot (a string), so React gets a stable value to compare.
  return parseRoute(useSyncExternalStore(subscribe, hash));
}
