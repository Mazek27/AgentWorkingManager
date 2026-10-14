import type { TaskDetail } from '@/api/queries/taskDetail';
import { ModelChip } from '@/components/common/ModelChip';
import { cardVariants } from '@/components/ui/Card';
import { Eyebrow } from '@/components/ui/Eyebrow';
import { StatusStackBar } from '@/components/ui/StatusStackBar';
import { taskCountsRow } from '@/lib/projects/projects';

/**
 * Inbox pane card: `Subtasks` with `done / total` at the right, the status bar, then the current subtask (first in
 * progress, else first todo) on one truncated line with its model chip at the right.
 */
export function SubtaskProgressCard({ task }: { task: TaskDetail }) {
  const subtasks = task.subtasks.filter((s) => !s.deletedAt);
  const counts = { done: 0, todo: 0, in_progress: 0, blocked: 0 };
  for (const s of subtasks) counts[s.status] += 1;
  const current = subtasks.find((s) => s.status === 'in_progress') ?? subtasks.find((s) => s.status === 'todo');
  return (
    <div className={cardVariants({ className: 'flex min-w-0 flex-col gap-2 px-4 py-3.5' })}>
      <div className="flex items-center justify-between gap-2">
        <Eyebrow as="div">Subtasks</Eyebrow>
        {subtasks.length > 0 && (
          <span
            role="progressbar"
            aria-label="Subtasks done"
            aria-valuemin={0}
            aria-valuemax={subtasks.length}
            aria-valuenow={counts.done}
            className="whitespace-nowrap font-mono text-[11px] tabular-nums text-muted"
          >
            {counts.done} / {subtasks.length}
          </span>
        )}
      </div>
      {subtasks.length === 0 ? (
        <p className="text-sm text-muted">No subtasks.</p>
      ) : (
        <>
          <StatusStackBar values={counts} palette="projects" size="sm" label={taskCountsRow(counts).join(', ')} />
          {current && (
            <div className="flex min-w-0 items-center gap-2 text-[13px]">
              <span className="min-w-0 flex-1 truncate">{current.title}</span>
              {current.model && <ModelChip model={current.model} className="shrink-0" />}
            </div>
          )}
        </>
      )}
    </div>
  );
}
