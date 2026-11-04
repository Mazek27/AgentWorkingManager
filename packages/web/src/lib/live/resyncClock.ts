let lastResyncAt: number | null = null;

/** The live connection came back and everything is refetched: what changed while it was away is not news. */
export function markResync(now: number = Date.now()): void {
  lastResyncAt = now;
}

/** When the last resync was triggered, or null. */
export function resyncedAt(): number | null {
  return lastResyncAt;
}
