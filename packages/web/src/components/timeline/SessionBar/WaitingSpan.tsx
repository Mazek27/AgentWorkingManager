import { Tip } from '@/components/ui/Tooltip';
import { BAR_TONE_CLASSES, toPercent, waitingLabel, type Span, type Win } from '@/lib/activity/timeline';
import { formatClock } from '@/lib/format';
import { cn } from '@/lib/utils';

/**
 * Purple bar of a stretch where the agent waited on a human answer and no session bar covers it:
 * `waiting on human · 2h45` (no text under ~4% of the track). Not interactive.
 */
export function WaitingSpan({ span, win }: { span: Span; win: Win }) {
  const left = toPercent(span.from, win.fromMs, win.toMs);
  const width = toPercent(span.to, win.fromMs, win.toMs) - left;
  if (!(width > 0)) return null;
  const narrow = width < 4;
  const text = waitingLabel(span);
  return (
    <Tip content={`${text} (${formatClock(span.from)}-${formatClock(span.to)})`}>
      <span
        data-waiting-span=""
        role="img"
        aria-label={text}
        className={cn(
          'absolute inset-y-0 flex items-center overflow-hidden whitespace-nowrap rounded-seg text-[11px] font-semibold',
          narrow ? 'px-0 text-transparent' : 'px-2',
          BAR_TONE_CLASSES.waiting,
        )}
        style={{ left: `${left}%`, width: `max(6px, ${width}%)` }}
      >
        {narrow ? null : text}
      </span>
    </Tip>
  );
}
