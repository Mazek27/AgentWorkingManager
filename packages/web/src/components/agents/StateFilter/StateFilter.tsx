import { SegmentedControl } from '@/components/ui/SegmentedControl';
import { AGENT_FILTERS, type AgentFilter } from '@/lib/agents/agents';

/** The Agents page segmented filter: `All · 5 / Live / Idle / Stale / Paused` (the count only on All). */
export function StateFilter({
  value,
  counts,
  onChange,
}: {
  value: AgentFilter;
  counts: Record<AgentFilter, number>;
  onChange: (filter: AgentFilter) => void;
}) {
  return (
    <SegmentedControl
      options={AGENT_FILTERS.map((f) => ({ id: f.id, label: f.id === 'all' ? `${f.label} · ${counts.all}` : f.label }))}
      value={value}
      onChange={onChange}
      aria-label="Filter by state"
    />
  );
}
