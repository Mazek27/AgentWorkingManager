import { MILESTONES_AT_RISK_ANCHOR } from '@/components/overview/MilestonesAtRisk';
import { StatTile } from '@/components/ui/StatTile';
import { type OverviewTileCounts, tileLabels } from '@/lib/projects/overview';

/**
 * The five Overview stat tiles (`minmax(200px, 1fr)` grid, gap 14px, V01): "need your input" (purple panel) → Inbox,
 * "blocked" → `#blocked`, "in progress" → `#progress`, "agents live" → Agents, "milestones at risk" → its section
 * (neutral and not a link while 0).
 */
export function StatTiles({ counts }: { counts: OverviewTileCounts }) {
  const labels = tileLabels(counts);
  return (
    <div className="grid grid-cols-[repeat(auto-fit,minmax(min(200px,100%),1fr))] gap-3.5">
      <StatTile value={counts.needsInput} label={labels.needsInput} tone="purple" to="/inbox" />
      <StatTile value={counts.blocked} label={labels.blocked} tone="amber" to="#blocked" />
      <StatTile value={counts.inProgress} label={labels.inProgress} tone="accent" to="#progress" />
      <StatTile value={counts.agentsLive} label={labels.agentsLive} tone="green" to="/agents" />
      <StatTile
        value={counts.milestonesAtRisk}
        label={labels.milestonesAtRisk}
        tone={counts.milestonesAtRisk > 0 ? 'amber' : 'neutral'}
        to={counts.milestonesAtRisk > 0 ? `#${MILESTONES_AT_RISK_ANCHOR}` : undefined}
      />
    </div>
  );
}
