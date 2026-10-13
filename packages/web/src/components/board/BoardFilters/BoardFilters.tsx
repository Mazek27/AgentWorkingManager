import { useEffect, useState } from 'react';
import type { Agent, CustomField, Label, Milestone } from '@awm/shared';
import { GroupSelect } from '@/components/board/GroupSelect';
import { moreFiltersCount, type EpicOption } from '@/lib/tasks/projectTasks';
import type { FilterChange, FilterCounts, UiFilters } from '@/lib/tasks/taskFilters';
import { TabBarSlot } from '@/components/shell/TabBarSlot';
import { SearchBox } from '@/components/tasks/SearchBox';
import { TaskFilterBar } from '@/components/tasks/TaskFilterBar';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Select } from '@/components/ui/Select';

/** Id of the "More filters" panel (`aria-controls` of its toggle). */
export const BOARD_MORE_FILTERS_ID = 'board-more-filters';

/**
 * Board filters (spec 2.3 / 3.1): the search box (`/`), the "Agent: all" and "Group: none" menus (Selects in the
 * secondary-button look) in the tab-bar right slot, plus a "More filters" disclosure that opens the rest of the filter bar
 * (milestone, epic, priority, labels, role, custom fields, date range, orphaned, needs input, show archived, trash; no sort: the columns keep board
 * order) under the tab bar, so every URL filter stays
 * reachable. The disclosure opens by itself when a deep link activates one of those.
 */
export function BoardFilters({
  filters,
  counts,
  agents,
  milestones = [],
  labels = [],
  fields,
  epics = [],
  onChange,
  trash,
}: {
  filters: UiFilters;
  counts: FilterCounts;
  agents: Agent[];
  milestones?: Milestone[];
  labels?: Label[];
  fields?: readonly CustomField[];
  epics?: EpicOption[];
  onChange: FilterChange;
  trash?: { count: number; open: boolean; onToggle: () => void };
}) {
  const more = moreFiltersCount(filters, trash?.open ?? false);
  const [open, setOpen] = useState(more > 0);
  useEffect(() => {
    if (more > 0) setOpen(true);
  }, [more]);
  const unknownAgent = filters.agent && filters.agent !== 'none' && !agents.some((a) => a.id === filters.agent);
  const agentOptions = [
    { value: '', label: 'Agent: all' },
    { value: 'none', label: 'Agent: unassigned' },
    ...agents.map((a) => ({ value: a.id, label: `Agent: ${a.name}` })),
    ...(unknownAgent ? [{ value: filters.agent, label: 'Agent: unknown' }] : []),
  ];

  return (
    <>
      <TabBarSlot>
        <SearchBox value={filters.q} onChange={onChange} className="w-[200px]" placeholder="Search tasks  /" />
        <Select
          aria-label="Agent"
          variant="button"
          value={filters.agent}
          onValueChange={(agent) => onChange({ agent })}
          options={agentOptions}
        />
        <GroupSelect value={filters.group} onChange={(group) => onChange({ group })} fields={fields} />
        <Button aria-expanded={open} aria-controls={BOARD_MORE_FILTERS_ID} onClick={() => setOpen((o) => !o)}>
          More filters{more > 0 ? ` · ${more}` : ''}
        </Button>
      </TabBarSlot>
      {open && (
        <Card id={BOARD_MORE_FILTERS_ID} className="flex flex-col gap-3 p-3">
          <TaskFilterBar
            filters={filters}
            counts={counts}
            agents={agents}
            milestones={milestones}
            labels={labels}
            fields={fields}
            epics={epics}
            onChange={onChange}
            hideStatus
            hideSearch
            hideAgent
            hideSort
            trash={trash}
          />
        </Card>
      )}
    </>
  );
}
