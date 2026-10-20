import { effectiveGithubRepo, type Project } from '@awm/shared';
import type { FormEvent } from 'react';
import { useState } from 'react';
import { useUpdateProject } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Label } from '@/components/ui/Label';
import { Tip } from '@/components/ui/Tooltip';
import { parseRepoInput } from '@/lib/links/github';

export interface RepoFormProps {
  project: Project;
  /** Called after a save / clear; also shows Cancel (which calls it). */
  onDone?: () => void;
  /** Offer "Clear" while an explicit `githubRepo` is set (Settings). */
  allowClear?: boolean;
}

/**
 * `owner/repo` editor (`PATCH /api/projects/:id` `githubRepo`; Enter saves, a pasted github.com URL works too),
 * used by the Settings GitHub section and the import dialog.
 */
export function RepoForm({ project, onDone, allowClear = false }: RepoFormProps) {
  const update = useUpdateProject();
  const [value, setValue] = useState(project.githubRepo ?? effectiveGithubRepo(project) ?? '');
  const repo = parseRepoInput(value);
  const unchanged = repo !== null && repo === project.githubRepo;
  const save = (githubRepo: string | null) =>
    update.mutate({ id: project.id, patch: { githubRepo } }, { onSuccess: () => onDone?.() });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (repo && !unchanged) save(repo);
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-2" aria-label="GitHub repository">
      <Label htmlFor="github-repo" variant="strong">
        GitHub repository
      </Label>
      <div className="flex flex-wrap gap-2">
        <Input
          id="github-repo"
          mono
          className="max-w-sm"
          placeholder="owner/repo"
          value={value}
          autoFocus
          maxLength={200}
          onChange={(e) => setValue(e.target.value)}
        />
        <Button type="submit" variant="primary" disabled={!repo || unchanged || update.isPending}>
          {update.isPending ? 'Saving...' : 'Save'}
        </Button>
        {allowClear && project.githubRepo && (
          <Tip content="Forget the explicit repository (a github.com repository URL still counts)" wrap>
            <Button disabled={update.isPending} onClick={() => save(null)}>
              Clear
            </Button>
          </Tip>
        )}
        {onDone && <Button onClick={onDone}>Cancel</Button>}
      </div>
      {value.trim() !== '' && !repo && (
        <p className="text-xs text-red-text">Expected owner/repo (or a github.com URL).</p>
      )}
      <MutationError error={update.error} size="xs" />
    </form>
  );
}
