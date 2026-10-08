import { useState } from 'react';
import type { FormEvent } from 'react';
import type { Links, Project } from '@awm/shared';
import { splitLines } from '../lib/format';
import { SHA_RE, commitHref, fileHref, shortSha } from '../lib/links';
import { btn, btnPrimary, card, input, label } from '../lib/ui';

const chip =
  'inline-flex max-w-full items-center gap-1 rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 font-mono text-xs text-slate-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300';
const linkText = 'min-w-0 break-all text-blue-700 hover:underline dark:text-blue-400';
const heading = 'mb-1 text-xs font-medium text-slate-600 dark:text-zinc-400';

function Chip({
  text,
  title,
  href,
  onRemove,
  disabled,
}: {
  text: string;
  title: string;
  href: string | null;
  onRemove?: () => void;
  disabled?: boolean;
}) {
  return (
    <li className={chip} title={title}>
      {href ? (
        <a href={href} target="_blank" rel="noreferrer noopener" className={linkText}>
          {text}
        </a>
      ) : (
        <span className="min-w-0 break-all">{text}</span>
      )}
      {onRemove && (
        <button
          type="button"
          className="shrink-0 rounded px-0.5 text-slate-400 dark:text-zinc-500 hover:bg-red-50 hover:text-red-600 dark:hover:text-red-400 disabled:opacity-50 dark:hover:bg-red-950"
          aria-label={`Unlink ${title}`}
          title="Unlink"
          disabled={disabled}
          onClick={onRemove}
        >
          x
        </button>
      )}
    </li>
  );
}

function AddLinksForm({ onAdd, idPrefix }: { onAdd: (links: Links) => Promise<unknown>; idPrefix: string }) {
  const [open, setOpen] = useState(false);
  const [files, setFiles] = useState('');
  const [commits, setCommits] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const f = splitLines(files);
    const c = splitLines(commits);
    const bad = c.filter((s) => !SHA_RE.test(s));
    if (bad.length > 0) {
      setError(`Not a commit SHA (7-40 hex chars): ${bad.join(', ')}`);
      return;
    }
    if (f.length + c.length === 0) return;
    setPending(true);
    setError(null);
    try {
      await onAdd({ files: f, commits: c });
      setFiles('');
      setCommits('');
      setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(false);
    }
  };

  if (!open) {
    return (
      <button type="button" className={btn} onClick={() => setOpen(true)}>
        Add links
      </button>
    );
  }
  return (
    <form onSubmit={(e) => void submit(e)} className="space-y-2">
      <div>
        <label className={label} htmlFor={`${idPrefix}-files`}>
          Files (one path per line, repo-relative)
        </label>
        <textarea
          id={`${idPrefix}-files`}
          className={`${input} font-mono`}
          rows={3}
          value={files}
          autoFocus
          onChange={(e) => setFiles(e.target.value)}
        />
      </div>
      <div>
        <label className={label} htmlFor={`${idPrefix}-commits`}>
          Commits (one SHA per line)
        </label>
        <textarea
          id={`${idPrefix}-commits`}
          className={`${input} font-mono`}
          rows={2}
          value={commits}
          onChange={(e) => setCommits(e.target.value)}
        />
      </div>
      {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
      <div className="flex gap-2">
        <button
          type="submit"
          className={btnPrimary}
          disabled={pending || splitLines(files).length + splitLines(commits).length === 0}
        >
          {pending ? 'Adding...' : 'Add'}
        </button>
        <button
          type="button"
          className={btn}
          onClick={() => {
            setOpen(false);
            setError(null);
          }}
        >
          Cancel
        </button>
      </div>
    </form>
  );
}

interface LinkRow {
  kind: keyof Links;
  value: string;
  text: string;
  href: string | null;
}

/** Files first, then commits, each with its link target (null = plain text). */
export function linkRows({ files, commits }: Links, project: Pick<Project, 'rootPath' | 'repoUrl'> | undefined): LinkRow[] {
  return [
    ...files.map((f): LinkRow => ({ kind: 'files', value: f, text: f, href: fileHref(f, project) })),
    ...commits.map((c): LinkRow => ({ kind: 'commits', value: c, text: shortSha(c), href: commitHref(c, project?.repoUrl) })),
  ];
}

/**
 * Linked files (mono chips) and commits (short-SHA chips) of a task or subtask. Chips link to the repo
 * (repoUrl) or the editor (rootPath) when known; `onRemove` adds an unlink button per chip, `onAdd` an
 * "Add links" form.
 *
 * `variant="table"` (task page, spec 3.6): a white card with one mono row per link and a `file` / `commit`
 * kind column on the right.
 */
export function LinkList({
  files,
  commits,
  project,
  onRemove,
  onAdd,
  removing = false,
  idPrefix = 'links',
  variant = 'chips',
}: Links & {
  project: Pick<Project, 'rootPath' | 'repoUrl'> | undefined;
  onRemove?: (kind: keyof Links, value: string) => void;
  onAdd?: (links: Links) => Promise<unknown>;
  removing?: boolean;
  idPrefix?: string;
  variant?: 'chips' | 'table';
}) {
  if (variant === 'table') {
    const rows = linkRows({ files, commits }, project);
    return (
      <div className="space-y-2.5 text-sm">
        {rows.length === 0 ? (
          <p className="text-sm text-muted">No linked files or commits.</p>
        ) : (
          <ul className={`${card} overflow-hidden font-mono text-xs`}>
            {rows.map((r) => (
              <li
                key={`${r.kind}:${r.value}`}
                className="flex items-center justify-between gap-3 border-b border-divider px-4 py-2.5 last:border-b-0"
              >
                {r.href ? (
                  <a
                    href={r.href}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="min-w-0 break-all text-fg hover:text-accent hover:underline"
                    title={r.value}
                  >
                    {r.text}
                  </a>
                ) : (
                  <span className="min-w-0 break-all" title={r.value}>
                    {r.text}
                  </span>
                )}
                <span className="flex shrink-0 items-center gap-2 text-muted">
                  {r.kind === 'files' ? 'file' : 'commit'}
                  {onRemove && (
                    <button
                      type="button"
                      className="rounded px-1 font-sans text-muted hover:bg-red-bg hover:text-red-text disabled:opacity-50"
                      aria-label={`Unlink ${r.value}`}
                      title="Unlink"
                      disabled={removing}
                      onClick={() => onRemove(r.kind, r.value)}
                    >
                      x
                    </button>
                  )}
                </span>
              </li>
            ))}
          </ul>
        )}
        {onAdd && <AddLinksForm onAdd={onAdd} idPrefix={idPrefix} />}
      </div>
    );
  }

  return (
    <div className="space-y-2 text-sm">
      {files.length === 0 && commits.length === 0 && (
        <p className="text-sm text-slate-500 dark:text-zinc-400">No linked files or commits.</p>
      )}
      {files.length > 0 && (
        <div>
          <h3 className={heading}>Files ({files.length})</h3>
          <ul className="flex max-h-48 flex-wrap gap-1 overflow-y-auto">
            {files.map((f) => (
              <Chip
                key={f}
                text={f}
                title={f}
                href={fileHref(f, project)}
                disabled={removing}
                onRemove={onRemove ? () => onRemove('files', f) : undefined}
              />
            ))}
          </ul>
        </div>
      )}
      {commits.length > 0 && (
        <div>
          <h3 className={heading}>Commits ({commits.length})</h3>
          <ul className="flex flex-wrap gap-1">
            {commits.map((c) => (
              <Chip
                key={c}
                text={shortSha(c)}
                title={c}
                href={commitHref(c, project?.repoUrl)}
                disabled={removing}
                onRemove={onRemove ? () => onRemove('commits', c) : undefined}
              />
            ))}
          </ul>
        </div>
      )}
      {onAdd && <AddLinksForm onAdd={onAdd} idPrefix={idPrefix} />}
    </div>
  );
}

/** "2 files · 1 commit", or '' when there are none. */
export function linkCountText({ files, commits }: Links): string {
  const parts = [
    files.length > 0 ? `${files.length} file${files.length === 1 ? '' : 's'}` : '',
    commits.length > 0 ? `${commits.length} commit${commits.length === 1 ? '' : 's'}` : '',
  ].filter(Boolean);
  return parts.join(' · ');
}
