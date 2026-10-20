import type { Trash } from '@awm/shared';
import { EmptyState } from '@/components/common/EmptyState';
import { Card } from '@/components/ui/Card';
import { useTick } from '@/hooks/useTick';
import { TrashSubtaskRow } from './TrashSubtaskRow';
import { TrashTaskRow } from './TrashTaskRow';

/** The project's trash (CONTRACT "Soft delete"): deleted tasks and deleted subtasks of live tasks, newest first. */
export function TrashList({ projectId, trash }: { projectId: string; trash: Trash }) {
  const now = useTick(30_000);
  const empty = trash.tasks.length === 0 && trash.subtasks.length === 0;
  return (
    <div className="space-y-4">
      {empty ? (
        <EmptyState
          title="Trash is empty"
          description="Deleted tasks and subtasks show up here until they are purged."
        />
      ) : (
        <>
          {trash.tasks.length > 0 && (
            <section aria-labelledby="trash-tasks-heading">
              <h2 id="trash-tasks-heading" className="mb-2 text-sm font-semibold">
                Tasks
              </h2>
              <Card as="ul" className="divide-y divide-divider overflow-hidden">
                {trash.tasks.map((t) => (
                  <TrashTaskRow key={t.id} task={t} now={now} />
                ))}
              </Card>
            </section>
          )}
          {trash.subtasks.length > 0 && (
            <section aria-labelledby="trash-subtasks-heading">
              <h2 id="trash-subtasks-heading" className="mb-2 text-sm font-semibold">
                Subtasks
              </h2>
              <Card as="ul" className="divide-y divide-divider overflow-hidden">
                {trash.subtasks.map((s) => (
                  <TrashSubtaskRow key={s.id} subtask={s} projectId={projectId} now={now} />
                ))}
              </Card>
            </section>
          )}
        </>
      )}
      <p className="text-xs text-muted">
        Deleted items are removed permanently with <code>awm purge</code> (for example{' '}
        <code>awm purge --older-than 30</code>).
      </p>
    </div>
  );
}
