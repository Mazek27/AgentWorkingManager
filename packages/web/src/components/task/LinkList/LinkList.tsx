import type { Links, Project } from '@awm/shared';
import { Card } from '@/components/ui/Card';
import { linkRows } from '@/lib/links';
import { AddLinksForm } from './AddLinksForm';
import { LinkRowItem } from './LinkRowItem';

export interface LinkListProps extends Links {
  /** Link targets: the repo (`repoUrl`) or the editor (`rootPath`) when known. */
  project: Pick<Project, 'rootPath' | 'repoUrl'> | undefined;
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
 * commits as short SHAs) and a `file` / `commit` kind column on the right, plus the "Add links" form.
 */
export function LinkList({ files, commits, project, onRemove, onAdd, removing = false, idPrefix = 'links' }: LinkListProps) {
  const rows = linkRows({ files, commits }, project);
  return (
    <div className="space-y-2.5 text-sm">
      {rows.length === 0 ? (
        <p className="text-sm text-muted">No linked files or commits.</p>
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
