import { useEffect, useRef } from 'react';

/** While `answered`, well or not, the tab becoming visible calls the newest `retry`: what changed or failed behind the reader's back is asked for again. */
export function useRetryWhenVisible(answered: boolean, retry: () => void): void {
  const newest = useRef(retry);
  newest.current = retry;
  useEffect(() => {
    if (!answered) return;
    const onVisible = () => {
      if (document.visibilityState === 'visible') newest.current();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [answered]);
}
