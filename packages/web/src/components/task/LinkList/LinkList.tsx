import type { Links, Project } from '@awm/shared';
import { commitHref, fileHref, linkRows, shortSha } from '@/lib/links';
import { card } from '@/lib/ui';
import { AddLinksForm } from './AddLinksForm';
import { LinkChip } from './LinkChip';

const heading = 'mb-1 text-xs font-medium text-muted';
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
        <p className="text-sm text-muted">No linked files or commits.</p>
      )}
      {files.length > 0 && (
        <div>
          <h3 className={heading}>Files ({files.length})</h3>
          <ul className="flex max-h-48 flex-wrap gap-1 overflow-y-auto">
            {files.map((f) => (
              <LinkChip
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
              <LinkChip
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
