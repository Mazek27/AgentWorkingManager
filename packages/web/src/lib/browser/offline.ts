/**
 * Offline state of the API (CONTRACT "Web Push", service worker): a response the service worker served from its cache
 * carries `X-AWM-Offline: <ISO time it was stored>`; any fresh response ends the offline state. A tiny store
 * (subscribe / snapshot) for `useSyncExternalStore`.
 */

export const OFFLINE_HEADER = 'X-AWM-Offline';

export interface OfflineState {
  offline: boolean;
  /** Oldest stored time of the cached data on screen; null when unknown (a network error without a cached copy). */
  since: string | null;
}

export const ONLINE: OfflineState = { offline: false, since: null };

/** The next state after a response (`header` = its X-AWM-Offline value, null for a fresh one) or a network error. */
export function nextOfflineState(
  state: OfflineState,
  event: { kind: 'response'; header: string | null } | { kind: 'networkError' },
): OfflineState {
  if (event.kind === 'networkError') return state.offline ? state : { offline: true, since: null };
  if (event.header === null) return state.offline ? ONLINE : state;
  const at = event.header && !Number.isNaN(Date.parse(event.header)) ? event.header : null;
  const since =
    state.since && at ? (Date.parse(state.since) <= Date.parse(at) ? state.since : at) : (state.since ?? at);
  return state.offline && state.since === since ? state : { offline: true, since };
}

export function createOfflineStore() {
  let state: OfflineState = ONLINE;
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    report(event: Parameters<typeof nextOfflineState>[1]) {
      const next = nextOfflineState(state, event);
      if (next === state) return;
      state = next;
      listeners.forEach((l) => l());
    },
  };
}

/** The app-wide store, fed by `api/client.ts`. */
export const offlineStore = createOfflineStore();
