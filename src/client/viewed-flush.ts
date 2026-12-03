/** Registry so code that leaves the page (navigation) can flush queued Viewed toggles without importing the store. */
const flushers = new Set<() => void>();
export function registerViewedFlush(fn: () => void): () => void {
  flushers.add(fn);
  return () => void flushers.delete(fn);
}
/** Send every queued-but-unsent Viewed toggle now (keepalive), e.g. right before `location.assign`. */
export function flushViewed(): void {
  for (const f of [...flushers]) f();
}
