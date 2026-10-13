import { describe, expect, it } from 'vitest';
import { SEARCH_MODE_KEY, readSearchMode, writeSearchMode, type SearchModeStorage } from './searchModePref';

const fake = (initial?: string): SearchModeStorage & { value: string | null } => {
  const s = {
    value: initial ?? null,
    getItem: () => s.value,
    setItem: (_k: string, v: string) => {
      s.value = v;
    },
  };
  return s;
};
const throwing: SearchModeStorage = {
  getItem: () => {
    throw new Error('blocked');
  },
  setItem: () => {
    throw new Error('blocked');
  },
};

describe('search mode preference', () => {
  it('defaults to fts and ignores unknown stored values', () => {
    expect(readSearchMode(fake())).toBe('fts');
    expect(readSearchMode(fake('nope'))).toBe('fts');
  });

  it('round-trips under awm.searchMode', () => {
    const s = fake();
    expect(writeSearchMode('hybrid', s)).toBe(true);
    expect(SEARCH_MODE_KEY).toBe('awm.searchMode');
    expect(readSearchMode(s)).toBe('hybrid');
  });

  it('survives storage that throws', () => {
    expect(readSearchMode(throwing)).toBe('fts');
    expect(writeSearchMode('hybrid', throwing)).toBe(false);
  });
});
