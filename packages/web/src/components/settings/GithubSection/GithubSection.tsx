import { effectiveGithubRepo, type Project } from '@awm/shared';
import { useState } from 'react';
import { useSyncProjectPrs } from '@/api/queries/github';
import { useUpdateProject } from '@/api/queries/projects';
import { MutationError } from '@/components/common/MutationError';
import { SectionCard } from '@/components/common/SectionCard';
import { GithubImportModal } from '@/components/github/GithubImportModal';
import { RepoForm } from '@/components/github/RepoForm';
import { useFreshGithubStatus } from '@/components/github/useFreshGithubStatus';
import { Button } from '@/components/ui/Button';
import { Checkbox } from '@/components/ui/Checkbox';
import { Label } from '@/components/ui/Label';
import { Tip } from '@/components/ui/Tooltip';
import { useDisclosure } from '@/hooks/useDisclosure';
import { countLabel } from '@/lib/format';
import { githubUnavailableReason } from '@/lib/links/github';

/**
 * "GitHub" section of the Settings tab (CONTRACT "GitHub integration"): the linked `owner/repo` (explicit
 * `githubRepo`, else derived from a github.com repository URL) with an inline editor, "Import issues" opening
 * `GithubImportModal`, and the reason while GitHub actions are unavailable (`GET /api/github/status`).
 */
export function GithubSection({ project }: { project: Project }) {
  const status = useFreshGithubStatus();
  const importDialog = useDisclosure();
  const [editing, setEditing] = useState(false);
  const repo = effectiveGithubRepo(project);
  const unavailable = status.error ? status.error.message : githubUnavailableReason(status.data);
  const updateProject = useUpdateProject();
  const sync = useSyncProjectPrs(project.id);
  const reason = !repo ? 'Set the repository first.' : unavailable;

  return (
    <SectionCard
      id="github"
      title="GitHub"
      action={
        <Tip content={reason ?? 'Import issues of the repository as tasks'} wrap>
          <Button disabled={!!reason} onClick={importDialog.onOpen}>
            Import issues
          </Button>
        </Tip>
      }
    >
      <p className="text-[13px] text-muted">
        {repo ? (
          <>
            Linked to{' '}
            <a
              href={`https://github.com/${repo}`}
              target="_blank"
              rel="noopener noreferrer"
              className="font-mono text-xs text-accent-text hover:underline"
            >
              {repo}
            </a>
            {!project.githubRepo && ' (from the repository URL)'}. Import open issues as tasks; export a task as an
            issue from its page.
          </>
        ) : (
          'No repository linked. Set owner/repo to import issues as tasks and export tasks as issues.'
        )}{' '}
        {!editing && (
          <Button variant="link" onClick={() => setEditing(true)}>
            {repo ? 'Change' : 'Set repository'}
          </Button>
        )}
      </p>
      {editing && (
        <RepoForm key={project.githubRepo ?? ''} project={project} allowClear onDone={() => setEditing(false)} />
      )}
      {repo && unavailable && (
        <p role="status" className="rounded-ctl bg-amber-chip px-3 py-2 text-[13px] text-amber-text">
          {unavailable}
        </p>
      )}
      <div className="space-y-2 border-t border-line pt-3">
        <Label htmlFor="pr-key-match" variant="inline" className="text-fg-body">
          <Checkbox
            id="pr-key-match"
            checked={project.prKeyMatch}
            disabled={updateProject.isPending}
            onCheckedChange={(v) => updateProject.mutate({ id: project.id, patch: { prKeyMatch: v === true } })}
          />
          Link PRs by task key
        </Label>
        <p className="text-[13px] text-muted">
          A PR whose branch name or title contains a task key (e.g. AWM-12) is linked to that task automatically, every
          few minutes. Sync PRs does it now, even while this is off.
        </p>
        <Tip content={reason} wrap>
          <Button className="w-full sm:w-auto" disabled={!!reason || sync.isPending} onClick={() => sync.mutate()}>
            {sync.isPending ? 'Syncing...' : 'Sync PRs'}
          </Button>
        </Tip>
        {sync.data && (
          <p role="status" className="text-[13px] text-muted">
            {sync.data.linked.length > 0
              ? `Linked ${countLabel(sync.data.linked.length, 'PR')}`
              : sync.data.disabled
                ? 'PR sync is disabled on this server.'
                : 'Nothing new'}
            {sync.data.skipped > 0 && ` (${sync.data.skipped} skipped)`}
          </p>
        )}
        <MutationError error={updateProject.error ?? sync.error} />
      </div>
      <GithubImportModal project={project} {...importDialog.dialogProps} />
    </SectionCard>
  );
}
