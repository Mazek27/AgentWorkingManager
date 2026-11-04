import { useEffect, useRef, useState } from 'react';
import { Dot } from '@/components/ui/Dot';
import { Tip } from '@/components/ui/Tooltip';
import type { AgentState } from '@/lib/agents/agents';

/**
 * Agent status dot (8px): pulsing green = live, grey = idle, red = marked stale by the server, purple = waiting on
 * a human answer (`waiting`, derived by the Inbox / Agents views). The dot is an image named by `label` (default:
 * the state) with the same text as tooltip.
 *
 * `emphasis`: idle is grey next to a name on cards and rows (default) but amber where idleness needs attention
 * (Overview, Agents, Projects).
 *
 * `seenAt` (the agent's `lastSeenAt`): a live dot rings once (700 ms, `awm-ring`) each time it changes after mount,
 * so a dot that stopped moving means something. No ring without `seenAt`; reduced motion turns it off in CSS.
 */
export function LiveDot({
  state,
  label,
  emphasis = false,
  seenAt,
}: {
  state: AgentState | 'waiting';
  label?: string;
  emphasis?: boolean;
  seenAt?: string;
}) {
  const name = label;
  const ring = useHeartbeatRing(seenAt);
  if (state === 'live') {
    const text = name ?? 'Live';
    return (
      <Tip content={text}>
        <span className="relative inline-flex size-2 shrink-0" role="img" aria-label={text}>
          {ring > 0 && (
            <span
              key={ring}
              data-testid="live-ring"
              className="awm-ring absolute inline-flex size-full rounded-full bg-green"
            />
          )}
          <span className="relative inline-flex size-2 rounded-full bg-green" />
        </span>
      </Tip>
    );
  }
  if (state === 'stale') return <Dot tone="stale" label={name ?? 'Stale'} />;
  if (state === 'waiting') return <Dot tone="waiting" label={name ?? 'Waiting on your answer'} />;
  return <Dot tone={emphasis ? 'idle-attention' : 'idle'} label={name ?? 'Idle'} />;
}

/** Counts the changes of `seenAt` after the first render; 0 until the first change. */
function useHeartbeatRing(seenAt: string | undefined): number {
  const prev = useRef(seenAt);
  const [count, setCount] = useState(0);
  useEffect(() => {
    if (seenAt !== undefined && prev.current !== undefined && prev.current !== seenAt) setCount((c) => c + 1);
    prev.current = seenAt;
  }, [seenAt]);
  return count;
}
