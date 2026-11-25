import type {
  AgentRole,
  BoardGrouping,
  CustomField,
  FieldFilterClause,
  Priority,
  Status,
  TaskFilter,
  TaskListView,
  TaskPageSort,
} from '@awm/shared';
import {
  AGENT_ROLES,
  BoardGroupingSchema,
  encodeFieldFilters,
  fieldRefId,
  isFieldRef,
  isGroupableFieldType,
  isSortableFieldType,
  MAX_LABELS_PER_TASK,
  PRIORITIES,
  parseFieldFilters,
  STATUSES,
  TASK_FILTER_Q_MAX,
} from '@awm/shared';
import { localToday } from './dueDate';
import type { TaskPageFilter } from './taskPages';

/** Id of the task search box. */
export const TASK_SEARCH_ID = 'task-search';

/**
 * Project page filter state, kept in the URL query string (CONTRACT "Task list filters"):
 * `status`, `q`, `agent` (id or `none`), `milestone` (id or `none`), `sprint` (id, `active` = the active sprint, or `none` = backlog; CONTRACT "Sprints"), `priority` (comma list, `p0,p1`), `label`
 * (comma list of label ids, or `none`), `role` (the assigned agent's role, CONTRACT "Agent roles"), `from` / `to`
 * (local `YYYY-MM-DD`, inclusive), `parent` (an epic's id: its direct child tasks, or `none`: top-level tasks),
 * `epic=1` (only tasks with child tasks, CONTRACT "Parent tasks (epics)"), `due` (`overdue` / `soon` / `none`, judged
 * against the viewer's local day, sent as `today`; CONTRACT "Due dates"), `orphaned=1` and `needsInput=1` all go to the server (the last two only to the paged
 * list, CONTRACT "Pagination"); `fields` (`<fieldId>:<expr>;...`, CONTRACT "Custom fields") filters by custom field values;
 * `archived=1` also lists archived tasks (`includeArchived`, CONTRACT "Archiving") and
 * `sort=priority` / `sort=due` order the List by priority / due date first (paged list only). `group=agent|priority|label|milestone|sprint|field:<fieldId>`
 * groups the Board into swimlanes (client-side only, never sent to the API). All three are view options, not filters.
 */
export interface UiFilters {
  status: Status | null;
  q: string;
  agent: string;
  /** A milestone id, `none` (tasks without one) or '' (all). */
  milestone: string;
  /** A sprint id, `active` (the active sprint, whichever it is), `none` (backlog) or '' (all). */
  sprint: string;
  /** Priorities to show (OR within the list); [] = all. */
  priority: Priority[];
  /** Label ids (tasks carrying any of them), `none` (tasks without labels) or [] (all). */
  label: string[] | 'none';
  /** App type ids (effective type, any of them), `none` (untyped) or [] (all). */
  appType: string[] | 'none';
  /** Only tasks whose assigned agent has this role; '' = all. */
  role: AgentRole | '';
  /** Due-date filter: overdue / due soon / without a due date; '' = all. */
  due: UiDueFilter;
  from: string;
  to: string;
  /** Custom field clauses (ANDed, at most FIELD_FILTER_MAX); [] = none. */
  fields: FieldFilterClause[];
  /** An epic's id (its direct child tasks), `none` (top-level tasks) or '' (all). */
  parent: string;
  /** Only epics (tasks with live child tasks). */
  epic: boolean;
  orphaned: boolean;
  needsInput: boolean;
  /** Show archived tasks too. */
  archived: boolean;
  /** List order: board order (`position`, the default), `priority` first, `due` date first or `field:<fieldId>` (a custom field). */
  sort: TaskPageSort;
  /** Board swimlane grouping (a built-in group or `field:<fieldId>`); `none` = no lanes. A view option: the List ignores it. */
  group: BoardGrouping;
}

/** The List / Board due-date filter values (the server also knows `any`, unused by the UI). */
export const UI_DUE_FILTERS = ['overdue', 'soon', 'none'] as const;
export type UiDueFilter = (typeof UI_DUE_FILTERS)[number] | '';

/** `archived`: archived tasks in the fetched list (only fetched while "Show archived" is on). */
export type FilterCounts = Record<'all' | Exclude<Status, 'in_review'>, number> & {
  /** Tasks in review (CONTRACT "Review gate"); missing = 0. */
  in_review?: number;
  orphaned: number;
  needsInput: number;
  archived: number;
};

/** `replace` = rewrite the current history entry (search typing) instead of pushing a new one. */
export type FilterChange = (patch: Partial<UiFilters>, opts?: { replace?: boolean }) => void;

export const EMPTY_FILTERS: UiFilters = {
  status: null,
  q: '',
  agent: '',
  milestone: '',
  sprint: '',
  priority: [],
  label: [],
  appType: [],
  role: '',
  due: '',
  from: '',
  to: '',
  fields: [],
  parent: '',
  epic: false,
  orphaned: false,
  needsInput: false,
  archived: false,
  sort: 'position',
  group: 'none',
};

/** Every URL param the List / Board filters own (others in the query string are kept). */
export const FILTER_PARAMS = [
  'status',
  'q',
  'agent',
  'milestone',
  'sprint',
  'priority',
  'label',
  'appType',
  'role',
  'from',
  'to',
  'fields',
  'orphaned',
  'needsInput',
  'archived',
  'parent',
  'epic',
  'due',
  'sort',
  'group',
] as const;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const isStatus = (v: string | null): v is Status => v !== null && (STATUSES as readonly string[]).includes(v);
const dateOrEmpty = (v: string | null) => (v && DATE_RE.test(v) && !Number.isNaN(Date.parse(v)) ? v : '');
const dueOrEmpty = (v: string | null): UiDueFilter =>
  v !== null && (UI_DUE_FILTERS as readonly string[]).includes(v) ? (v as UiDueFilter) : '';
const sortOf = (v: string | null): TaskPageSort =>
  v === 'priority' || v === 'due' ? v : isFieldRef(v) ? v : 'position';

/**
 * The sort that is actually applied: a `field:<id>` sort whose field is unknown, archived or of a type that cannot be
 * ordered (multi_choice) falls back to board order (CONTRACT "Custom fields", "Sort and group by a field").
 * `fields` undefined = still loading: the field sort is kept (the caller holds the request back).
 */
export function effectiveSort(sort: TaskPageSort, fields: readonly CustomField[] | undefined): TaskPageSort {
  const id = fieldRefId(sort);
  if (id === null || fields === undefined) return sort;
  const field = fields.find((f) => f.id === id);
  return field && !field.archivedAt && isSortableFieldType(field.type) ? sort : 'position';
}

/**
 * The Board grouping that is actually applied: a `field:<id>` grouping whose field is unknown, archived or not a
 * choice / boolean field (`GROUPABLE_FIELD_TYPES`) falls back to `none` (CONTRACT "Custom fields", "Sort and group by
 * a field"). `fields` undefined = still loading: the field grouping is kept (the Board waits for the definitions).
 */
export function effectiveGroup(group: BoardGrouping, fields: readonly CustomField[] | undefined): BoardGrouping {
  const id = fieldRefId(group);
  if (id === null || fields === undefined) return group;
  const field = fields.find((f) => f.id === id);
  return field && !field.archivedAt && isGroupableFieldType(field.type) ? group : 'none';
}
const isPriority = (v: string): v is Priority => (PRIORITIES as readonly string[]).includes(v);
const roleOrEmpty = (v: string | null): AgentRole | '' =>
  v !== null && (AGENT_ROLES as readonly string[]).includes(v.trim()) ? (v.trim() as AgentRole) : '';
/** `p0,p1` -> the known priorities, deduplicated, in URL order (unknown values are ignored). */
const priorityList = (v: string | null): Priority[] => [
  ...new Set(
    (v ?? '')
      .split(',')
      .map((p) => p.trim())
      .filter(isPriority),
  ),
];

/**
 * `label=none` -> `none`; `label=<id>,<id>` -> the ids, deduplicated, at most MAX_LABELS_PER_TASK (a `none` mixed in
 * is dropped, so the server never sees the invalid mix).
 */
export function labelFilter(v: string | null): string[] | 'none' {
  const parts = [
    ...new Set(
      (v ?? '')
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean),
    ),
  ];
  if (parts.length === 1 && parts[0] === 'none') return 'none';
  return parts.filter((p) => p !== 'none').slice(0, MAX_LABELS_PER_TASK);
}

/** Whether a label filter narrows the list (`none` or at least one id). */
export const hasLabelFilter = (label: UiFilters['label']): boolean => label === 'none' || label.length > 0;

/** The `fields` param as clauses; an invalid value is ignored (never throws). */
export function fieldClauses(v: string | null): FieldFilterClause[] {
  const parsed = parseFieldFilters(v ?? '');
  return parsed.ok ? parsed.clauses : [];
}

/** Reads the filters from the URL; invalid values are ignored (never throws). */
export function parseFilters(params: URLSearchParams): UiFilters {
  const status = params.get('status');
  return {
    status: isStatus(status) ? status : null,
    q: (params.get('q') ?? '').slice(0, TASK_FILTER_Q_MAX),
    agent: (params.get('agent') ?? '').trim(),
    milestone: (params.get('milestone') ?? '').trim(),
    sprint: (params.get('sprint') ?? '').trim(),
    priority: priorityList(params.get('priority')),
    label: labelFilter(params.get('label')),
    appType: labelFilter(params.get('appType')),
    role: roleOrEmpty(params.get('role')),
    due: dueOrEmpty(params.get('due')),
    from: dateOrEmpty(params.get('from')),
    to: dateOrEmpty(params.get('to')),
    fields: fieldClauses(params.get('fields')),
    parent: (params.get('parent') ?? '').trim(),
    epic: params.get('epic') === '1',
    orphaned: params.get('orphaned') === '1',
    needsInput: params.get('needsInput') === '1',
    archived: params.get('archived') === '1',
    sort: sortOf(params.get('sort')),
    group: BoardGroupingSchema.safeParse(params.get('group')).data ?? 'none',
  };
}

/**
 * The "Clear filters" patch: every narrowing filter reset, the view options (`archived`, `sort`, `group`) left out, so
 * `applyFilterPatch` keeps them as they are in the URL (the board, which forces `sort: 'position'` in its effective
 * filters, must not drop the List's `sort=priority` / `sort=due`).
 */
export function clearFiltersPatch(): Partial<UiFilters> {
  const { archived: _archived, sort: _sort, group: _group, ...narrowing } = EMPTY_FILTERS;
  return narrowing;
}

/** The URL after a filter change: `patch` over the filters parsed from `prev` (other params are kept). */
export function applyFilterPatch(prev: URLSearchParams, patch: Partial<UiFilters>): URLSearchParams {
  return toSearchParams({ ...parseFilters(prev), ...patch }, prev);
}

/** Writes `filters` over `base` (other params are kept); defaults are omitted from the URL. */
export function toSearchParams(filters: UiFilters, base?: URLSearchParams): URLSearchParams {
  const out = new URLSearchParams(base);
  for (const k of FILTER_PARAMS) out.delete(k);
  if (filters.status) out.set('status', filters.status);
  if (filters.q.trim()) out.set('q', filters.q.trim());
  if (filters.agent) out.set('agent', filters.agent);
  if (filters.milestone) out.set('milestone', filters.milestone);
  if (filters.sprint) out.set('sprint', filters.sprint);
  if (filters.priority.length > 0) out.set('priority', filters.priority.join(','));
  if (hasLabelFilter(filters.label)) out.set('label', filters.label === 'none' ? 'none' : filters.label.join(','));
  if (hasLabelFilter(filters.appType))
    out.set('appType', filters.appType === 'none' ? 'none' : filters.appType.join(','));
  if (filters.role) out.set('role', filters.role);
  if (filters.due) out.set('due', filters.due);
  if (filters.from) out.set('from', filters.from);
  if (filters.to) out.set('to', filters.to);
  if (filters.fields.length > 0) out.set('fields', encodeFieldFilters(filters.fields));
  if (filters.parent) out.set('parent', filters.parent);
  if (filters.epic) out.set('epic', '1');
  if (filters.orphaned) out.set('orphaned', '1');
  if (filters.needsInput) out.set('needsInput', '1');
  if (filters.archived) out.set('archived', '1');
  if (filters.sort !== 'position') out.set('sort', filters.sort);
  if (filters.group !== 'none') out.set('group', filters.group);
  return out;
}

/** Whether any narrowing filter is set (`archived` only widens the list and `sort` / `group` only order or arrange it: none counts). */
export function hasActiveFilters(f: UiFilters): boolean {
  return !!(
    f.status ||
    f.q.trim() ||
    f.agent ||
    f.milestone ||
    f.sprint ||
    f.priority.length > 0 ||
    hasLabelFilter(f.label) ||
    hasLabelFilter(f.appType) ||
    f.role ||
    f.due ||
    f.from ||
    f.to ||
    f.fields.length > 0 ||
    f.parent ||
    f.epic ||
    f.orphaned ||
    f.needsInput
  );
}

/** Local midnight (`end` = last millisecond) of a `YYYY-MM-DD` date, as an ISO UTC string. */
function localDayBound(date: string, end: boolean): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return (end ? new Date(y, m - 1, d, 23, 59, 59, 999) : new Date(y, m - 1, d)).toISOString();
}

/** The server-side part of the filters; undefined when there is none (shares the unfiltered query). */
export function toApiQuery(f: UiFilters): TaskFilter | undefined {
  let [from, to] = [f.from, f.to];
  if (from && to && from > to) [from, to] = [to, from];
  const q: TaskFilter = {
    ...(f.status ? { status: [f.status] } : {}),
    ...(f.q.trim() ? { q: f.q.trim() } : {}),
    ...(f.agent ? { agent: f.agent } : {}),
    ...(f.milestone ? { milestone: f.milestone } : {}),
    ...(f.sprint ? { sprint: f.sprint } : {}),
    ...(f.priority.length > 0 ? { priority: f.priority } : {}),
    ...(hasLabelFilter(f.label) ? { label: f.label } : {}),
    ...(hasLabelFilter(f.appType) ? { appType: f.appType } : {}),
    ...(f.role ? { role: f.role } : {}),
    ...(f.fields.length > 0 ? { fields: f.fields } : {}),
    ...(f.due ? { due: f.due, today: localToday() } : {}),
    ...(from ? { updatedFrom: localDayBound(from, false) } : {}),
    ...(to ? { updatedTo: localDayBound(to, true) } : {}),
    ...(f.parent ? { parent: f.parent } : {}),
    ...(f.epic ? { epic: true } : {}),
    ...(f.archived ? { includeArchived: true } : {}),
  };
  return Object.keys(q).length > 0 ? q : undefined;
}

/** The filters of the paged list (`GET /tasks/page`): the server query plus the derived-field toggles and `sort`. */
export function toPageFilter(f: UiFilters): TaskPageFilter {
  return {
    ...toApiQuery(f),
    ...(f.orphaned ? { orphaned: true } : {}),
    ...(f.needsInput ? { needsInput: true } : {}),
    ...(f.sort !== 'position' ? { sort: f.sort } : {}),
  };
}

/** The task list filters as query params (shared by `GET /tasks` and `GET /tasks/page`). */
export function taskFilterParams(filter: (TaskFilter & { view?: TaskListView }) | undefined): URLSearchParams {
  const p = new URLSearchParams();
  if (!filter) return p;
  if (filter.view) p.set('view', filter.view);
  if (filter.status?.length) p.set('status', filter.status.join(','));
  if (filter.q) p.set('q', filter.q);
  if (filter.agent) p.set('agent', filter.agent);
  if (filter.milestone) p.set('milestone', filter.milestone);
  if (filter.sprint) p.set('sprint', filter.sprint);
  if (filter.priority?.length) p.set('priority', filter.priority.join(','));
  if (filter.label) p.set('label', filter.label === 'none' ? 'none' : filter.label.join(','));
  if (filter.appType) p.set('appType', filter.appType === 'none' ? 'none' : filter.appType.join(','));
  if (filter.role) p.set('role', filter.role);
  if (filter.fields?.length) p.set('fields', encodeFieldFilters(filter.fields));
  if (filter.due) p.set('due', filter.due);
  if (filter.today) p.set('today', filter.today);
  if (filter.updatedFrom) p.set('updatedFrom', filter.updatedFrom);
  if (filter.updatedTo) p.set('updatedTo', filter.updatedTo);
  if (filter.parent) p.set('parent', filter.parent);
  if (filter.epic) p.set('epic', 'true');
  if (filter.includeArchived) p.set('includeArchived', 'true');
  if (filter.deleted) p.set('deleted', 'true');
  return p;
}

/** `?status=a,b&q=...` for `GET /api/projects/:id/tasks`. */
export function taskFilterQueryString(filter: (TaskFilter & { view?: TaskListView }) | undefined): string {
  const s = taskFilterParams(filter).toString();
  return s ? `?${s}` : '';
}
