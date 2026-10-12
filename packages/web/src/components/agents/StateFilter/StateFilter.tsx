import { AGENT_FILTERS, type AgentFilter } from '@/lib/agents/agents';
import { SegmentedControl } from '@/components/ui/SegmentedControl';

/** The Agents page segmented filter: `All · 5 / Live · 2 / Idle · 2 / Stale · 1`. */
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
      options={AGENT_FILTERS.map((f) => ({ id: f.id, label: `${f.label} · ${counts[f.id]}` }))}
      value={value}
      onChange={onChange}
      aria-label="Filter by state"
    />
  );
}
