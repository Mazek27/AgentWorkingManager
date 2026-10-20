import { type CommitMeta, type Project, parsePrUrl, shaMatches } from '@awm/shared';
import { useAddLinks, useGithubStatus, useRefreshTaskPrs, useUpdateTask } from '@/api/queries';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { MutationError } from '@/components/common/MutationError';
import { LinkAnchor } from '@/components/task/LinkAnchor';
import { AddLinksForm } from '@/components/task/LinkList/AddLinksForm';
import { PrRow } from '@/components/task/PrRow';
import { RemoveButton } from '@/components/task/RemoveButton';
import { TaskSection } from '@/components/task/TaskSection';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Icon } from '@/components/ui/Icon';
import { Tip } from '@/components/ui/Tooltip';
import { useConfirm } from '@/hooks/useConfirm';
import { shortAgo } from '@/lib/format/time';
import { commitLink, removeLinkPatch, removePrPatch, shortSha } from '@/lib/links/links';
import { prLabel } from '@/lib/links/prs';

function findMeta(metas: CommitMeta[], sha: string): CommitMeta | undefined {
  return metas.find((m) => m.sha === sha) ?? metas.find((m) => shaMatches(m.sha, sha));
}

/**
 * "Commits / PRs" of the task itself: one card with a row per commit (short SHA as a mono ring chip, linked to the
 * commit when the project has a repository URL) and a row per pull request (PrRow), the "Add" disclosure for both,
 * and a Refresh button for the PR status when GitHub is configured. Unlinking a commit is immediate; unlinking a PR
 * asks first (a PR link is not something the agent can re-create from git). Subtasks list their commits in their row details.
 */
export function CommitsPrsSection({ task, project }: { task: TaskDetail; project?: Project }) {
  const addLinks = useAddLinks();
  const update = useUpdateTask();
  const unlinkPr = useUpdateTask();
  const confirmPr = useConfirm<string>();
  const refreshPrs = useRefreshTaskPrs();
  // PR status and Refresh only with a usable GitHub token and a github.com PR (CONTRACT "PR status").
  const github = useGithubStatus(task.prs.length > 0).data;
  const statusOn = !!github?.enabled && !!github.configured;
  const canRefresh = statusOn && task.prs.some((u) => parsePrUrl(u) !== null);
  const statuses = new Map((statusOn ? (task.prStatuses ?? []) : []).map((s) => [s.url, s]));
  const sources = new Map((task.prSources ?? []).map((s) => [s.url, s]));
  const metas = task.commitMeta ?? [];
  const removing = update.isPending || unlinkPr.isPending;
  const empty = task.commits.length === 0 && task.prs.length === 0;
  return (
    <TaskSection
      headingId="commits-heading"
      title="Commits / PRs"
      actions={
        canRefresh ? (
          <Tip content="Refresh the status from GitHub">
            <Button
              variant="icon"
              className="size-6"
              aria-label={refreshPrs.isPending ? 'Refreshing pull request status' : 'Refresh pull request status'}
              disabled={refreshPrs.isPending}
              onClick={() => refreshPrs.mutate({ taskId: task.id, projectId: task.projectId })}
            >
              <Icon name="refresh" className={refreshPrs.isPending ? 'size-3 animate-spin' : 'size-3'} />
            </Button>
          </Tip>
        ) : undefined
      }
    >
      {empty ? (
        <p className="text-sm text-muted">No linked commits or pull requests.</p>
      ) : (
        <Card as="ul" className="flex flex-col gap-2.5 px-4 py-3">
          {task.commits.map((sha) => {
            const { href, reason } = commitLink(sha, project);
            const meta = findMeta(metas, sha);
            const subject = meta?.subject ?? null;
            const who = meta?.authorLogin ?? meta?.author ?? null;
            const when = meta?.committedAt ? shortAgo(meta.committedAt) : null;
            return (
              <li key={sha} className="flex items-center gap-2.5 text-[13px]">
                <Badge mono ring>
                  <LinkAnchor href={href} reason={reason} tip={sha} linkClassName="hover:underline">
                    {shortSha(sha)}
                  </LinkAnchor>
                </Badge>
                {subject !== null && (
                  <>
                    <Tip content={subject}>
                      <span className="min-w-0 flex-1 truncate">{subject}</span>
                    </Tip>
                    {(who || when) && (
                      <span className="shrink-0 text-xs text-muted">
                        {/* Phone: only the age, so the subject keeps its room; the author shows from `sm` up. */}
                        {who && <span className="max-sm:hidden">{when ? `${who} · ` : who}</span>}
                        {when}
                      </span>
                    )}
                  </>
                )}
                <RemoveButton
                  label={`Unlink ${sha}`}
                  tip="Unlink"
                  className={subject !== null ? 'text-xs' : 'ml-auto text-xs'}
                  disabled={removing}
                  onClick={() =>
                    update.mutate({
                      id: task.id,
                      projectId: task.projectId,
                      patch: removeLinkPatch(task, 'commits', sha),
                    })
                  }
                />
              </li>
            );
          })}
          {task.prs.map((url) => (
            <PrRow
              key={url}
              url={url}
              status={statuses.get(url)}
              source={sources.get(url)}
              removing={removing}
              onRemove={confirmPr.ask}
            />
          ))}
        </Card>
      )}
      <AddLinksForm
        kind="commits"
        withPrs
        buttonLabel="Add"
        idPrefix="task-commits"
        onAdd={(links) => addLinks.mutateAsync({ taskId: task.id, projectId: task.projectId, ...links })}
      />
      <MutationError error={update.error} />
      <MutationError error={refreshPrs.error} />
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
        Unlink {confirmPr.target ? prLabel(confirmPr.target) : 'this pull request'} from the task? The pull request
        itself stays on the repository.
      </ConfirmDialog>
    </TaskSection>
  );
}
