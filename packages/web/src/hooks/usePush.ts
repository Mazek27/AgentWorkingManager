import type { PushSubscribeInput } from '@awm/shared';
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { deletePushSubscription, savePushSubscription, testPushSubscription, usePushConfig } from '@/api/queries';
import type { PushSupport } from '@/lib/inbox/push';
import { pushKinds, pushSupport, sameKey, urlBase64ToUint8Array, wantsPush } from '@/lib/inbox/push';
import { currentSupport, useNotificationPrefs } from './useNotifications';

const hasPushApi = () =>
  typeof navigator !== 'undefined' && 'serviceWorker' in navigator && typeof PushManager !== 'undefined';

/**
 * The AWM service worker registration once it is active (it registers on `load`, `lib/browser/serviceWorker.ts`); undefined
 * without support and on the Vite dev server, where no worker is registered.
 */
async function registration(): Promise<ServiceWorkerRegistration | undefined> {
  if (!hasPushApi() || !import.meta.env.PROD) return undefined;
  try {
    return await navigator.serviceWorker.ready;
  } catch {
    return undefined;
  }
}

// Last sync error, shared by the one syncing AppShell and the bell dialogs (mobile + desktop).
let lastError: string | null = null;
const errorListeners = new Set<() => void>();
const setLastError = (next: string | null) => {
  if (next === lastError) return;
  lastError = next;
  errorListeners.forEach((l) => l());
};
const subscribeError = (l: () => void) => {
  errorListeners.add(l);
  return () => errorListeners.delete(l);
};
const getError = () => lastError;

/** The last error of keeping the push subscription in sync, or null. */
export function usePushError(): string | null {
  return useSyncExternalStore(subscribeError, getError, getError);
}

// Sync passes run one after another (quick checkbox changes must not race two pushManager.subscribe calls).
let chain: Promise<void> = Promise.resolve();

/** The push support of this browser + server; `undefined` while it is being checked. */
export function usePushSupport(): PushSupport | undefined {
  const config = usePushConfig();
  const [registered, setRegistered] = useState<boolean | undefined>(undefined);
  useEffect(() => {
    let alive = true;
    void registration().then((reg) => alive && setRegistered(reg !== undefined));
    return () => {
      alive = false;
    };
  }, []);
  if (!hasPushApi()) return 'unsupported';
  if (registered === undefined || (config.isPending && registered)) return undefined;
  return pushSupport({ hasServiceWorker: true, hasPushManager: true, registered, config: config.data });
}

/**
 * Mount once (AppShell): keeps this browser's push subscription in line with the notification prefs. Subscribes (or
 * resubscribes after the server's VAPID key changed) and sends the wanted kinds to the server while push is wanted;
 * unsubscribes otherwise. Errors go to `usePushError` (shown in the bell dialog).
 */
export function usePushSync(): void {
  const [prefs] = useNotificationPrefs();
  const support = usePushSupport();
  const config = usePushConfig();
  const publicKey = config.data?.publicKey ?? null;
  const want = support !== undefined && wantsPush(prefs, currentSupport(), support);
  const kinds = pushKinds(prefs).join(',');

  useEffect(() => {
    if (support === undefined || support === 'unsupported') return;
    chain = chain.then(async () => {
      try {
        const reg = await registration();
        if (!reg) return;
        let sub = await reg.pushManager.getSubscription();
        if (!want || !publicKey) {
          if (sub) {
            await deletePushSubscription(sub.endpoint).catch(() => undefined);
            await sub.unsubscribe();
          }
          setLastError(null);
          return;
        }
        if (sub && !sameKey(sub.options.applicationServerKey, publicKey)) {
          await deletePushSubscription(sub.endpoint).catch(() => undefined);
          await sub.unsubscribe();
          sub = null;
        }
        sub ??= await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(publicKey),
        });
        const json = sub.toJSON();
        await savePushSubscription({
          endpoint: sub.endpoint,
          keys: { p256dh: json.keys?.p256dh ?? '', auth: json.keys?.auth ?? '' },
          kinds: kinds ? (kinds.split(',') as PushSubscribeInput['kinds']) : [],
        });
        setLastError(null);
      } catch (err) {
        setLastError(err instanceof Error ? err.message : String(err));
      }
    });
  }, [support, want, publicKey, kinds]);
}

/** Sends a test push to this browser's subscription; resolves with an error message, or null on success. */
export function useTestPush(): () => Promise<string | null> {
  return useCallback(async () => {
    const sub = await (await registration())?.pushManager.getSubscription();
    if (!sub) return 'This browser has no push subscription yet.';
    try {
      await testPushSubscription(sub.endpoint);
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }, []);
}
