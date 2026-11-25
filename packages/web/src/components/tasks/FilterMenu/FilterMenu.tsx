import { type KeyboardEvent, useId, useMemo, useRef, useState } from 'react';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Checkbox } from '@/components/ui/Checkbox';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/Collapsible';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/Popover';
import {
  buildFilterGroups,
  type FilterChip,
  type FilterGroup,
  type FilterModelInput,
  filterChips,
  filtersToValue,
  flattenRows,
  groupPatch,
  nextRowIndex,
  removeChipPatch,
  toggleOption,
} from '@/lib/filters/filterModel';
import { clearFiltersPatch, type FilterChange } from '@/lib/tasks/taskFilters';
import { FilterRanges } from './FilterRanges';

export type FilterMenuProps = FilterModelInput & { onChange: FilterChange };

/** The model of the menu (groups, value, chips) from the page's filter props; shared by the menu and the chip row. */
export function useFilterModel(input: FilterModelInput) {
  const { filters, counts, agents, milestones, sprints, labels, appTypes, fields, epics, hideStatus, showReview } =
    input;
  return useMemo(() => {
    const groups = buildFilterGroups({
      filters,
      counts,
      agents,
      milestones,
      sprints,
      labels,
      appTypes,
      fields,
      epics,
      hideStatus,
      showReview,
    });
    const value = filtersToValue(filters, groups);
    return { groups, value, chips: filterChips(groups, value, filters, fields) };
  }, [filters, counts, agents, milestones, sprints, labels, appTypes, fields, epics, hideStatus, showReview]);
}

/** The removable chips of the chosen filters and their actions (`FilteredSummary` renders them). */
export function useFilterChips(input: FilterModelInput, onChange: FilterChange) {
  const { value, chips } = useFilterModel(input);
  const { filters } = input;
  return {
    chips,
    remove: (chip: FilterChip) => {
      const patch = removeChipPatch(chip, value, filters);
      if (patch) onChange(patch);
    },
    clearAll: () => onChange(clearFiltersPatch()),
  };
}

function GroupSection({
  group,
  chosen,
  open,
  onOpenChange,
  onToggle,
}: {
  group: FilterGroup;
  chosen: readonly string[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onToggle: (optionId: string) => void;
}) {
  const headingId = useId();
  return (
    <Collapsible open={open} onOpenChange={onOpenChange} className="flex flex-col">
      <CollapsibleTrigger
        data-filter-row=""
        data-group={group.id}
        className="w-full justify-between rounded-ctl px-2 py-1.5 hover:bg-surface-muted"
      >
        <span id={headingId}>
          {group.label}
          {chosen.length > 0 ? ` · ${chosen.length}` : ''}
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent role="group" aria-labelledby={headingId} className="flex flex-col pb-1">
        {group.options.map((o) => {
          const id = `${headingId}-${o.id}`;
          return (
            <label
              key={o.id}
              htmlFor={id}
              className="flex cursor-pointer items-center gap-2 rounded-ctl px-2 py-1 text-[13px] hover:bg-surface-muted"
            >
              <Checkbox
                id={id}
                checked={chosen.includes(o.id)}
                data-filter-row=""
                data-group={group.id}
                data-option={o.id}
                onCheckedChange={() => onToggle(o.id)}
              />
              <span className="min-w-0 flex-1 truncate">{o.label}</span>
              {o.count !== undefined && <span className="text-xs text-muted">{o.count}</span>}
            </label>
          );
        })}
      </CollapsibleContent>
    </Collapsible>
  );
}

/**
 * One filter menu (AWM-614): a trigger with the count of chosen filters, opening a popover of collapsible checkbox
 * groups (status, priority, labels, milestone, sprint, epic, assignee, role, due date, flags, custom fields) with
 * the range inputs below. Arrow keys / Home / End move over the flattened rows (group headers and the options of
 * open groups); Right / Left open / close a focused group. The chosen values live in the URL (`onChange` = the page's
 * filter change) and show as removable chips (`FilteredSummary`); "Clear all" resets every narrowing filter.
 */
export function FilterMenu({ onChange, ...input }: FilterMenuProps) {
  const { groups, value, chips } = useFilterModel(input);
  const { filters, fields } = input;
  const [open, setOpen] = useState(false);
  const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(new Set());
  const listRef = useRef<HTMLDivElement>(null);
  const count = chips.length;

  // A group is open when the user opened it or while it holds a chosen value.
  const effectiveOpen = new Set(
    groups.filter((g) => openGroups.has(g.id) || (value[g.id]?.length ?? 0) > 0).map((g) => g.id),
  );
  const setGroupOpen = (id: string, on: boolean) => {
    const next = new Set(effectiveOpen);
    if (on) next.add(id);
    else next.delete(id);
    setOpenGroups(next);
  };

  const onToggle = (g: FilterGroup, optionId: string) => {
    const patch = groupPatch(filters, g.id, toggleOption(g, value[g.id] ?? [], optionId));
    if (patch) onChange(patch);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const rows = [...(listRef.current?.querySelectorAll<HTMLElement>('[data-filter-row]') ?? [])];
    const active = document.activeElement as HTMLElement | null;
    const at = active ? rows.indexOf(active) : -1;
    if (at < 0 || !active) return;
    if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && active.dataset.group && !active.dataset.option) {
      e.preventDefault();
      setGroupOpen(active.dataset.group, e.key === 'ArrowRight');
      return;
    }
    const next = nextRowIndex(e.key, at, Math.min(rows.length, flattenRows(groups, effectiveOpen).length));
    if (next === null) return;
    e.preventDefault();
    rows[next]?.focus();
  };

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button className="rounded-full" aria-haspopup="dialog">
            Filters
            {count > 0 && (
              <Badge tone="neutral" semantic>
                {count}
              </Badge>
            )}
          </Button>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          aria-label="Filters"
          className="flex max-h-[70vh] w-72 flex-col gap-1 overflow-y-auto p-2"
        >
          <div className="flex items-center justify-between px-2 pb-1">
            <span className="text-xs text-muted">{count === 0 ? 'No filters' : `${count} selected`}</span>
            <Button size="sm" variant="ghost" disabled={count === 0} onClick={() => onChange(clearFiltersPatch())}>
              Clear all
            </Button>
          </div>
          <div ref={listRef} onKeyDown={onKeyDown} className="flex flex-col">
            {groups.map((g) => (
              <GroupSection
                key={g.id}
                group={g}
                chosen={value[g.id] ?? []}
                open={effectiveOpen.has(g.id)}
                onOpenChange={(on) => setGroupOpen(g.id, on)}
                onToggle={(optionId) => onToggle(g, optionId)}
              />
            ))}
          </div>
          <FilterRanges
            from={filters.from}
            to={filters.to}
            fields={fields}
            clauses={filters.fields}
            onChange={onChange}
          />
        </PopoverContent>
      </Popover>
      <span className="sr-only" role="status" aria-live="polite">
        {count === 0 ? 'No filters selected' : `${count} ${count === 1 ? 'filter' : 'filters'} selected`}
      </span>
    </>
  );
}
