import type { TimelineLane } from '@awm/shared';
import { AgentDot } from '@/components/common/AgentDot';
import { Tip } from '@/components/ui/Tooltip';
import { countLabel } from '@/lib/format';
import { laneSummary } from '@/lib/activity/timeline';
import { cn } from '@/lib/utils';

/**
 * Label cell of a timeline lane (150px column): agent dot (live green, idle amber, stale red) + name at weight
 * 600 over `4 sessions · 5h 40m` (see `laneSummary`). The UI lane has no dot.
 */
export function LaneLabel({ lane, nowMs, className }: { lane: TimelineLane; nowMs: number; className?: string }) {
  const agent = lane.agentId !== null && lane.lastSeenAt ? { lastSeenAt: lane.lastSeenAt, staleAt: lane.staleAt } : null;
  return (
    <div className={cn('flex min-w-0 flex-col justify-center px-4 py-[18px]', className)}>
      <span className="flex items-center gap-2 font-semibold">
        {agent && <AgentDot agent={agent} now={nowMs} emphasis />}
        <Tip content={lane.name}>
          <span className="min-w-0 truncate">{lane.name}</span>
        </Tip>
      </span>
      <Tip content={`${countLabel(lane.eventCount, 'write')} in this range`}>
        <span className="text-xs text-muted">{laneSummary(lane, nowMs)}</span>
      </Tip>
    </div>
  );
}
