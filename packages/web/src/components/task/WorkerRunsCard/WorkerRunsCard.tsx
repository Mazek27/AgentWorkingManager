import type { WorkerRun } from '@awm/shared';
import { useTaskWorkerRuns } from '@/api/queries';
import { RelativeTime } from '@/components/common/RelativeTime';
import { TaskSection } from '@/components/task/TaskSection';
import { Badge } from '@/components/ui/Badge';
import { Card } from '@/components/ui/Card';
import { Tip } from '@/components/ui/Tooltip';
import { WorkerOutcomeChip } from '@/components/workers/WorkerOutcomeChip';
import { WorkerPhaseChip } from '@/components/workers/WorkerPhaseChip';
import { countLabel, formatDuration, truncate } from '@/lib/format';

const ERROR_EXCERPT = 160;

/**
 * Attempts of `awm worker` on the task (CONTRACT "Workers"), newest first: attempt number, the phase chip while it
 * runs or the outcome once finished (`escalated` adds a chip), branch, PR link, an error excerpt (full text as
 * tooltip) and when it started / finished. Hidden while the task never had a worker run.
 */
export function WorkerRunsCard({ taskId, now = Date.now() }: { taskId: string; now?: number }) {
  const runs = useTaskWorkerRuns(taskId);
  const list = runs.data ?? [];
  if (list.length === 0) return null;
  return (
    <TaskSection
      headingId="worker-runs-heading"
      title="Worker runs"
      actions={<span className="text-xs text-muted">{countLabel(list.length, 'attempt')}</span>}
    >
      <Card as="ul" className="flex flex-col divide-y divide-divider p-0">
        {list.map((run) => (
          <WorkerRunRow key={run.id} run={run} now={now} />
        ))}
      </Card>
    </TaskSection>
  );
}

function WorkerRunRow({ run, now }: { run: WorkerRun; now: number }) {
  return (
    <li data-run={run.id} className="flex flex-col gap-1.5 px-4 py-3 text-[13px]">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone="neutral" mono ring tip="Attempt of the worker on this task">
          attempt {run.attempt}
        </Badge>
        {run.outcome ? <WorkerOutcomeChip outcome={run.outcome} /> : <WorkerPhaseChip run={run} now={now} />}
        {run.outcome && run.finishedAt && (
          <span className="text-xs text-muted">
            {formatDuration(Date.parse(run.finishedAt) - Date.parse(run.startedAt))}
          </span>
        )}
        {run.escalated && (
          <Badge tone="red" semantic tip="Last allowed attempt failed: the task was set to blocked">
            escalated
          </Badge>
        )}
      </div>
      {(run.branch || run.prUrl) && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {run.branch && <span className="truncate font-mono text-xs text-muted">{run.branch}</span>}
          {run.prUrl && (
            <a
              href={run.prUrl}
              target="_blank"
              rel="noreferrer"
              className="text-accent-text underline-offset-2 hover:underline"
            >
              Pull request
            </a>
          )}
        </div>
      )}
      {run.error && (
        <Tip content={run.error}>
          <p className="text-red-text">{truncate(run.error, ERROR_EXCERPT)}</p>
        </Tip>
      )}
      <div className="text-xs text-muted">
        Started <RelativeTime iso={run.startedAt} now={now} />
        {run.finishedAt && (
          <>
            {' · finished '}
            <RelativeTime iso={run.finishedAt} now={now} />
          </>
        )}
      </div>
    </li>
  );
}
