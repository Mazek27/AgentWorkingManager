import type { TimelineLane } from '@awm/shared';
import { AgentDot } from '@/components/common/AgentDot';
import { Dot } from '@/components/ui/Dot';
import { Tip } from '@/components/ui/Tooltip';
import { LANE_STATE_WORD, type LaneState, laneState, laneSummary } from '@/lib/activity/timeline';
import { countLabel } from '@/lib/format';
import { cn } from '@/lib/utils';

const STATE_TEXT: Record<LaneState, string> = {
  live: 'text-green-deep',
  idle: 'text-amber-text',
  stale: 'text-red-text',
  ui: 'text-muted',
  waiting: 'text-purple-text',
};

/**
 * Label cell of a timeline lane (200px column): name at 13px / 600 over the state line (8px dot + `Live` / `Idle` /
 * `Stale` / `Waiting on you` / `UI edits` at 12px / 600, coloured per state). The state word's tooltip carries `4 sessions · 5h 40m`
 * and the write count; the dot keeps the agent state tooltip.
 */
export function LaneLabel({ lane, nowMs, className }: { lane: TimelineLane; nowMs: number; className?: string }) {
  const state = laneState(lane, nowMs);
  const agent =
    lane.agentId !== null && lane.lastSeenAt ? { lastSeenAt: lane.lastSeenAt, staleAt: lane.staleAt } : null;
  const fallbackTone =
    state === 'stale' ? 'stale' : state === 'waiting' ? 'waiting' : state === 'ui' ? 'idle' : 'idle-attention';
  return (
    <div className={cn('flex min-w-0 flex-col justify-center gap-0.5', className)}>
      <Tip content={lane.name}>
        <span className="truncate text-[13px] font-semibold">{lane.name}</span>
      </Tip>
      <span
        data-lane-state={state}
        className={cn('flex items-center gap-1.5 text-xs font-semibold', STATE_TEXT[state])}
      >
        {agent ? <AgentDot agent={agent} now={nowMs} emphasis /> : <Dot tone={fallbackTone} />}
        <Tip content={`${laneSummary(lane, nowMs)} · ${countLabel(lane.eventCount, 'write')} in this range`}>
          <span className="truncate">{LANE_STATE_WORD[state]}</span>
        </Tip>
      </span>
    </div>
  );
}
