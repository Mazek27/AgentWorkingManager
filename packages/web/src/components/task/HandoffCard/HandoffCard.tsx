import type { TaskSummary } from '@awm/shared';
import { MarkdownText } from '@/components/common/MarkdownText';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Card } from '@/components/ui/Card';
import { useTick } from '@/hooks/useTick';

const heading = 'mb-1 text-xs font-medium text-muted';

/** Read-only rendering of a task's handoff summary (what changed, files touched, what remains); changed/remaining are Markdown. */
export function HandoffCard({ summary }: { summary: TaskSummary }) {
  const now = useTick(30_000);
  const remaining = summary.remaining.trim();
  return (
    <Card className="space-y-3 p-3 text-sm">
      <div>
        <h3 className={heading}>Changed</h3>
        <MarkdownText source={summary.changed.trim()} />
      </div>
      {summary.files.length > 0 && (
        <div>
          <h3 className={heading}>Files ({summary.files.length})</h3>
          <ul className="max-h-40 space-y-0.5 overflow-y-auto font-mono text-xs text-fg-body">
            {summary.files.map((f) => (
              <li key={f} className="break-all">
                {f}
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
      <p className="text-xs text-muted">
        by {summary.agentName ?? 'you (UI)'} · <RelativeTime iso={summary.createdAt} now={now} />
      </p>
    </Card>
  );
}
