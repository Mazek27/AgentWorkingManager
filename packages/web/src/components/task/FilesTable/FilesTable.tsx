import type { Project, TaskDetail } from '@awm/shared';
import { useAddLinks, useUpdateTask } from '@/api/queries';
import { LinkList } from '@/components/task/LinkList';

const without = (list: string[], value: string) => list.filter((x) => x !== value);

/** Files and commits linked to the task itself (subtasks show theirs in their row details), as a mono table. */
export function FilesTable({ task, project }: { task: TaskDetail; project?: Project }) {
  const addLinks = useAddLinks();
  const update = useUpdateTask();
  return (
    <section aria-labelledby="links-heading" className="flex flex-col gap-2.5">
      <h2 id="links-heading" className="text-base font-semibold">
        Files and commits
      </h2>
      <LinkList
        variant="table"
        files={task.files}
        commits={task.commits}
        project={project}
        idPrefix="task-links"
        removing={update.isPending}
        onRemove={(kind, value) =>
          update.mutate({
            id: task.id,
            projectId: task.projectId,
            patch: kind === 'files' ? { files: without(task.files, value) } : { commits: without(task.commits, value) },
          })
        }
        onAdd={(links) => addLinks.mutateAsync({ taskId: task.id, projectId: task.projectId, ...links })}
      />
      {update.error && <p className="text-sm text-red-text">{update.error.message}</p>}
    </section>
  );
}
