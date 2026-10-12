import { useState } from 'react';
import { Link } from 'react-router';
import { useTimeTravel } from '@/api/queries';
import { SectionCard } from '@/components/common/SectionCard';
import { Button } from '@/components/ui/Button';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { absoluteTime, countLabel } from '@/lib/format';
import { projectHref } from '@/lib/nav/hrefs';
import { TIME_TRAVEL_STEP_MS, clampMoment, diffSummary } from '@/lib/tasks/timeTravel';

/** Board href at a moment: the Board tab in read-only "as of" mode. */
export const boardAtHref = (projectId: string, at: string) => `${projectHref(projectId)}?at=${encodeURIComponent(at)}`;

/**
 * Time travel on the Timeline tab (CONTRACT "Time travel"): a slider over the chart's window picks a moment (whole
 * minutes; the right end is now); a debounced preview says how the board then differs from now, and "Open the board
 * at this moment" switches the Board tab to that moment (read only, with Restore there).
 */
export function TimeTravelScrubber({ projectId, fromMs, toMs }: { projectId: string; fromMs: number; toMs: number }) {
  const [picked, setPicked] = useState<number | null>(null);
  const ms = clampMoment(picked ?? toMs, fromMs, toMs);
  const at = new Date(ms).toISOString();
  const previewAt = useDebouncedValue(picked === null ? null : at, 400);
  const preview = useTimeTravel(projectId, previewAt);
  const data = previewAt === null ? undefined : preview.data;

  return (
    <SectionCard
      title="Time travel"
      intro="Pick a moment to see the board as it was then, rebuilt from the activity log. Restoring it is one click away on the board."
    >
      <input
        type="range"
        aria-label="Moment"
        min={fromMs}
        max={toMs}
        step={TIME_TRAVEL_STEP_MS}
        value={ms}
        onChange={(e) => setPicked(Number(e.target.value))}
        className="w-full accent-accent"
      />
      <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
        <span>
          <strong>{picked === null ? 'Now' : absoluteTime(at)}</strong>
          {data && (
            <span className="text-muted">
              {' · '}
              {diffSummary(data)}
              {data.restore.changes > 0 && ` · a restore would write ${countLabel(data.restore.changes, 'change')}`}
            </span>
          )}
        </span>
        <Button asChild variant="primary">
          <Link to={boardAtHref(projectId, at)}>Open the board at this moment</Link>
        </Button>
      </div>
    </SectionCard>
  );
}
