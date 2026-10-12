import type { Agent } from '@awm/shared';
import { Dot } from '@/components/ui/Dot';
import { useTick } from '@/hooks/useTick';
import { agentState, agentStateTitle, staleLast } from '@/lib/agents/agents';
import type { DotTone } from '@/lib/common/tones';

const PRESENCE_TONE: Record<ReturnType<typeof agentState>, DotTone> = { live: 'live', idle: 'idle', stale: 'stale' };

/** White bordered pill listing the project's agents: 8px dot + name, idle / stale agents muted. */
export function AgentPresence({ agents }: { agents: ReadonlyArray<Agent> }) {
  const now = useTick();
  if (agents.length === 0) return null;
  return (
    <div
      className="flex max-w-full flex-wrap items-center gap-x-3 gap-y-1 rounded-ctl border border-line bg-surface px-3 py-1.5 text-[13px]"
      aria-label="Agents"
    >
      {staleLast(agents).map((a) => {
        const state = agentState(a, now);
        return (
          <span key={a.id} className={`inline-flex items-center gap-1.5 ${state === 'live' ? 'text-fg' : 'text-muted'}`}>
            <Dot tone={PRESENCE_TONE[state]} label={agentStateTitle(a, now)} />
            {a.name}
          </span>
        );
      })}
    </div>
  );
}
