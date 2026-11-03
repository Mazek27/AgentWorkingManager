import { useParams } from 'react-router';
import { useTask } from '@/api/queries';
import { EmptyState } from '@/components/common/EmptyState';
import { TaskDetail } from '@/components/task/TaskDetail';
import { TaskSkeleton } from '@/components/task/TaskSkeleton';

export function TaskPage() {
  const { taskId = '' } = useParams();
  const task = useTask(taskId);

  return (
    <div>
      {task.isPending && <TaskSkeleton />}
      {task.error && (
        <EmptyState
          title={task.error.message.toLowerCase().includes('not found') ? 'Task not found' : 'Could not load task'}
          description={task.error.message}
        />
      )}
      {task.data && <TaskDetail task={task.data} />}
    </div>
  );
}
