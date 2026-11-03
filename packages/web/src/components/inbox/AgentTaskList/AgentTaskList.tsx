import { useRef } from 'react';
import { EmptyState } from '@/components/common/EmptyState';
import { RowsSkeleton } from '@/components/common/RowsSkeleton';
import { AgentTaskRow } from '@/components/inbox/AgentTaskRow';
import { Counter, type CounterTone } from '@/components/ui/Counter';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/Tabs';
import { useFlip } from '@/hooks/useFlip';
import {
  AGENT_TASK_GROUP_LABELS,
  AGENT_TASK_GROUPS,
  type AgentTaskFilter,
  type AgentTaskItem,
  agentTaskCounts,
  filterAgentTasks,
} from '@/lib/inbox/agentTasks';

const TONES: Record<string, CounterTone> = { needs: 'purple', review: 'purple', stuck: 'red', working: 'neutral' };

/**
 * The Agent Inbox tab (`/inbox?tab=agents&show=<group>`): sub-tabs with rolling counters (All, Needs you, Review,
 * Stuck, Working) and the calm list of rows. Rows that change group glide to their new place (FLIP).
 */
export function AgentTaskList({
  items,
  filter,
  onFilter,
  now,
  isPending = false,
}: {
  items: readonly AgentTaskItem[];
  filter: AgentTaskFilter;
  onFilter: (f: AgentTaskFilter) => void;
  now: number;
  isPending?: boolean;
}) {
  const counts = agentTaskCounts(items);
  const shown = filterAgentTasks(items, filter);
  const listRef = useRef<HTMLDivElement>(null);
  useFlip(listRef, shown.map((i) => i.task.id).join(','));
  return (
    <section aria-label="Agent tasks" className="flex min-w-0 flex-1 flex-col">
      <Tabs value={filter} onValueChange={(v) => onFilter(v as AgentTaskFilter)} className="px-5 pt-4 md:px-8">
        <TabsList aria-label="Agent task groups" className="mb-3 flex-wrap">
          <TabsTrigger value="all" className="inline-flex items-center gap-2">
            All <Counter count={items.length} tone="neutral" />
          </TabsTrigger>
          {AGENT_TASK_GROUPS.map((g) => (
            <TabsTrigger key={g} value={g} className="inline-flex items-center gap-2">
              {AGENT_TASK_GROUP_LABELS[g]} <Counter count={counts[g]} tone={counts[g] > 0 ? TONES[g] : 'neutral'} />
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      {isPending ? (
        <RowsSkeleton rows={4} className="px-5 md:px-8" />
      ) : shown.length === 0 ? (
        <div className="max-w-[640px] px-5 py-4 md:px-8">
          <EmptyState
            title="No agent tasks here"
            description="Tasks agents are working on, waiting on you or stuck show up here."
          />
        </div>
      ) : (
        <div ref={listRef} role="list" aria-label="Agent tasks list" className="flex flex-col border-b border-line">
          {shown.map((i) => (
            <div key={i.task.id} role="listitem">
              <AgentTaskRow item={i} now={now} />
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
