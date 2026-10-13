import type { ProjectMetrics } from '@awm/shared';
import { SectionCard } from '@/components/common/SectionCard';
import { MetricsRow } from '@/components/metrics/MetricsRow';
import { avgTokensText, formatDuration } from '@/lib/tasks/effort';
import { EffortTable } from './EffortTable';
import { ModelEffortTable } from './ModelEffortTable';

/**
 * "Effort per step" card (CONTRACT "Subtask effort"): a row per step (normalised subtask title) `title · avg time · avg
 * tokens` (input + output, `–` when unknown). `StepEffort` carries no model, so there is no model chip. The per-agent and
 * per-model tables sit behind a disclosure.
 */
export function StepEffortCard({ effort }: { effort: ProjectMetrics['effort'] }) {
  return (
    <SectionCard title="Effort per step" headingId="metrics-effort" padding="sm" className="min-w-0 flex-[3_1_480px] gap-2">
      {effort.steps.length === 0 ? (
        <p className="text-[13px] text-muted">No measured steps in this window</p>
      ) : (
        <>
          <ul className="flex flex-col">
            {effort.steps.map((s) => {
              const tokens = s.avgInputTokens === null && s.avgOutputTokens === null ? null : (s.avgInputTokens ?? 0) + (s.avgOutputTokens ?? 0);
              return (
                <MetricsRow key={s.title} title={s.title}>
                  <span className="w-14 shrink-0 text-right text-xs tabular-nums text-muted">{formatDuration(s.avgSeconds)}</span>
                  <span className="w-14 shrink-0 text-right text-xs tabular-nums text-muted">{tokens === null ? '–' : avgTokensText(tokens)}</span>
                </MetricsRow>
              );
            })}
          </ul>
          <details className="flex flex-col gap-2.5">
            <summary className="cursor-pointer text-[13px] font-semibold">Per agent and per model</summary>
            <div className="mt-2 flex flex-col gap-2.5">
              <EffortTable
                caption="Per agent"
                nameHeader="Agent"
                rows={effort.agents.map((a) => ({ ...a, key: a.agentId ?? 'ui', label: a.name, muted: a.agentId === null }))}
              />
              {effort.models.length > 0 && <ModelEffortTable rows={effort.models} />}
            </div>
          </details>
        </>
      )}
    </SectionCard>
  );
}
