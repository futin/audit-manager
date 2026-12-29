import { useEffect, useRef, useState } from 'react';
import { CURRENT_WINDOW, type CoverageFiles, type CoverageSummary, type FileRow } from '../../../../shared/coverage';
import { isReadable } from '../../hooks/useCoverage';
import { getCoverage } from '../../lib/api';
import { matchSource, readFromFolder } from './local-source';

/** Which picker the file came from, so that another try opens the same one. */
export type PickedBy = 'folder' | 'file';

export type Picked =
  | { kind: 'text'; text: string }
  /** Another stored version of this path holds the picked bytes. */
  | { kind: 'other'; fileKey: string; sha: string }
  /** `differs`: from every stored version. `unchecked`: from this one, and not every other version could be seen. */
  | { kind: 'differs' | 'unchecked' | 'too-large' | 'binary' | 'absent' | 'unreadable'; by: PickedBy };

type DirectoryPicker = (options: { mode: 'read' }) => Promise<FileSystemDirectoryHandle>;
const directoryPicker = () => (window as unknown as { showDirectoryPicker?: DirectoryPicker }).showDirectoryPicker;

/**
 * Where the newest `last` audits are asked about: the stored versions of a path (or only those a signal names), and which audits have no evidence. `audits`
 * is how many deep ones the repo has.
 */
export type Versions = { files(last: number, offset: number, signal?: 'outside_assignment'): string; summary(last: number): string; audits: number };

/** The listed version of `path` holding these bytes; else `differs` when every stored version was seen, `unchecked` when not. */
async function otherVersion(path: string, digest: string, { files, summary, audits }: Versions, signal: AbortSignal): Promise<FileRow | 'differs' | 'unchecked'> {
  // As many audits as current coverage adds up: its file page can open a version of any of them, and of no older one.
  let last = CURRENT_WINDOW;
  let offset = 0;
  let whole = audits <= CURRENT_WINDOW;
  let partial = false;
  // The plain list holds only what some dimension decided on; a file read outside every assignment is listed under its signal alone.
  let outside = false;
  // Ends on an aborted lookup too: getCoverage refuses the next request.
  for (;;) {
    const list = await getCoverage<CoverageFiles>(files(last, offset, outside ? 'outside_assignment' : undefined), { signal });
    if (list.status === 'range-too-large') {
      const fit = list.tooLarge?.fit ?? 0;
      // Once: the newest audits that fit are the ones current coverage keeps. The older ones go unseen.
      if (last !== CURRENT_WINDOW || fit < 1 || fit >= last) break;
      [last, offset, whole] = [fit, 0, false];
      continue;
    }
    // The search matches any part of a path, so the path is compared whole.
    const other = list.items.find((item) => item.path === path && item.version === digest);
    if (other) return other;
    if (!isReadable(list.status)) break;
    offset += list.items.length;
    // Sorted by path: nothing of this one follows a later one.
    const final = list.items[list.items.length - 1];
    if (offset >= list.total || (final && final.path > path)) {
      partial ||= list.status !== 'ok';
      if (!outside) {
        [outside, offset] = [true, 0];
        continue;
      }
      if (!whole) return 'unchecked';
      if (!partial) return 'differs';
      // `partial` is also an audit without evidence: it read files, in versions nobody knows. The files answer does not say which of the two it is.
      const range = await getCoverage<CoverageSummary>(summary(last), { signal });
      return isReadable(range.status) && !range.runs.missing.length ? 'differs' : 'unchecked';
    }
    if (!final) break;
  }
  return 'unchecked';
}

export type LocalSource = {
  picked: Picked | null;
  /** The copy is not this version, and the other stored ones are being looked through for it. `picked` is still what came of the pick before. */
  checking: boolean;
  hasFolderPicker: boolean;
  pickFolder(): void;
  pickFile(file: File): void;
};

/**
 * The reader's own copy of one version. The stored versions of `path` are asked for only after a mismatch. What was picked is dropped
 * with the version it was picked for, and a pick that finishes after that changes nothing.
 */
export function useLocalSource(path: string, sha: string | null, versions: Versions): LocalSource {
  const [held, setHeld] = useState<{ sha: string; picked: Picked } | null>(null);
  /** The version another one is being looked for in place of. */
  const [lookedFor, setLookedFor] = useState<string | null>(null);
  // The newest pick's number and its lookup: an older pick, or one of another version, is no longer wanted.
  const live = useRef({ pick: 0, abort: new AbortController() });
  // How many versions this has been left behind: a picker opened before the latest leaving is not read from.
  const left = useRef(0);
  useEffect(
    () => () => {
      left.current++;
      live.current.pick++;
      live.current.abort.abort();
      setLookedFor(null);
    },
    [sha]
  );

  // The browser refuses a second dialog, which would read as a failure of the pick.
  const dialog = useRef(false);
  /** Numbers a pick; `current` says whether it is still the one wanted. */
  const start = () => {
    live.current.abort.abort();
    const abort = new AbortController();
    const pick = live.current.pick + 1;
    live.current = { pick, abort };
    setLookedFor(null);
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
    setLookedFor(sha);
    try {
      const other = await otherVersion(path, found.sha256, versions, signal);
      set(typeof other === 'string' ? { kind: other, by } : { kind: 'other', fileKey: other.fileKey, sha: found.sha256 });
    } catch {
      set({ kind: 'unchecked', by });
    }
    if (current()) setLookedFor(null);
  };

  const pickFolder = async () => {
    if (dialog.current) return;
    dialog.current = true;
    const opened = left.current;
    let dir: FileSystemDirectoryHandle;
    try {
      dir = await directoryPicker()!({ mode: 'read' });
    } catch (e) {
      // A cancelled picker says nothing and leaves what was there.
      if (left.current === opened && (e as Error).name !== 'AbortError' && sha !== null) setHeld({ sha, picked: { kind: 'unreadable', by: 'folder' } });
      return;
    } finally {
      dialog.current = false;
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
    checking: lookedFor !== null && lookedFor === sha,
    hasFolderPicker: typeof directoryPicker() === 'function',
    pickFolder: () => void pickFolder(),
    pickFile: (file) => void take(file, 'file', start())
  };
}
