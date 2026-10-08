import { useEffect, useState, type ReactNode } from 'react';
import type { Agent, Milestone } from '@awm/shared';
import { moreFiltersCount } from '../lib/projectTasks';
import type { UiFilters } from '../lib/taskFilters';
import { btn, card, input } from '../lib/ui';
import { TabBarSlot } from './shell/TabBarSlot';
import { SearchBox, TaskFilterBar, type FilterChange, type FilterCounts } from './TaskFilterBar';

/** Id of the "More filters" panel (`aria-controls` of its toggle). */
export const BOARD_MORE_FILTERS_ID = 'board-more-filters';

const searchInput = `${input.replace('block w-full', 'block')} w-[200px] py-[7px] text-[13px]`;
/** The "Agent: all" menu: a native select in the secondary-button look. */
const agentSelect =
  'cursor-pointer rounded-ctl border border-line-input bg-surface px-3 py-[7px] text-[13px] font-medium text-fg hover:bg-bg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent';

/**
 * Board filters (spec 2.3 / 3.1): the search box (`/`) and the "Agent: all" menu in the tab-bar right slot, plus
 * a "More filters" disclosure that opens the rest of the filter bar (milestone, date range, orphaned, needs
 * input, show archived, trash) under the tab bar, so every URL filter stays reachable. The disclosure opens by
 * itself when a deep link activates one of those. `tools` (temporary project tools row) renders inside it.
 */
export function BoardFilters({
  filters,
  counts,
  agents,
  milestones = [],
  onChange,
  trash,
  tools,
}: {
  filters: UiFilters;
  counts: FilterCounts;
  agents: Agent[];
  milestones?: Milestone[];
  onChange: FilterChange;
  trash?: { count: number; open: boolean; onToggle: () => void };
  tools?: ReactNode;
}) {
  const more = moreFiltersCount(filters, trash?.open ?? false);
  const [open, setOpen] = useState(more > 0);
  useEffect(() => {
    if (more > 0) setOpen(true);
  }, [more]);
  const unknownAgent = filters.agent && filters.agent !== 'none' && !agents.some((a) => a.id === filters.agent);

  return (
    <>
      <TabBarSlot>
        <SearchBox value={filters.q} onChange={onChange} className={searchInput} placeholder="Search tasks  /" />
        <select
          aria-label="Agent"
          className={agentSelect}
          value={filters.agent}
          onChange={(e) => onChange({ agent: e.target.value })}
        >
          <option value="">Agent: all</option>
          <option value="none">Agent: unassigned</option>
          {agents.map((a) => (
            <option key={a.id} value={a.id}>
              Agent: {a.name}
            </option>
          ))}
          {unknownAgent && <option value={filters.agent}>Agent: unknown</option>}
        </select>
        <button
          type="button"
          className={btn}
          aria-expanded={open}
          aria-controls={BOARD_MORE_FILTERS_ID}
          onClick={() => setOpen((o) => !o)}
        >
          More filters{more > 0 ? ` · ${more}` : ''}
        </button>
      </TabBarSlot>
      {open && (
        <div id={BOARD_MORE_FILTERS_ID} className={`${card} flex flex-col gap-3 p-3`}>
          <TaskFilterBar
            filters={filters}
            counts={counts}
            agents={agents}
            milestones={milestones}
            onChange={onChange}
            hideStatus
            hideSearch
            hideAgent
            trash={trash}
          />
          {tools && <div className="flex flex-wrap items-center gap-2 border-t border-divider pt-3">{tools}</div>}
        </div>
      )}
    </>
  );
}
