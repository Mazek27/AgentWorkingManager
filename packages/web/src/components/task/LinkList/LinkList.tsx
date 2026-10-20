import type { Links } from '@awm/shared';
import { Card } from '@/components/ui/Card';
import { useEditorPrefs } from '@/hooks/useEditorPrefs';
import type { LinkInput, LinkProject } from '@/lib/links/links';
import { linkRows } from '@/lib/links/links';
import { cn } from '@/lib/utils';
import { AddLinksForm } from './AddLinksForm';
import { LinkRowItem } from './LinkRowItem';

export interface LinkListProps extends Links {
  /** Link targets: files open in the editor chosen in Settings → Editor (needs `rootPath`), commits on the repo (`repoUrl` / `githubRepo`). */
  project: LinkProject | undefined;
  /** Adds an unlink button per row. */
  onRemove?: (kind: keyof Links, value: string) => void;
  /** Adds the "Add links" form. */
  onAdd?: (links: LinkInput) => Promise<unknown>;
  /** An unlink is in flight: the unlink buttons are disabled. */
  removing?: boolean;
  idPrefix?: string;
  /** Label of the add form's disclosure button (default per kind: Add links / Add files / Add commits). */
  addLabel?: string;
  /** Only this kind of link (rows, empty text and the add form); both when unset. */
  kind?: keyof Links;
}

const EMPTY_TEXT: Record<keyof Links | 'all', string> = {
  all: 'No linked files or commits.',
  files: 'No linked files.',
  commits: 'No linked commits.',
};

/**
 * Linked files and commits of a task or subtask (spec 3.6): a white card with one mono row per link (files first,
 * commits as short SHAs) and a `file` / `commit` kind column on the right, plus the "Add links" form. With `kind` it
 * shows only that kind, without the kind column.
 */
export function LinkList({
  files,
  commits,
  project,
  onRemove,
  onAdd,
  removing = false,
  idPrefix = 'links',
  addLabel,
  kind,
}: LinkListProps) {
  const [editorPrefs] = useEditorPrefs();
  const rows = linkRows(
    { files: kind === 'commits' ? [] : files, commits: kind === 'files' ? [] : commits },
    project,
    editorPrefs,
  );
  return (
    <div className="space-y-2.5 text-sm">
      {rows.length === 0 ? (
        <p className="text-sm text-muted">{EMPTY_TEXT[kind ?? 'all']}</p>
      ) : (
        <Card
          as="ul"
          className={cn('overflow-hidden font-mono text-xs', kind === 'files' && 'flex flex-col gap-1.5 px-4 py-3')}
        >
          {rows.map((r) => (
            <LinkRowItem
              key={`${r.kind}:${r.value}`}
              row={r}
              removing={removing}
              showKind={!kind}
              plain={kind === 'files'}
              onRemove={onRemove ? () => onRemove(r.kind, r.value) : undefined}
            />
          ))}
        </Card>
      )}
      {onAdd && <AddLinksForm onAdd={onAdd} idPrefix={idPrefix} kind={kind} buttonLabel={addLabel} />}
    </div>
  );
}
