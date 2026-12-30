import type { ReactNode } from 'react';
import { ApiDownError, isRefusal } from '../lib/api';
import { ApiDown } from './ApiDown';

type Props = {
  error: Error;
  onRetry: () => void;
  /** A way out, such as a link, after the message of the block form. */
  children?: ReactNode;
  /** One line inside a page that stays, whatever the error, an unreachable API included. */
  inline?: boolean;
};

/**
 * Takes the place of what a failed load would have drawn: `ApiDown` when the API gave no answer, else the error's own message with `children` after it. With
 * `inline` it is one line of text beside what the page still shows. Retry re-runs the load. A 4xx has none: it is about what the address names, so the way out
 * is another address. One that heals (a run record that was briefly missing) is picked up when the tab becomes visible, which loads again after any answer, a
 * refusal included (`useRowLoad` and `useCoverage`, through `useRetryWhenVisible`, and the shell's refresh).
 */
export function LoadError({ error, onRetry, children, inline }: Props) {
  if (inline)
    return (
      <p className="sm" role="alert">
        {error.message}
        {!isRefusal(error) && (
          <>
            {' '}
            <button type="button" className="cv-link u" onClick={onRetry}>
              Retry
            </button>
          </>
        )}
      </p>
    );
  if (error instanceof ApiDownError) return <ApiDown error={error} onRetry={onRetry} />;
  return (
    <div className="api-error load-error" role="alert">
      <p>
        {error.message}
        {children}
      </p>
      {!isRefusal(error) && (
        <button type="button" className="btn" onClick={onRetry}>
          Retry
        </button>
      )}
    </div>
  );
}
