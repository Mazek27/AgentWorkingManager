import type { RestoreBoardResult, TimeTravelBoard } from '@awm/shared';
import { useState } from 'react';
import { Link } from 'react-router';
import { useTimeTravel } from '@/api/queries';
import { MomentStepper } from '@/components/timeTravel/MomentStepper';
import { RestoreBoardDialog } from '@/components/timeTravel/RestoreBoardDialog';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Eyebrow } from '@/components/ui/Eyebrow';
import { Tip } from '@/components/ui/Tooltip';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { absoluteTime, countLabel } from '@/lib/format';
import { projectHref } from '@/lib/nav/hrefs';
import { clampMoment, diffSummary, TIME_TRAVEL_STEP_MS } from '@/lib/tasks/timeTravel';

/** Board href at a moment: the Board tab in read-only "as of" mode. */
export const boardAtHref = (projectId: string, at: string) => `${projectHref(projectId)}?at=${encodeURIComponent(at)}`;

/**
 * Time travel card on the Timeline tab (CONTRACT "Time travel"): a stepper and a slider over the chart's window pick
 * a moment (whole minutes; the right end is now); a debounced preview says how the board then differs from now.
 * "Restore this board" confirms that preview in the restore dialog; "Open the board at this moment" switches the
 * Board tab to that moment (read only).
 */
export function TimeTravelScrubber({ projectId, fromMs, toMs }: { projectId: string; fromMs: number; toMs: number }) {
  const [picked, setPicked] = useState<number | null>(null);
  const [plan, setPlan] = useState<TimeTravelBoard['restore'] | null>(null);
  const [restored, setRestored] = useState<RestoreBoardResult | null>(null);
  const ms = clampMoment(picked ?? toMs, fromMs, toMs);
  const at = new Date(ms).toISOString();
  const previewAt = useDebouncedValue(picked === null ? null : at, 400);
  const preview = useTimeTravel(projectId, previewAt);
  const data = previewAt === null ? undefined : preview.data;

  const noChanges = !!data && data.restore.changes === 0;
  const restoreTip = !data ? 'Pick an earlier moment' : noChanges ? 'Nothing to restore' : undefined;
  const restoreDisabled = !data || noChanges;
  const restoreButton = (
    <Button
      variant="primary"
      size="sm"
      className="rounded-[8px] px-[11px] text-xs"
      disabled={restoreDisabled}
      onClick={() => data && setPlan(data.restore)}
    >
      Restore this board
    </Button>
  );

  return (
    <Card className="flex flex-1 flex-col items-start gap-2 px-4 py-3.5">
      <Eyebrow>Time travel</Eyebrow>
      <div className="flex flex-wrap items-center gap-3">
        <MomentStepper fromMs={fromMs} toMs={toMs} value={ms} onChange={setPicked} />
        {restoreTip ? (
          <Tip content={restoreTip} wrap>
            {restoreButton}
          </Tip>
        ) : (
          restoreButton
        )}
        <Button asChild size="xs" className="px-2 py-1">
          <Link to={boardAtHref(projectId, at)}>Open the board at this moment</Link>
        </Button>
      </div>
      <input
        type="range"
        aria-label="Moment"
        min={fromMs}
        max={toMs}
        step={TIME_TRAVEL_STEP_MS}
        value={ms}
        onChange={(e) => setPicked(Number(e.target.value))}
        className="-my-1 h-3 w-full accent-accent"
      />
      <p className="text-xs text-muted">
        Drag the scrubber to see the board as it was; restoring changes the live board.
      </p>
      {data && (
        <p className="text-sm text-muted">
          {diffSummary(data)}
          {data.restore.changes > 0 && ` · a restore would write ${countLabel(data.restore.changes, 'change')}`}
        </p>
      )}
      {restored && (
        <p
          role="status"
          className="rounded-board border border-green/40 bg-green-chip px-3 py-2 text-sm text-green-text"
        >
          Restored {countLabel(restored.changes, 'change')} to {absoluteTime(restored.at)}. Backup of the previous
          board: <code className="font-mono text-xs">{restored.backupPath}</code>
          {restored.notifiedAgentIds.length > 0 &&
            `. Sent a direct message to ${countLabel(restored.notifiedAgentIds.length, 'agent')} holding a changed task.`}
        </p>
      )}
      {plan && (
        <RestoreBoardDialog
          projectId={projectId}
          at={at}
          plan={plan}
          open
          onOpenChange={(open) => !open && setPlan(null)}
          onRestored={setRestored}
        />
      )}
    </Card>
  );
}
