import { Dot } from '@/components/ui/Dot';
import type { MetricsAgentState } from '@/lib/agents/agents';
import type { DotTone } from '@/lib/common/tones';
import { cn } from '@/lib/utils';

const TONE: Record<MetricsAgentState, DotTone> = { live: 'live', idle: 'idle', stale: 'stale', gone: 'idle' };
const TEXT: Record<MetricsAgentState, string> = {
  live: 'text-green-deep',
  idle: 'text-amber-deep',
  stale: 'text-red-deep',
  gone: 'text-muted',
};

/** Fixed 62px state cell of an agent row: dot + state word; an empty cell of the same width when the state is unknown. `gone` (agent removed by the cleanup) is grey: the grey `idle` dot and muted text. */
export function AgentStateCell({ state }: { state: MetricsAgentState | null }) {
  return (
    <span
      className={cn(
        'inline-flex w-[62px] shrink-0 items-center gap-1.5 text-[13px] font-semibold capitalize',
        state && TEXT[state],
      )}
      data-state={state ?? undefined}
    >
      {state && (
        <>
          <Dot tone={TONE[state]} />
          {state}
        </>
      )}
    </span>
  );
}
