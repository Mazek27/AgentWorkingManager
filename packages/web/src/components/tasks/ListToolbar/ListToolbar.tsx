import { FilterMenu, type FilterMenuProps } from '@/components/tasks/FilterMenu';
import { SearchBox } from '@/components/tasks/SearchBox';
import { Select } from '@/components/ui/Select';
import { Toggle } from '@/components/ui/Toggle';
import { Tip } from '@/components/ui/Tooltip';
import { sortOptions } from '@/lib/filters/filterModel';
import { showTrashToggle } from '@/lib/tasks/trash';

/**
 * Toolbar of the project task list: the search box, the one filter menu (`FilterMenu`; its chosen values show as
 * chips under the bar), the sort and the "Trash N" toggle (CONTRACT "Soft delete"; shown while n > 0 or open).
 */
export function ListToolbar({
  trash,
  ...menu
}: FilterMenuProps & {
  trash?: { count: number; open: boolean; onToggle: () => void };
}) {
  const { filters, fields, onChange } = menu;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <SearchBox value={filters.q} onChange={onChange} />
      <FilterMenu {...menu} />
      <Select
        aria-label="Sort"
        size="sm"
        className="w-auto max-w-56 cursor-pointer"
        fit="content"
        value={filters.sort}
        onValueChange={(sort) => onChange({ sort })}
        options={sortOptions(fields)}
      />
      {trash && showTrashToggle(trash.count, trash.open) && (
        <Tip content="Deleted tasks and subtasks; restore them from here">
          <Toggle pressed={trash.open} onPressedChange={trash.onToggle}>
            Trash {trash.count}
          </Toggle>
        </Tip>
      )}
    </div>
  );
}
