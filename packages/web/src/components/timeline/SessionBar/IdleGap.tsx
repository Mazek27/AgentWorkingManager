import { toPercent, type Win } from '@/lib/activity/timeline';

/** Hatched amber segment of an idle stretch (between two sessions, or from the last one to now). Decorative. */
export function IdleGap({ fromMs, toMs, win }: { fromMs: number; toMs: number; win: Win }) {
  const left = toPercent(fromMs, win.fromMs, win.toMs);
  const width = toPercent(toMs, win.fromMs, win.toMs) - left;
  if (!(width > 0)) return null;
  return (
    <span
      data-idle-gap=""
      aria-hidden
      className="pointer-events-none absolute inset-y-0 rounded-[2px] shadow-[inset_0_0_0_1px_var(--awm-amber-ring)]"
      style={{
        left: `${left}%`,
        width: `${width}%`,
        background:
          'repeating-linear-gradient(45deg, var(--awm-amber-chip), var(--awm-amber-chip) 4px, var(--awm-surface) 4px, var(--awm-surface) 8px)',
      }}
    />
  );
}
