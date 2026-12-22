import type { ReactNode } from 'react';
import type { SourceAnswer } from './useSource';

const SOURCE_WORDS: Record<string, (commit: string | null) => string> = {
  'not-mounted': () => 'This repo is not mounted where the board runs, so its code cannot be shown.',
  'commit-missing': (commit) => `${commit ? `Commit ${commit}` : 'The audited commit'} is not in this repo any more, so its code cannot be shown.`,
  mismatch: () => 'The code at this commit is not what the auditors read, so it is not shown.',
  'too-large': () => 'This file is over 2 MB, so its code is not shown.',
  binary: () => 'This file is not text, so its code is not shown.',
  missing: () => 'The evidence of this version is no longer there, so its code cannot be shown.',
  pending: () => 'The evidence of this version is waiting to be ingested, so its code is not shown yet.',
  rejected: () => 'The evidence of this version was rejected, so its code is not shown.',
  'unsupported-schema': () => 'The evidence database has an unsupported schema, so no code is shown.'
};

type NoCodeProps = { uncertain: boolean; answer: SourceAnswer | null; error: Error | null; retry(): void; commit: string | null };

/** What takes the code column's place when there is no code; counts, tints and the rail stay. Nothing while the answer is on its way. */
export function NoCode({ uncertain, answer, error, retry, commit }: NoCodeProps) {
  let body: ReactNode = null;
  if (uncertain)
    body = (
      <>
        <b>No code for this file.</b>
        <span>The run could not confirm which version of it the auditors read, so no code can be matched to these lines.</span>
      </>
    );
  else if (error)
    body = (
      <>
        <b>{error.message}</b>
        <button type="button" className="btn" onClick={retry}>
          Retry
        </button>
      </>
    );
  else if (answer && !('text' in answer)) body = <b>{SOURCE_WORDS[answer.state]?.(commit) ?? `No code (${answer.state}).`}</b>;
  if (body === null) return null;
  return (
    <div className="lx-nocode" role="status">
      <div>{body}</div>
    </div>
  );
}
