import type {
  Agent,
  CustomField,
  Milestone,
  Priority,
  Label as ProjectLabel,
  SprintWithStats,
  Status,
  TaskPageSort,
} from '@awm/shared';
import { fieldRef, isSortableFieldType } from '@awm/shared';
import { SprintSelect } from '@/components/sprints/SprintSelect';
import { FieldFilters } from '@/components/tasks/FieldFilters';
import { SearchBox } from '@/components/tasks/SearchBox';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Label } from '@/components/ui/Label';
import { MultiSelect } from '@/components/ui/MultiSelect';
import { SegmentedControl, type SegmentedOption } from '@/components/ui/SegmentedControl';
import { Select } from '@/components/ui/Select';
import { Toggle } from '@/components/ui/Toggle';
import { Tip } from '@/components/ui/Tooltip';
import { roleFilterOptions } from '@/lib/agents/agentRoles';
import { labelFilterOptions, labelFilterValue, pickLabelFilter } from '@/lib/tasks/labels';
import { PRIORITY_STYLE, priorityOptions } from '@/lib/tasks/priority';
import type { EpicOption } from '@/lib/tasks/projectTasks';
import { statusLabel } from '@/lib/tasks/status';
import {
  clearFiltersPatch,
  type FilterChange,
  type FilterCounts,
  hasActiveFilters,
  hasLabelFilter,
  type UiDueFilter,
  type UiFilters,
} from '@/lib/tasks/taskFilters';
import { showTrashToggle } from '@/lib/tasks/trash';

type StatusTab = 'all' | Status;
const STATUS_TABS: readonly StatusTab[] = ['all', 'todo', 'in_progress', 'blocked', 'in_review', 'done'];

/** Filter-bar select (`padding 7px 10px; 13px`, spec 1.5): as wide as the selected label (V03), at most 224px. */
const FILTER_SELECT = 'w-auto max-w-56 cursor-pointer';
/**
 * The date inputs: 13px text at the regular input padding (the `px-2 py-1.5` they once listed never applied:
 * the base `px-2.5 py-2` came later in the CSS).
 */
/** The date inputs: 13px text at the full field padding (`py-2`, 36.56px tall). */
const DATE_INPUT = 'py-2';

const PRIORITY_FILTER_OPTIONS = priorityOptions();
const ROLE_FILTER_OPTIONS = roleFilterOptions();
const SORT_OPTIONS: { value: TaskPageSort; label: string }[] = [
  { value: 'position', label: 'Sort: board order' },
  { value: 'priority', label: 'Sort: priority' },
  { value: 'due', label: 'Sort: due date' },
];
/** The sort select: the built-in orders plus "Sort: <field name>" per live sortable custom field (position order). */
export function sortOptions(fields: readonly CustomField[] | undefined): { value: TaskPageSort; label: string }[] {
  const sortable = (fields ?? [])
    .filter((f) => !f.archivedAt && isSortableFieldType(f.type))
    .sort((a, b) => a.position - b.position);
  return [...SORT_OPTIONS, ...sortable.map((f) => ({ value: fieldRef(f.id), label: `Sort: ${f.name}` }))];
}
const DUE_OPTIONS: { value: UiDueFilter; label: string }[] = [
  { value: '', label: 'Any due date' },
  { value: 'overdue', label: 'Overdue' },
  { value: 'soon', label: 'Due soon' },
  { value: 'none', label: 'No due date' },
];

/**
 * Filter bar of the project task list (spec 3.10): row 1 = status segmented control with counts (`All 8 · Todo 3
 * ...`) and the outline pills (Orphaned / Needs input, shown when any task qualifies or the toggle is on; "Show
 * archived", which lists archived tasks too; "Epics only", while the project has epics; "Trash N"); row 2 = text
 * search, agent, milestone (when the project has any), sprint (when the project has any or the URL names one), epic (All tasks / Top-level only / each epic; when the project
 * has epics, CONTRACT "Parent tasks (epics)"), priority (multi-select), labels (multi-select with "No labels"; when the project has labels or the URL
 * names one), the assignee's role (when an agent has a role or the URL names one), the due date (any / overdue / due
 * soon / none), the sort (board order / priority / due date), last-updated date range and "Clear filters"
 * (which keeps "Show archived" and the sort). Each live filterable custom field adds a control after the due date (`FieldFilters`).
 * State lives in the URL (see lib/taskFilters). `hideStatus` drops the segmented control (the board's columns are
 * the status filter); `hideSearch` / `hideAgent` drop the search box / agent select (the board shows them in the
 * tab bar); `hideSort` drops the sort (board columns keep board order). The "In review" tab shows with `showReview`
 * (the project's review gate), while tasks are in review, or while it is the filter (CONTRACT "Review gate").
 */
export function TaskFilterBar({
  filters,
  counts,
  agents,
  milestones = [],
  sprints = [],
  labels = [],
  fields,
  epics = [],
  onChange,
  hideStatus = false,
  hideSearch = false,
  hideAgent = false,
  hideSort = false,
  showReview = false,
  trash,
}: {
  filters: UiFilters;
  counts: FilterCounts;
  agents: Agent[];
  /** The project's milestones; the select is shown only when there are any (or the URL names one). */
  milestones?: Milestone[];
  /** The project's sprints; the select is shown only when there are any (or the URL names one). */
  sprints?: SprintWithStats[];
  /** The project's labels; the multi-select is shown only when there are any (or the URL names one). */
  labels?: ProjectLabel[];
  /** The project's custom fields (`undefined` while loading); each live filterable one gets a control. */
  fields?: readonly CustomField[];
  /** The project's epics; the "Epic" select and "Epics only" are shown only when there are any (or the URL names one). */
  epics?: EpicOption[];
  onChange: FilterChange;
  hideStatus?: boolean;
  hideSearch?: boolean;
  hideAgent?: boolean;
  hideSort?: boolean;
  /** The project has the review gate on: always offer the "In review" tab. */
  showReview?: boolean;
  /** "Trash N" toggle at the end of the pills (CONTRACT "Soft delete"); shown while n > 0 or open. */
  trash?: { count: number; open: boolean; onToggle: () => void };
}) {
  const active = hasActiveFilters(filters);
  const unknownAgent = filters.agent && filters.agent !== 'none' && !agents.some((a) => a.id === filters.agent);
  const unknownMilestone =
    filters.milestone && filters.milestone !== 'none' && !milestones.some((m) => m.id === filters.milestone);
  const unknownEpic = filters.parent && filters.parent !== 'none' && !epics.some((e) => e.id === filters.parent);
  const epicOptions = [
    { value: '', label: 'All tasks' },
    { value: 'none', label: 'Top-level only' },
    ...epics.map((e) => ({ value: e.id, label: `Epic: ${e.title}` })),
    ...(unknownEpic ? [{ value: filters.parent, label: 'Unknown epic' }] : []),
  ];
  const reviewTab = showReview || (counts.in_review ?? 0) > 0 || filters.status === 'in_review';
  const statusOptions: SegmentedOption<StatusTab>[] = STATUS_TABS.filter((s) => s !== 'in_review' || reviewTab).map(
    (s) => ({
      id: s,
      label: `${s === 'all' ? 'All' : statusLabel(s)} ${counts[s] ?? 0}`,
    }),
  );
  const agentOptions = [
    { value: '', label: 'All agents' },
    { value: 'none', label: 'Unassigned' },
    ...agents.map((a) => ({ value: a.id, label: a.name })),
    ...(unknownAgent ? [{ value: filters.agent, label: 'Unknown agent' }] : []),
  ];
  const milestoneOptions = [
    { value: '', label: 'All milestones' },
    { value: 'none', label: 'No milestone' },
    ...milestones.map((m) => ({ value: m.id, label: m.name })),
    ...(unknownMilestone ? [{ value: filters.milestone, label: 'Unknown milestone' }] : []),
  ];

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        {!hideStatus && (
          <SegmentedControl
            options={statusOptions}
            value={filters.status ?? 'all'}
            onChange={(s) => onChange({ status: s === 'all' ? null : s })}
            aria-label="Task status"
          />
        )}
        {(counts.orphaned > 0 || filters.orphaned) && (
          <Tip content="Open tasks whose agent stopped responding">
            <Toggle pressed={filters.orphaned} onPressedChange={(on) => onChange({ orphaned: on })}>
              Orphaned {counts.orphaned}
            </Toggle>
          </Tip>
        )}
        {(counts.needsInput > 0 || filters.needsInput) && (
          <Tip content="Tasks with open questions to you">
            <Toggle tone="purple" pressed={filters.needsInput} onPressedChange={(on) => onChange({ needsInput: on })}>
              Needs input {counts.needsInput}
            </Toggle>
          </Tip>
        )}
        {(epics.length > 0 || filters.epic) && (
          <Tip content="Only tasks with child tasks (epics)">
            <Toggle pressed={filters.epic} onPressedChange={(on) => onChange({ epic: on })}>
              Epics only
            </Toggle>
          </Tip>
        )}
        <Tip content="Also list archived tasks (done tasks hidden after some days, or with Archive done)">
          <Toggle pressed={filters.archived} onPressedChange={(on) => onChange({ archived: on })}>
            Show archived{filters.archived ? ` ${counts.archived}` : ''}
          </Toggle>
        </Tip>
        {trash && showTrashToggle(trash.count, trash.open) && (
          <Tip content="Deleted tasks and subtasks; restore them from here">
            <Toggle pressed={trash.open} onPressedChange={trash.onToggle}>
              Trash {trash.count}
            </Toggle>
          </Tip>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {!hideAgent && (
          <Select
            aria-label="Agent"
            size="sm"
            className={FILTER_SELECT}
            fit="content"
            value={filters.agent}
            onValueChange={(agent) => onChange({ agent })}
            options={agentOptions}
          />
        )}
        {(milestones.length > 0 || filters.milestone) && (
          <Select
            aria-label="Milestone"
            size="sm"
            className={FILTER_SELECT}
            fit="content"
            value={filters.milestone}
            onValueChange={(milestone) => onChange({ milestone })}
            options={milestoneOptions}
          />
        )}
        {(sprints.length > 0 || filters.sprint) && (
          <SprintSelect
            mode="filter"
            aria-label="Sprint"
            size="sm"
            className={FILTER_SELECT}
            sprints={sprints}
            value={filters.sprint}
            onValueChange={(sprint) => onChange({ sprint })}
          />
        )}
        {(epics.length > 0 || filters.parent) && (
          <Select
            aria-label="Epic"
            size="sm"
            className={FILTER_SELECT}
            fit="content"
            value={filters.parent}
            onValueChange={(parent) => onChange({ parent })}
            options={epicOptions}
          />
        )}
        <MultiSelect
          aria-label="Priority"
          size="sm"
          className={FILTER_SELECT}
          value={filters.priority}
          onValueChange={(priority) => onChange({ priority: priority as Priority[] })}
          options={PRIORITY_FILTER_OPTIONS}
          placeholder="All priorities"
          summary={(picked) => `Priority: ${picked.map((o) => PRIORITY_STYLE[o.value as Priority].short).join(', ')}`}
        />
        {(labels.length > 0 || hasLabelFilter(filters.label)) && (
          <MultiSelect
            aria-label="Labels"
            size="sm"
            className={FILTER_SELECT}
            value={labelFilterValue(filters.label)}
            onValueChange={(next) => onChange({ label: pickLabelFilter(filters.label, next) })}
            options={labelFilterOptions(labels, filters.label)}
            placeholder="All labels"
            summary={(picked) =>
              filters.label === 'none' ? 'No labels' : `Labels: ${picked.map((o) => o.textValue).join(', ')}`
            }
          />
        )}
        <Select
          aria-label="Due"
          size="sm"
          className={FILTER_SELECT}
          fit="content"
          value={filters.due}
          onValueChange={(due) => onChange({ due })}
          options={DUE_OPTIONS}
        />
        {!hideSort && (
          <Select
            aria-label="Sort"
            size="sm"
            className={FILTER_SELECT}
            fit="content"
            value={filters.sort}
            onValueChange={(sort) => onChange({ sort })}
            options={sortOptions(fields)}
          />
        )}
        {!hideSearch && <SearchBox value={filters.q} onChange={onChange} />}
        {(agents.some((a) => a.role) || filters.role) && (
          <Select
            aria-label="Role"
            size="sm"
            className={FILTER_SELECT}
            fit="content"
            value={filters.role}
            onValueChange={(role) => onChange({ role })}
            options={ROLE_FILTER_OPTIONS}
          />
        )}
        <FieldFilters fields={fields} clauses={filters.fields} onChange={onChange} />
        <span className="inline-flex items-center gap-2">
          <Label variant="inline">
            Updated
            <Input
              size="sm"
              inline
              type="date"
              aria-label="Updated from"
              className={DATE_INPUT}
              value={filters.from}
              max={filters.to || undefined}
              onChange={(e) => onChange({ from: e.target.value })}
            />
          </Label>
          <Label variant="inline">
            to
            <Input
              size="sm"
              inline
              type="date"
              aria-label="Updated to"
              className={DATE_INPUT}
              value={filters.to}
              min={filters.from || undefined}
              onChange={(e) => onChange({ to: e.target.value })}
            />
          </Label>
        </span>
        {active && <Button onClick={() => onChange(clearFiltersPatch())}>Clear filters</Button>}
      </div>
    </div>
  );
}
