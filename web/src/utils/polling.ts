import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { latestRequest } from './requests';

/**
 * Foreground-only polling hook.
 * Pauses timers while document.hidden is true and triggers an immediate sync when returning to foreground.
 */
export function useForegroundPolling(
  callback: () => void | Promise<void>,
  intervalMs: number,
  enabled: boolean
): void {
  const cbRef = useRef(callback);
  cbRef.current = callback;

  useEffect(() => {
    if (!enabled) return;

    let timer: number | undefined;
    let active = true;

    const schedule = () => {
      if (!active || document.hidden) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(run, intervalMs);
    };

    const run = async () => {
      if (!active || document.hidden) return;
      try {
        await cbRef.current();
      } finally {
        schedule();
      }
    };

    const onVisibility = () => {
      if (document.hidden) {
        window.clearTimeout(timer);
      } else {
        window.clearTimeout(timer);
        void run();
      }
    };

    schedule();
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      active = false;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [intervalMs, enabled]);
}

/** Delayed refreshes after a mutation must use the current filters, even after navigation. */
export function useLatestRequest<Args extends unknown[]>(
  load: (signal: AbortSignal, ...args: Args) => Promise<void>
) {
  const [requests] = useState(latestRequest);
  const handler = useRef<typeof load | null>(null);
  useLayoutEffect(() => {
    handler.current = load;
  });
  useLayoutEffect(() => () => {
    handler.current = null;
    requests.cancel();
  }, [requests]);

  return useCallback(async (...args: Args) => {
    if (handler.current) await handler.current(requests.begin(), ...args);
  }, [requests]);
}
