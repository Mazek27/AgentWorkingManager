import { effectiveGithubRepo, type Project } from '@awm/shared';
import { useExportTaskToGithub, useGithubStatus, useUnlinkExternalRef } from '@/api/queries';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { XS_LEADING } from '@/components/task/linkLeading';
import { Button } from '@/components/ui/Button';
import { Tip } from '@/components/ui/Tooltip';
import { useConfirm } from '@/hooks/useConfirm';
import { externalRefLabel, externalRefUrl, githubUnavailableReason } from '@/lib/links/github';
import { cn } from '@/lib/utils';

/**
 * GitHub issue row of the property card: linked -> `owner/repo#123` (new tab) + Unlink; unlinked -> "Create GitHub
 * issue" (disabled with the reason as tooltip when the project has no repository or GitHub is unavailable).
 */
export function TaskGithubControls({ task, project }: { task: TaskDetail; project?: Project }) {
  const exportTask = useExportTaskToGithub();
  const unlink = useUnlinkExternalRef();
  const status = useGithubStatus(!task.externalRef);
  const confirmExport = useConfirm();
  const confirmUnlink = useConfirm();
  const repo = project ? effectiveGithubRepo(project) : null;
  const vars = { taskId: task.id, projectId: task.projectId };

  if (task.externalRef) {
    const url = externalRefUrl(task.externalRef);
    const text = externalRefLabel(task.externalRef);
    return (
      <span className="flex min-w-0 items-center gap-2">
        {url ? (
          <a
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            className="truncate font-mono text-xs text-accent-text hover:underline"
          >
            {text}
          </a>
        ) : (
          <span className="truncate font-mono text-xs">{text}</span>
        )}
        <Button
          variant="link"
          className={cn('text-muted', XS_LEADING)}
          disabled={unlink.isPending}
          onClick={() => confirmUnlink.ask()}
        >
          Unlink
        </Button>
        <ConfirmDialog
          {...confirmUnlink.dialogProps}
          title="Unlink GitHub issue"
          confirmLabel="Unlink"
          pendingLabel="Unlinking..."
          danger={false}
          mutation={unlink}
          onConfirm={() => unlink.mutate(vars, { onSuccess: confirmUnlink.close })}
        >
          {`Remove the link to ${text}? The issue on GitHub is not changed; it can be imported or created again.`}
        </ConfirmDialog>
      </span>
    );
  }

  const reason = !repo
    ? 'Set the project’s GitHub repository first (Settings > GitHub)'
    : githubUnavailableReason(status.data);
  return (
    <span className="flex items-center gap-2">
      <Tip content={reason ?? `Create an issue in ${repo} from this task and link it`} wrap={!!reason}>
        <Button
          variant="link"
          className={XS_LEADING}
          disabled={!!reason || exportTask.isPending}
          onClick={() => confirmExport.ask()}
        >
          {exportTask.isPending ? 'Creating issue...' : 'Create GitHub issue'}
        </Button>
      </Tip>
      <ConfirmDialog
        {...confirmExport.dialogProps}
        title="Create GitHub issue"
        confirmLabel="Create issue"
        pendingLabel="Creating..."
        danger={false}
        mutation={exportTask}
        onConfirm={() => exportTask.mutate(vars, { onSuccess: confirmExport.close })}
      >
        {`Create an issue in ${repo ?? ''}? Title, description, subtasks and linked commits are copied; the task gets linked to it.`}
      </ConfirmDialog>
    </span>
  );
}
