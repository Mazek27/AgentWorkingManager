import { GroupSelect } from '@/components/board/GroupSelect';
import { TabBarSlot } from '@/components/shell/TabBarSlot';
import { SprintProgressChip } from '@/components/sprints/SprintProgressChip';
import { FilterMenu, type FilterMenuProps } from '@/components/tasks/FilterMenu';
import { SearchBox } from '@/components/tasks/SearchBox';
import { Toggle } from '@/components/ui/Toggle';
import { Tip } from '@/components/ui/Tooltip';
import { todayLocal } from '@/lib/sprints/sprints';
import { showTrashToggle } from '@/lib/tasks/trash';

/**
 * Board filters (spec 2.3 / 3.1), all in the tab-bar right slot: the search box (`/`), the one filter menu (every
 * URL filter; the chosen values show as chips above the columns), the "Group: none" menu and the trash toggle. No
 * status group and no sort (the columns are the status, they keep board order).
 */
export function BoardFilters({
  trash,
  ...menu
}: Omit<FilterMenuProps, 'hideStatus'> & {
  trash?: { count: number; open: boolean; onToggle: () => void };
}) {
  const { filters, sprints = [], fields, onChange } = menu;
  // The sprint the filter names (`active` follows whichever sprint is active): its progress shows in the tab bar.
  const chipSprint =
    filters.sprint === 'active'
      ? sprints.find((s) => s.state === 'active')
      : filters.sprint && filters.sprint !== 'none'
        ? sprints.find((s) => s.id === filters.sprint)
        : undefined;

  return (
    <TabBarSlot>
      {chipSprint && <SprintProgressChip sprint={chipSprint} today={todayLocal()} />}
      <SearchBox value={filters.q} onChange={onChange} className="w-[200px] max-md:min-w-[150px] max-md:flex-1" />
      <FilterMenu {...menu} hideStatus />
      <div className="max-md:hidden">
        <GroupSelect value={filters.group} onChange={(group) => onChange({ group })} fields={fields} hasSprints={sprints.length > 0} />
      </div>
      {trash && showTrashToggle(trash.count, trash.open) && (
        <div className="max-md:hidden">
          <Tip content="Deleted tasks and subtasks; restore them from here">
            <Toggle pressed={trash.open} onPressedChange={trash.onToggle}>
              Trash {trash.count}
            </Toggle>
          </Tip>
        </div>
      )}
    </TabBarSlot>
  );
}
