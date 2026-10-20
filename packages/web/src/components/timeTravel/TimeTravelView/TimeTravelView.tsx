import type { TimeTravelBoard as Board, RestoreBoardResult } from '@awm/shared';
import { useState } from 'react';
import { useTimeTravel } from '@/api/queries';
import { EmptyState } from '@/components/common/EmptyState';
import { Loading } from '@/components/common/Loading';
import { RelativeTime } from '@/components/common/RelativeTime';
import { RestoreBoardDialog } from '@/components/timeTravel/RestoreBoardDialog';
import { TimeTravelBoard } from '@/components/timeTravel/TimeTravelBoard';
import { Button } from '@/components/ui/Button';
import { useTick } from '@/hooks/useTick';
import { absoluteTime, countLabel } from '@/lib/format';
import { diffSummary } from '@/lib/tasks/timeTravel';

/**
 * The Board tab in "as of" mode (`?at=`, CONTRACT "Time travel"): a read-only banner with the moment, the difference
 * to now, "Back to now" and "Restore this moment", then the reconstructed board. The restore dialog confirms the
 * preview that was on screen when it opened.
 */
export function TimeTravelView({ projectId, at, onExit }: { projectId: string; at: string; onExit: () => void }) {
  const board = useTimeTravel(projectId, at);
  const tick = useTick(30_000);
  const [plan, setPlan] = useState<Board['restore'] | null>(null);
  const [restored, setRestored] = useState<RestoreBoardResult | null>(null);
  const data = board.data;

  return (
    <div className="flex flex-col gap-[18px]">
      <div
        role="status"
        className="flex flex-wrap items-center justify-between gap-3 rounded-board border border-accent/40 bg-accent-chip px-4 py-3 text-sm text-accent-text"
      >
        <span>
          Board at <strong>{absoluteTime(at)}</strong> (<RelativeTime iso={at} now={tick} />
          ), read only
          {data && ` · ${diffSummary(data)}`}
        </span>
        <span className="flex flex-wrap gap-2">
          <Button onClick={onExit}>Back to now</Button>
          <Button
            variant="danger"
            disabled={!data || data.restore.changes === 0}
            onClick={() => data && setPlan(data.restore)}
          >
            {data && data.restore.changes > 0
              ? `Restore this moment (${countLabel(data.restore.changes, 'change')})`
              : 'Restore this moment'}
          </Button>
        </span>
      </div>

      {restored && (
        <p
          role="status"
          className="rounded-board border border-green/40 bg-green-chip px-4 py-3 text-sm text-green-text"
        >
          Restored {countLabel(restored.changes, 'change')} to {absoluteTime(restored.at)}. Backup of the previous
          board: <code className="font-mono text-xs">{restored.backupPath}</code>
          {restored.notifiedAgentIds.length > 0 &&
            `. Sent a direct message to ${countLabel(restored.notifiedAgentIds.length, 'agent')} holding a changed task.`}
        </p>
      )}

      {board.isPending && <Loading />}
      {board.error && !data && <EmptyState title="Could not rebuild the board" description={board.error.message} />}
      {data && (
        <div className={board.isPlaceholderData ? 'opacity-60' : undefined}>
          <TimeTravelBoard projectId={projectId} board={data} />
        </div>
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
    </div>
  );
}
