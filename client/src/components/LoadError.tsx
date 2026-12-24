import type { ReactNode } from 'react';
import { ApiDownError, ApiError } from '../lib/api';
import { ApiDown } from './ApiDown';

/**
 * Takes the place of what a failed load would have drawn: `ApiDown` when the API gave no answer, else the error's own message with `children` after it (a way
 * out, such as a link). Retry re-runs the load; a 4xx has none, because the API gives the same answer again.
 */
export function LoadError({ error, onRetry, children }: { error: Error; onRetry: () => void; children?: ReactNode }) {
  if (error instanceof ApiDownError) return <ApiDown error={error} onRetry={onRetry} />;
  const final = error instanceof ApiError && error.status < 500;
  return (
    <div className="api-error load-error" role="alert">
      <p>
        {error.message}
        {children}
      </p>
      {!final && (
        <button type="button" className="btn" onClick={onRetry}>
          Retry
        </button>
      )}
    </div>
  );
}
