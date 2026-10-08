import { useState } from 'react';
import { effectiveGithubRepo, type Project, type TaskDetail } from '@awm/shared';
import { useExportTaskToGithub, useGithubStatus, useUnlinkExternalRef } from '@/api/queries';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { externalRefLabel, externalRefUrl, githubUnavailableReason } from '@/lib/github';
import { btnLink } from '@/lib/ui';

/**
 * GitHub issue row of the property card: linked -> `owner/repo#123` (new tab) + Unlink; unlinked -> "Create GitHub
 * issue" (disabled with the reason as tooltip when the project has no repository or GitHub is unavailable).
 */
export function TaskGithubControls({ task, project }: { task: TaskDetail; project?: Project }) {
  const exportTask = useExportTaskToGithub();
  const unlink = useUnlinkExternalRef();
  const status = useGithubStatus(!task.externalRef);
  const [confirm, setConfirm] = useState<'export' | 'unlink' | null>(null);
  const repo = project ? effectiveGithubRepo(project) : null;
  const vars = { taskId: task.id, projectId: task.projectId };

  if (task.externalRef) {
    const url = externalRefUrl(task.externalRef);
    const text = externalRefLabel(task.externalRef);
    return (
      <span className="flex min-w-0 items-center gap-2">
        {url ? (
          <a href={url} target="_blank" rel="noopener noreferrer" className="truncate font-mono text-xs text-accent-text hover:underline">
            {text}
          </a>
        ) : (
          <span className="truncate font-mono text-xs">{text}</span>
        )}
        <button type="button" className={`${btnLink} text-xs text-muted`} disabled={unlink.isPending} onClick={() => setConfirm('unlink')}>
          Unlink
        </button>
        <ConfirmDialog
          open={confirm === 'unlink'}
          title="Unlink GitHub issue"
          confirmLabel="Unlink"
          pendingLabel="Unlinking..."
          danger={false}
          pending={unlink.isPending}
          error={unlink.error}
          onCancel={() => setConfirm(null)}
          onConfirm={() => unlink.mutate(vars, { onSuccess: () => setConfirm(null) })}
        >
          {`Remove the link to ${text}? The issue on GitHub is not changed; it can be imported or created again.`}
        </ConfirmDialog>
      </span>
    );
  }

  const reason = !repo ? 'Set the project’s GitHub repository first (Settings > GitHub)' : githubUnavailableReason(status.data);
  return (
    <span className="flex items-center gap-2">
      <button
        type="button"
        className={`${btnLink} text-xs`}
        disabled={!!reason || exportTask.isPending}
        title={reason ?? `Create an issue in ${repo} from this task and link it`}
        onClick={() => {
          exportTask.reset();
          setConfirm('export');
        }}
      >
        {exportTask.isPending ? 'Creating issue...' : 'Create GitHub issue'}
      </button>
      <ConfirmDialog
        open={confirm === 'export'}
        title="Create GitHub issue"
        confirmLabel="Create issue"
        pendingLabel="Creating..."
        danger={false}
        pending={exportTask.isPending}
        error={exportTask.error}
        onCancel={() => setConfirm(null)}
        onConfirm={() => exportTask.mutate(vars, { onSuccess: () => setConfirm(null) })}
      >
        {`Create an issue in ${repo ?? ''}? Title, description, subtasks and linked commits are copied; the task gets linked to it.`}
      </ConfirmDialog>
    </span>
  );
}
