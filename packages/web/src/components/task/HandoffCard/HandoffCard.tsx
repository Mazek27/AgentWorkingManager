import type { TaskHandoff, TaskSummary } from '@awm/shared';
import { type ReactNode, useState } from 'react';
import { useTaskHandoffs } from '@/api/queries';
import { MarkdownText } from '@/components/common/MarkdownText';
import type { MessageVersions } from '@/components/common/MessageActions';
import { RelativeTime } from '@/components/common/RelativeTime';
import { LinkAnchor } from '@/components/task/LinkAnchor';
import { Card } from '@/components/ui/Card';
import { useEditorPrefs } from '@/hooks/useEditorPrefs';
import { useTick } from '@/hooks/useTick';
import { fileLink } from '@/lib/links/editor';
import type { LinkProject } from '@/lib/links/links';
import { handoffLists } from '@/lib/tasks/handoffMarkdown';

const heading = 'mb-1 text-xs font-medium text-muted';

/** One file of the handoff, linked to the editor chosen in Settings → Editor (plain text when it has no target). */
function HandoffFile({ path, project }: { path: string; project: LinkProject | undefined }) {
  const [prefs] = useEditorPrefs();
  const { href, reason } = fileLink(path, project, prefs);
  return (
    <LinkAnchor
      href={href}
      reason={reason}
      tip={path}
      className="break-all"
      linkClassName="hover:text-accent hover:underline"
    >
      {path}
    </LinkAnchor>
  );
}

/** What the card currently shows, for the footer: `earlier` is unset on the latest handoff. */
export interface HandoffView {
  earlier?: TaskHandoff;
  versions?: MessageVersions;
}

/**
 * Read-only rendering of a task's handoff summary (what changed, files touched, what remains); changed/remaining are
 * Markdown, as are the typed lists. With `taskId` the footer gets a version switcher over the task's earlier handoffs.
 */
export function HandoffCard({
  summary: latest,
  project,
  taskId,
  footer,
}: {
  summary: TaskSummary;
  project?: LinkProject;
  taskId?: string;
  /** Slot under the author line (message actions, ...). */
  footer?: (view: HandoffView) => ReactNode;
}) {
  const now = useTick(30_000);
  const handoffs = useTaskHandoffs(taskId ?? '').data?.handoffs ?? [];
  // Picked by id (null = latest), so a new handoff arriving does not shift what is shown.
  const [pickedId, setPickedId] = useState<string | null>(null);
  // The newest history row is the current `summary`; only the ones before it are "earlier".
  const found = handoffs.findIndex((h) => h.id === pickedId);
  const index = found === -1 ? handoffs.length - 1 : found;
  const earlier = index < handoffs.length - 1 ? handoffs[index] : undefined;
  const versions: MessageVersions | undefined =
    handoffs.length > 1
      ? {
          index,
          count: handoffs.length,
          onChange: (i) => setPickedId(i < handoffs.length - 1 ? handoffs[i]!.id : null),
        }
      : undefined;
  const summary = earlier ?? latest;
  const remaining = summary.remaining.trim();
  return (
    <Card id="handoff" className="group/msg space-y-3 p-3 text-sm">
      <div>
        <h3 className={heading}>Changed</h3>
        <MarkdownText source={summary.changed.trim()} />
      </div>
      {summary.files.length > 0 && (
        <div>
          <h3 className={heading}>Files ({summary.files.length})</h3>
          <ul className="max-h-40 space-y-0.5 overflow-y-auto font-mono text-xs text-fg-body">
            {summary.files.map((f) => (
              <li key={f}>
                <HandoffFile path={f} project={project} />
              </li>
            ))}
          </ul>
        </div>
      )}
      <div>
        <h3 className={heading}>Remaining</h3>
        {remaining ? (
          <div className="rounded-ctl bg-amber-chip px-2 py-1 text-amber-text">
            <MarkdownText source={remaining} />
          </div>
        ) : (
          <p className="text-muted">nothing</p>
        )}
      </div>
      {handoffLists(summary).map(({ title, items }) => (
        <div key={title}>
          <h3 className={heading}>{title}</h3>
          {items.length > 0 ? (
            <MarkdownText source={items.map((i) => `- ${i}`).join('\n')} />
          ) : (
            <p className="text-muted">none</p>
          )}
        </div>
      ))}
      <p className="text-xs text-muted">
        by {summary.agentName ?? summary.userName ?? 'you (UI)'} · <RelativeTime iso={summary.createdAt} now={now} />
        {earlier && ' · earlier handoff'}
      </p>
      {footer?.({ earlier, versions })}
    </Card>
  );
}
