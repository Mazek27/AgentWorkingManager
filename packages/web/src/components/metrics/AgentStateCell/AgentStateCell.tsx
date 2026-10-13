import { Dot } from '@/components/ui/Dot';
import type { AgentState } from '@/lib/agents/agents';
import type { DotTone } from '@/lib/common/tones';

const TONE: Record<AgentState, DotTone> = { live: 'live', idle: 'idle', stale: 'stale' };

/** Fixed 62px state cell of an agent row: dot + state word; an empty cell of the same width when the state is unknown. */
export function AgentStateCell({ state }: { state: AgentState | null }) {
  return (
    <span className="inline-flex w-[62px] shrink-0 items-center gap-1.5 text-xs text-muted" data-state={state ?? undefined}>
      {state && (
        <>
          <Dot tone={TONE[state]} />
          {state}
        </>
      )}
    </span>
  );
}
