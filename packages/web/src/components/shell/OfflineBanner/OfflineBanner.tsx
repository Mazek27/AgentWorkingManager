import { useSyncExternalStore } from 'react';
import { RelativeTime } from '@/components/common/RelativeTime';
import { useTick } from '@/hooks/useTick';
import type { OfflineState } from '@/lib/browser/offline';
import { offlineStore } from '@/lib/browser/offline';

/** The banner itself (state passed in, for tests). */
export function OfflineBannerView({ state, now }: { state: OfflineState; now: number }) {
  if (!state.offline) return null;
  return (
    <div role="status" className="mb-4 rounded-md bg-amber-chip px-3 py-2 text-sm text-amber-text">
      <span className="font-medium">Offline</span>
      {state.since ? (
        <>
          {', data from '}
          <RelativeTime iso={state.since} now={now} />
        </>
      ) : (
        ': the server cannot be reached'
      )}
      . Changes will not be saved until the connection is back.
    </div>
  );
}

/**
 * "Offline, data from …" above the page while the API answers come from the service worker's cache (or fail);
 * disappears with the first fresh answer (CONTRACT "Web Push", service worker).
 */
export function OfflineBanner() {
  const state = useSyncExternalStore(offlineStore.subscribe, offlineStore.get, offlineStore.get);
  const now = useTick();
  return <OfflineBannerView state={state} now={now} />;
}
