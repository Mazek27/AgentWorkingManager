import type { TaskDetail } from '@/api/queries/taskDetail';
import { MarkdownText } from '@/components/common/MarkdownText';
import { MarkdownToggle } from '@/components/common/MarkdownToggle';
import { TaskEditForm } from '@/components/task/TaskEditForm';
import { TaskKey } from '@/components/tasks/TaskKey';

/** Title and description, read-only; edited through the form that the top "Edit" button opens. */
export function TaskHeading({ task, editing, onClose }: { task: TaskDetail; editing: boolean; onClose: () => void }) {
  if (editing) return <TaskEditForm task={task} onClose={onClose} />;
  return (
    <>
      <TaskKey task={task} copy className="text-[11px]" />
      <h1 className="text-[26px] font-bold leading-[1.2] tracking-[-0.01em]">{task.title}</h1>
      {task.description && (
        <>
          <div className="max-w-[760px] text-sm text-fg-body">
            <MarkdownText source={task.description} />
          </div>
          <MarkdownToggle className="self-start" />
        </>
      )}
    </>
  );
}
