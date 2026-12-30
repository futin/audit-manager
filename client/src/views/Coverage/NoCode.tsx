import { useEffect, useRef, type ReactNode } from 'react';
import { LoadError } from '../../components/LoadError';
import type { LocalSource, Picked } from './useLocalSource';
import type { SourceAnswer } from './useSource';

const SOURCE_WORDS: Record<string, (commit: string | null) => ReactNode> = {
  'not-mounted': () => 'This repo is not mounted where the board runs, so its code cannot be shown.',
  'commit-missing': (commit) => (
    <>
      {commit ? <>Commit <code className="cv-code">{commit}</code></> : 'The audited commit'} is not in this repo any more, so its code cannot be shown.
    </>
  ),
  mismatch: () => 'The code at this commit is not what the auditors read, so it is not shown.',
  'too-large': () => 'This file is over 2 MB, so its code is not shown.',
  binary: () => 'This file is not text, so its code is not shown.',
  missing: () => 'The evidence of this version is no longer there, so its code cannot be shown.',
  pending: () => 'The evidence of this version is waiting to be ingested, so its code is not shown yet.',
  rejected: () => 'The evidence of this version was rejected, so its code is not shown.',
  removed: () => 'The evidence of this version was removed to save space, so its code is not shown.',
  'unsupported-schema': () => 'The evidence database has an unsupported schema, so no code is shown.'
};

/** The states of the server's answer that a reader's own copy can stand in for. */
export const PICKABLE: ReadonlySet<string> = new Set(['not-mounted', 'commit-missing', 'mismatch', 'too-large', 'binary']);

type Refused = Exclude<Picked['kind'], 'text' | 'other'>;
const PICKED_WORDS: Record<Refused, string> = {
  differs: 'Your copy differs from every confirmed version that was read, so it is not shown.',
  unchecked: 'Your copy differs from the version shown here, so it is not shown.',
  'too-large': 'Your copy is over 2 MB, so it is not shown.',
  binary: 'Your copy is not text, so it is not shown.',
  absent: 'That folder does not hold this file.',
  unreadable: 'That could not be read in this browser.'
};

/** The picker for the reader's own copy, what is being done with the one just picked, or what came of the last one. */
function OwnCopy({ local, openHref }: { local: LocalSource; openHref(fileKey: string): string }) {
  const input = useRef<HTMLInputElement>(null);
  const { picked, checking, hasFolderPicker, pickFolder } = local;
  // A result replaces the button that was pressed; the focus goes on to what stands there now.
  const action = useRef<HTMLElement | null>(null);
  const holds = (element: HTMLElement | null) => void (action.current = element);
  useEffect(() => {
    if (picked) action.current?.focus();
  }, [picked]);
  if (!window.isSecureContext) return <span>Source preview needs localhost or HTTPS.</span>;
  const pickFile = () => input.current!.click();
  let body: ReactNode;
  if (checking) body = <span>Your copy differs from this version. Looking for it among the other versions that were read…</span>;
  else if (picked?.kind === 'other')
    body = (
      <>
        <span>Your copy is another version of this file that was also read.</span>
        <a ref={holds} className="chip cv-chip" href={openHref(picked.fileKey)}>
          Open version {picked.sha.slice(0, 7)}
        </a>
      </>
    );
  else if (picked && picked.kind !== 'text')
    body = (
      <>
        <span>{PICKED_WORDS[picked.kind]}</span>
        <button ref={holds} type="button" className="chip cv-chip" onClick={picked.by === 'folder' ? pickFolder : pickFile}>
          Choose another {picked.by}
        </button>
      </>
    );
  else
    body = (
      <>
        <button type="button" className="chip cv-chip" onClick={hasFolderPicker ? pickFolder : pickFile}>
          {hasFolderPicker ? 'Choose the repo folder' : 'Pick the file'}
        </button>
        <span className="lx-why">
          {hasFolderPicker && (
            <>
              or{' '}
              <button type="button" className="cv-link u" onClick={pickFile}>
                pick the file
              </button>
              .{' '}
            </>
          )}
          It is read in this browser and compared with what the auditors read. Nothing is uploaded.
        </span>
      </>
    );
  return (
    <>
      {body}
      <input
        ref={input}
        type="file"
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          // So that picking the same file again is a change again.
          e.target.value = '';
          if (file) local.pickFile(file);
        }}
      />
    </>
  );
}

type NoCodeProps = {
  uncertain: boolean;
  answer: SourceAnswer | null;
  error: Error | null;
  retry(): void;
  commit: string | null;
  local: LocalSource;
  /** Where another version of this file opens. */
  openHref(fileKey: string): string;
};

/** What takes the code column's place when there is no code; counts, tints and the rail stay. Nothing while the answer is on its way. */
export function NoCode({ uncertain, answer, error, retry, commit, local, openHref }: NoCodeProps) {
  let body: ReactNode = null;
  if (uncertain)
    body = (
      <>
        <b>No code for this file.</b>
        <span>The run could not confirm which version of it the auditors read, so no code can be matched to these lines.</span>
      </>
    );
  else if (error) body = <LoadError error={error} onRetry={retry} />;
  else if (answer && !('text' in answer)) {
    const pickable = PICKABLE.has(answer.state);
    // Their own copy is what the code column shows now.
    if (pickable && local.picked?.kind === 'text') return null;
    body = (
      <>
        <b>{SOURCE_WORDS[answer.state]?.(commit) ?? `No code (${answer.state}).`}</b>
        {pickable && <OwnCopy local={local} openHref={openHref} />}
      </>
    );
  }
  if (body === null) return null;
  return (
    <div className="lx-nocode" role="status">
      <div>{body}</div>
    </div>
  );
}
