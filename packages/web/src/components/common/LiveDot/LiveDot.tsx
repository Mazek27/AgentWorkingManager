import { Dot } from '@/components/ui/Dot';
import { Tip } from '@/components/ui/Tooltip';
import type { AgentState } from '@/lib/agents';

/**
 * Agent status dot (8px): pulsing green = live, grey = idle, red = marked stale by the server, purple = waiting on
 * a human answer (`waiting`, derived by the Inbox / Agents views). The dot is an image named by `label` (default:
 * the state) with the same text as tooltip.
 *
 * `emphasis`: idle is grey next to a name on cards and rows (default) but amber where idleness needs attention
 * (Overview, Agents, Projects).
 */
export function LiveDot({
  state,
  label,
  title,
  emphasis = false,
}: {
  state: AgentState | 'waiting';
  label?: string;
  /** @deprecated Transitional alias of `label` (WCR-11 removes it). */
  title?: string;
  emphasis?: boolean;
}) {
  const name = label ?? title;
  if (state === 'live') {
    const text = name ?? 'Live';
    return (
      <Tip content={text}>
        <span className="relative inline-flex size-2 shrink-0" role="img" aria-label={text}>
          <span className="absolute inline-flex size-full animate-ping rounded-full bg-green opacity-75" />
          <span className="relative inline-flex size-2 rounded-full bg-green" />
        </span>
      </Tip>
    );
  }
  if (state === 'stale') return <Dot tone="stale" label={name ?? 'Stale'} />;
  if (state === 'waiting') return <Dot tone="waiting" label={name ?? 'Waiting on your answer'} />;
  return <Dot tone={emphasis ? 'idle-attention' : 'idle'} label={name ?? 'Idle'} />;
}
