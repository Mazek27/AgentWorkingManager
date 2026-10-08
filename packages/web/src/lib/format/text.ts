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

/** A byte size for people: `512 B`, `1.5 KB`, `256 KB`, `1.2 MB` (1 KB = 1024 B; one decimal below 10). */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let n = bytes / 1024;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n < 10 ? Math.round(n * 10) / 10 : Math.round(n)} ${units[i]}`;
}
