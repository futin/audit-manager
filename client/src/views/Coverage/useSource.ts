import type { CoverageSource } from '../../../../shared/coverage';
import { useRowLoad } from '../../hooks/useRowLoad';
import { getSource } from '../../lib/api';

export type SourceAnswer = { text: string } | CoverageSource;

/** One version's code from `/file/source`, answered only while `url` is asked for: leaving or changing it aborts the request. */
export function useSource(url: string | null): { answer: SourceAnswer | null; error: Error | null; retry(): void } {
  const load = useRowLoad<SourceAnswer>(url ?? '', url !== null, '', (signal) => getSource(url!, { signal }));
  if (load && 'error' in load) return { answer: null, error: load.error, retry: load.retry };
  return { answer: load?.loaded ?? null, error: null, retry: () => undefined };
}
