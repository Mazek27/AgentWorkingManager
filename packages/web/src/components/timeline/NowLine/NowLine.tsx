import { toPercent, type Win } from '@/lib/activity/timeline';

/**
 * The "now" line: 1.5px red vertical line across all lanes at `win.nowMs`. Sits in an overlay that starts after the
 * 200px label column + 10px gap, so `left` percentages match the tracks. Hidden when now is outside the window.
 */
export function NowLine({ win }: { win: Win }) {
  if (win.nowMs < win.fromMs || win.nowMs > win.toMs) return null;
  return (
    <div className="pointer-events-none absolute inset-y-0 left-[210px] right-0" aria-hidden>
      <div
        data-now-line=""
        className="absolute inset-y-0 w-[1.5px] bg-red"
        style={{ left: `${toPercent(win.nowMs, win.fromMs, win.toMs)}%` }}
      />
    </div>
  );
}
