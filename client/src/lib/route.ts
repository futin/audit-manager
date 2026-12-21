import { createContext, useContext, useSyncExternalStore } from 'react';
import { isDay } from '../../../shared/derive';
import { BOARD_SETTING_VALUES } from '../../../shared/settings';
import type { BoardSettings } from '../../../shared/types';

export type RangeValue = { preset: BoardSettings['trendsRange'] } | { from: string; to: string };

export type Route =
  | { view: 'overview'; sort?: BoardSettings['overviewSort'] }
  | { view: 'settings' }
  | { view: 'state'; rowId: string }
  | { view: 'run'; rowId: string; runId?: string; findingId?: string }
  | { view: 'trends'; rowId: string; range?: RangeValue };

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

/**
 * `#/[?sort=worst|newest|name]`, `#/settings`, `#/r/<row>` (State), `#/r/<row>/run` (newest run), `#/r/<row>/run/<run>[/f/<finding>]`, `#/r/<row>/trends[?range=…|?from=…&to=…]`;
 * anything else is the overview.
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
  if (parts[2] === 'run' && parts.length === 4) return { view: 'run', rowId, runId: parts[3] };
  if (parts[2] === 'run' && parts.length === 6 && parts[4] === 'f') return { view: 'run', rowId, runId: parts[3], findingId: parts[5] };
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
      }
      return href;
    }
    case 'trends': {
      const href = `#/r/${e(route.rowId)}/trends`;
      if (!route.range) return href;
      if ('preset' in route.range) return `${href}?range=${route.range.preset}`;
      return `${href}?from=${route.range.from}&to=${route.range.to}`;
    }
  }
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener('hashchange', onChange);
  return () => window.removeEventListener('hashchange', onChange);
}

const hash = () => window.location.hash;

/** The current route; re-renders on `hashchange`. */
export function useRoute(): Route {
  // Parsing happens outside the store snapshot (a string), so React gets a stable value to compare.
  return parseRoute(useSyncExternalStore(subscribe, hash));
}
