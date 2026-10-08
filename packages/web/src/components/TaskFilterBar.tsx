import { useEffect, useRef, useState } from 'react';
import { TASK_FILTER_Q_MAX } from '@awm/shared';
import type { Agent, Milestone, Status } from '@awm/shared';
import { useDebouncedValue } from '../hooks/useDebouncedValue';
import { statusLabel } from '../lib/format';
import { EMPTY_FILTERS, hasActiveFilters, type UiFilters } from '../lib/taskFilters';
import { showTrashToggle, trashLabel } from '../lib/trash';
import { btn, input } from '../lib/ui';

/** `archived`: archived tasks in the fetched list (only fetched while "Show archived" is on). */
export type FilterCounts = Record<'all' | Status, number> & { orphaned: number; needsInput: number; archived: number };

/** `replace` = rewrite the current history entry (search typing) instead of pushing a new one. */
export type FilterChange = (patch: Partial<UiFilters>, opts?: { replace?: boolean }) => void;

const STATUS_TABS: Array<'all' | Status> = ['all', 'todo', 'in_progress', 'blocked', 'done'];

const pill = (active: boolean) =>
  `rounded-md px-2.5 py-1 text-sm ${active ? 'bg-slate-900 text-white dark:bg-zinc-100 dark:text-zinc-900' : 'text-slate-600 hover:bg-slate-200 dark:text-zinc-400 dark:hover:bg-zinc-800'}`;

const smallInput = input.replace('block w-full', 'block');

/** Id of the search box (focused by the `/` shortcut). */
export const TASK_SEARCH_ID = 'task-search';

/** Search box: local text, written to the URL 250 ms after the last keystroke (replace, not push). */
export function SearchBox({
  value,
  onChange,
  className = `${smallInput} min-w-0 flex-1 basis-48`,
  placeholder = 'Search tasks (/)',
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
 * Filter bar of the project task list: status tabs (+ Orphaned / Needs input toggles, shown when any task
 * qualifies or the toggle is on), "Show archived" (lists archived tasks too), text search, agent, milestone, last-updated
 * date range and Clear (which keeps "Show archived").
 * State lives in the URL (see lib/taskFilters). `hideStatus` drops the status tabs (the board's columns are the
 * status filter); `hideSearch` / `hideAgent` drop the search box / agent select (the board shows them in the tab bar).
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
  /** "Trash (n)" toggle at the end of the row (CONTRACT "Soft delete"); shown while n > 0 or open. */
  trash?: { count: number; open: boolean; onToggle: () => void };
}) {
  const active = hasActiveFilters(filters);
  const unknownAgent = filters.agent && filters.agent !== 'none' && !agents.some((a) => a.id === filters.agent);
  const unknownMilestone =
    filters.milestone && filters.milestone !== 'none' && !milestones.some((m) => m.id === filters.milestone);

  return (
    <div className="mb-3 space-y-2">
      <div className="flex flex-wrap items-center gap-1">
        {!hideStatus && (
          <div className="flex flex-wrap gap-1" role="tablist" aria-label="Task status">
            {STATUS_TABS.map((s) => {
              const selected = (filters.status ?? 'all') === s;
              return (
                <button
                  key={s}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => onChange({ status: s === 'all' ? null : s })}
                  className={pill(selected)}
                >
                  {s === 'all' ? 'All' : statusLabel(s)} <span className="opacity-60">{counts[s]}</span>
                </button>
              );
            })}
          </div>
        )}
        {(counts.orphaned > 0 || filters.orphaned) && (
          <button
            type="button"
            aria-pressed={filters.orphaned}
            onClick={() => onChange({ orphaned: !filters.orphaned })}
            className={pill(filters.orphaned)}
            title="Open tasks whose agent stopped responding"
          >
            Orphaned <span className="opacity-60">{counts.orphaned}</span>
          </button>
        )}
        {(counts.needsInput > 0 || filters.needsInput) && (
          <button
            type="button"
            aria-pressed={filters.needsInput}
            onClick={() => onChange({ needsInput: !filters.needsInput })}
            className={pill(filters.needsInput)}
            title="Tasks with open questions to you"
          >
            Needs input <span className="opacity-60">{counts.needsInput}</span>
          </button>
        )}
        <button
          type="button"
          aria-pressed={filters.archived}
          onClick={() => onChange({ archived: !filters.archived })}
          className={pill(filters.archived)}
          title="Also list archived tasks (done tasks hidden after some days, or with Archive done)"
        >
          Show archived{filters.archived && <span className="opacity-60"> {counts.archived}</span>}
        </button>
        {trash && showTrashToggle(trash.count, trash.open) && (
          <button
            type="button"
            aria-pressed={trash.open}
            onClick={trash.onToggle}
            className={pill(trash.open)}
            title="Deleted tasks and subtasks; restore them from here"
          >
            {trashLabel(trash.count)}
          </button>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {!hideSearch && <SearchBox value={filters.q} onChange={onChange} />}
        {!hideAgent && (
          <select
            aria-label="Agent"
            className={`${smallInput} max-w-48`}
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
            className={`${smallInput} max-w-48`}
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
        <label className="flex items-center gap-1 text-xs text-slate-500 dark:text-zinc-400">
          Updated
          <input
            type="date"
            aria-label="Updated from"
            className={smallInput}
            value={filters.from}
            max={filters.to || undefined}
            onChange={(e) => onChange({ from: e.target.value })}
          />
        </label>
        <label className="flex items-center gap-1 text-xs text-slate-500 dark:text-zinc-400">
          to
          <input
            type="date"
            aria-label="Updated to"
            className={smallInput}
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
