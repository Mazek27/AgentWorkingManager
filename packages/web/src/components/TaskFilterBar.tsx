import { useEffect, useRef, useState } from 'react';
import { TASK_FILTER_Q_MAX } from '@awm/shared';
import type { Agent, Milestone, Status } from '@awm/shared';
import { useDebouncedValue } from '../hooks/useDebouncedValue';
import { statusLabel } from '../lib/format';
import { EMPTY_FILTERS, hasActiveFilters, type UiFilters } from '../lib/taskFilters';
import { showTrashToggle } from '../lib/trash';
import { btn, input } from '../lib/ui';
import { OutlinePill } from './ui/OutlinePill';
import { SegmentedControl, type SegmentedOption } from './ui/SegmentedControl';

/** `archived`: archived tasks in the fetched list (only fetched while "Show archived" is on). */
export type FilterCounts = Record<'all' | Status, number> & { orphaned: number; needsInput: number; archived: number };

/** `replace` = rewrite the current history entry (search typing) instead of pushing a new one. */
export type FilterChange = (patch: Partial<UiFilters>, opts?: { replace?: boolean }) => void;

type StatusTab = 'all' | Status;
const STATUS_TABS: readonly StatusTab[] = ['all', 'todo', 'in_progress', 'blocked', 'done'];

/** Filter-bar input (`padding 7px 10px; 13px`, spec 1.5). */
const filterInput = `${input.replace('block w-full', 'block')} py-[7px] text-[13px]`;
/** The date inputs are a touch tighter (`6px 8px`). */
const dateInput = `${input.replace('block w-full', 'block')} px-2 py-1.5 text-[13px]`;

/** Id of the search box (focused by the `/` shortcut). */
export const TASK_SEARCH_ID = 'task-search';

/** Search box: local text, written to the URL 250 ms after the last keystroke (replace, not push). */
export function SearchBox({
  value,
  onChange,
  className = `${filterInput} min-w-0 flex-[1_1_200px]`,
  placeholder = 'Search tasks  /',
}: {
  value: string;
  onChange: FilterChange;
  className?: string;
  placeholder?: string;
}) {
  const [text, setText] = useState(value);
  const [synced, setSynced] = useState(value);
  // The URL changed from elsewhere (Clear, Back/Forward): show it (keeps a trailing space being typed).
  if (value !== synced) {
    setSynced(value);
    if (value.trim() !== text.trim()) setText(value);
  }
  const debounced = useDebouncedValue(text, 250);
  const latest = useRef({ value, onChange });
  latest.current = { value, onChange };
  useEffect(() => {
    // Only on a new debounced value, so Back/Forward is never overwritten by stale typing.
    if (debounced.trim() !== latest.current.value.trim()) latest.current.onChange({ q: debounced }, { replace: true });
  }, [debounced]);

  return (
    <input
      id={TASK_SEARCH_ID}
      type="search"
      aria-label="Search tasks"
      placeholder={placeholder}
      className={className}
      maxLength={TASK_FILTER_Q_MAX}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        // First Esc clears the text, the next one leaves the box (so j / k work again).
        if (text) {
          setText('');
          onChange({ q: '' }, { replace: true });
        } else e.currentTarget.blur();
      }}
    />
  );
}

/**
 * Filter bar of the project task list (spec 3.10): row 1 = status segmented control with counts (`All 8 · Todo 3
 * ...`) and the outline pills (Orphaned / Needs input, shown when any task qualifies or the toggle is on; "Show
 * archived", which lists archived tasks too; "Trash N"); row 2 = text search, agent, milestone (when the project
 * has any), last-updated date range and "Clear filters" (which keeps "Show archived").
 * State lives in the URL (see lib/taskFilters). `hideStatus` drops the segmented control (the board's columns are
 * the status filter); `hideSearch` / `hideAgent` drop the search box / agent select (the board shows them in the
 * tab bar).
 */
export function TaskFilterBar({
  filters,
  counts,
  agents,
  milestones = [],
  onChange,
  hideStatus = false,
  hideSearch = false,
  hideAgent = false,
  trash,
}: {
  filters: UiFilters;
  counts: FilterCounts;
  agents: Agent[];
  /** The project's milestones; the select is shown only when there are any (or the URL names one). */
  milestones?: Milestone[];
  onChange: FilterChange;
  hideStatus?: boolean;
  hideSearch?: boolean;
  hideAgent?: boolean;
  /** "Trash N" toggle at the end of the pills (CONTRACT "Soft delete"); shown while n > 0 or open. */
  trash?: { count: number; open: boolean; onToggle: () => void };
}) {
  const active = hasActiveFilters(filters);
  const unknownAgent = filters.agent && filters.agent !== 'none' && !agents.some((a) => a.id === filters.agent);
  const unknownMilestone =
    filters.milestone && filters.milestone !== 'none' && !milestones.some((m) => m.id === filters.milestone);
  const statusOptions: SegmentedOption<StatusTab>[] = STATUS_TABS.map((s) => ({
    id: s,
    label: `${s === 'all' ? 'All' : statusLabel(s)} ${counts[s]}`,
  }));

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        {!hideStatus && (
          <SegmentedControl
            options={statusOptions}
            value={filters.status ?? 'all'}
            onChange={(s) => onChange({ status: s === 'all' ? null : s })}
            aria-label="Task status"
          />
        )}
        <div className="flex flex-wrap gap-1.5">
          {(counts.orphaned > 0 || filters.orphaned) && (
            <OutlinePill
              active={filters.orphaned}
              onClick={() => onChange({ orphaned: !filters.orphaned })}
              title="Open tasks whose agent stopped responding"
            >
              Orphaned {counts.orphaned}
            </OutlinePill>
          )}
          {(counts.needsInput > 0 || filters.needsInput) && (
            <OutlinePill
              tone="purple"
              active={filters.needsInput}
              onClick={() => onChange({ needsInput: !filters.needsInput })}
              title="Tasks with open questions to you"
            >
              Needs input {counts.needsInput}
            </OutlinePill>
          )}
          <OutlinePill
            active={filters.archived}
            onClick={() => onChange({ archived: !filters.archived })}
            title="Also list archived tasks (done tasks hidden after some days, or with Archive done)"
          >
            Show archived{filters.archived ? ` ${counts.archived}` : ''}
          </OutlinePill>
          {trash && showTrashToggle(trash.count, trash.open) && (
            <OutlinePill active={trash.open} onClick={trash.onToggle} title="Deleted tasks and subtasks; restore them from here">
              Trash {trash.count}
            </OutlinePill>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {!hideSearch && <SearchBox value={filters.q} onChange={onChange} />}
        {!hideAgent && (
          <select
            aria-label="Agent"
            className={`${filterInput} max-w-48 cursor-pointer`}
            value={filters.agent}
            onChange={(e) => onChange({ agent: e.target.value })}
          >
            <option value="">All agents</option>
            <option value="none">Unassigned</option>
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
            {unknownAgent && <option value={filters.agent}>Unknown agent</option>}
          </select>
        )}
        {(milestones.length > 0 || filters.milestone) && (
          <select
            aria-label="Milestone"
            className={`${filterInput} max-w-48 cursor-pointer`}
            value={filters.milestone}
            onChange={(e) => onChange({ milestone: e.target.value })}
          >
            <option value="">All milestones</option>
            <option value="none">No milestone</option>
            {milestones.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
            {unknownMilestone && <option value={filters.milestone}>Unknown milestone</option>}
          </select>
        )}
        <label className="flex items-center gap-1.5 text-[13px] text-muted">
          Updated
          <input
            type="date"
            aria-label="Updated from"
            className={dateInput}
            value={filters.from}
            max={filters.to || undefined}
            onChange={(e) => onChange({ from: e.target.value })}
          />
        </label>
        <label className="flex items-center gap-1.5 text-[13px] text-muted">
          to
          <input
            type="date"
            aria-label="Updated to"
            className={dateInput}
            value={filters.to}
            min={filters.from || undefined}
            onChange={(e) => onChange({ to: e.target.value })}
          />
        </label>
        {active && (
          <button type="button" className={btn} onClick={() => onChange({ ...EMPTY_FILTERS, archived: filters.archived })}>
            Clear filters
          </button>
        )}
      </div>
    </div>
  );
}