/**
 * Theme preference (`system` / `light` / `dark`), remembered in `localStorage['awm.theme']` (absent = `system`).
 * Tailwind's `dark:` variant follows a `.dark` class on `<html>` (see index.css), which this module sets.
 *
 * Keep in sync with the inline no-flash script in `index.html`, which repeats `parseThemePref`, `resolveTheme`
 * and the class / `theme-color` part of `applyTheme` before the first paint.
 */
export type ThemePref = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

export const THEME_KEY = 'awm.theme';
export const THEME_PREFS: readonly ThemePref[] = ['system', 'light', 'dark'];
/** Browser UI color (`<meta name="theme-color">`): the page canvas (`--awm-bg` in index.css) of each theme. */
export const THEME_COLORS: Record<ResolvedTheme, string> = { light: '#F6F7F9', dark: '#0F1115' };
export const DARK_QUERY = '(prefers-color-scheme: dark)';

/** Anything that is not a known preference (absent, garbage) means `system`. */
export function parseThemePref(raw: string | null | undefined): ThemePref {
  return raw === 'light' || raw === 'dark' ? raw : 'system';
}

export function resolveTheme(pref: ThemePref, systemDark: boolean): ResolvedTheme {
  if (pref === 'system') return systemDark ? 'dark' : 'light';
  return pref;
}

/** Toggle cycle: system -> light -> dark -> system. */
export function nextTheme(pref: ThemePref): ThemePref {
  return THEME_PREFS[(THEME_PREFS.indexOf(pref) + 1) % THEME_PREFS.length]!;
}

export function themeLabel(pref: ThemePref): string {
  return pref === 'system' ? 'System' : pref === 'light' ? 'Light' : 'Dark';
}

type ReadStorage = Pick<Storage, 'getItem'>;
type WriteStorage = Pick<Storage, 'setItem' | 'removeItem'>;

/** `globalThis.localStorage` itself can throw (blocked site data), so it is looked up inside the try. */
const defaultStorage = (): Storage | undefined => globalThis.localStorage;

export function readThemePref(storage?: ReadStorage | null): ThemePref {
  try {
    const s = storage === undefined ? defaultStorage() : storage;
    return parseThemePref(s?.getItem(THEME_KEY));
  } catch {
    return 'system';
  }
}

/** `system` removes the key (the default); storage errors are ignored (the choice then lasts for the page). */
export function writeThemePref(pref: ThemePref, storage?: WriteStorage | null): void {
  try {
    const s = storage === undefined ? defaultStorage() : storage;
    if (pref === 'system') s?.removeItem(THEME_KEY);
    else s?.setItem(THEME_KEY, pref);
  } catch {
    // storage unavailable (private mode, blocked site data)
  }
}

export function systemPrefersDark(): boolean {
  try {
    return globalThis.matchMedia?.(DARK_QUERY).matches ?? false;
  } catch {
    return false;
  }
}

/** Sets the `.dark` class on `<html>` and the `theme-color` meta. */
export function applyTheme(theme: ResolvedTheme, doc: Document = document): void {
  doc.documentElement.classList.toggle('dark', theme === 'dark');
  doc.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_COLORS[theme]);
}
