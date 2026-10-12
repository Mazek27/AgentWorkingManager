import { useState } from 'react';
import { effectiveGithubRepo, type Project } from '@awm/shared';
import { useDisclosure } from '@/hooks/useDisclosure';
import { githubUnavailableReason } from '@/lib/links/github';
import { SectionCard } from '@/components/common/SectionCard';
import { Button } from '@/components/ui/Button';
import { Tip } from '@/components/ui/Tooltip';
import { GithubImportModal } from '@/components/github/GithubImportModal';
import { RepoForm } from '@/components/github/RepoForm';
import { useFreshGithubStatus } from '@/components/github/useFreshGithubStatus';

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
            <a href={`https://github.com/${repo}`} target="_blank" rel="noopener noreferrer" className="font-mono text-xs text-accent-text hover:underline">
              {repo}
            </a>
            {!project.githubRepo && ' (from the repository URL)'}. Import open issues as tasks; export a task as an issue from its page.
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
      {editing && <RepoForm key={project.githubRepo ?? ''} project={project} allowClear onDone={() => setEditing(false)} />}
      {repo && unavailable && (
        <p role="status" className="rounded-ctl bg-amber-chip px-3 py-2 text-[13px] text-amber-text">
          {unavailable}
        </p>
      )}
      <GithubImportModal project={project} {...importDialog.dialogProps} />
    </SectionCard>
  );
}
