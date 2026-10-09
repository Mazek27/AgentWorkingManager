import { STATUSES, TASK_FILTER_Q_MAX } from '@awm/shared';
import type { Status, TaskFilter } from '@awm/shared';
import type { TaskPageFilter } from './taskPages';

/** Id of the search box (focused by the `/` shortcut). */
export const TASK_SEARCH_ID = 'task-search';

/**
 * Project page filter state, kept in the URL query string (CONTRACT "Task list filters"):
 * `status`, `q`, `agent` (id or `none`), `milestone` (id or `none`), `from` / `to` (local `YYYY-MM-DD`, inclusive),
 * `orphaned=1` and `needsInput=1` all go to the server (the last two only to the paged list, CONTRACT "Pagination");
 * `archived=1` also lists archived tasks (`includeArchived`, CONTRACT "Archiving"). It widens the list, so it is a
 * view option, not a filter.
 */
export interface UiFilters {
  status: Status | null;
  q: string;
  agent: string;
  /** A milestone id, `none` (tasks without one) or '' (all). */
  milestone: string;
  from: string;
  to: string;
  orphaned: boolean;
  needsInput: boolean;
  /** Show archived tasks too. */
  archived: boolean;
}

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
  from: '',
  to: '',
  orphaned: false,
  needsInput: false,
  archived: false,
};

const PARAMS = ['status', 'q', 'agent', 'milestone', 'from', 'to', 'orphaned', 'needsInput', 'archived'] as const;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const isStatus = (v: string | null): v is Status => v !== null && (STATUSES as readonly string[]).includes(v);
const dateOrEmpty = (v: string | null) => (v && DATE_RE.test(v) && !Number.isNaN(Date.parse(v)) ? v : '');

/** Reads the filters from the URL; invalid values are ignored (never throws). */
export function parseFilters(params: URLSearchParams): UiFilters {
  const status = params.get('status');
  return {
    status: isStatus(status) ? status : null,
    q: (params.get('q') ?? '').slice(0, TASK_FILTER_Q_MAX),
    agent: (params.get('agent') ?? '').trim(),
    milestone: (params.get('milestone') ?? '').trim(),
    from: dateOrEmpty(params.get('from')),
    to: dateOrEmpty(params.get('to')),
    orphaned: params.get('orphaned') === '1',
    needsInput: params.get('needsInput') === '1',
    archived: params.get('archived') === '1',
  };
}

/** Writes `filters` over `base` (other params are kept); defaults are omitted from the URL. */
export function toSearchParams(filters: UiFilters, base?: URLSearchParams): URLSearchParams {
  const out = new URLSearchParams(base);
  for (const k of PARAMS) out.delete(k);
  if (filters.status) out.set('status', filters.status);
  if (filters.q.trim()) out.set('q', filters.q.trim());
  if (filters.agent) out.set('agent', filters.agent);
  if (filters.milestone) out.set('milestone', filters.milestone);
  if (filters.from) out.set('from', filters.from);
  if (filters.to) out.set('to', filters.to);
  if (filters.orphaned) out.set('orphaned', '1');
  if (filters.needsInput) out.set('needsInput', '1');
  if (filters.archived) out.set('archived', '1');
  return out;
}

/** Whether any narrowing filter is set (`archived` only widens the list, so it does not count). */
export function hasActiveFilters(f: UiFilters): boolean {
  return !!(f.status || f.q.trim() || f.agent || f.milestone || f.from || f.to || f.orphaned || f.needsInput);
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
    ...(from ? { updatedFrom: localDayBound(from, false) } : {}),
    ...(to ? { updatedTo: localDayBound(to, true) } : {}),
    ...(f.archived ? { includeArchived: true } : {}),
  };
  return Object.keys(q).length > 0 ? q : undefined;
}

/** The filters of the paged list (`GET /tasks/page`): the server query plus the derived-field toggles. */
export function toPageFilter(f: UiFilters): TaskPageFilter {
  return {
    ...toApiQuery(f),
    ...(f.orphaned ? { orphaned: true } : {}),
    ...(f.needsInput ? { needsInput: true } : {}),
  };
}

/** The task list filters as query params (shared by `GET /tasks` and `GET /tasks/page`). */
export function taskFilterParams(filter: TaskFilter | undefined): URLSearchParams {
  const p = new URLSearchParams();
  if (!filter) return p;
  if (filter.status?.length) p.set('status', filter.status.join(','));
  if (filter.q) p.set('q', filter.q);
  if (filter.agent) p.set('agent', filter.agent);
  if (filter.milestone) p.set('milestone', filter.milestone);
  if (filter.updatedFrom) p.set('updatedFrom', filter.updatedFrom);
  if (filter.updatedTo) p.set('updatedTo', filter.updatedTo);
  if (filter.includeArchived) p.set('includeArchived', 'true');
  if (filter.deleted) p.set('deleted', 'true');
  return p;
}

/** `?status=a,b&q=...` for `GET /api/projects/:id/tasks`. */
export function taskFilterQueryString(filter: TaskFilter | undefined): string {
  const s = taskFilterParams(filter).toString();
  return s ? `?${s}` : '';
}
