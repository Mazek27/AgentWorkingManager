import type { DocumentMeta } from '@awm/shared';
import { useDeleteDocument } from '@/api/queries';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { TaskSection } from '@/components/task/TaskSection';
import { Card } from '@/components/ui/Card';
import { useConfirm } from '@/hooks/useConfirm';
import { countLabel } from '@/lib/format';
import { DocumentRow, supersededDocumentIds } from './DocumentRow';

/** Text of the delete confirmation. */
export function deleteDocumentText(name: string): string {
  return `"${name}" and all its kept versions are deleted for good. This cannot be undone.`;
}

/**
 * Markdown documents attached to the task and its subtasks (CONTRACT "Documents"): one row per document with its
 * version, size, author and age; Preview opens the rendered content with a version picker, Download saves the raw
 * Markdown (`?raw=1`), Delete removes it with its versions after a confirmation. Hidden while there are none.
 */
export function DocumentsCard({
  task,
  readOnly = false,
  now = Date.now(),
}: {
  task: TaskDetail;
  readOnly?: boolean;
  now?: number;
}) {
  const del = useDeleteDocument();
  const deleting = useConfirm<DocumentMeta>();
  if (task.documents.length === 0) return null;
  const superseded = supersededDocumentIds(task.documents);
  const subtaskTitle = (id: string | null) => (id ? task.subtasks.find((s) => s.id === id)?.title : undefined);

  return (
    <TaskSection
      headingId="documents-heading"
      title="Documents"
      actions={<span className="text-xs text-muted">{countLabel(task.documents.length, 'document')}</span>}
    >
      <Card className="overflow-hidden">
        <ul aria-label="Documents" className="divide-y divide-divider">
          {task.documents.map((d) => (
            <DocumentRow
              key={d.id}
              doc={d}
              on={subtaskTitle(d.subtaskId)}
              now={now}
              readOnly={readOnly}
              superseded={superseded.has(d.id)}
              onDelete={() => deleting.ask(d)}
            />
          ))}
        </ul>
      </Card>
      <ConfirmDialog
        {...deleting.dialogProps}
        title="Delete document"
        confirmLabel="Delete"
        pendingLabel="Deleting..."
        mutation={del}
        onConfirm={() => {
          const d = deleting.target;
          if (d) del.mutate({ id: d.id, taskId: d.taskId, projectId: task.projectId }, { onSuccess: deleting.close });
        }}
      >
        {deleteDocumentText(deleting.target?.name ?? '')}
      </ConfirmDialog>
    </TaskSection>
  );
}
