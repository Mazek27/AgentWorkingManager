import { useState } from 'react';
import type { Project } from '@awm/shared';
import { useUpdateProject } from '../api/queries';
import { input } from '../lib/ui';

/**
 * Click-to-edit repository URL (http/https; used to link files and commits). Empty clears it; the server
 * strips a trailing "/" and ".git" and answers 400 for other schemes, shown inline.
 */
export function RepoUrlEditor({ project }: { project: Project }) {
  const update = useUpdateProject();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(project.repoUrl ?? '');

  const save = () => {
    const v = value.trim();
    if (v === (project.repoUrl ?? '')) {
      setEditing(false);
      return;
    }
    update.mutate({ id: project.id, patch: { repoUrl: v || null } }, { onSuccess: () => setEditing(false) });
  };

  if (editing) {
    return (
      <div className="mt-1 max-w-xl">
        <input
          aria-label="Repository URL"
          className={`${input} font-mono text-xs`}
          value={value}
          autoFocus
          maxLength={500}
          placeholder="https://github.com/owner/repo"
          disabled={update.isPending}
          onChange={(e) => setValue(e.target.value)}
          onBlur={save}
          onKeyDown={(e) => {
            if (e.key === 'Enter') save();
            if (e.key === 'Escape') {
              setValue(project.repoUrl ?? '');
              update.reset();
              setEditing(false);
            }
          }}
        />
        {update.error && <p className="mt-1 text-xs text-red-600 dark:text-red-400">{update.error.message}: http(s) URL expected</p>}
      </div>
    );
  }
  return (
    <p className="mt-0.5 flex min-w-0 items-center gap-2 text-xs text-slate-500 dark:text-zinc-400">
      <span className="shrink-0">Repo:</span>
      {project.repoUrl ? (
        <a
          href={project.repoUrl}
          target="_blank"
          rel="noreferrer noopener"
          className="truncate font-mono text-blue-700 hover:underline dark:text-blue-400"
          title={project.repoUrl}
        >
          {project.repoUrl}
        </a>
      ) : (
        <span>not set (file and commit links use it)</span>
      )}
      <button
        type="button"
        className="shrink-0 underline-offset-2 hover:text-slate-800 hover:underline dark:hover:text-zinc-100"
        onClick={() => {
          setValue(project.repoUrl ?? '');
          setEditing(true);
        }}
      >
        {project.repoUrl ? 'Edit' : 'Set'}
      </button>
    </p>
  );
}
