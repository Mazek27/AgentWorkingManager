/** Splits textarea input into trimmed, non-empty lines. */
export function splitLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

/** `s` cut to `n` characters with a trailing `...` when longer. */
export function truncate(s: string, n = 120): string {
  return s.length > n ? `${s.slice(0, n)}...` : s;
}

/** The first 8 characters of an id (breadcrumbs, id chips). */
export function shortId(id: string): string {
  return id.slice(0, 8);
}

/** The word for `n` things: `singular` for exactly 1, else `plural` (default `singular + 's'`). */
export function plural(n: number, singular: string, pluralForm: string = `${singular}s`): string {
  return n === 1 ? singular : pluralForm;
}

/** `1 task`, `3 tasks`, `0 tasks` (`plural` form as for `plural`). */
export function countLabel(n: number, singular: string, pluralForm?: string): string {
  return `${n} ${plural(n, singular, pluralForm)}`;
}
