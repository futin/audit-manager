import { useCallback, useEffect, useState } from 'react';
import type { RegistryView } from '../../../../shared/types';
import { getJson, sendJson } from '../../lib/api';

/** Registered repos: one row per registry entry. Remove is an inline two-step confirm; the shell refreshes its rows after a success so the rail and Overview follow. */
export function ReposPane({ onChanged }: { onChanged: () => void | Promise<void> }) {
  const [view, setView] = useState<RegistryView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ id: string; message: string } | null>(null);

  const refresh = useCallback(async () => {
    try {
      setView(await getJson<RegistryView>('/api/registry'));
      setLoadError(null);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : 'Could not load the registry.');
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const remove = async (id: string) => {
    try {
      await sendJson<unknown>('DELETE', `/api/registry/${encodeURIComponent(id)}`);
    } catch (e) {
      setFailed({ id, message: e instanceof Error ? e.message : 'Could not remove the repo.' });
      return;
    }
    setConfirming(null);
    setFailed(null);
    await Promise.all([refresh(), onChanged()]);
  };

  const unreadable = view !== null && !view.readable;
  return (
    <section className="pane" aria-label="Registered repos">
      <div className="st-head">
        <span className="st-title">Registered repos</span>
        <span className="st-grow" />
        <span className="xs muted mono">registry.json</span>
      </div>
      <div className="xs muted st-note">
        A repo registers itself the first time <span className="mono">/audit</span> runs in it. Remove takes it off this board only; its next <span className="mono">/audit</span> adds it back.
      </div>
      {loadError && (
        <p className="st-error" role="alert">
          {loadError}
        </p>
      )}
      <div className="st-scroll">
        <table className="st-tbl">
          <thead>
            <tr>
              <th>Repo</th>
              <th>Folder</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {(view?.entries ?? []).map((e) => (
              <tr key={e.id}>
                <td className="st-name">{e.name}</td>
                <td className="mono muted st-folder-cell">
                  <span className="st-folder">
                    <span className="st-path-text" title={e.path}>
                      {e.path}
                    </span>
                    {!e.folderFound && <span className="pill a">folder not found</span>}
                  </span>
                </td>
                <td className="st-act">
                  {failed?.id === e.id && (
                    <span className="st-error" role="alert">
                      {failed.message}
                    </span>
                  )}
                  {confirming === e.id ? (
                    <>
                      <button type="button" className="st-btn danger" onClick={() => void remove(e.id)}>
                        Remove
                      </button>
                      <button type="button" className="st-btn" onClick={() => { setConfirming(null); setFailed(null); }}>
                        Cancel
                      </button>
                    </>
                  ) : (
                    <button type="button" className="st-btn" disabled={unreadable} onClick={() => { setConfirming(e.id); setFailed(null); }}>
                      Remove
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
