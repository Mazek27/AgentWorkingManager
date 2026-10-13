import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import type { NotificationFeed, ProjectWithCounts } from '@awm/shared';
import { apiFetch } from '@/api/client';
import { keys } from '@/api/keys';
import { useMe } from '@/api/queries/users';
import {
  NOTIFY_PREFS_KEY,
  classify,
  createCoalescer,
  loadPrefs,
  notifySupport,
  savePrefs,
  shouldShow,
  shouldShowRouted,
  specFromNotification,
  takeNewNotifications,
} from '@/lib/inbox/notify';
import type { NotificationPrefs, NotificationSpec, NotifySupport } from '@/lib/inbox/notify';
import { beep } from '@/lib/inbox/sound';
import { subscribeLiveEvents } from './useLiveUpdates';

// ---------------------------------------------------------------------------
// Preferences store (localStorage + in-memory, synced across tabs via the `storage` event)
// ---------------------------------------------------------------------------

let current: NotificationPrefs | undefined;
const listeners = new Set<() => void>();
const notifyAll = () => listeners.forEach((listener) => listener());

const getPrefs = () => (current ??= loadPrefs());

const subscribePrefs = (listener: () => void) => {
  listeners.add(listener);
  const onStorage = (e: StorageEvent) => {
    if (e.key !== NOTIFY_PREFS_KEY && e.key !== null) return;
    current = loadPrefs();
    notifyAll();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
};

export function useNotificationPrefs(): [NotificationPrefs, (next: NotificationPrefs) => void] {
  const prefs = useSyncExternalStore(subscribePrefs, getPrefs, getPrefs);
  const setPrefs = useCallback((next: NotificationPrefs) => {
    current = next;
    savePrefs(next);
    notifyAll();
  }, []);
  return [prefs, setPrefs];
}

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

export function currentSupport(): NotifySupport {
  const hasNotification = typeof Notification !== 'undefined';
  return notifySupport({
    hasNotification,
    isSecureContext: typeof window !== 'undefined' && window.isSecureContext,
    permission: hasNotification ? Notification.permission : undefined,
  });
}

/** Current support / permission, refreshed on demand (after requestPermission) and when the tab regains focus. */
export function useNotifySupport(): [NotifySupport, () => void] {
  const [support, setSupport] = useState<NotifySupport>(currentSupport);
  const refresh = useCallback(() => setSupport(currentSupport()), []);
  useEffect(() => {
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [refresh]);
  return [support, refresh];
}

const isBackground = () => document.visibilityState === 'hidden' || !document.hasFocus();

/** Shows a notification; click focuses the tab and opens `spec.url`. Never throws. */
export function showNotification(spec: Pick<NotificationSpec, 'title' | 'body' | 'tag' | 'url'>, open: (url: string) => void): void {
  try {
    const n = new Notification(spec.title, { body: spec.body, tag: spec.tag });
    n.onclick = () => {
      window.focus();
      open(spec.url);
      n.close();
    };
  } catch {
    // e.g. Chrome on Android requires a service worker; notifications are best effort
  }
}

const LATEST_PATH = '/api/me/notifications?unread=1&limit=20';

/**
 * Mount once inside the router (Layout): turns live events into desktop notifications according to the prefs.
 * Bursts of the same kind on one task within 500 ms become one notification.
 *
 * Anonymous: the browser classifies `activity.added` hints. Signed in: the server decides (watchers, personal
 * settings), so the toasts come from the user's feed: a `notification.changed` event refetches the unread rows and
 * each row not shown before becomes one toast (rows already unread at sign-in are never toasted); the local `kinds`
 * switches are ignored, `enabled` / `onlyWhenHidden` / `sound` apply.
 */
export function useNotifier(): void {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const me = useMe();
  const userId = me.data?.user?.id ?? null;

  useEffect(() => {
    const coalescer = createCoalescer((spec) => {
      const prefs = getPrefs();
      const env = { support: currentSupport(), background: isBackground() };
      if (!(userId ? shouldShowRouted(prefs, env) : shouldShow(prefs, spec.kind, env))) return;
      showNotification(spec, (url) => void navigateRef.current(url));
      if (prefs.sound) beep();
    });
    let disposed = false;
    const seen = new Set<string>();
    const latest = () => apiFetch<NotificationFeed>(LATEST_PATH).then((f) => f.notifications);
    // The first fetch only seeds `seen`.
    const seeded: Promise<unknown> = userId ? latest().then((rows) => takeNewNotifications(rows, seen), () => undefined) : Promise.resolve();
    const unsubscribe = subscribeLiveEvents((ev) => {
      if (userId) {
        if (ev.type !== 'notification.changed' || (ev.userId && ev.userId !== userId)) return;
        void seeded
          .then(latest)
          .then((rows) => {
            // Rows are marked seen even while the toasts are off, so enabling them later shows only new ones.
            const fresh = takeNewNotifications(rows, seen);
            if (disposed || !getPrefs().enabled) return;
            for (const row of fresh) coalescer.push(specFromNotification(row));
          })
          .catch(() => undefined);
        return;
      }
      if (ev.type !== 'activity.added' || !ev.activity) return;
      const prefs = getPrefs();
      if (!prefs.enabled) return;
      const projectName = qc.getQueryData<ProjectWithCounts[]>(keys.projects())?.find((p) => p.id === ev.projectId)?.name;
      const spec = classify(ev, { projectName });
      if (spec && prefs.kinds[spec.kind]) coalescer.push(spec);
    });
    return () => {
      disposed = true;
      unsubscribe();
      coalescer.dispose();
    };
  }, [qc, userId]);
}
