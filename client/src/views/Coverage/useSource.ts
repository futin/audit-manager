import { useEffect, useState } from 'react';
import type { CoverageSource } from '../../../../shared/coverage';
import { getSource, isAbort } from '../../lib/api';

export type SourceAnswer = { text: string } | CoverageSource;
type Held = { url: string; answer: SourceAnswer | null; error: Error | null };

/** One version's code from `/file/source`, held only while `url` is asked for: leaving or changing it drops the bytes and aborts the request. */
export function useSource(url: string | null): { answer: SourceAnswer | null; error: Error | null; retry(): void } {
  const [held, setHeld] = useState<Held | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (url === null) return;
    const ctl = new AbortController();
    setHeld(null);
    getSource(url, { signal: ctl.signal }).then(
      (answer) => !ctl.signal.aborted && setHeld({ url, answer, error: null }),
      (e: unknown) => !ctl.signal.aborted && !isAbort(e) && setHeld({ url, answer: null, error: e instanceof Error ? e : new Error(String(e)) })
    );
    return () => ctl.abort();
  }, [url, attempt]);
  const current = url !== null && held?.url === url ? held : null;
  return { answer: current?.answer ?? null, error: current?.error ?? null, retry: () => setAttempt((n) => n + 1) };
}
