import { Dot } from '@/components/ui/Dot';
import type { AgentState } from '@/lib/agents';

/**
 * Agent status dot (8px): pulsing green = live, grey = idle, red = marked stale by the server, purple = waiting on
 * a human answer (`waiting`, derived by the Inbox / Agents views).
 *
 * `emphasis`: idle is grey next to a name on cards and rows (default) but amber where idleness needs attention
 * (Overview, Agents, Projects).
 */
export function LiveDot({
  state,
  title,
  emphasis = false,
}: {
  state: AgentState | 'waiting';
  title?: string;
  emphasis?: boolean;
}) {
  if (state === 'live') {
    return (
      <span className="relative inline-flex size-2 shrink-0" title={title ?? 'Live'}>
        <span className="absolute inline-flex size-full animate-ping rounded-full bg-green opacity-75" />
        <span className="relative inline-flex size-2 rounded-full bg-green" />
      </span>
    );
  }
  if (state === 'stale') return <Dot tone="stale" title={title ?? 'Stale'} />;
  if (state === 'waiting') return <Dot tone="waiting" title={title ?? 'Waiting on your answer'} />;
  return <Dot tone={emphasis ? 'idle-attention' : 'idle'} title={title ?? 'Idle'} />;
}
