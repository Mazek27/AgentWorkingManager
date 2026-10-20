import type { ProjectMetrics } from '@awm/shared';
import { useState } from 'react';
import { ModelChip } from '@/components/common/ModelChip';
import { SectionCard } from '@/components/common/SectionCard';
import { MetricsRow } from '@/components/metrics/MetricsRow';
import { Button } from '@/components/ui/Button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/Collapsible';
import { METRICS_TOP_TASKS, topN } from '@/lib/projects/metrics';
import { avgTokensText, formatDuration } from '@/lib/tasks/effort';
import { EffortTable } from './EffortTable';
import { ModelEffortTable } from './ModelEffortTable';

/**
 * "Effort per step" card (CONTRACT "Subtask effort"): a row per step (normalised subtask title) `title · avg time · avg
 * tokens` (input + output, `–` when unknown). A step with a `model` gets a model chip before the numbers. The per-agent and
 * per-model tables sit behind a disclosure.
 */
export function StepEffortCard({ effort }: { effort: ProjectMetrics['effort'] }) {
  const [showAll, setShowAll] = useState(false);
  const shown = showAll ? effort.steps : topN(effort.steps, METRICS_TOP_TASKS);
  return (
    <SectionCard
      title="Effort per step"
      headingId="metrics-effort"
      padding="sm"
      className="min-w-0 flex-[3_1_480px] gap-0 pb-1.5"
    >
      {effort.steps.length === 0 ? (
        <p className="text-[13px] text-muted">No measured steps in this window</p>
      ) : (
        <>
          <ul className="flex flex-col">
            {shown.map((s) => {
              const tokens =
                s.avgInputTokens === null && s.avgOutputTokens === null
                  ? null
                  : (s.avgInputTokens ?? 0) + (s.avgOutputTokens ?? 0);
              return (
                <MetricsRow key={s.title} title={s.title}>
                  {typeof s.model === 'string' && <ModelChip model={s.model} className="shrink-0" />}
                  <span className="min-w-14 shrink-0 whitespace-nowrap text-right font-mono text-[11px] tabular-nums text-muted">
                    {formatDuration(s.avgSeconds)}
                  </span>
                  <span className="min-w-14 shrink-0 whitespace-nowrap text-right font-mono text-[11px] tabular-nums text-muted">
                    {tokens === null ? '–' : avgTokensText(tokens)}
                  </span>
                </MetricsRow>
              );
            })}
          </ul>
          {effort.steps.length > METRICS_TOP_TASKS && (
            <Button variant="link" className="mt-1.5 self-start" onClick={() => setShowAll((v) => !v)}>
              {showAll ? `Show top ${METRICS_TOP_TASKS}` : 'Show all'}
            </Button>
          )}
          <Collapsible className="mt-1.5 flex flex-col gap-2.5 border-t border-line pt-2">
            <CollapsibleTrigger className="self-start">Per agent and per model</CollapsibleTrigger>
            <CollapsibleContent forceMount className="mt-2 flex flex-col gap-2.5 data-[state=closed]:hidden">
              <EffortTable
                caption="Per agent"
                nameHeader="Agent"
                rows={effort.agents.map((a) => ({
                  ...a,
                  key: a.agentId ?? 'ui',
                  label: a.name,
                  muted: a.agentId === null,
                }))}
              />
              {effort.models.length > 0 && <ModelEffortTable rows={effort.models} />}
            </CollapsibleContent>
          </Collapsible>
        </>
      )}
    </SectionCard>
  );
}
