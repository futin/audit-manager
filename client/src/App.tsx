import { useCallback, useEffect, useState } from 'react';
import type { Meta, RowsResponse } from '../../shared/types';
import { ApiDown } from './components/ApiDown';
import { Banner } from './components/Banner';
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

function Shell() {
  const route = useRoute();
  const board = useBoardSettings();
  const [data, setData] = useState<Data | null>(null);
  const [down, setDown] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // `null` until the reader picks one: the Overview starts from the saved setting, and changing it there never writes it back.
  const [pickedSort, setPickedSort] = useState<OverviewSort | null>(null);
  const sort: OverviewSort = pickedSort ?? board.settings?.overviewSort ?? 'worst';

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
      <SideRail rows={sortRows(rows, sort)} meta={data?.meta ?? null} route={route} />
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
              defaultRange={board.settings?.trendsRange ?? 'last10'}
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
