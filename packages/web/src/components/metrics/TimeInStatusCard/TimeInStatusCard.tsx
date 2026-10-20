import type { ProjectMetrics } from '@awm/shared';
import { useMemo, useState } from 'react';
import { useTaskIndex } from '@/api/queries';
import { SectionCard } from '@/components/common/SectionCard';
import { TaskStatusRow } from '@/components/metrics/TaskStatusRow';
import { Button } from '@/components/ui/Button';
import { METRICS_TOP_TASKS, type MetricsRange, sortByTotal, topN } from '@/lib/projects/metrics';

/**
 * "Time in status" card: the tasks longest first (top 5, "Show all" lists every task of the response), each row
 * `key · title · 150px status bar · total`. Task keys come from the project's task index, archived tasks included
 * (absent = title only).
 * `range` is accepted for the page's call signature but unused.
 */
export function TimeInStatusCard({
  projectId,
  data,
}: {
  projectId: string;
  range?: MetricsRange;
  data: ProjectMetrics;
}) {
  const [showAll, setShowAll] = useState(false);
  const index = useTaskIndex(projectId, true);
  const keys = useMemo(() => new Map((index.data?.tasks ?? []).map((t) => [t.id, t.key ?? null])), [index.data]);

  const sorted = useMemo(() => sortByTotal(data.tasks), [data.tasks]);
  const shown = showAll ? sorted : topN(sorted, METRICS_TOP_TASKS);

  return (
    <SectionCard title="Time in status" headingId="metrics-time" padding="sm" className="min-w-0 gap-0 pb-1.5">
      {shown.length === 0 ? (
        <p className="text-[13px] text-muted">No task activity in this window.</p>
      ) : (
        <ul className="flex flex-col">
          {shown.map((t) => (
            <TaskStatusRow key={t.id} projectId={projectId} task={t} taskKey={keys.get(t.id)} />
          ))}
        </ul>
      )}
      {sorted.length > METRICS_TOP_TASKS && (
        <Button variant="link" className="mt-1.5 self-start" onClick={() => setShowAll((v) => !v)}>
          {showAll ? `Show top ${METRICS_TOP_TASKS}` : 'Show all'}
        </Button>
      )}
    </SectionCard>
  );
}
