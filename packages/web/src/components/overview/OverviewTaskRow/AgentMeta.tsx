import { AgentDot } from '@/components/common/AgentDot';
import { shortAgo } from '@/lib/format';
import type { RowAgent } from './OverviewTaskRow';

/** `dot + name · 4m` (idle dots are amber here: idleness needs attention on the Overview). */
export function AgentMeta({
  agent,
  name,
  at,
  now,
}: {
  agent: RowAgent | null | undefined;
  name: string | null | undefined;
  at: string | null | undefined;
  now: number;
}) {
  const label = name ?? agent?.name;
  if (!label) return null;
  const when = at ?? agent?.lastSeenAt;
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-[13px] text-muted">
      {agent && <AgentDot agent={agent} now={now} emphasis />}
      <span>
        {label}
        {when ? ` · ${shortAgo(when, now)}` : ''}
      </span>
    </span>
  );
}
