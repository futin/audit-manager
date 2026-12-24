import type { ReactNode } from 'react';
import { ApiDownError, isRefusal } from '../lib/api';
import { ApiDown } from './ApiDown';

/**
 * Takes the place of what a failed load would have drawn: `ApiDown` when the API gave no answer, else the error's own message with `children` after it (a way
 * out, such as a link). Retry re-runs the load. A 4xx has none: it is about what the address names, so the way out is another address. One that heals (a run
 * record that was briefly missing) is picked up when the tab becomes visible, which loads again after any failure (`useRowLoad`, and the shell's refresh).
 */
export function LoadError({ error, onRetry, children }: { error: Error; onRetry: () => void; children?: ReactNode }) {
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
