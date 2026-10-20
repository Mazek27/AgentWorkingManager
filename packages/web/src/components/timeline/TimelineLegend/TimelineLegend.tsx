import { Tip } from '@/components/ui/Tooltip';
import { BAR_TONE_LABELS, type BarTone } from '@/lib/activity/timeline';
import { cn } from '@/lib/utils';

const LEGEND_TONES: ReadonlyArray<{ tone: BarTone; dot: string }> = [
  { tone: 'progress', dot: 'bg-accent' },
  { tone: 'done', dot: 'bg-green' },
  { tone: 'waiting', dot: 'bg-purple' },
  { tone: 'blocked', dot: 'bg-amber' },
];

/** Legend line of the timeline (12px, gap 14px): a dot per bar tone, the hatched Idle gap swatch and the red Now tick. */
/** `gapTip` (the "a gap over 30m starts a new session" rule) is the tooltip of the Idle gap item. */
export function TimelineLegend({ className, gapTip }: { className?: string; gapTip?: string }) {
  return (
    <span className={cn('flex flex-wrap items-center gap-3.5 text-xs text-fg-body', className)}>
      {LEGEND_TONES.map((t) => (
        <span key={t.tone} className="flex items-center gap-1.5">
          <span className={cn('inline-block size-1.5 rounded-full', t.dot)} />
          {BAR_TONE_LABELS[t.tone]}
        </span>
      ))}
      <Tip content={gapTip}>
        <span className="flex items-center gap-1.5">
          <span
            data-legend-gap=""
            className="inline-block h-2 w-3 rounded-[2px] shadow-[inset_0_0_0_1px_var(--awm-amber-ring)]"
            style={{
              background:
                'repeating-linear-gradient(45deg, var(--awm-amber-chip), var(--awm-amber-chip) 2px, var(--awm-surface) 2px, var(--awm-surface) 4px)',
            }}
          />
          Idle gap
        </span>
      </Tip>
      <span className="flex items-center gap-1.5">
        <span data-legend-now="" className="inline-block h-3 w-[1.5px] bg-red" />
        Now
      </span>
    </span>
  );
}
