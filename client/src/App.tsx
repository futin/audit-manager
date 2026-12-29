import { useCallback, useEffect, useRef, useState } from 'react';
import { useWhatsNew } from 'ui-kit';
import { DEFAULT_BOARD_SETTINGS } from '../../shared/settings';
import type { Meta, RowsResponse } from '../../shared/types';
import { Banner } from './components/Banner';
import { ErrorBoundary } from './components/ErrorBoundary';
import { LoadError } from './components/LoadError';
import { ReleasesDrawer } from './components/ReleasesDrawer';
import { SideRail } from './components/SideRail';
import { DisplaySettingsProvider } from './hooks/useDisplaySettings';
import { useBoardSettings } from './hooks/useBoardSettings';
import { getJson, isAbort, isRefusal } from './lib/api';
import { OverviewSortContext, pageKey, parseRoute, routeHref, useRoute } from './lib/route';
import { sortRows, type OverviewSort } from './lib/rows';
import { CoverageView } from './views/Coverage/CoverageView';
import { ReadsView } from './views/Coverage/ReadsView';
import { OverviewView } from './views/Overview/OverviewView';
import { RunView } from './views/Run/RunView';
import { SettingsView } from './views/Settings/SettingsView';
import { StateView } from './views/State/StateView';
import { TrendsView } from './views/Trends/TrendsView';

type Data = { meta: Meta; rows: RowsResponse };

/** The last release the viewer opened the What's new drawer on, in `localStorage`; ui-kit's `useWhatsNew` reads it for the chip's unseen dot. */
const RELEASES_LAST_SEEN_KEY = 'am.releases.lastSeen';

function Shell() {
  const route = useRoute();
  const board = useBoardSettings();
  const [data, setData] = useState<Data | null>(null);
  // Why the newest load failed; null once one succeeds. It takes the page's place only while there is no board to show, or when the API refused the load (a
  // 4xx), as in `useRowLoad`: any other failed refresh leaves the page as it is, open dialog included, and the next navigation or tab return asks again.
  const [failure, setFailure] = useState<Error | null>(null);
  // `null` until the reader picks one: the Overview starts from the saved setting, and changing it there never writes it back. A pick also goes into the
  // hash (`#/?sort=…`), as Trends keeps its range, so a reload or a copied URL opens on it. A sort read from the hash becomes the pick too, so it outlives
  // the first navigation: the rail keeps its order on the other views. `OverviewSortContext` hands the pick to the rail's Overview link and the repo views'
  // breadcrumb, which then link to `#/?sort=…`, so coming back to the Overview keeps it in the URL and a reload or copied URL after that still opens on it.
  const [pickedSort, setPickedSort] = useState<OverviewSort | null>(null);
  const hashSort = route.view === 'overview' ? route.sort : undefined;
  useEffect(() => {
    if (hashSort) setPickedSort(hashSort);
  }, [hashSort]);
  const sort: OverviewSort = hashSort ?? pickedSort ?? board.settings?.overviewSort ?? DEFAULT_BOARD_SETTINGS.overviewSort;
  const pickSort = useCallback((next: OverviewSort) => {
    setPickedSort(next);
    window.location.hash = routeHref({ view: 'overview', sort: next });
  }, []);
  // The version chip and What's new drawer: ui-kit reads /api/releases, keeps the unseen dot and the drawer's open state.
  const whatsNew = useWhatsNew({ storageKey: RELEASES_LAST_SEEN_KEY });

  // Every fetch aborts the one before it and takes a ticket; only the newest may write, so a slow answer never overwrites a newer one, and a superseded
  // request stops instead of running on. The abort is the first guard, the ticket the second (an answer can land between the abort and its check).
  const ticket = useRef(0);
  const inFlight = useRef<AbortController | null>(null);
  const fetchRows = useCallback(async (withSettings: boolean) => {
    const mine = ++ticket.current;
    inFlight.current?.abort();
    const ctl = new AbortController();
    inFlight.current = ctl;
    const { signal } = ctl;
    try {
      const [meta, rows] = await Promise.all([getJson<Meta>('/api/meta', { signal }), getJson<RowsResponse>('/api/rows', { signal }), withSettings ? board.load() : undefined]);
      if (mine !== ticket.current) return;
      // An unreadable registry lists no rows, which says nothing about the repos: the last ones read stay, under the banner that names the cause.
      setData((shown) => ({ meta, rows: rows.registry.readable ? rows : { ...rows, rows: shown?.rows.rows ?? [] } }));
      setFailure(null);
    } catch (e) {
      if (isAbort(e) || mine !== ticket.current) return;
      setFailure(e instanceof Error ? e : new Error('Could not load the board.'));
    }
  }, [board.load]);

  // Initial load and Retry come through here: both need the board settings.
  const load = useCallback(() => fetchRows(true), [fetchRows]);

  // Mirrors whether the stored board settings have loaded, for the refreshes below. A ref, not a dep, so a settings change never re-registers the listeners.
  const haveSettings = useRef(false);
  haveSettings.current = board.source === 'database';

  // The background refresh and a Settings Remove: rows-only once the stored settings have loaded (a registry removal cannot change `/api/settings`). While the
  // server is still answering defaults they are read again; `load` itself drops an answer that overlaps a save.
  const refreshRows = useCallback(() => void fetchRows(!haveSettings.current), [fetchRows]);

  useEffect(() => {
    void load();
  }, [load]);

  // The API re-reads the registry and every audits/ folder per request, so the board refetches the list (keeping what it shows meanwhile) whenever the
  // reader goes to another page or the tab comes back: a repo re-audited or registered in another window shows up without a reload, and a vanished latest
  // run stops resolving to the same stale runId. A hash that only moves within the page (a filter, a range, a line of a file) refetches nothing: walking a
  // file's lines would ask once per key press. The address of the newest run always refetches: the Run page replaces it with the run's own when a finding is
  // opened, which fires no `hashchange`, so coming back to it looks like no move here. Until the stored settings have loaded (a first load that failed and
  // recovered here rather than through Retry, or one the server answered with defaults), each refresh asks for them too; once they have, it stays rows-only.
  const page = useRef(pageKey(route));
  useEffect(() => {
    const onHash = () => {
      const to = parseRoute(window.location.hash);
      const next = pageKey(to);
      if (next === page.current && !(to.view === 'run' && to.runId === undefined)) return;
      page.current = next;
      refreshRows();
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') refreshRows();
    };
    window.addEventListener('hashchange', onHash);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('hashchange', onHash);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refreshRows]);

  const rows = data?.rows.rows ?? [];
  // A row's id is its path alone, so a repo registered again under another scope keeps it while every run and coverage answer changes: the pages that read
  // coverage start anew with the scope.
  const scopeKey = 'rowId' in route ? rows.find((r) => r.id === route.rowId)?.scope : undefined;
  // A repo that is not among the rows while the registry cannot be read may well be registered: its page is then the banner alone, never "No such repo.".
  const repoUnknown = data !== null && !data.rows.registry.readable && 'rowId' in route && !rows.some((r) => r.id === route.rowId);
  // The error boundary's reset key: any navigation clears a page that failed to draw.
  const routeKey = JSON.stringify(route);
  return (
    <OverviewSortContext.Provider value={pickedSort}>
      <div className="shell">
        <SideRail
          rows={sortRows(rows, sort)}
          meta={data?.meta ?? null}
          route={route}
          releases={whatsNew.chip && { ...whatsNew.chip, onOpen: whatsNew.show }}
        />
        {/* Beside the rail, never inside it: a transformed ancestor would turn the drawer's `position: fixed` into one positioned inside that ancestor. */}
        {whatsNew.open && whatsNew.data && <ReleasesDrawer data={whatsNew.data} onClose={whatsNew.close} />}
        <main className="main">
          <div className="wrap wide">
            {data && !data.rows.registry.readable && <Banner cause={data.rows.registry.cause ?? 'unknown cause'} />}
            <ErrorBoundary resetKey={routeKey}>
              {failure && (!data || isRefusal(failure)) ? (
                <LoadError error={failure} onRetry={() => void load()} />
              ) : repoUnknown ? null : data && route.view === 'overview' ? (
                <OverviewView rows={data.rows.rows} meta={data.meta} staleDays={board.settings?.staleDays ?? DEFAULT_BOARD_SETTINGS.staleDays} sort={sort} onSort={pickSort} />
              ) : data && route.view === 'state' ? (
                <StateView key={route.rowId} rows={data.rows.rows} meta={data.meta} rowId={route.rowId} staleDays={board.settings?.staleDays ?? DEFAULT_BOARD_SETTINGS.staleDays} firmReadPct={board.settings?.firmReadPct ?? DEFAULT_BOARD_SETTINGS.firmReadPct} onRunMoved={refreshRows} />
              ) : data && route.view === 'run' ? (
                <RunView rows={data.rows.rows} meta={data.meta} rowId={route.rowId} firmReadPct={board.settings?.firmReadPct ?? DEFAULT_BOARD_SETTINGS.firmReadPct} runId={route.runId} findingId={route.findingId} dim={route.dim} tab={route.tab} />
              ) : data && (route.view === 'reads' || route.view === 'reads-next' || route.view === 'reads-file') ? (
                <ReadsView key={scopeKey} rows={data.rows.rows} meta={data.meta} rowId={route.rowId} runId={route.runId} query={route} file={route.view === 'reads-file' ? route : undefined} next={route.view === 'reads-next'} plan={route.view === 'reads-next' ? route : undefined} />
              ) : data && (route.view === 'coverage' || route.view === 'coverage-next' || route.view === 'coverage-file') ? (
                <CoverageView key={scopeKey} rows={data.rows.rows} rowId={route.rowId} query={route.view === 'coverage' || route.view === 'coverage-file' ? route : {}} file={route.view === 'coverage-file' ? route : undefined} next={route.view === 'coverage-next'} plan={route.view === 'coverage-next' ? route : undefined} />
              ) : data && route.view === 'trends' ? (
                <TrendsView
                  rows={data.rows.rows}
                  meta={data.meta}
                  rowId={route.rowId}
                  range={route.range}
                  defaultRange={board.settings?.trendsRange ?? DEFAULT_BOARD_SETTINGS.trendsRange}
                />
              ) : data && route.view === 'settings' ? (
                <SettingsView board={board} meta={data.meta} onRegistryChanged={refreshRows} />
              ) : null}
            </ErrorBoundary>
          </div>
        </main>
      </div>
    </OverviewSortContext.Provider>
  );
}

export function App() {
  return (
    <DisplaySettingsProvider>
      <Shell />
    </DisplaySettingsProvider>
  );
}
