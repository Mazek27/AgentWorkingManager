import type { TimelineLane } from '@awm/shared';
import { laneSummary } from '@/lib/timeline';
import { LiveDot } from '@/components/common/LiveDot';
import { agentState, agentStateTitle } from '@/lib/agents';

/**
 * Label cell of a timeline lane (150px column): agent dot (live green, idle amber, stale red) + name at weight
 * 600 over `4 sessions · 5h 40m` (see `laneSummary`). The UI lane has no dot.
 */
export function LaneLabel({ lane, nowMs, className = '' }: { lane: TimelineLane; nowMs: number; className?: string }) {
  const agent = lane.agentId !== null && lane.lastSeenAt ? { lastSeenAt: lane.lastSeenAt, staleAt: lane.staleAt } : null;
  return (
    <div className={`flex min-w-0 flex-col justify-center px-4 py-[18px] ${className}`}>
      <span className="flex items-center gap-2 font-semibold">
        {agent && <LiveDot state={agentState(agent, nowMs)} title={agentStateTitle(agent, nowMs)} emphasis />}
        <span className="min-w-0 truncate" title={lane.name}>
          {lane.name}
        </span>
      </span>
      <span className="text-xs text-muted" title={`${lane.eventCount} ${lane.eventCount === 1 ? 'write' : 'writes'} in this range`}>
        {laneSummary(lane, nowMs)}
      </span>
    </div>
  );
}
