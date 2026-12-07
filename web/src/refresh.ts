/**
 * Refetch when the user comes back to the app, so data logged on another device shows up (useRefreshOnReturn).
 *
 * Fires when the tab or Home Screen app becomes visible again, the window regains focus (desktop), or the
 * connection returns. A short cooldown avoids double fetches when several of these fire together.
 */
import { useEffect, useRef } from 'preact/hooks';

export function useRefreshOnReturn(fn: () => void, cooldownMs = 2000) {
  const latest = useRef(fn);
  latest.current = fn;
  useEffect(() => {
    let last = Date.now();
    const run = () => {
      if (document.visibilityState !== 'visible' || Date.now() - last < cooldownMs) return;
      last = Date.now();
      latest.current();
    };
    document.addEventListener('visibilitychange', run);
    addEventListener('focus', run);
    addEventListener('online', run);
    return () => {
      document.removeEventListener('visibilitychange', run);
      removeEventListener('focus', run);
      removeEventListener('online', run);
    };
  }, []);
}
