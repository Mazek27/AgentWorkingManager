import type { ProjectMetrics } from '@awm/shared';
import { SectionCard } from '@/components/common/SectionCard';
import { EffortTable } from './EffortTable';
import { ModelEffortTable } from './ModelEffortTable';

/**
 * "Effort per step" card (CONTRACT "Subtask effort"): subtask effort measured in the window, per step (normalised
 * subtask title) and per measuring agent (count, average time, average input / output tokens, total time), and per model
 * (token sums, to compare the cost of models).
 */
export function StepEffortCard({ effort }: { effort: ProjectMetrics['effort'] }) {
  return (
    <SectionCard
      title="Effort per step"
      headingId="metrics-effort"
      padding="md"
      className="min-w-0 gap-2.5"
      intro="Time and tokens the AWM plugin measured per subtask. Token averages and sums cover the steps with token counts."
    >
      {effort.steps.length === 0 ? (
        <p className="text-[13px] text-muted">No measured steps in this window</p>
      ) : (
        <>
          <EffortTable caption="Per step" nameHeader="Step" rows={effort.steps.map((s) => ({ ...s, key: s.title, label: s.title }))} />
          <EffortTable
            caption="Per agent"
            nameHeader="Agent"
            rows={effort.agents.map((a) => ({ ...a, key: a.agentId ?? 'ui', label: a.name, muted: a.agentId === null }))}
          />
          {effort.models.length > 0 && <ModelEffortTable rows={effort.models} />}
        </>
      )}
    </SectionCard>
  );
}
