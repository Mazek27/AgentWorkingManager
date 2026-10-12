import { useState } from 'react';
import { useDecisions } from '@/api/queries';
import { Loading } from '@/components/common/Loading';
import { MutationError } from '@/components/common/MutationError';
import { SectionCard } from '@/components/common/SectionCard';
import { DecisionDialogs, useDecisionDialogs } from '@/components/decisions/DecisionDialogs';
import { DecisionRow } from '@/components/decisions/DecisionRow';
import { Button } from '@/components/ui/Button';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import { useScrollToHash } from '@/hooks/useScrollToHash';
import { useTick } from '@/hooks/useTick';
import { DECISION_FILTERS, decisionFilterCounts, visibleDecisions, type DecisionFilter } from '@/lib/projects/decisions';

/** Empty-state text of a filter. */
export function emptyDecisionsText(filter: DecisionFilter, total: number): string {
  if (total === 0) return 'No decisions yet. Agents propose project-wide decisions with propose_decision; you can record your own.';
  return filter === 'proposed' ? 'No proposals waiting for a verdict.' : 'No decisions with this status.';
}

/**
 * The decision log card of the Notes tab (CONTRACT "Decision log"): numbered decisions (ADRs), newest first, filtered
 * by status (counts in the labels); proposals carry Accept / Reject, accepted ones Supersede, every one Edit; "New
 * decision" records one (accepted or proposed). Accepted decisions reach the agents at registration. Live via
 * `decision.changed`; `#adr-<n>` links scroll to a row.
 */
export function DecisionsPanel({ projectId, className }: { projectId: string; className?: string }) {
  const now = useTick(30_000);
  const decisions = useDecisions(projectId);
  const [filter, setFilter] = useState<DecisionFilter>('all');
  const dialogs = useDecisionDialogs();
  const all = decisions.data ?? [];
  const counts = decisionFilterCounts(all);
  const shown = visibleDecisions(all, filter);
  useScrollToHash(decisions.data !== undefined);

  return (
    <SectionCard
      id="decisions"
      title="Decisions"
      className={className}
      intro="Project-wide decisions (ADRs). Agents propose them; accepted ones reach every agent at registration, next to the notes."
      action={
        <Button size="sm" onClick={() => dialogs.openForm({ mode: 'new' })}>
          New decision
        </Button>
      }
    >
      {decisions.isPending && <Loading />}
      <MutationError error={decisions.error} />
      {all.length > 0 && (
        <SegmentedControl
          aria-label="Decision status"
          value={filter}
          onChange={setFilter}
          options={DECISION_FILTERS.map((f) => ({ id: f.id, label: `${f.label} · ${counts[f.id]}` }))}
          className="self-start"
        />
      )}
      {decisions.data && shown.length === 0 && <p className="text-sm text-muted">{emptyDecisionsText(filter, all.length)}</p>}
      {shown.length > 0 && (
        <ul aria-label="Decisions" className="divide-y divide-divider overflow-hidden rounded-board border border-divider">
          {shown.map((d) => (
            <DecisionRow key={d.id} decision={d} now={now} actions={dialogs.actionsFor(d)} />
          ))}
        </ul>
      )}
      <DecisionDialogs projectId={projectId} state={dialogs} />
    </SectionCard>
  );
}
