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

export function boundedPage(page: number, total: number, size: number) {
  return Math.max(1, Math.min(page, Math.ceil(total / size)));
}
