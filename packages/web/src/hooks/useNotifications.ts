import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import type { ProjectWithCounts } from '@awm/shared';
import { keys } from '@/api/keys';
import {
  NOTIFY_PREFS_KEY,
  classify,
  createCoalescer,
  loadPrefs,
  notifySupport,
  savePrefs,
  shouldShow,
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

/**
 * Mount once inside the router (Layout): turns live SSE events into desktop notifications according to the
 * prefs. Bursts of the same kind on one task within 500 ms become one notification.
 */
export function useNotifier(): void {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;

  useEffect(() => {
    const coalescer = createCoalescer((spec) => {
      const prefs = getPrefs();
      if (!shouldShow(prefs, spec.kind, { support: currentSupport(), background: isBackground() })) return;
      showNotification(spec, (url) => void navigateRef.current(url));
      if (prefs.sound) beep();
    });
    const unsubscribe = subscribeLiveEvents((ev) => {
      if (ev.type !== 'activity.added' || !ev.activity) return;
      const prefs = getPrefs();
      if (!prefs.enabled) return;
      const projectName = qc.getQueryData<ProjectWithCounts[]>(keys.projects())?.find((p) => p.id === ev.projectId)?.name;
      const spec = classify(ev, { projectName });
      if (spec && prefs.kinds[spec.kind]) coalescer.push(spec);
    });
    return () => {
      unsubscribe();
      coalescer.dispose();
    };
  }, [qc]);
}
