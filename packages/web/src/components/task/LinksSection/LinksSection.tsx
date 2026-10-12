import type { Links, Project, TaskDetail } from '@awm/shared';
import { useAddLinks, useUpdateTask } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { LinkList } from '@/components/task/LinkList';
import { TaskSection } from '@/components/task/TaskSection';
import { countLabel } from '@/lib/format';
import { removeLinkPatch } from '@/lib/links/links';

const SECTION: Record<keyof Links, { title: string; noun: string }> = {
  files: { title: 'Files', noun: 'file' },
  commits: { title: 'Commits', noun: 'commit' },
};

/**
 * The files or the commits linked to the task itself (subtasks show theirs in their row details): its own section
 * with the count, a mono table and the add form for that kind. The Commits section also shows the task's pull
 * requests, as a "Pull requests" group of chips above the commits.
 */
export function LinksSection({ task, project, kind }: { task: TaskDetail; project?: Project; kind: keyof Links }) {
  const addLinks = useAddLinks();
  const update = useUpdateTask();
  const { title, noun } = SECTION[kind];
  const count = task[kind].length;
  return (
    <TaskSection
      headingId={`${kind}-heading`}
      title={title}
      actions={count > 0 ? <span className="text-xs text-muted">{countLabel(count, noun)}</span> : undefined}
    >
      <LinkList
        kind={kind}
        files={task.files}
        commits={task.commits}
        prs={kind === 'commits' ? task.prs : undefined}
        project={project}
        idPrefix={`task-${kind}`}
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
