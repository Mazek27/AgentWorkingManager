import { MARKER_CLASSES } from '@/lib/activity/timeline';
import { cn } from '@/lib/utils';

const LEGEND_MARKERS = [
  { kind: 'done', label: 'Done' },
  { kind: 'blocked', label: 'Blocked' },
  { kind: 'question', label: 'Question' },
  { kind: 'in_review', label: 'In review' },
] as const;

/** Legend line of the timeline: blue bar "Agent session", grey bar "UI edits", diamonds Done / Blocked / Question / In review. */
export function TimelineLegend() {
  return (
    <span className="flex flex-wrap gap-3.5">
      <span className="flex items-center gap-1.5">
        <span className="inline-block h-2 w-3.5 rounded-[2px] bg-accent" />
        Agent session
      </span>
      <span className="flex items-center gap-1.5">
        <span className="inline-block h-2 w-3.5 rounded-[2px] bg-dot-idle" />
        UI edits
      </span>
      {LEGEND_MARKERS.map((m) => (
        <span key={m.kind} className="flex items-center gap-1.5">
          <span className={cn('inline-block size-2 rotate-45', MARKER_CLASSES[m.kind])} />
          {m.label}
        </span>
      ))}
    </span>
  );
}
