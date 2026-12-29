import { useRef, useState } from 'react';
import type { RegistryView } from '../../../../shared/types';
import { LoadError } from '../../components/LoadError';
import { useRowLoad } from '../../hooks/useRowLoad';
import { getJson, sendJson } from '../../lib/api';

/** Registered repos: one row per registry entry. Remove is an inline two-step confirm; the shell refreshes its rows after a success so the rail and Overview follow. */
export function ReposPane({ onChanged }: { onChanged: () => void | Promise<void> }) {
  // Raised after each successful Remove: it reads the registry again, and the list stays on screen meanwhile and when that read fails.
  const [removals, setRemovals] = useState(0);
  const registry = useRowLoad<RegistryView>('registry', true, String(removals), (signal) => getJson('/api/registry', { signal }));
  const view = registry && 'loaded' in registry ? registry.loaded : null;
  // The newest list, for a Remove that settles after a later read landed.
  const shown = useRef(view);
  shown.current = view;
  // The repos removed from the list on screen. They count for that one answer only, so a repo `/audit` registers again comes back with the next.
  const [gone, setGone] = useState<{ from: RegistryView | null; ids: string[] }>({ from: null, ids: [] });
  const [confirming, setConfirming] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ id: string; message: string } | null>(null);

  const remove = async (id: string) => {
    try {
      await sendJson<unknown>('DELETE', `/api/registry/${encodeURIComponent(id)}`);
    } catch (e) {
      setFailed({ id, message: e instanceof Error ? e.message : 'Could not remove the repo.' });
      return;
    }
    setConfirming(null);
    setFailed(null);
    const from = shown.current;
    setGone((g) => ({ from, ids: g.from === from ? [...g.ids, id] : [id] }));
    setRemovals((n) => n + 1);
    await onChanged();
  };

  const unreadable = view !== null && !view.readable;
  const entries = (view?.entries ?? []).filter((e) => gone.from !== view || !gone.ids.includes(e.id));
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
      {registry && 'error' in registry ? (
        <LoadError error={registry.error} onRetry={registry.retry} />
      ) : (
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
              {entries.map((e) => (
                <tr key={e.id}>
                  <td className="st-name">{e.name}</td>
                  <td className="mono muted st-folder-cell">
                    <span className="st-folder">
                      <span className="st-path-text" title={e.path}>
                        {e.path}
                      </span>
                      {e.folder.state === 'not-found' && <span className="pill a">folder not found</span>}
                      {e.folder.state === 'unreadable' && (
                        <span className="pill a" title={e.folder.cause}>
                          folder not readable
                        </span>
                      )}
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
      )}
    </section>
  );
}
