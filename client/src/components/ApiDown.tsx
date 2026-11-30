/** Takes the page's place when the API cannot be reached; Retry re-runs the failed load. */
export function ApiDown({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="api-down" role="alert">
      <p className="api-down-title">The board API is not reachable.</p>
      <button type="button" className="btn" onClick={onRetry}>
        Retry
      </button>
    </div>
  );
}
