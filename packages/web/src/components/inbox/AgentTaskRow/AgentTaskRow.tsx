import { useState } from 'react';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Badge } from '@/components/ui/Badge';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/Collapsible';
import { WorkingPill } from '@/components/ui/WorkingPill';
import { useStopwatch } from '@/hooks/useStopwatch';
import { agentPhase, showsWorkingPill } from '@/lib/agents/agentPhase';
import { AGENT_TASK_GROUP_LABELS, type AgentTaskItem } from '@/lib/inbox/agentTasks';
import { formatDuration } from '@/lib/motion';
import { AgentTaskDetails } from './AgentTaskDetails';

/** The live clock of a working row: `1m 05s` since the task's last state change (`updatedAt`, see lib/inbox/agentTasks). */
function Clock({ since }: { since: string }) {
  const ms = useStopwatch(since, true);
  return (
    <span data-agent-clock="" className="shrink-0 font-mono text-xs tabular-nums text-muted">
      {formatDuration(ms)}
    </span>
  );
}

const CHIP_TONE = { needs: 'purple', review: 'accent', stuck: 'red', working: 'neutral' } as const;

/**
 * One row of the Agent Inbox: key, title, project, the WorkingPill (live agent) or a state chip, the clock (live while
 * working, else "<age>"). Unfolds (animated) to the last steps, the latest note and the row actions.
 */
export function AgentTaskRow({
  item,
  now,
  defaultOpen = false,
}: {
  item: AgentTaskItem;
  now: number;
  defaultOpen?: boolean;
}) {
  const { task, group, agent } = item;
  const [open, setOpen] = useState(defaultOpen);
  const [opened, setOpened] = useState(defaultOpen);
  const phaseTask = { ...task, startedAt: task.updatedAt };
  const who = agent ?? task.assignedAgent;
  const phase = agentPhase(who, phaseTask, now);
  const pill = group === 'working' && showsWorkingPill(who, phaseTask, now);
  const releasable = task.assignedAgentId !== null && group === 'stuck';
  return (
    <Collapsible
      data-flip={task.id}
      data-group={group}
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (o) setOpened(true);
      }}
      className="border-t border-line"
    >
      <CollapsibleTrigger className="w-full flex-wrap gap-x-3 gap-y-1 px-5 py-3.5 hover:bg-surface">
        <span className="flex min-w-0 flex-1 basis-60 flex-col gap-1">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
            {task.key && <span className="shrink-0 font-mono">{task.key}</span>}
            <span className="min-w-0 truncate">{task.projectName}</span>
            <span className="min-w-0 truncate font-bold text-fg">{task.assignedAgent?.name ?? 'unassigned'}</span>
          </span>
          <span className="break-words text-[13.5px] font-semibold">{task.title}</span>
        </span>
        <span className="flex max-w-full shrink-0 items-center gap-2">
          {pill ? (
            <WorkingPill label={phase.label} done={false} size="sm" />
          ) : (
            <Badge tone={CHIP_TONE[group]} semantic dot={group === 'working' ? 'live' : CHIP_TONE[group]}>
              {AGENT_TASK_GROUP_LABELS[group]}
            </Badge>
          )}
          {group === 'working' ? (
            <Clock since={task.updatedAt} />
          ) : (
            <span className="shrink-0 text-xs text-muted">
              <RelativeTime iso={task.updatedAt} now={now} format="compact" />
            </span>
          )}
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent animated>
        {opened && <AgentTaskDetails taskId={task.id} projectId={task.projectId} releasable={releasable} />}
      </CollapsibleContent>
    </Collapsible>
  );
}
