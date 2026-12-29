import { describe, expect, it } from 'vitest';
import {
  FAVORITE_PROJECTS_KEY,
  type FavoritesStorage,
  favoritesFirst,
  readFavoriteProjects,
  writeFavoriteProjects,
} from './favorites';

const fake = (initial: Record<string, string> = {}): FavoritesStorage => {
  const data = { ...initial };
  return { getItem: (k) => data[k] ?? null, setItem: (k, v) => void (data[k] = v) };
};
const blocked = () => {
  throw new Error('blocked');
};

describe('favorite projects', () => {
  it('round-trips the ids', () => {
    const s = fake();
    expect(readFavoriteProjects(s)).toEqual([]);
    expect(writeFavoriteProjects(['b', 'a'], s)).toBe(true);
    expect(readFavoriteProjects(s)).toEqual(['b', 'a']);
  });

  it('ignores garbage and survives blocked storage', () => {
    expect(readFavoriteProjects(fake({ [FAVORITE_PROJECTS_KEY]: 'nope' }))).toEqual([]);
    expect(readFavoriteProjects(fake({ [FAVORITE_PROJECTS_KEY]: '{"a":1}' }))).toEqual([]);
    expect(readFavoriteProjects(fake({ [FAVORITE_PROJECTS_KEY]: '["a",1]' }))).toEqual(['a']);
    expect(readFavoriteProjects({ getItem: blocked, setItem: blocked })).toEqual([]);
    expect(writeFavoriteProjects(['a'], { getItem: blocked, setItem: blocked })).toBe(false);
  });

  it('puts favorites first and keeps the order within both groups', () => {
    const list = ['a', 'b', 'c', 'd'].map((id) => ({ id }));
    expect(favoritesFirst(list, ['d', 'b', 'deleted']).map((p) => p.id)).toEqual(['b', 'd', 'a', 'c']);
    expect(list.map((p) => p.id)).toEqual(['a', 'b', 'c', 'd']);
  });
});
