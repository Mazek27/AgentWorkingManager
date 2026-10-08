import type { Trash } from '@awm/shared';
import { EmptyState } from '@/components/common/EmptyState';
import { Loading } from '@/components/common/Loading';
import { TrashList } from '@/components/tasks/TrashList';

/**
 * The trash view of the Board and List tabs (`?trash=1`, CONTRACT "Soft delete"): loading, load error, or the
 * `TrashList`. `query` is `useProjectTasks().trash.query`.
 */
export function TrashView({
  projectId,
  query,
}: {
  projectId: string;
  query: { isPending: boolean; error: Error | null; data?: Trash };
}) {
  return (
    <>
      {query.isPending && <Loading />}
      {query.error && <EmptyState title="Could not load the trash" description={query.error.message} />}
      {query.data && <TrashList projectId={projectId} trash={query.data} />}
    </>
  );
}
