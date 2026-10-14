import type { TaskDetail } from '@/api/queries/taskDetail';
import { cardVariants } from '@/components/ui/Card';
import { TaskChips } from '@/components/tasks/TaskChips';
import { TaskKey } from '@/components/tasks/TaskKey';

/** Inbox pane card: mono task key, the title (600) and the task's chip row (priority, estimate, model mix, labels, ...). */
export function TaskChipsCard({ task }: { task: TaskDetail }) {
  return (
    <div className={cardVariants({ className: 'flex min-w-0 flex-col gap-2 px-4 py-3.5' })}>
      <TaskKey task={task} />
      <div className="break-words text-sm font-semibold leading-[18px]">{task.title}</div>
      <div className="flex flex-wrap items-center gap-[5px]">
        <TaskChips task={task} />
      </div>
    </div>
  );
}
