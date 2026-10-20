import { useCallback, useEffect, useSyncExternalStore } from 'react';
import {
  applyTheme,
  DARK_QUERY,
  type ResolvedTheme,
  readThemePref,
  resolveTheme,
  systemPrefersDark,
  THEME_KEY,
  type ThemePref,
  writeThemePref,
} from '@/lib/browser/theme';

/**
 * The theme preference (one global value, kept in memory and in `localStorage['awm.theme']`) plus the OS
 * dark-mode setting, followed live while the preference is `system`. Other tabs pick a change up via `storage`.
 */
let current: ThemePref | undefined;
const listeners = new Set<() => void>();

const getPref = () => (current ??= readThemePref());
const subscribePref = (listener: () => void) => {
  listeners.add(listener);
  const onStorage = (e: StorageEvent) => {
    if (e.key !== null && e.key !== THEME_KEY) return;
    current = readThemePref();
    listener();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
};

const subscribeSystem = (listener: () => void) => {
  const mql = window.matchMedia?.(DARK_QUERY);
  mql?.addEventListener('change', listener);
  return () => mql?.removeEventListener('change', listener);
};

export function useTheme(): { pref: ThemePref; resolved: ResolvedTheme; setPref: (pref: ThemePref) => void } {
  const pref = useSyncExternalStore(subscribePref, getPref, (): ThemePref => 'system');
  const systemDark = useSyncExternalStore(subscribeSystem, systemPrefersDark, () => false);
  const resolved = resolveTheme(pref, systemDark);

  // The inline script in index.html already applied it before the first paint; this keeps it in sync.
  useEffect(() => applyTheme(resolved), [resolved]);

  const setPref = useCallback((next: ThemePref) => {
    current = next;
    writeThemePref(next);
    listeners.forEach((listener) => listener());
  }, []);
  return { pref, resolved, setPref };
}
