import type { HandoffFeedbackStats } from '@awm/shared';
import { SectionCard } from '@/components/common/SectionCard';
import { MetricsRow } from '@/components/metrics/MetricsRow';
import { HANDOFF_REASON_LABELS } from '@/lib/tasks/handoffFeedback';

/**
 * "Handoff feedback" card (CONTRACT "Handoff feedback"): thumbs up / down counts of the window and the reasons given
 * with the thumbs down, most frequent first. Renders nothing when there are no ratings (or an older server).
 */
export function HandoffFeedbackCard({ stats }: { stats: HandoffFeedbackStats | undefined }) {
  if (!stats || stats.up + stats.down === 0) return null;
  return (
    <SectionCard title="Handoff feedback" headingId="metrics-handoff-feedback" padding="sm" className="gap-0 pb-1.5">
      <ul className="flex flex-col">
        <MetricsRow title="Helpful">
          <span className="font-mono text-[11px] tabular-nums text-muted">{stats.up}</span>
        </MetricsRow>
        <MetricsRow title="Not helpful">
          <span className="font-mono text-[11px] tabular-nums text-muted">{stats.down}</span>
        </MetricsRow>
        {stats.topReasons.map((r) => (
          <MetricsRow key={r.reason} title={<span className="text-muted">{HANDOFF_REASON_LABELS[r.reason]}</span>}>
            <span className="font-mono text-[11px] tabular-nums text-muted">{r.count}</span>
          </MetricsRow>
        ))}
      </ul>
    </SectionCard>
  );
}
