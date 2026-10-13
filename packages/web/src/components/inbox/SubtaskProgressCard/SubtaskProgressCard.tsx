import type { TaskDetail } from '@awm/shared';
import { ModelChip } from '@/components/common/ModelChip';
import { cardVariants } from '@/components/ui/Card';
import { Eyebrow } from '@/components/ui/Eyebrow';
import { ProgressBar } from '@/components/ui/ProgressBar';

/** Inbox pane card: `Subtasks done/total`, the progress bar and the current subtask (first in progress, else first todo) with its model. */
export function SubtaskProgressCard({ task }: { task: TaskDetail }) {
  const subtasks = task.subtasks.filter((s) => !s.deletedAt);
  const counts = { total: subtasks.length, done: 0, todo: 0, in_progress: 0, blocked: 0 };
  for (const s of subtasks) counts[s.status] += 1;
  const current = subtasks.find((s) => s.status === 'in_progress') ?? subtasks.find((s) => s.status === 'todo');
  return (
    <div className={cardVariants({ className: 'flex min-w-0 flex-col gap-2 px-4 py-3.5' })}>
      <Eyebrow as="div">Subtasks</Eyebrow>
      {subtasks.length === 0 ? (
        <p className="text-sm text-muted">No subtasks.</p>
      ) : (
        <>
          <ProgressBar counts={counts} />
          {current && (
            <div className="flex items-center gap-2 text-[13px]">
              <span className="min-w-0 break-words">{current.title}</span>
              {current.model && <ModelChip model={current.model} />}
            </div>
          )}
        </>
      )}
    </div>
  );
}
