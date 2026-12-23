import type { TaskSummary } from '@awm/shared';
import type { ReactNode } from 'react';
import { MarkdownText } from '@/components/common/MarkdownText';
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

/** Read-only rendering of a task's handoff summary (what changed, files touched, what remains, the typed lists); all texts but the files are Markdown. */
export function HandoffCard({
  summary,
  project,
  footer,
}: {
  summary: TaskSummary;
  project?: LinkProject;
  /** Slot under the author line (message actions, ...). */
  footer?: ReactNode;
}) {
  const now = useTick(30_000);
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
      </p>
      {footer}
    </Card>
  );
}
