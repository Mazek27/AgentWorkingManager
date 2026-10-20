import { useCancelStop, usePauseAgent } from '@/api/queries';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { MutationError } from '@/components/common/MutationError';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Button } from '@/components/ui/Button';

/**
 * Amber banner of a task whose assigned agent a human paused (Resume) or asked to stop (Cancel stop), see CONTRACT
 * "Agent pause and stop". Nothing for a done task or an agent working normally.
 */
export function PausedAgentBanner({ task, now }: { task: Pick<TaskDetail, 'status' | 'assignedAgent'>; now: number }) {
  const pause = usePauseAgent();
  const cancel = useCancelStop();
  const agent = task.assignedAgent;
  if (!agent || task.status === 'done' || (!agent.pausedAt && !agent.stopRequestedAt)) return null;
  const stopping = agent.stopRequestedAt !== null;
  const reason = stopping ? agent.stopReason : agent.pauseReason;
  return (
    <div
      role="status"
      className="flex flex-col gap-1 rounded-board border border-amber-bar/60 bg-amber-chip px-4 py-3 text-sm text-amber-text"
    >
      <span className="flex flex-wrap items-center justify-between gap-2">
        <span>
          {stopping ? (
            <>
              Stop requested for {agent.name} <RelativeTime iso={agent.stopRequestedAt ?? ''} now={now} />
              {reason ? `: ${reason}` : ''}. It releases this task and ends its turn.
            </>
          ) : (
            <>
              {agent.name} is paused{agent.pausedBy ? ` by ${agent.pausedBy}` : ''}{' '}
              <RelativeTime iso={agent.pausedAt ?? ''} now={now} />
              {reason ? `: ${reason}` : ''}. It does no further work until resumed.
            </>
          )}
        </span>
        {stopping ? (
          <Button disabled={cancel.isPending} onClick={() => cancel.mutate({ id: agent.id })}>
            Cancel stop
          </Button>
        ) : (
          <Button disabled={pause.isPending} onClick={() => pause.mutate({ id: agent.id, paused: false })}>
            Resume
          </Button>
        )}
      </span>
      <MutationError error={pause.error ?? cancel.error} size="xs" prefix="Could not change the agent: " />
    </div>
  );
}
