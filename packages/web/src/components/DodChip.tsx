import { dodSummary, type DodCheck } from '@awm/shared';

/**
 * Amber `DoD c/t` chip for a done task whose Definition-of-Done check has unconfirmed items (never blocks the
 * task; the tooltip lists what is missing). Renders nothing without a check or when everything is confirmed.
 */
export function DodChip({ check, className = '' }: { check: DodCheck | null; className?: string }) {
  const s = dodSummary(check);
  if (!s || s.missing.length === 0) return null;
  return (
    <span
      className={`whitespace-nowrap rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800 ring-1 ring-inset ring-amber-300 dark:bg-amber-950 dark:text-amber-200 dark:ring-amber-800 ${className}`}
      title={`Definition of done not confirmed: ${s.missing.join('; ')}`}
    >
      DoD {s.confirmed}/{s.total}
    </span>
  );
}
