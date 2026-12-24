import type { ApiDownError } from '../lib/api';

/** Takes the page's place when the API cannot be reached or did not answer in time, as `error` says; Retry re-runs the failed load. */
export function ApiDown({ error, onRetry }: { error: ApiDownError; onRetry: () => void }) {
  return (
    <div className="api-down" role="alert">
      <p className="api-down-title">{error.message}</p>
      <button type="button" className="btn" onClick={onRetry}>
        Retry
      </button>
    </div>
  );
}
