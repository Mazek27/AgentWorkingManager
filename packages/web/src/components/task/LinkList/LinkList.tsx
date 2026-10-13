import type { Links, PrSource, PrStatus } from '@awm/shared';
import { Card } from '@/components/ui/Card';
import { useEditorPrefs } from '@/hooks/useEditorPrefs';
import { linkRows } from '@/lib/links/links';
import type { LinkInput, LinkProject } from '@/lib/links/links';
import { AddLinksForm } from './AddLinksForm';
import { LinkRowItem } from './LinkRowItem';
import { PrChips } from './PrChips';

export interface LinkListProps extends Links {
  /**
   * Pull request URLs (task only): a "Pull requests" group of chips above the rows, and a PR field in the add form;
   * omitted = neither.
   */
  prs?: string[];
  /** How each PR was linked (task only), shown as a tip on its chip. */
  prSources?: PrSource[];
  /** Adds an unlink button per PR chip. */
  onRemovePr?: (url: string) => void;
  /** Status chip per PR (state + CI, `TaskDetail.prStatuses`); omitted = none (GitHub not configured). */
  prStatuses?: readonly PrStatus[];
  /** Adds a Refresh button to the PR group (refetch the status from GitHub). */
  onRefreshPrs?: () => void;
  refreshingPrs?: boolean;
  /** Link targets: files open in the editor chosen in Settings → Editor (needs `rootPath`), commits on the repo (`repoUrl` / `githubRepo`). */
  project: LinkProject | undefined;
  /** Adds an unlink button per row. */
  onRemove?: (kind: keyof Links, value: string) => void;
  /** Adds the "Add links" form (`prs` is empty unless `prs` is set). */
  onAdd?: (links: LinkInput) => Promise<unknown>;
  /** An unlink is in flight: the unlink buttons are disabled. */
  removing?: boolean;
  idPrefix?: string;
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
 * shows only that kind, without the kind column. A task's pull requests (`prs`) come first, as a group of chips.
 */
export function LinkList({
  files,
  commits,
  prs,
  prSources,
  project,
  onRemove,
  onRemovePr,
  prStatuses,
  onRefreshPrs,
  refreshingPrs = false,
  onAdd,
  removing = false,
  idPrefix = 'links',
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
      {prs && prs.length > 0 && (
        <PrChips
          prs={prs}
          prSources={prSources}
          idPrefix={idPrefix}
          onRemove={onRemovePr}
          removing={removing}
          statuses={prStatuses}
          onRefresh={onRefreshPrs}
          refreshing={refreshingPrs}
        />
      )}
      {rows.length === 0 ? (
        <p className="text-sm text-muted">{EMPTY_TEXT[kind ?? 'all']}</p>
      ) : (
        <Card as="ul" className="overflow-hidden font-mono text-xs">
          {rows.map((r) => (
            <LinkRowItem
              key={`${r.kind}:${r.value}`}
              row={r}
              removing={removing}
              showKind={!kind}
              onRemove={onRemove ? () => onRemove(r.kind, r.value) : undefined}
            />
          ))}
        </Card>
      )}
      {onAdd && <AddLinksForm onAdd={onAdd} idPrefix={idPrefix} kind={kind} withPrs={prs !== undefined} />}
    </div>
  );
}
