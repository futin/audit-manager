import { useEffect, useRef, useState } from 'react';
import type { CoverageFiles } from '../../../../shared/coverage';
import { getJson } from '../../lib/api';
import { matchSource, readFromFolder } from './local-source';

/** Which picker the file came from, so that another try opens the same one. */
export type PickedBy = 'folder' | 'file';

export type Picked =
  | { kind: 'text'; text: string }
  /** Another stored version of this path holds the picked bytes. */
  | { kind: 'other'; fileKey: string; sha: string }
  /** `differs`: from every stored version. `unchecked`: from this one, and the others could not be asked. */
  | { kind: 'differs' | 'unchecked' | 'too-large' | 'binary' | 'absent' | 'unreadable'; by: PickedBy };

type DirectoryPicker = (options: { mode: 'read' }) => Promise<FileSystemDirectoryHandle>;
const directoryPicker = () => (window as unknown as { showDirectoryPicker?: DirectoryPicker }).showDirectoryPicker;

export type LocalSource = { picked: Picked | null; hasFolderPicker: boolean; pickFolder(): void; pickFile(file: File): void };

/**
 * The reader's own copy of one version. `versionsUrl` lists the stored versions of `path` and is asked only after a mismatch. What was picked is dropped
 * with the version it was picked for, and a pick that finishes after that changes nothing.
 */
export function useLocalSource(path: string, sha: string | null, versionsUrl: string): LocalSource {
  const [held, setHeld] = useState<{ sha: string; picked: Picked } | null>(null);
  // The newest pick's number and its lookup: an older pick, or one of another version, is no longer wanted.
  const live = useRef({ pick: 0, abort: new AbortController() });
  // How many versions this has been left behind: a picker opened before the latest leaving is not read from.
  const left = useRef(0);
  useEffect(
    () => () => {
      left.current++;
      live.current.pick++;
      live.current.abort.abort();
    },
    [sha]
  );

  /** Numbers a pick; `current` says whether it is still the one wanted. */
  const start = () => {
    live.current.abort.abort();
    const abort = new AbortController();
    const pick = live.current.pick + 1;
    live.current = { pick, abort };
    return { signal: abort.signal, current: () => live.current.pick === pick };
  };

  const take = async (file: File, by: PickedBy, { signal, current }: ReturnType<typeof start>) => {
    if (sha === null) return;
    const set = (picked: Picked) => current() && setHeld({ sha, picked });
    let found;
    try {
      found = await matchSource(file, { sha256: sha });
    } catch {
      return set({ kind: 'unreadable', by });
    }
    if (!current()) return;
    if ('text' in found) return set({ kind: 'text', text: found.text });
    if (found.state !== 'mismatch') return set({ kind: found.state, by });
    try {
      const list = await getJson<CoverageFiles>(versionsUrl, { signal });
      if (list.status === 'range-too-large' || list.status === 'unsupported-schema') return set({ kind: 'unchecked', by });
      // The search matches any part of a path, so the path is compared whole.
      const other = list.items.find((item) => item.path === path && item.version === found.sha256);
      set(other ? { kind: 'other', fileKey: other.fileKey, sha: found.sha256 } : { kind: 'differs', by });
    } catch {
      set({ kind: 'unchecked', by });
    }
  };

  const pickFolder = async () => {
    const opened = left.current;
    let dir: FileSystemDirectoryHandle;
    try {
      dir = await directoryPicker()!({ mode: 'read' });
    } catch (e) {
      // A cancelled picker says nothing and leaves what was there.
      if (left.current === opened && (e as Error).name !== 'AbortError' && sha !== null) setHeld({ sha, picked: { kind: 'unreadable', by: 'folder' } });
      return;
    }
    if (left.current !== opened) return;
    const pick = start();
    let file: File;
    try {
      file = await readFromFolder(dir, path);
    } catch (e) {
      const absent = ['NotFoundError', 'TypeMismatchError'].includes((e as Error).name);
      if (pick.current() && sha !== null) setHeld({ sha, picked: { kind: absent ? 'absent' : 'unreadable', by: 'folder' } });
      return;
    }
    if (pick.current()) await take(file, 'folder', pick);
  };

  return {
    picked: held && held.sha === sha ? held.picked : null,
    hasFolderPicker: typeof directoryPicker() === 'function',
    pickFolder: () => void pickFolder(),
    pickFile: (file) => void take(file, 'file', start())
  };
}
