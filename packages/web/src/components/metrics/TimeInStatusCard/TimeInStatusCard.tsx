import { useMemo, useState } from 'react';
import type { ProjectMetrics } from '@awm/shared';
import { useProjectMetrics } from '@/api/queries';
import { METRICS_TOP_TASKS, barTitle, sharesText, sortByTotal, tasksFooter, topN, totalMs, type MetricsRange } from '@/lib/projects/metrics';
import { SectionCard } from '@/components/common/SectionCard';
import { Button } from '@/components/ui/Button';
import { StatusStackBar } from '@/components/ui/StatusStackBar';
import { TaskStatusRow } from '@/components/metrics/TaskStatusRow';
import { StatusLegend } from './StatusLegend';

/**
 * "Time in status" card: the project totals as a 14px stacked bar with `41% todo · 44% in progress · 15% blocked`,
 * then the tasks longest first (top 5, "Show all" lists every task of the response), each with a bar scaled to
 * the longest task and a subtask disclosure (second query with `includeSubtasks=true`, fetched only while a row
 * is open).
 */
export function TimeInStatusCard({ projectId, range, data }: { projectId: string; range: MetricsRange; data: ProjectMetrics }) {
  const [showAll, setShowAll] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const detail = useProjectMetrics(projectId, range, true, expanded.size > 0);

  const sorted = useMemo(() => sortByTotal(data.tasks), [data.tasks]);
  const shown = showAll ? sorted : topN(sorted, METRICS_TOP_TASKS);
  const maxMs = sorted[0] ? totalMs(sorted[0].statusMs) : 0;
  const detailById = new Map((detail.data?.tasks ?? []).map((t) => [t.id, t]));
  const shares = sharesText(data.totals.statusMs);

  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <SectionCard
      title="Time in status"
      headingId="metrics-time"
      padding="md"
      className="min-w-0 flex-[3_1_480px] gap-3.5"
      action={<StatusLegend className="self-center" />}
    >

      <div className="flex flex-col gap-1.5 border-b border-divider pb-3.5">
        <div className="flex flex-wrap justify-between gap-x-3 text-[13px]">
          <span className="font-semibold">All tasks</span>
          <span className="text-muted">{shares || 'No time in this window'}</span>
        </div>
        <StatusStackBar values={data.totals.statusMs} palette="metrics" size="lg" label={barTitle(data.totals.statusMs) || 'No time in this window'} />
      </div>

      {shown.length === 0 ? (
        <p className="text-[13px] text-muted">No task activity in this window.</p>
      ) : (
        <ul className="flex flex-col gap-3">
          {shown.map((t) => (
            <TaskStatusRow
              key={t.id}
              projectId={projectId}
              task={t}
              maxMs={maxMs}
              expanded={expanded.has(t.id)}
              onToggle={() => toggle(t.id)}
              detail={detailById.get(t.id)}
            />
          ))}
        </ul>
      )}

      <p className="text-[13px] text-muted">
        {tasksFooter(shown.length, data.totals.taskCount)} Archived tasks are hidden.
        {sorted.length > METRICS_TOP_TASKS && (
          <>
            {' '}
            <Button variant="link" onClick={() => setShowAll((v) => !v)}>
              {showAll ? `Show top ${METRICS_TOP_TASKS}` : 'Show all'}
            </Button>
          </>
        )}
      </p>
    </SectionCard>
  );
}
