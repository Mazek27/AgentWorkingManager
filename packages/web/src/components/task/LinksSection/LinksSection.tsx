import type { Project } from '@awm/shared';
import { useAddLinks, useUpdateTask } from '@/api/queries';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { MutationError } from '@/components/common/MutationError';
import { LinkList } from '@/components/task/LinkList';
import { TaskSection } from '@/components/task/TaskSection';
import { removeLinkPatch } from '@/lib/links/links';

/**
 * The files linked to the task itself (subtasks show theirs in their row details): the "Files" section, a mono list
 * and the add form behind an "Add" disclosure. Commits and pull requests live in CommitsPrsSection.
 */
export function LinksSection({ task, project }: { task: TaskDetail; project?: Project }) {
  const addLinks = useAddLinks();
  const update = useUpdateTask();
  return (
    <TaskSection headingId="files-heading" title="Files">
      <LinkList
        kind="files"
        files={task.files}
        commits={task.commits}
        project={project}
        idPrefix="task-files"
        addLabel="Add"
        removing={update.isPending}
        onRemove={(k, value) =>
          update.mutate({ id: task.id, projectId: task.projectId, patch: removeLinkPatch(task, k, value) })
        }
        onAdd={(links) => addLinks.mutateAsync({ taskId: task.id, projectId: task.projectId, ...links })}
      />
      <MutationError error={update.error} />
    </TaskSection>
  );
}
