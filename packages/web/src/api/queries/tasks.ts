import type {
  BulkTaskPatch,
  BulkTasksResult,
  CloneTaskInput,
  CreateTaskInput,
  LinkTasksInput,
  LinkTasksResult,
  MoveTaskInput,
  ProjectCounts,
  TaskFilter,
  TaskIndex,
  TaskRelationEdge,
  Trash,
  UpdateTaskInput,
} from '@awm/shared';
import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import { apiFetch, jsonBody } from '@/api/client';
import { invalidateForEvent } from '@/api/invalidate';
import { keys, taskListPrefixes, taskRowPrefixes } from '@/api/keys';
import { invalidateTask } from '@/api/queries/invalidation';
import { taskFilterQueryString } from '@/lib/tasks/taskFilters';
import {
  applyTaskMove,
  findCachedTask,
  flattenTaskPages,
  type MaybeListView,
  nextTaskPageParam,
  type TaskListItem,
  type TaskListPage,
  type TaskPageParams,
  taskPageQueryString,
  taskPagesTotal,
} from '@/lib/tasks/taskPages';
import type { TaskDetail } from './taskDetail';

/**
 * Tasks of the project; with `filter`, the server-filtered list (CONTRACT "Task list filters"). The key
 * extends keys.tasks(projectId), so every invalidation of the full list refetches the filtered lists too.
 */
export function useTasks<V extends MaybeListView = undefined>(projectId: string, filter?: TaskFilter & { view?: V }) {
  return useQuery({
    queryKey: filter ? [...keys.tasks(projectId), filter] : keys.tasks(projectId),
    queryFn: () =>
      apiFetch<TaskListItem<V>[]>(
        `/api/projects/${encodeURIComponent(projectId)}/tasks${taskFilterQueryString(filter)}`,
      ),
    // Keep the previous result on screen while a new filter loads (no flicker while typing).
    placeholderData: filter ? keepPreviousData : undefined,
  });
}

/**
 * Titles, statuses and counts of the project's tasks (`GET /tasks/index`; archived ones only with
 * `includeArchived`): the filter-bar counts, "Archive done" and dependency / question titles without the full list.
 */
export function useTaskIndex(projectId: string, includeArchived: boolean) {
  return useQuery({
    queryKey: keys.taskIndex(projectId, includeArchived),
    queryFn: () =>
      apiFetch<TaskIndex>(
        `/api/projects/${encodeURIComponent(projectId)}/tasks/index${includeArchived ? '?includeArchived=true' : ''}`,
      ),
    placeholderData: keepPreviousData,
  });
}

/** One paged task list as `useTaskPages` returns it: the loaded rows plus what infinite scroll needs. */
export interface PagedTasks<T = TaskListItem> {
  /** Loaded rows (every page, deduplicated by id). */
  items: T[];
  /** Tasks matching the filters over all pages. */
  total: number;
  /** At least the first page is there (possibly the previous filters' rows, see `isPlaceholderData`). */
  loaded: boolean;
  isPending: boolean;
  error: Error | null;
  /** The previous filters' rows are on screen while the new ones load. */
  isPlaceholderData: boolean;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  /** Any fetch of the list runs (a refetch of the loaded pages too). */
  isFetching: boolean;
  /** The last next-page fetch failed (infinite scroll pauses; "Load more" retries). */
  isFetchNextPageError: boolean;
  fetchNextPage: () => void;
}

/**
 * A task list a page at a time (`GET /tasks/page`, CONTRACT "Pagination"); `fetchNextPage` appends the next one.
 * The key is a child of keys.taskPagesOf(projectId), so every task / subtask / question / sprint / project event
 * refetches the loaded pages. New filters start from the first page; the previous rows stay on screen meanwhile.
 */
export function useTaskPages<V extends MaybeListView = undefined>(
  projectId: string,
  params: TaskPageParams<V>,
  { enabled = true }: { enabled?: boolean } = {},
): PagedTasks<TaskListItem<V>> {
  const q = useInfiniteQuery({
    queryKey: keys.taskPages(projectId, params),
    queryFn: ({ pageParam }) =>
      apiFetch<TaskListPage<V>>(
        `/api/projects/${encodeURIComponent(projectId)}/tasks/page${taskPageQueryString(params, pageParam)}`,
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (last: TaskListPage<V>) => nextTaskPageParam(last),
    placeholderData: keepPreviousData,
    enabled,
  });
  const { data, fetchNextPage, hasNextPage, isFetchingNextPage } = q;
  const items = useMemo(() => flattenTaskPages(data?.pages as { items: TaskListItem<V>[] }[] | undefined), [data]);
  // cancelRefetch: false, so a page appended while an event refetches the loaded pages never cancels that refetch.
  const loadMore = useCallback(() => {
    if (hasNextPage && !isFetchingNextPage) void fetchNextPage({ cancelRefetch: false });
  }, [fetchNextPage, hasNextPage, isFetchingNextPage]);
  return {
    items,
    total: taskPagesTotal(data?.pages),
    loaded: data !== undefined,
    isPending: q.isPending,
    error: q.error,
    isPlaceholderData: q.isPlaceholderData,
    hasNextPage,
    isFetchingNextPage,
    isFetching: q.isFetching,
    isFetchNextPageError: q.isFetchNextPageError,
    fetchNextPage: loadMore,
  };
}

/** One task; a task in the trash is returned too (with `deletedAt`), so its page can offer Restore. */
export function useTask(id: string, enabled = true) {
  return useQuery({
    queryKey: keys.task(id),
    // The activity feed has its own paged query (useTaskActivity), so the detail skips it; the web `TaskDetail`
    // (./taskDetail) leaves `activity` out, so no web code can read it.
    queryFn: () => apiFetch<TaskDetail>(`/api/tasks/${encodeURIComponent(id)}?includeDeleted=true&activityLimit=0`),
    enabled,
  });
}

/** The project's trash (CONTRACT "Soft delete"); refreshed by task / subtask events. Fetched only while `enabled` (the trash view is open; badges read `useProjectCounts`). */
export function useTrash(projectId: string, enabled = true) {
  return useQuery({
    queryKey: keys.trash(projectId),
    queryFn: () => apiFetch<Trash>(`/api/projects/${encodeURIComponent(projectId)}/trash`),
    enabled,
  });
}

/** Cheap trash / archived / per-status counts for badges (`GET /api/projects/:id/counts`); refreshed by task events. */
export function useProjectCounts(projectId: string) {
  return useQuery({
    queryKey: keys.projectCounts(projectId),
    queryFn: () => apiFetch<ProjectCounts>(`/api/projects/${encodeURIComponent(projectId)}/counts`),
  });
}

export function useCreateTask(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: Omit<CreateTaskInput, 'projectId'>) =>
      apiFetch<TaskDetail>('/api/tasks', {
        method: 'POST',
        ...jsonBody({ ...input, projectId }),
      }),
    onSettled: (task) => {
      if (task) invalidateTask(qc, projectId, task.id);
      for (const queryKey of taskListPrefixes(projectId)) void qc.invalidateQueries({ queryKey });
      void qc.invalidateQueries({ queryKey: keys.projects() });
      void qc.invalidateQueries({ queryKey: keys.activity(projectId) });
    },
  });
}

export interface UpdateTaskVars {
  id: string;
  projectId: string;
  patch: UpdateTaskInput;
}

export function useUpdateTask() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: UpdateTaskVars) =>
      apiFetch<TaskDetail>(`/api/tasks/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        ...jsonBody(patch),
      }),
    onSuccess: (task) => {
      qc.setQueryData(keys.task(task.id), task);
    },
    onSettled: (_data, _err, vars) => invalidateTask(qc, vars.projectId, vars.id),
  });
}

/** The project's stored relation edges (`GET /api/projects/:id/relations`, the Graph tab); refreshed by `task.changed`. */
export function useTaskRelations(projectId: string) {
  return useQuery({
    queryKey: keys.taskRelations(projectId),
    queryFn: () => apiFetch<TaskRelationEdge[]>(`/api/projects/${encodeURIComponent(projectId)}/relations`),
  });
}

export interface LinkTasksVars extends LinkTasksInput {
  id: string;
  projectId: string;
}

/** `POST /api/tasks/:id/relations`: relates the task to each target, or marks it a duplicate (optionally closing it). */
export function useLinkTasks() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, kind, targets, close }: LinkTasksVars) =>
      apiFetch<LinkTasksResult>(`/api/tasks/${encodeURIComponent(id)}/relations`, {
        method: 'POST',
        ...jsonBody({ kind, targets, ...(close !== undefined ? { close } : {}) }),
      }),
    onSettled: (_data, _err, vars) => {
      invalidateTask(qc, vars.projectId, vars.id);
      for (const other of vars.targets) invalidateTask(qc, vars.projectId, other);
    },
  });
}

export interface UnlinkTaskVars {
  id: string;
  otherId: string;
  projectId: string;
}

/** `DELETE /api/tasks/:id/relations/:otherId`: removes the relation between the two tasks. */
export function useUnlinkTask() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, otherId }: UnlinkTaskVars) =>
      apiFetch<LinkTasksResult>(`/api/tasks/${encodeURIComponent(id)}/relations/${encodeURIComponent(otherId)}`, {
        method: 'DELETE',
      }),
    onSettled: (_data, _err, vars) => {
      invalidateTask(qc, vars.projectId, vars.id);
      invalidateTask(qc, vars.projectId, vars.otherId);
    },
  });
}

export interface ReturnTaskVars {
  id: string;
  projectId: string;
  comment: string;
}

/**
 * Sends a task in review back to `in_progress` with a comment (`POST /api/tasks/:id/return`, CONTRACT "Review gate"):
 * a note entry on the task and a direct message to its agent. Approving is a plain `useUpdateTask` `status: 'done'`.
 */
export function useReturnTask() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, comment }: ReturnTaskVars) =>
      apiFetch<TaskDetail>(`/api/tasks/${encodeURIComponent(id)}/return`, { method: 'POST', ...jsonBody({ comment }) }),
    onSuccess: (task) => {
      qc.setQueryData(keys.task(task.id), task);
    },
    onSettled: (_data, _err, vars) => {
      invalidateTask(qc, vars.projectId, vars.id);
      invalidateForEvent(qc, { type: 'message.changed', projectId: vars.projectId });
    },
  });
}

export interface MoveTaskVars extends MoveTaskInput {
  id: string;
}

/**
 * `POST /api/tasks/:id/move` (CONTRACT "Reordering"): optimistic reorder of every cached task list of the project
 * (filtered and paged ones and the task index too, see applyTaskMove), rolled back on error; the refetch after
 * settling (and live updates) bring the server order.
 */
export function useMoveTask(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...input }: MoveTaskVars) =>
      apiFetch<TaskDetail>(`/api/tasks/${encodeURIComponent(id)}/move`, { method: 'POST', ...jsonBody(input) }),
    onMutate: async (vars) => {
      // Every cached shape holding task rows / index entries (each family has its own root).
      const prefixes = taskRowPrefixes(projectId);
      await Promise.all(prefixes.map((queryKey) => qc.cancelQueries({ queryKey })));
      const previous = prefixes.flatMap((queryKey) => qc.getQueriesData<unknown>({ queryKey }));
      const task = findCachedTask(
        previous.map(([, data]) => data),
        vars.id,
      );
      for (const [key, data] of previous) {
        const next = applyTaskMove(key, data, vars, task);
        if (next !== data) qc.setQueryData(key, next);
      }
      return { previous };
    },
    onError: (_err, _vars, ctx) => {
      for (const [key, data] of ctx?.previous ?? []) qc.setQueryData(key, data);
    },
    onSuccess: (task) => {
      qc.setQueryData(keys.task(task.id), task);
    },
    onSettled: (_data, _err, vars) => invalidateTask(qc, projectId, vars.id),
  });
}

/** Archives the project's done tasks untouched for `olderThanDays` days (0 = all of them). */
export function useArchiveDone(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (olderThanDays: number) =>
      apiFetch<{ archived: number }>(`/api/projects/${encodeURIComponent(projectId)}/archive-done`, {
        method: 'POST',
        ...jsonBody({ olderThanDays }),
      }),
    onSettled: () => {
      invalidateForEvent(qc, { type: 'task.changed', projectId });
      invalidateForEvent(qc, { type: 'activity.added', projectId });
      // The server emits project-level events only; refresh any open task detail too.
      void qc.invalidateQueries({ queryKey: keys.taskDetails() });
    },
  });
}

/** Refreshes every task list / detail of the project after a bulk change (the server emits per-task events too). */
function invalidateProjectTasks(qc: ReturnType<typeof useQueryClient>, projectId: string) {
  invalidateForEvent(qc, { type: 'task.changed', projectId });
  invalidateForEvent(qc, { type: 'activity.added', projectId });
  void qc.invalidateQueries({ queryKey: keys.taskDetails() });
}

/** `PATCH /api/projects/:id/tasks/bulk` (CONTRACT "Bulk update"): one patch for the selected tasks, all or nothing. */
export function useBulkUpdateTasks(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ ids, patch }: { ids: string[]; patch: BulkTaskPatch }) =>
      apiFetch<BulkTasksResult>(`/api/projects/${encodeURIComponent(projectId)}/tasks/bulk`, {
        method: 'PATCH',
        ...jsonBody({ ids, patch }),
      }),
    onSettled: () => invalidateProjectTasks(qc, projectId),
  });
}

/** `POST /api/projects/:id/tasks/bulk-delete`: moves the selected tasks to the trash, all or nothing. */
export function useBulkDeleteTasks(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (ids: string[]) =>
      apiFetch<BulkTasksResult>(`/api/projects/${encodeURIComponent(projectId)}/tasks/bulk-delete`, {
        method: 'POST',
        ...jsonBody({ ids }),
      }),
    onSettled: () => invalidateProjectTasks(qc, projectId),
  });
}

/** `POST /api/tasks/:id/clone` (CONTRACT "Cloning"): a `todo` copy of the task; resolves to the copy. */
export function useCloneTask() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input = {} }: { id: string; projectId: string; input?: CloneTaskInput }) =>
      apiFetch<TaskDetail>(`/api/tasks/${encodeURIComponent(id)}/clone`, { method: 'POST', ...jsonBody(input) }),
    onSuccess: (task) => {
      qc.setQueryData(keys.task(task.id), task);
    },
    onSettled: (_data, _err, vars) => {
      invalidateForEvent(qc, { type: 'task.changed', projectId: vars.projectId });
      invalidateForEvent(qc, { type: 'activity.added', projectId: vars.projectId });
    },
  });
}

export interface DeleteTaskVars {
  id: string;
  projectId: string;
}

export function useDeleteTask() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: DeleteTaskVars) =>
      apiFetch<void>(`/api/tasks/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    // The task moves to the trash (its page still opens, read-only), so its query is refreshed, not removed.
    onSettled: (_data, _err, vars) => {
      invalidateForEvent(qc, { type: 'task.changed', projectId: vars.projectId, taskId: vars.id });
      invalidateForEvent(qc, { type: 'activity.added', projectId: vars.projectId, taskId: vars.id });
    },
  });
}

export interface RestoreTaskVars {
  id: string;
  projectId: string;
}

export function useRestoreTask() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: RestoreTaskVars) =>
      apiFetch<TaskDetail>(`/api/tasks/${encodeURIComponent(id)}/restore`, { method: 'POST' }),
    onSettled: (_data, _err, vars) => {
      invalidateForEvent(qc, { type: 'task.changed', projectId: vars.projectId, taskId: vars.id });
      invalidateForEvent(qc, { type: 'activity.added', projectId: vars.projectId, taskId: vars.id });
    },
  });
}
