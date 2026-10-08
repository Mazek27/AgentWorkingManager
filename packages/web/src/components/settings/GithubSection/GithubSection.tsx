import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { effectiveGithubRepo, type Project } from '@awm/shared';
import { useGithubStatus, useUpdateProject } from '@/api/queries';
import { githubUnavailableReason, parseRepoInput } from '@/lib/github';
import { btn, btnLink, btnPrimary, inputMono, mutedText } from '@/lib/ui';
import { GithubImportModal } from '@/components/github/GithubImportModal';
import { SettingsSection } from '@/components/common/SectionCard';

/** Inline `owner/repo` editor (`PATCH /api/projects/:id` `githubRepo`; a pasted github.com URL works too). */
function RepoForm({ project, onDone }: { project: Project; onDone: () => void }) {
  const update = useUpdateProject();
  const [value, setValue] = useState(project.githubRepo ?? effectiveGithubRepo(project) ?? '');
  const repo = parseRepoInput(value);
  const unchanged = repo !== null && repo === project.githubRepo;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!repo || unchanged) return;
    update.mutate({ id: project.id, patch: { githubRepo: repo } }, { onSuccess: onDone });
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-2" aria-label="GitHub repository">
      <label htmlFor="github-repo" className="text-xs font-semibold text-fg-body">
        GitHub repository
      </label>
      <div className="flex flex-wrap gap-2">
        <input
          id="github-repo"
          className={`${inputMono} max-w-sm`}
          placeholder="owner/repo"
          value={value}
          autoFocus
          maxLength={200}
          onChange={(e) => setValue(e.target.value)}
        />
        <button type="submit" className={btnPrimary} disabled={!repo || unchanged || update.isPending}>
          {update.isPending ? 'Saving...' : 'Save'}
        </button>
        {project.githubRepo && (
          <button
            type="button"
            className={btn}
            disabled={update.isPending}
            title="Forget the explicit repository (a github.com repository URL still counts)"
            onClick={() => update.mutate({ id: project.id, patch: { githubRepo: null } }, { onSuccess: onDone })}
          >
            Clear
          </button>
        )}
        <button type="button" className={btn} onClick={onDone}>
          Cancel
        </button>
      </div>
      {value.trim() !== '' && !repo && <p className="text-xs text-red-text">Expected owner/repo (or a github.com URL).</p>}
      {update.error && (
        <p role="alert" className="text-xs text-red-text">
          {update.error.message}
        </p>
      )}
    </form>
  );
}

/**
 * "GitHub" section of the Settings tab (CONTRACT "GitHub integration"): the linked `owner/repo` (explicit
 * `githubRepo`, else derived from a github.com repository URL) with an inline editor, "Import issues" opening
 * `GithubImportModal`, and the reason while GitHub actions are unavailable (`GET /api/github/status`).
 */
export function GithubSection({ project }: { project: Project }) {
  const status = useGithubStatus();
  const { refetch } = status;
  // The status is cached forever; check again when the tab opens (e.g. after `gh auth login`).
  useEffect(() => {
    void refetch();
  }, [refetch]);
  const [importOpen, setImportOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const repo = effectiveGithubRepo(project);
  const unavailable = status.error ? status.error.message : githubUnavailableReason(status.data);
  const reason = !repo ? 'Set the repository first.' : unavailable;

  return (
    <SettingsSection
      id="github"
      title="GitHub"
      action={
        <button
          type="button"
          className={btn}
          disabled={!!reason}
          title={reason ?? 'Import issues of the repository as tasks'}
          onClick={() => setImportOpen(true)}
        >
          Import issues
        </button>
      }
    >
      <p className={`text-[13px] ${mutedText}`}>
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
          <button type="button" className={btnLink} onClick={() => setEditing(true)}>
            {repo ? 'Change' : 'Set repository'}
          </button>
        )}
      </p>
      {editing && <RepoForm key={project.githubRepo ?? ''} project={project} onDone={() => setEditing(false)} />}
      {repo && unavailable && (
        <p role="status" className="rounded-ctl bg-amber-chip px-3 py-2 text-[13px] text-amber-text">
          {unavailable}
        </p>
      )}
      <GithubImportModal project={project} open={importOpen} onClose={() => setImportOpen(false)} />
    </SettingsSection>
  );
}
