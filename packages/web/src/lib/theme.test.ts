import { describe, expect, it } from 'vitest';
import { THEME_KEY, nextTheme, parseThemePref, readThemePref, resolveTheme, writeThemePref } from './theme';

const memory = () => {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
};

const fail = () => {
  throw new Error('blocked');
};

describe('theme', () => {
  it('cycles system -> light -> dark -> system', () => {
    expect(nextTheme('system')).toBe('light');
    expect(nextTheme('light')).toBe('dark');
    expect(nextTheme('dark')).toBe('system');
  });

  it('resolves system against the OS setting; an explicit preference wins', () => {
    expect(resolveTheme('system', true)).toBe('dark');
    expect(resolveTheme('system', false)).toBe('light');
    expect(resolveTheme('light', true)).toBe('light');
    expect(resolveTheme('dark', false)).toBe('dark');
  });

  it('parses unknown or missing values as system', () => {
    expect(parseThemePref(null)).toBe('system');
    expect(parseThemePref(undefined)).toBe('system');
    expect(parseThemePref('blue')).toBe('system');
    expect(parseThemePref('dark')).toBe('dark');
    expect(parseThemePref('light')).toBe('light');
  });

  it('stores light/dark and removes the key for system', () => {
    const s = memory();
    writeThemePref('dark', s);
    expect(s.data.get(THEME_KEY)).toBe('dark');
    expect(readThemePref(s)).toBe('dark');
    writeThemePref('system', s);
    expect(s.data.has(THEME_KEY)).toBe(false);
    expect(readThemePref(s)).toBe('system');
  });

  it('falls back to system when storage is missing or throws', () => {
    const broken = { getItem: fail, setItem: fail, removeItem: fail };
    expect(readThemePref(broken)).toBe('system');
    expect(() => writeThemePref('dark', broken)).not.toThrow();
    expect(readThemePref(null)).toBe('system');
  });
});
