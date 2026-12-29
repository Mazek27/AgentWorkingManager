import { useSyncExternalStore } from 'react';
import { FAVORITE_PROJECTS_KEY, readFavoriteProjects, writeFavoriteProjects } from '@/lib/projects/favorites';

// Per-browser favorites: in memory + localStorage, synced across tabs via the `storage` event (as `useEditorPrefs`),
// so the star on a card reorders the sidebar at once.

let current: string[] | undefined;
const listeners = new Set<() => void>();
const notifyAll = () => listeners.forEach((listener) => listener());

const getFavorites = () => (current ??= readFavoriteProjects());

const onStorage = (e: StorageEvent) => {
  if (e.key !== FAVORITE_PROJECTS_KEY && e.key !== null) return;
  current = readFavoriteProjects();
  notifyAll();
};

const subscribe = (listener: () => void) => {
  if (listeners.size === 0) window.addEventListener('storage', onStorage);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener('storage', onStorage);
  };
};

function toggleFavorite(id: string): void {
  const cur = getFavorites();
  current = cur.includes(id) ? cur.filter((f) => f !== id) : [...cur, id];
  writeFavoriteProjects(current);
  notifyAll();
}

/** Ids of the favorite projects of this browser and the toggle. */
export function useFavoriteProjects(): [readonly string[], (id: string) => void] {
  return [useSyncExternalStore(subscribe, getFavorites, getFavorites), toggleFavorite];
}
