/** Pure helpers of the Markdown rendering (no React): the link allowlist and the Rendered/Raw preference storage. */

const ALLOWED_SCHEMES = new Set(['http:', 'https:', 'mailto:']);

// Whitespace, control and zero-width characters browsers ignore inside a URL scheme (`java\tscript:`).
// eslint-disable-next-line no-control-regex
const IGNORED_IN_SCHEME = /[\u0000-\u0020\u007f-\u009f\u00ad\u200b-\u200f\u2028\u2029\u2060\ufeff]/g;
const SCHEME = /^([a-z][a-z0-9+.-]*):/i;

/**
 * Link allowlist for rendered Markdown: `http:`, `https:`, `mailto:` and `#anchor` only. Everything else
 * (`javascript:`, `data:`, `vbscript:`, `file:`, protocol-relative `//host`, relative paths, scheme-less text)
 * returns `null`, which the renderer shows as plain text instead of a link.
 */
export function safeUrl(href: string | null | undefined): string | null {
  if (!href) return null;
  const url = href.trim();
  if (url.startsWith('#')) return url;
  const scheme = SCHEME.exec(url.replace(IGNORED_IN_SCHEME, ''));
  if (!scheme || !ALLOWED_SCHEMES.has(`${scheme[1]!.toLowerCase()}:`)) return null;
  return url;
}

/** The slice of `Storage` the preference needs (so tests can pass a fake or a throwing one). */
export type RawStorage = Pick<Storage, 'getItem' | 'setItem'>;

export const RAW_PREF_KEY = 'awm.markdownRaw';

/** True when the user chose the Raw view. Any storage failure (blocked, private mode) reads as "Rendered". */
export function readRaw(storage?: RawStorage): boolean {
  try {
    return (storage ?? localStorage).getItem(RAW_PREF_KEY) === '1';
  } catch {
    return false;
  }
}

/** Remembers the choice (`'1'` = Raw, `'0'` = Rendered); returns false when storage failed. */
export function writeRaw(raw: boolean, storage?: RawStorage): boolean {
  try {
    (storage ?? localStorage).setItem(RAW_PREF_KEY, raw ? '1' : '0');
    return true;
  } catch {
    return false;
  }
}
