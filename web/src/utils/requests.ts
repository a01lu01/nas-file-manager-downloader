/** At most one response may still update the current view. */
export function latestRequest() {
  let current: AbortController | undefined;
  return {
    begin() {
      current?.abort();
      current = new AbortController();
      return current.signal;
    },
    cancel() {
      current?.abort();
    },
  };
}

/** Superseding an edit must cancel both its timer and any request it already started. */
export function debouncedRequest(delay: number) {
  const requests = latestRequest();
  return {
    schedule(run: (signal: AbortSignal) => void) {
      const signal = requests.begin();
      const timer = setTimeout(() => run(signal), delay);
      signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
    },
    cancel: requests.cancel,
  };
}

export function boundedPage(page: number, total: number, size: number) {
  return Math.max(1, Math.min(page, Math.ceil(total / size)));
}
