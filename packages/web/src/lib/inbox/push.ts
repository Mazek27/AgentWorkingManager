import type { NotifyKind, PushConfig } from '@awm/shared';
import { NOTIFY_KINDS } from '@awm/shared';
import type { NotificationPrefs, NotifySupport } from './notify';

/**
 * Web Push in the browser (CONTRACT "Web Push"): pure helpers. The hook in `hooks/usePush.ts` wires them to the
 * service worker's PushManager and `/api/push`.
 */

/** `unsupported` = no service worker / PushManager; `noWorker` = no AWM service worker (dev server); `off` = the server sends no push. */
export type PushSupport = 'unsupported' | 'noWorker' | 'off' | 'ready';

export function pushSupport(env: {
  hasServiceWorker: boolean;
  hasPushManager: boolean;
  registered: boolean;
  config: PushConfig | undefined;
}): PushSupport {
  if (!env.hasServiceWorker || !env.hasPushManager) return 'unsupported';
  if (!env.registered) return 'noWorker';
  if (!env.config?.enabled || !env.config.publicKey) return 'off';
  return 'ready';
}

/** Why push cannot be used (shown under the checkbox), or undefined when it can. */
export const PUSH_SUPPORT_TEXT: Partial<Record<PushSupport, string>> = {
  unsupported: 'This browser does not support Web Push.',
  noWorker: 'Web Push needs the built UI (awm serve), not the Vite dev server.',
  off: 'Web Push is turned off on this server.',
};

/** Whether this browser should hold a push subscription now. */
export function wantsPush(prefs: NotificationPrefs, notify: NotifySupport, push: PushSupport): boolean {
  return prefs.enabled && prefs.push && notify === 'granted' && push === 'ready' && pushKinds(prefs).length > 0;
}

/** The kinds the subscription asks the server for (the bell dialog's event checkboxes). */
export const pushKinds = (prefs: NotificationPrefs): NotifyKind[] => NOTIFY_KINDS.filter((k) => prefs.kinds[k]);

/** A base64url VAPID key as the bytes `pushManager.subscribe({applicationServerKey})` takes. */
export function urlBase64ToUint8Array(base64url: string): Uint8Array<ArrayBuffer> {
  const padded = base64url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (base64url.length % 4)) % 4);
  const raw = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/** Whether an existing subscription was made with `publicKey` (false after the server's VAPID keys changed). */
export function sameKey(applicationServerKey: ArrayBuffer | null | undefined, publicKey: string): boolean {
  if (!applicationServerKey) return false;
  const a = new Uint8Array(applicationServerKey);
  const b = urlBase64ToUint8Array(publicKey);
  return a.length === b.length && a.every((v, i) => v === b[i]);
}
