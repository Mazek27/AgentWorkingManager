import { parsePrUrl, type Links, type Project, type TaskDetail } from '@awm/shared';
import { useAddLinks, useGithubStatus, useRefreshTaskPrs, useUpdateTask } from '@/api/queries';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { MutationError } from '@/components/common/MutationError';
import { LinkList } from '@/components/task/LinkList';
import { TaskSection } from '@/components/task/TaskSection';
import { useConfirm } from '@/hooks/useConfirm';
import { countLabel } from '@/lib/format';
import { removeLinkPatch, removePrPatch } from '@/lib/links/links';
import { prLabel } from '@/lib/links/prs';

const SECTION: Record<keyof Links, { title: string; noun: string }> = {
  files: { title: 'Files', noun: 'file' },
  commits: { title: 'Commits', noun: 'commit' },
};

/**
 * The files or the commits linked to the task itself (subtasks show theirs in their row details): its own section
 * with the count, a mono table and the add form for that kind. The Commits section also shows the task's pull
 * requests, as a "Pull requests" group of chips above the commits, with a PR field in its add form and an unlink
 * button per chip that asks first (a PR link is not something the agent can re-create from git). With a GitHub token
 * each PR also shows its state + CI chip and the group a Refresh button (CONTRACT "PR status").
 */
export function LinksSection({ task, project, kind }: { task: TaskDetail; project?: Project; kind: keyof Links }) {
  const addLinks = useAddLinks();
  const update = useUpdateTask();
  const unlinkPr = useUpdateTask();
  const confirmPr = useConfirm<string>();
  const refreshPrs = useRefreshTaskPrs();
  // PR status chips and Refresh only with a usable GitHub token and a github.com PR (CONTRACT "PR status").
  const github = useGithubStatus(kind === 'commits' && task.prs.length > 0).data;
  const prStatusOn = kind === 'commits' && !!github?.enabled && !!github.configured;
  const canRefreshPrs = prStatusOn && task.prs.some((u) => parsePrUrl(u) !== null);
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
        prSources={task.prSources}
        project={project}
        idPrefix={`task-${kind}`}
        removing={update.isPending || unlinkPr.isPending}
        onRemove={(k, value) =>
          update.mutate({ id: task.id, projectId: task.projectId, patch: removeLinkPatch(task, k, value) })
        }
        onRemovePr={kind === 'commits' ? confirmPr.ask : undefined}
        prStatuses={prStatusOn ? (task.prStatuses ?? []) : undefined}
        onRefreshPrs={canRefreshPrs ? () => refreshPrs.mutate({ taskId: task.id, projectId: task.projectId }) : undefined}
        refreshingPrs={refreshPrs.isPending}
        onAdd={(links) => addLinks.mutateAsync({ taskId: task.id, projectId: task.projectId, ...links })}
      />
      <MutationError error={update.error} />
      {kind === 'commits' && <MutationError error={refreshPrs.error} />}
      {kind === 'commits' && (
        <ConfirmDialog
          {...confirmPr.dialogProps}
          title="Unlink pull request"
          confirmLabel="Unlink"
          pendingLabel="Unlinking..."
          mutation={unlinkPr}
          onConfirm={() => {
            const url = confirmPr.target;
            if (url === null) return;
            unlinkPr.mutate(
              { id: task.id, projectId: task.projectId, patch: removePrPatch(task.prs, url) },
              { onSuccess: confirmPr.close },
            );
          }}
        >
          Unlink {confirmPr.target ? prLabel(confirmPr.target) : 'this pull request'} from the task? The pull request itself
          stays on the repository.
        </ConfirmDialog>
      )}
    </TaskSection>
  );
}
