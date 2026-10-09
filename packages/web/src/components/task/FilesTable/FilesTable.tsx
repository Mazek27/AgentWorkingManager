import type { Project, TaskDetail } from '@awm/shared';
import { useAddLinks, useUpdateTask } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { LinkList } from '@/components/task/LinkList';
import { TaskSection } from '@/components/task/TaskSection';
import { removeLinkPatch } from '@/lib/links';

/** Files and commits linked to the task itself (subtasks show theirs in their row details), as a mono table. */
export function FilesTable({ task, project }: { task: TaskDetail; project?: Project }) {
  const addLinks = useAddLinks();
  const update = useUpdateTask();
  return (
    <TaskSection headingId="links-heading" title="Files and commits">
      <LinkList
        files={task.files}
        commits={task.commits}
        prs={task.prs}
        project={project}
        idPrefix="task-links"
        removing={update.isPending}
        onRemove={(kind, value) =>
          update.mutate({ id: task.id, projectId: task.projectId, patch: removeLinkPatch(task, kind, value) })
        }
        onAdd={(links) => addLinks.mutateAsync({ taskId: task.id, projectId: task.projectId, ...links })}
      />
      <MutationError error={update.error} />
    </TaskSection>
  );
}
