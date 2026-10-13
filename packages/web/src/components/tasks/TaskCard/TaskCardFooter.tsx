import { AgentDot } from '@/components/common/AgentDot';
import { RelativeTime } from '@/components/common/RelativeTime';
import type { CardTask } from './TaskCard';

/** Footer of a card: agent dot + name (idle dot grey) or "Unassigned" (`board`: a grey dot and lowercase "unassigned"), and the relative update time. */
export function TaskCardFooter({ task, now, board = false }: { task: CardTask; now: number; board?: boolean }) {
  const agent = task.assignedAgent;
  return (
    <div className="flex items-center justify-between gap-3 text-xs text-muted">
      {agent ? (
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <AgentDot agent={agent} now={now} />
          <span className="truncate">{agent.name}</span>
        </span>
      ) : (
        board ? (
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden="true" className="size-2 rounded-full bg-dot-idle" />
            unassigned
          </span>
        ) : (
          <span>Unassigned</span>
        )
      )}
      <RelativeTime iso={task.updatedAt} now={now} className="shrink-0" />
    </div>
  );
}
