import { useSyncExternalStore } from 'react';
import type { EditorPrefs } from '@/lib/links/editor';
import { EDITOR_PREFS_KEY, loadEditorPrefs, saveEditorPrefs } from '@/lib/links/editor';

// Per-browser editor preference: in memory + localStorage (every access guarded), synced across tabs via the
// `storage` event. Same pattern as the notification prefs in `useNotifications.ts`.

let current: EditorPrefs | undefined;
const listeners = new Set<() => void>();
const notifyAll = () => listeners.forEach((listener) => listener());

const getPrefs = () => (current ??= loadEditorPrefs());

// One module-level `storage` listener, attached with the first subscriber and removed after the last.
const onStorage = (e: StorageEvent) => {
  if (e.key !== EDITOR_PREFS_KEY && e.key !== null) return;
  current = loadEditorPrefs();
  notifyAll();
};

export const subscribePrefs = (listener: () => void) => {
  if (listeners.size === 0) window.addEventListener('storage', onStorage);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener('storage', onStorage);
  };
};

/** Sets and stores the prefs (the in-memory value is kept when storage is unavailable). */
export function setEditorPrefs(next: EditorPrefs): void {
  current = next;
  saveEditorPrefs(next);
  notifyAll();
}

/** The editor preference of this browser and its setter. */
export function useEditorPrefs(): [EditorPrefs, (next: EditorPrefs) => void] {
  const prefs = useSyncExternalStore(subscribePrefs, getPrefs, getPrefs);
  return [prefs, setEditorPrefs];
}
