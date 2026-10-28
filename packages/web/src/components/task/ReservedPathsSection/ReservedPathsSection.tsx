import { useAgents, useTaskPaths } from '@/api/queries';
import { RelativeTime } from '@/components/common/RelativeTime';
import { TaskSection } from '@/components/task/TaskSection';
import { Card } from '@/components/ui/Card';
import { countLabel } from '@/lib/format';

/**
 * The paths and globs the task's agent announced it will touch (reserve_paths; advisory, overlaps only warn).
 * Read-only; hidden while the task holds no reservation.
 */
export function ReservedPathsSection({ taskId, now = Date.now() }: { taskId: string; now?: number }) {
  const paths = useTaskPaths(taskId);
  const agents = useAgents();
  const list = paths.data ?? [];
  if (list.length === 0) return null;
  const nameOf = (id: string | null) => (id ? (agents.data?.find((a) => a.id === id)?.name ?? null) : null);
  return (
    <TaskSection
      headingId="reserved-paths-heading"
      title="Reserved paths"
      actions={<span className="text-xs text-muted">{countLabel(list.length, 'path')}</span>}
    >
      <Card as="ul" className="flex flex-col divide-y divide-divider p-0">
        {list.map((r) => {
          const agent = nameOf(r.agentId);
          return (
            <li
              key={r.id}
              data-path={r.pattern}
              className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-[13px]"
            >
              <code className="min-w-0 break-all font-mono text-xs">{r.pattern}</code>
              <span className="ml-auto flex items-center gap-2 text-xs text-muted">
                {agent && <span>{agent}</span>}
                <RelativeTime iso={r.createdAt} now={now} format="short" />
              </span>
            </li>
          );
        })}
      </Card>
    </TaskSection>
  );
}
