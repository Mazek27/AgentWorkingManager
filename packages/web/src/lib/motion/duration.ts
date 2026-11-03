/**
 * Stopwatch-style duration: `450ms`, `1.2s`, `1m 05s`, `2h 05m`, `3d 4h`.
 * (`@/lib/format` has the minute-based board variant `formatDuration`: `<1m`, `42m`, `1h 05m`.)
 * Negative and non-finite input counts as 0.
 */
export function formatDuration(ms: number): string {
  const v = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  if (v < 1000) return `${Math.floor(v)}ms`;
  const totalS = Math.floor(v / 1000);
  if (totalS < 60) return `${(Math.floor(v / 100) / 10).toFixed(1)}s`;
  const pad = (n: number) => String(n).padStart(2, '0');
  const totalM = Math.floor(totalS / 60);
  if (totalM < 60) return `${totalM}m ${pad(totalS % 60)}s`;
  const totalH = Math.floor(totalM / 60);
  if (totalH < 24) return `${totalH}h ${pad(totalM % 60)}m`;
  return `${Math.floor(totalH / 24)}d ${totalH % 24}h`;
}
