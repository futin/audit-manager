import { useCallback, useEffect, useState } from 'react';
import { useWhatsNew } from 'ui-kit';
import type { Meta, RowsResponse } from '../../shared/types';
import { ApiDown } from './components/ApiDown';
import { Banner } from './components/Banner';
import { ReleasesDrawer } from './components/ReleasesDrawer';
import { SideRail } from './components/SideRail';
import { DisplaySettingsProvider } from './hooks/useDisplaySettings';
import { useBoardSettings } from './hooks/useBoardSettings';
import { ApiDownError, getJson } from './lib/api';
import { useRoute } from './lib/route';
import { sortRows, type OverviewSort } from './lib/rows';
import { OverviewView } from './views/Overview/OverviewView';
import { RunView } from './views/Run/RunView';
import { SettingsView } from './views/Settings/SettingsView';
import { TrendsView } from './views/Trends/TrendsView';

type Data = { meta: Meta; rows: RowsResponse };

/** The last release the viewer opened the What's new drawer on, in `localStorage`; ui-kit's `useWhatsNew` reads it for the chip's unseen dot. */
const RELEASES_LAST_SEEN_KEY = 'am.releases.lastSeen';

function Shell() {
  const route = useRoute();
  const board = useBoardSettings();
  const [data, setData] = useState<Data | null>(null);
  const [down, setDown] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // `null` until the reader picks one: the Overview starts from the saved setting, and changing it there never writes it back.
  const [pickedSort, setPickedSort] = useState<OverviewSort | null>(null);
  const sort: OverviewSort = pickedSort ?? board.settings?.overviewSort ?? 'worst';
  // The version chip and What's new drawer: ui-kit reads /api/releases, keeps the unseen dot and the drawer's open state.
  const whatsNew = useWhatsNew({ storageKey: RELEASES_LAST_SEEN_KEY });

  // Initial load, Retry and a Settings Remove all come through here.
  const load = useCallback(async () => {
    try {
      const [meta, rows] = await Promise.all([getJson<Meta>('/api/meta'), getJson<RowsResponse>('/api/rows'), board.load()]);
      setData({ meta, rows });
      setDown(false);
      setFailure(null);
    } catch (e) {
      if (e instanceof ApiDownError) setDown(true);
      else setFailure(e instanceof Error ? e.message : 'Could not load the board.');
    }
  }, [board.load]);

  useEffect(() => {
    void load();
  }, [load]);

  const rows = data?.rows.rows ?? [];
  return (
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
          {down ? (
            <ApiDown onRetry={() => void load()} />
          ) : failure ? (
            <p className="api-error" role="alert">
              {failure}
            </p>
          ) : data && route.view === 'overview' ? (
            <OverviewView rows={data.rows.rows} meta={data.meta} staleDays={board.settings?.staleDays ?? 14} sort={sort} onSort={setPickedSort} />
          ) : data && route.view === 'run' ? (
            <RunView rows={data.rows.rows} meta={data.meta} rowId={route.rowId} runId={route.runId} findingId={route.findingId} />
          ) : data && route.view === 'trends' ? (
            <TrendsView
              rows={data.rows.rows}
              meta={data.meta}
              rowId={route.rowId}
              range={route.range}
              defaultRange={board.settings?.trendsRange ?? 'last5'}
            />
          ) : data && route.view === 'settings' ? (
            <SettingsView board={board} meta={data.meta} onRegistryChanged={load} />
          ) : null}
        </div>
      </main>
    </div>
  );
}

export function App() {
  return (
    <DisplaySettingsProvider>
      <Shell />
    </DisplaySettingsProvider>
  );
}
