import type { DocumentMeta, NoteEntry, Subtask } from '@awm/shared';
import { MarkdownText } from '@/components/common/MarkdownText';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Card } from '@/components/ui/Card';
import { countLabel } from '@/lib/format';

/** "1 older entry" / "N older entries" when TaskDetail embeds only the newest entries; '' when all are shown. */
export function olderEntriesLabel(total: number, shown: number): string {
  const n = total - shown;
  return n > 0 ? countLabel(n, 'older entry', 'older entries') : '';
}

/** "1 document" / "N documents"; '' when there are none. */
export function documentsLabel(count: number): string {
  return count > 0 ? countLabel(count, 'document') : '';
}

/**
 * Read-only note entries of a task (oldest first, as TaskDetail embeds them) and the attached documents as raw
 * download links. The full Documents card and entry paging come with the follow-up UI task.
 */
export function NoteEntriesList({
  entries,
  total,
  documents,
  subtasks,
  now = Date.now(),
}: {
  entries: NoteEntry[];
  total: number;
  documents: DocumentMeta[];
  subtasks: Pick<Subtask, 'id' | 'title'>[];
  now?: number;
}) {
  const older = olderEntriesLabel(total, entries.length);
  const docs = documentsLabel(documents.length);
  if (entries.length === 0 && !docs) return null;
  const subtaskTitle = (id: string | null) => (id ? subtasks.find((s) => s.id === id)?.title : undefined);
  return (
    <div className="flex flex-col gap-2">
      {older && <p className="text-xs text-muted">{older} not shown</p>}
      {entries.length > 0 && (
        <ol aria-label="Note entries" className="flex flex-col gap-2">
          {entries.map((e) => {
            const on = subtaskTitle(e.subtaskId);
            return (
              <Card as="li" key={e.id} className="px-4 py-3 text-sm text-fg-body">
                <p className="mb-1 text-xs text-muted">
                  {e.agentName ?? 'You'} · <RelativeTime iso={e.createdAt} now={now} />
                  {on ? ` · on "${on}"` : ''}
                </p>
                <MarkdownText source={e.body} />
              </Card>
            );
          })}
        </ol>
      )}
      {docs && (
        <p className="text-xs text-muted">
          {docs}:{' '}
          {documents.map((d, i) => (
            <span key={d.id}>
              {i > 0 && ', '}
              <a
                href={`/api/documents/${encodeURIComponent(d.id)}?raw=1`}
                download
                rel="noreferrer noopener"
                className="text-accent-text hover:underline"
              >
                {d.name}
              </a>
            </span>
          ))}
        </p>
      )}
    </div>
  );
}
