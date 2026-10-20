import { ESTIMATE_RATIO_BUCKETS, formatMinutes, type ProjectMetrics } from '@awm/shared';
import { useMemo, useState } from 'react';
import { useTasks } from '@/api/queries';
import { SectionCard } from '@/components/common/SectionCard';
import { EstimateTaskRow } from '@/components/metrics/EstimateTaskRow';
import { Button } from '@/components/ui/Button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/Collapsible';
import { METRICS_TOP_TASKS, topN } from '@/lib/projects/metrics';
import { EstimateTable } from './EstimateTable';
import { BUCKET_COLORS, RatioBar } from './RatioBar';

/**
 * "Estimate accuracy" card (CONTRACT "Estimates and actual time"): the estimated tasks completed (most recent first,
 * top 5 + "Show all") as rows `key · title · estimate · estimated · actual`, a one-line summary, and behind a
 * disclosure the bucket bar with legend and the per-template / per-agent tables of the window.
 */
export function EstimateAccuracyCard({
  estimates,
  projectId,
}: {
  estimates: ProjectMetrics['estimates'];
  projectId: string;
}) {
  const { total } = estimates;
  const [showAll, setShowAll] = useState(false);
  // Card items: estimate / actualMinutes / key / title without the descriptions of every done task.
  const tasks = useTasks(projectId, { status: ['done'], view: 'card' });
  const rows = useMemo(
    () =>
      (tasks.data ?? [])
        .filter((t) => t.estimate != null && (t.actualMinutes ?? 0) > 0)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    [tasks.data],
  );
  const shown = showAll ? rows : topN(rows, METRICS_TOP_TASKS);

  return (
    <SectionCard
      title="Estimate accuracy"
      headingId="metrics-estimates"
      padding="sm"
      className="min-w-0 flex-[2_1_360px] gap-0 pb-1.5"
    >
      {total.count === 0 ? (
        <p className="text-[13px] text-muted">No estimated tasks completed in this window</p>
      ) : (
        <>
          {shown.length > 0 && (
            <ul className="flex flex-col">
              {shown.map((t) => (
                <EstimateTaskRow
                  key={t.id}
                  projectId={projectId}
                  taskId={t.id}
                  taskKey={t.key}
                  title={t.title}
                  estimate={t.estimate!}
                  actualMinutes={t.actualMinutes!}
                />
              ))}
            </ul>
          )}
          {rows.length > METRICS_TOP_TASKS && (
            <Button variant="link" className="mt-1.5 self-start" onClick={() => setShowAll((v) => !v)}>
              {showAll ? `Show top ${METRICS_TOP_TASKS}` : 'Show all'}
            </Button>
          )}
          <Collapsible className="mt-1.5 flex flex-col gap-2.5 border-t border-line pt-2">
            <CollapsibleTrigger className="self-start">Distribution, per template and per agent</CollapsibleTrigger>
            <CollapsibleContent forceMount className="mt-2 flex flex-col gap-2.5 data-[state=closed]:hidden">
              <p className="text-xs text-muted" data-testid="estimate-total">
                <span className="tabular-nums">{total.count}</span> tasks · median{' '}
                <span className="tabular-nums">{total.medianRatio}×</span> · estimated{' '}
                {formatMinutes(total.estimateMinutes)}, actual {formatMinutes(total.actualMinutes)}
              </p>
              <p className="text-xs text-muted">
                Actual time / estimate of the tasks completed in this window (1× = on target).
              </p>
              <RatioBar buckets={total.buckets} size="lg" />
              <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted" aria-label="Legend">
                {ESTIMATE_RATIO_BUCKETS.map((b, i) => (
                  <li key={b.key} className="inline-flex items-center gap-1.5">
                    <span className={`size-2 rounded-full ${BUCKET_COLORS[i]}`} aria-hidden />
                    {b.label} <span className="tabular-nums text-fg-body">{total.buckets[i]}</span>
                  </li>
                ))}
              </ul>
              <EstimateTable caption="Per template" nameHeader="Template" rows={estimates.templates} />
              <EstimateTable caption="Per agent" nameHeader="Agent" rows={estimates.agents} />
            </CollapsibleContent>
          </Collapsible>
        </>
      )}
    </SectionCard>
  );
}
