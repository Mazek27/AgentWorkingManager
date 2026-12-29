/** The slice of `Storage` the preference needs (so tests can pass a fake or a throwing one). */
export type FavoritesStorage = Pick<Storage, 'getItem' | 'setItem'>;

export const FAVORITE_PROJECTS_KEY = 'awm.favoriteProjects';

/** Ids of the projects this browser marked as favorite; any storage or parse failure reads as "none". */
export function readFavoriteProjects(storage?: FavoritesStorage): string[] {
  try {
    const parsed: unknown = JSON.parse((storage ?? localStorage).getItem(FAVORITE_PROJECTS_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

/** Remembers the favorites; returns false when storage failed (the choice then lasts for the session only). */
export function writeFavoriteProjects(ids: readonly string[], storage?: FavoritesStorage): boolean {
  try {
    (storage ?? localStorage).setItem(FAVORITE_PROJECTS_KEY, JSON.stringify(ids));
    return true;
  } catch {
    return false;
  }
}

/** Favorites first; the given order is kept within both groups. */
export function favoritesFirst<T extends { id: string }>(projects: readonly T[], favorites: readonly string[]): T[] {
  const rank = (p: T) => (favorites.includes(p.id) ? 0 : 1);
  return [...projects].sort((a, b) => rank(a) - rank(b));
}
