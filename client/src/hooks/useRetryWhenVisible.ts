import { useEffect, useRef } from 'react';

/** While `failed`, the tab becoming visible calls the newest `retry`: a load that failed behind the reader's back is made again when they come back to it. */
export function useRetryWhenVisible(failed: boolean, retry: () => void): void {
  const newest = useRef(retry);
  newest.current = retry;
  useEffect(() => {
    if (!failed) return;
    const onVisible = () => {
      if (document.visibilityState === 'visible') newest.current();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [failed]);
}
