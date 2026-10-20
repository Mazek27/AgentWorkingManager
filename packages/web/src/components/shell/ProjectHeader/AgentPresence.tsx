import type { Agent } from '@awm/shared';
import { Dot } from '@/components/ui/Dot';
import { Tip } from '@/components/ui/Tooltip';
import { useTick } from '@/hooks/useTick';
import { agentState, agentStateTitle, staleLast } from '@/lib/agents/agents';
import type { DotTone } from '@/lib/common/tones';
import { cn } from '@/lib/utils';

const PRESENCE_TONE: Record<ReturnType<typeof agentState>, DotTone> = { live: 'live', idle: 'idle', stale: 'stale' };

/** Names shown in the pill; the rest fold into a "+N" whose tooltip lists them (the pill stays one line, V02 header). */
export const PRESENCE_MAX = 2;

/** White bordered one-line pill listing the project's agents: 8px dot + name, idle / stale agents muted, overflow as "+N". */
export function AgentPresence({ agents, className }: { agents: ReadonlyArray<Agent>; className?: string }) {
  const now = useTick();
  if (agents.length === 0) return null;
  const ordered = staleLast(agents);
  const shown = ordered.slice(0, PRESENCE_MAX);
  const rest = ordered.slice(PRESENCE_MAX);
  return (
    <div
      className={cn(
        'flex max-w-full items-center gap-x-2.5 overflow-hidden whitespace-nowrap rounded-ctl border border-line bg-surface px-3 py-1.5 text-[13px]',
        className,
      )}
      aria-label="Agents"
    >
      {shown.map((a) => {
        const state = agentState(a, now);
        return (
          <span
            key={a.id}
            className={`inline-flex min-w-0 items-center gap-1.5 ${state === 'live' ? 'text-fg' : 'text-muted'}`}
          >
            <Dot tone={PRESENCE_TONE[state]} label={agentStateTitle(a, now)} />
            <span className="truncate">{a.name}</span>
          </span>
        );
      })}
      {rest.length > 0 && (
        <Tip content={rest.map((a) => a.name).join(', ')} wrap>
          <span className="shrink-0 text-muted">+{rest.length}</span>
        </Tip>
      )}
    </div>
  );
}
