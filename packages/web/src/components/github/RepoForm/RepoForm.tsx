import { effectiveGithubRepo, type Project } from '@awm/shared';
import { useState } from 'react';
import { useUpdateProject } from '@/api/queries';
import { parseRepoInput } from '@/lib/github';
import { btn, btnPrimary, input, label } from '@/lib/ui';

/** `owner/repo` input (Enter saves); also accepts a pasted github.com URL. */
export function RepoForm({ project, onDone }: { project: Project; onDone?: () => void }) {
  const update = useUpdateProject();
  const [value, setValue] = useState(project.githubRepo ?? effectiveGithubRepo(project) ?? '');
  const repo = parseRepoInput(value);
  const save = () => {
    if (!repo) return;
    update.mutate({ id: project.id, patch: { githubRepo: repo } }, { onSuccess: () => onDone?.() });
  };
  return (
    <form
      className="space-y-2"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <label className={label} htmlFor="github-repo">
        GitHub repository
      </label>
      <div className="flex gap-2">
        <input
          id="github-repo"
          className={`${input} font-mono`}
          placeholder="owner/repo"
          value={value}
          autoFocus
          maxLength={200}
          onChange={(e) => setValue(e.target.value)}
        />
        <button type="submit" className={btnPrimary} disabled={!repo || update.isPending}>
          {update.isPending ? 'Saving...' : 'Save'}
        </button>
        {onDone && (
          <button type="button" className={btn} onClick={onDone}>
            Cancel
          </button>
        )}
      </div>
      {value.trim() !== '' && !repo && <p className="text-xs text-red-text">Expected owner/repo</p>}
      {update.error && <p className="text-xs text-red-text">{update.error.message}</p>}
    </form>
  );
}
