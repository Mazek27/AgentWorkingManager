/** Duration as `<1m`, `42m`, `1h 05m`, `3d 04h`. */
export function formatDuration(ms: number): string {
  const totalMin = Math.floor(Math.max(0, ms) / 60_000);
  if (totalMin < 1) return '<1m';
  if (totalMin < 60) return `${totalMin}m`;
  const totalH = Math.floor(totalMin / 60);
  if (totalH < 24) return `${totalH}h ${String(totalMin % 60).padStart(2, '0')}m`;
  return `${Math.floor(totalH / 24)}d ${String(totalH % 24).padStart(2, '0')}h`;
}

/** Compact duration for bar labels: `<1m`, `45m`, `2h14`, `3d 04h`. */
export function formatCompactDuration(ms: number): string {
  const totalMin = Math.floor(Math.max(0, ms) / 60_000);
  if (totalMin < 1) return '<1m';
  if (totalMin < 60) return `${totalMin}m`;
  const totalH = Math.floor(totalMin / 60);
  if (totalH < 24) return `${totalH}h${String(totalMin % 60).padStart(2, '0')}`;
  return `${Math.floor(totalH / 24)}d ${String(totalH % 24).padStart(2, '0')}h`;
}
