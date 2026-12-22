/**
 * What to say about a failure. A host name with several addresses is refused as an AggregateError with an empty message, leaving only its code. No
 * `instanceof`: an error from another realm (Node's own, under Jest) would fail it.
 */
export function reason(err: unknown): string {
  const { message, code, name } = (err ?? {}) as { message?: unknown; code?: unknown; name?: unknown };
  if (typeof message !== 'string') return String(err);
  return message || (typeof code === 'string' && code) || String(name);
}

/** `pg` giving up on an answer (`query_timeout`): its error carries only this message. */
export const isReadTimeout = (err: unknown) => (err as Error | undefined)?.message === 'Query read timeout';
