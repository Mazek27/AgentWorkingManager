import type { WorkerCurrentRun } from '@awm/shared';
import { WorkerPhaseChip } from '@/components/workers/WorkerPhaseChip';
import { useTick } from '@/hooks/useTick';

/**
 * The worker phase chip under a board card (flat board `KanbanItem` and swimlane `SwimlaneCard`); ticks so the
 * elapsed time and the silence warning stay current.
 */
export function CardWorkerChip({ run }: { run: WorkerCurrentRun }) {
  const now = useTick();
  return (
    <div className="mb-1 mt-2 flex px-2" data-worker-run={run.id}>
      <WorkerPhaseChip run={run} now={now} />
    </div>
  );
}
