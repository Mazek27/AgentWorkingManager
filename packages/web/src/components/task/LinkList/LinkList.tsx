import type { Links } from '@awm/shared';
import { Card } from '@/components/ui/Card';
import { useEditorPrefs } from '@/hooks/useEditorPrefs';
import { linkRows } from '@/lib/links';
import type { LinkProject } from '@/lib/links';
import { AddLinksForm } from './AddLinksForm';
import { LinkRowItem } from './LinkRowItem';
import { PrChips } from './PrChips';

export interface LinkListProps extends Links {
  /** Pull request URLs (task only): a "Pull requests" group of chips above the files; omitted = no group. */
  prs?: string[];
  /** Link targets: files open in the editor chosen in Settings → Editor (needs `rootPath`), commits on the repo (`repoUrl` / `githubRepo`). */
  project: LinkProject | undefined;
  /** Adds an unlink button per row. */
  onRemove?: (kind: keyof Links, value: string) => void;
  /** Adds the "Add links" form. */
  onAdd?: (links: Links) => Promise<unknown>;
  /** An unlink is in flight: the unlink buttons are disabled. */
  removing?: boolean;
  idPrefix?: string;
}

/**
 * Linked files and commits of a task or subtask (spec 3.6): a white card with one mono row per link (files first,
 * commits as short SHAs) and a `file` / `commit` kind column on the right, plus the "Add links" form. A task's
 * pull requests come first, as a group of chips.
 */
export function LinkList({ files, commits, prs = [], project, onRemove, onAdd, removing = false, idPrefix = 'links' }: LinkListProps) {
  const [editorPrefs] = useEditorPrefs();
  const rows = linkRows({ files, commits }, project, editorPrefs);
  return (
    <div className="space-y-2.5 text-sm">
      {prs.length > 0 && <PrChips prs={prs} idPrefix={idPrefix} />}
      {rows.length === 0 ? (
        prs.length === 0 && <p className="text-sm text-muted">No linked files or commits.</p>
      ) : (
        <Card as="ul" className="overflow-hidden font-mono text-xs">
          {rows.map((r) => (
            <LinkRowItem
              key={`${r.kind}:${r.value}`}
              row={r}
              removing={removing}
              onRemove={onRemove ? () => onRemove(r.kind, r.value) : undefined}
            />
          ))}
        </Card>
      )}
      {onAdd && <AddLinksForm onAdd={onAdd} idPrefix={idPrefix} />}
    </div>
  );
}
