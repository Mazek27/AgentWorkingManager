import { useCallback, useSyncExternalStore } from 'react';
import { readRaw, writeRaw } from '@/lib/notes/markdown';

/**
 * The Rendered / Raw choice for every Markdown block: one global preference (`localStorage['awm.markdownRaw']`).
 * It is kept in memory too, so it still works for the session when storage is blocked, and every block updates at once.
 */
let current: boolean | undefined;
const listeners = new Set<() => void>();

const getSnapshot = () => (current ??= readRaw());
const getServerSnapshot = () => false;
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function useMarkdownRaw(): [boolean, (raw: boolean) => void] {
  const raw = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  const setRaw = useCallback((next: boolean) => {
    current = next;
    writeRaw(next);
    listeners.forEach((listener) => listener());
  }, []);
  return [raw, setRaw];
}
