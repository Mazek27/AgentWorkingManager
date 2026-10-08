import { keepPreviousData, useInfiniteQuery, useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import type {
  Activity,
  Agent,
  CreateProjectInput,
  CreateTaskInput,
  CreateMilestoneInput,
  CreateTemplateInput,
  GithubIssueSummary,
  GithubStatus,
  ImportGithubIssuesInput,
  ImportGithubIssuesResult,
  Message,
  Milestone,
  MilestoneWithCounts,
  MilestonesPage,
  TaskPage,
  NoteVersion,
  Overview,
  ProjectMetrics,
  Timeline,
  MoveSubtaskInput,
  MoveTaskInput,
  PostMessageInput,
  Project,
  ProjectNotes,
  ProjectWithCounts,
  Question,
  QuestionStatus,
  SetProjectNotesInput,
  Subtask,
  TaskDetail,
  TaskFilter,
  TaskIndex,
  TaskTemplate,
  TaskWithCounts,
  Trash,
  UpdateProjectInput,
  UpdateMilestoneInput,
  UpdateSubtaskInput,
  UpdateTaskInput,
  UpdateTemplateInput,
  UpdateWebhookInput,
  CreateWebhookInput,
  DeliveryStatus,
  Webhook,
  WebhookDelivery,
  WebhookDeliveryDetail,
} from '@awm/shared';
import { apiFetch, apiFetchText, jsonBody } from './client';
import { invalidateForEvent } from './invalidate';
import { keys } from './keys';
import { taskFilterQueryString } from '../lib/taskFilters';
import { moveBefore } from '../lib/reorder';
import {
  applyTaskMove,
  findCachedTask,
  flattenTaskPages,
  milestoneTaskPageParams,
  nextTaskPageParam,
  taskPageQueryString,
  taskPagesTotal,
  type TaskPageParams,
} from '../lib/taskPages';
import { metricsSearch, type MetricsRange } from '../lib/metrics';
import { timelineSearch, type TimelineRange } from '../lib/timeline';
import { changelogSearch, type ChangelogParams } from '../lib/changelog';
import { sortQuestions } from '../lib/inbox';
import { ACTIVITY_PAGE, activityPageQuery, nextActivityCursor } from '../lib/activityFeed';

export type { ProjectWithCounts };

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export function useProjects() {
  return useQuery({
    queryKey: keys.projects(),
    queryFn: () => apiFetch<ProjectWithCounts[]>('/api/projects'),
  });
}

export function useProject(id: string) {
  return useQuery({
    queryKey: keys.project(id),
    queryFn: () => apiFetch<Project>(`/api/projects/${encodeURIComponent(id)}`),
  });
}

/** Full project notes (version 0 / notes null when never written). */
export function useProjectNotes(projectId: string) {
  return useQuery({
    queryKey: keys.projectNotes(projectId),
    queryFn: () => apiFetch<ProjectNotes>(`/api/projects/${encodeURIComponent(projectId)}/notes`),
  });
}

/**
 * Tasks of the project; with `filter`, the server-filtered list (CONTRACT "Task list filters"). The key
 * extends keys.tasks(projectId), so every task/subtask/agent invalidation refetches filtered lists too.
 */
export function useTasks(projectId: string, filter?: TaskFilter) {
  return useQuery({
    queryKey: filter ? [...keys.tasks(projectId), filter] : keys.tasks(projectId),
    queryFn: () =>
      apiFetch<TaskWithCounts[]>(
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
export interface PagedTasks {
  /** Loaded rows (every page, deduplicated by id). */
  items: TaskWithCounts[];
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
 * The key is a child of keys.tasks(projectId), so every task / subtask / question / agent event refetches the loaded
 * pages. New filters start from the first page; the previous rows stay on screen meanwhile.
 */
export function useTaskPages(projectId: string, params: TaskPageParams, { enabled = true }: { enabled?: boolean } = {}): PagedTasks {
  const q = useInfiniteQuery({
    queryKey: keys.taskPages(projectId, params),
    queryFn: ({ pageParam }) =>
      apiFetch<TaskPage>(`/api/projects/${encodeURIComponent(projectId)}/tasks/page${taskPageQueryString(params, pageParam)}`),
    initialPageParam: null as string | null,
    getNextPageParam: nextTaskPageParam,
    placeholderData: keepPreviousData,
    enabled,
  });
  const { data, fetchNextPage, hasNextPage, isFetchingNextPage } = q;
  const items = useMemo(() => flattenTaskPages(data?.pages), [data]);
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
export function useTask(id: string) {
  return useQuery({
    queryKey: keys.task(id),
    // The activity feed has its own paged query (useTaskActivity), so the detail skips it.
    queryFn: () => apiFetch<TaskDetail>(`/api/tasks/${encodeURIComponent(id)}?includeDeleted=true&activityLimit=0`),
  });
}

/** The project's trash (CONTRACT "Soft delete"); refreshed by task / subtask events. */
export function useTrash(projectId: string) {
  return useQuery({
    queryKey: keys.trash(projectId),
    queryFn: () => apiFetch<Trash>(`/api/projects/${encodeURIComponent(projectId)}/trash`),
  });
}

/**
 * Previous versions of the task's notes, or of one subtask's (CONTRACT "Notes history"), newest first. Lazy:
 * fetched only while `enabled` (History panel open); task / subtask SSE events refresh it.
 */
export function useNoteVersions(taskId: string, subtaskId: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: keys.noteVersions(taskId, subtaskId),
    queryFn: () =>
      apiFetch<NoteVersion[]>(
        `/api/tasks/${encodeURIComponent(taskId)}/note-versions` +
          (subtaskId ? `?subtaskId=${encodeURIComponent(subtaskId)}` : ''),
      ),
    enabled,
  });
}

/**
 * The project's activity feed, newest first, `ACTIVITY_PAGE` entries per page (`GET /api/projects/:id/activity`,
 * `before` = id of the last entry loaded). Lives under the `keys.activity(projectId)` prefix that `activity.added`
 * invalidates (a refetch reloads the loaded pages).
 */
export function useProjectActivity(projectId: string) {
  return useInfiniteQuery({
    queryKey: [...keys.activity(projectId), 'pages'] as const,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      apiFetch<Activity[]>(`/api/projects/${encodeURIComponent(projectId)}/activity${activityPageQuery(pageParam)}`),
    getNextPageParam: (last) => nextActivityCursor(last),
  });
}

/**
 * Activity of one task, newest first, paged like the project feed (`GET /api/tasks/:id/activity`; a task in the
 * trash needs `includeDeleted`). Child of `keys.task(id)`, so task / activity events refetch it.
 */
export function useTaskActivity(taskId: string, includeDeleted = false) {
  return useInfiniteQuery({
    queryKey: keys.taskActivity(taskId, includeDeleted),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      apiFetch<Activity[]>(
        `/api/tasks/${encodeURIComponent(taskId)}/activity${activityPageQuery(pageParam, ACTIVITY_PAGE, includeDeleted ? '&includeDeleted=true' : '')}`,
      ),
    getNextPageParam: (last) => nextActivityCursor(last),
  });
}

/** Every registered agent across projects (`GET /api/agents`); refreshed on `agent.changed`. */
export function useAgents() {
  return useQuery({
    queryKey: keys.agents(),
    queryFn: () => apiFetch<Agent[]>('/api/agents'),
  });
}

export function useProjectAgents(projectId: string) {
  return useQuery({
    queryKey: keys.agentsFor(projectId),
    queryFn: () => apiFetch<Agent[]>(`/api/projects/${encodeURIComponent(projectId)}/agents`),
  });
}

/** Cross-project overview: live agents and open-question / blocked / in-progress tasks (SSE-invalidated). */
export function useOverview() {
  return useQuery({
    queryKey: keys.overview(),
    queryFn: () => apiFetch<Overview>('/api/overview'),
  });
}

/**
 * Derived project metrics (`GET /api/projects/:id/metrics`) for a window; `from` is computed at fetch time, so
 * the 60 s refetch moves the window and keeps open intervals growing. Disabled while the panel is collapsed.
 */
export function useProjectMetrics(projectId: string, range: MetricsRange, includeSubtasks: boolean, enabled = true) {
  return useQuery({
    queryKey: keys.metricsFor(projectId, range, includeSubtasks),
    queryFn: () =>
      apiFetch<ProjectMetrics>(`/api/projects/${encodeURIComponent(projectId)}/metrics${metricsSearch(range, includeSubtasks)}`),
    enabled,
    refetchInterval: 60_000,
    placeholderData: keepPreviousData,
  });
}

/**
 * Session timeline (`GET /api/projects/:id/timeline`) for a range ending now; `from` is computed at fetch time
 * and the 60 s refetch keeps the window moving between SSE invalidations.
 */
export function useTimeline(projectId: string, range: TimelineRange) {
  return useQuery({
    queryKey: keys.timelineFor(projectId, range),
    queryFn: () => apiFetch<Timeline>(`/api/projects/${encodeURIComponent(projectId)}/timeline${timelineSearch(range)}`),
    refetchInterval: 60_000,
    placeholderData: keepPreviousData,
  });
}

/** Markdown changelog preview (`GET /api/projects/:id/export?format=md`); fetched only while the Export modal is open. */
export function useChangelogMarkdown(projectId: string, params: ChangelogParams, enabled: boolean) {
  const search = changelogSearch(params);
  return useQuery({
    queryKey: keys.changelogFor(projectId, search),
    queryFn: () => apiFetchText(`/api/projects/${encodeURIComponent(projectId)}/export${search}`),
    enabled,
    placeholderData: keepPreviousData,
  });
}

/** The project's newest 50 messages (direct ones included), newest first. */
export function useProjectMessages(projectId: string) {
  return useQuery({
    queryKey: keys.messages(projectId),
    queryFn: () => apiFetch<Message[]>(`/api/projects/${encodeURIComponent(projectId)}/messages?limit=50`),
  });
}

/**
 * Query options of one project's question list (`GET /api/projects/:id/questions?status=`). Shared by
 * `useProjectQuestions` and the cross-project fan-out `useQuestionsAcross`, so both read the same cache entry.
 * `keys.questions(projectId)` is a prefix of the key, so the `question.changed` / `task.changed` invalidations
 * (see invalidate.ts) refresh every variant.
 */
export function projectQuestionsOptions(projectId: string, status?: QuestionStatus) {
  return {
    queryKey: status ? ([...keys.questions(projectId), status] as const) : keys.questions(projectId),
    queryFn: () => {
      const qs = status ? `?status=${encodeURIComponent(status)}` : '';
      return apiFetch<Question[]>(`/api/projects/${encodeURIComponent(projectId)}/questions${qs}`);
    },
  };
}

/** Questions of one project, newest first; refreshed on `question.changed` and `task.changed`. */
export function useProjectQuestions(projectId: string, status?: QuestionStatus) {
  return useQuery(projectQuestionsOptions(projectId, status));
}

/** A question joined with the name of its project (the `Question` payload has no task title; use `useTask`). */
export type QuestionWithProject = Question & { projectName: string };

export interface QuestionsAcross {
  /** Every matching question across projects, newest first (`createdAt` desc); `[]` while loading. */
  data: QuestionWithProject[];
  /** True until the project list and every per-project list have data. */
  isPending: boolean;
  /** The first error (project list or any per-project list), else null. */
  error: Error | null;
}

const NO_QUESTIONS: Question[] = [];

/**
 * Cross-project question list (Inbox, Overview "Needs input", Agents "Waiting on you") without a backend
 * endpoint: a `useQueries` fan-out of `projectQuestionsOptions(projectId, status)` over `useProjects()`.
 * For `open` only projects with `openQuestions > 0` are fetched (the count comes with the project list), for
 * `answered` every project. Each question gets `projectName` from the project list.
 *
 * SSE: the per-project keys are `['questions', projectId, status]`, so `question.changed` and `task.changed`
 * (which invalidate `['questions', projectId]`) refresh the fan-out; both also invalidate `['projects']`, which
 * updates `openQuestions` and therefore which projects are fetched. No new query keys.
 */
export function useQuestionsAcross(status: 'open' | 'answered'): QuestionsAcross {
  const projects = useProjects();
  const targets = useMemo(
    () => (projects.data ?? []).filter((p) => status === 'answered' || p.openQuestions > 0),
    [projects.data, status],
  );
  const combine = useCallback(
    (results: Array<{ data?: Question[]; isPending: boolean; error: Error | null }>) => {
      const nameById = new Map(targets.map((p) => [p.id, p.name]));
      const data = sortQuestions(results.flatMap((r) => r.data ?? NO_QUESTIONS)).map((q) => ({
        ...q,
        projectName: nameById.get(q.projectId) ?? '',
      }));
      return {
        data,
        isPending: results.some((r) => r.isPending),
        error: results.find((r) => r.error)?.error ?? null,
      };
    },
    [targets],
  );
  const fanOut = useQueries({ queries: targets.map((p) => projectQuestionsOptions(p.id, status)), combine });
  return {
    data: fanOut.data,
    isPending: projects.isPending || fanOut.isPending,
    error: projects.error ?? fanOut.error,
  };
}

/** Milestones per page of the Milestones tab. */
export const MILESTONES_PAGE = 10;

/** One page (1-based) of the Milestones tab; the previous page stays on screen while the next loads. */
export function useMilestonesPage(projectId: string, page: number) {
  return useQuery({
    queryKey: keys.milestonesPage(projectId, page),
    queryFn: () =>
      apiFetch<MilestonesPage>(
        `/api/projects/${encodeURIComponent(projectId)}/milestones/page?limit=${MILESTONES_PAGE}&offset=${(page - 1) * MILESTONES_PAGE}`,
      ),
    placeholderData: keepPreviousData,
  });
}

/** Tasks per page of an expanded milestone row. */
export const MILESTONE_TASKS_PAGE = 10;

/**
 * Tasks of one milestone, a page at a time, archived ones included (the row's "Tasks (N)" counts them too); lazy:
 * fetches only while `enabled` (the row is expanded).
 */
export function useMilestoneTasks(projectId: string, milestoneId: string, enabled: boolean) {
  return useInfiniteQuery({
    queryKey: keys.milestoneTasks(projectId, milestoneId),
    enabled,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      apiFetch<TaskPage>(
        `/api/projects/${encodeURIComponent(projectId)}/tasks/page${taskPageQueryString(milestoneTaskPageParams(milestoneId, MILESTONE_TASKS_PAGE), pageParam)}`,
      ),
    getNextPageParam: nextTaskPageParam,
  });
}

/** Milestones of the project, by name, with task counts. */
export function useMilestones(projectId: string) {
  return useQuery({
    queryKey: keys.milestones(projectId),
    queryFn: () => apiFetch<MilestoneWithCounts[]>('/api/projects/' + encodeURIComponent(projectId) + '/milestones'),
  });
}

/** Task templates of the project, by name. */
export function useTemplates(projectId: string) {
  return useQuery({
    queryKey: keys.templates(projectId),
    queryFn: () => apiFetch<TaskTemplate[]>('/api/projects/' + encodeURIComponent(projectId) + '/templates'),
  });
}

// ---------------------------------------------------------------------------
// Invalidation helpers (SSE will also invalidate; double invalidation is fine)
// ---------------------------------------------------------------------------

function invalidateTask(qc: QueryClient, projectId: string, taskId: string) {
  invalidateForEvent(qc, { type: 'task.changed', projectId, taskId });
  invalidateForEvent(qc, { type: 'activity.added', projectId, taskId });
}

function invalidateSubtask(qc: QueryClient, projectId: string, taskId: string) {
  // A subtask change may also promote the parent task, which changes counts/status.
  invalidateForEvent(qc, { type: 'subtask.changed', projectId, taskId });
  invalidateForEvent(qc, { type: 'task.changed', projectId, taskId });
  invalidateForEvent(qc, { type: 'activity.added', projectId, taskId });
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

export function useCreateProject() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateProjectInput) =>
      apiFetch<Project>('/api/projects', { method: 'POST', ...jsonBody(input) }),
    onSettled: (project) => {
      void qc.invalidateQueries({ queryKey: keys.projects() });
      if (project) {
        invalidateForEvent(qc, { type: 'project.changed', projectId: project.id });
        invalidateForEvent(qc, { type: 'activity.added', projectId: project.id });
      }
    },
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
      void qc.invalidateQueries({ queryKey: keys.tasks(projectId) });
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

export interface MoveTaskVars extends MoveTaskInput {
  id: string;
}

/**
 * `POST /api/tasks/:id/move` (CONTRACT "Reordering"): optimistic reorder of every cached task list of the project
 * (filtered and paged ones and the task index too, see applyTaskMove), rolled back on error; the refetch after
 * settling (and SSE) brings the server order.
 */
export function useMoveTask(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...input }: MoveTaskVars) =>
      apiFetch<TaskDetail>(`/api/tasks/${encodeURIComponent(id)}/move`, { method: 'POST', ...jsonBody(input) }),
    onMutate: async (vars) => {
      const prefix = keys.tasks(projectId);
      await qc.cancelQueries({ queryKey: prefix });
      const previous = qc.getQueriesData<unknown>({ queryKey: prefix });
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
      void qc.invalidateQueries({ queryKey: ['task'] });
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

export interface RestoreSubtaskVars {
  id: string;
  taskId: string;
  projectId: string;
}

export function useRestoreSubtask() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: RestoreSubtaskVars) =>
      apiFetch<Subtask>(`/api/subtasks/${encodeURIComponent(id)}/restore`, { method: 'POST' }),
    onSettled: (_data, _err, vars) => invalidateSubtask(qc, vars.projectId, vars.taskId),
  });
}

export interface AddSubtasksVars {
  taskId: string;
  projectId: string;
  titles: string[];
}

export function useAddSubtasks() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ taskId, titles }: AddSubtasksVars) =>
      apiFetch<Subtask[]>(`/api/tasks/${encodeURIComponent(taskId)}/subtasks`, {
        method: 'POST',
        ...jsonBody({ titles }),
      }),
    onSettled: (_data, _err, vars) => invalidateSubtask(qc, vars.projectId, vars.taskId),
  });
}

export interface UpdateSubtaskVars {
  id: string;
  taskId: string;
  projectId: string;
  patch: UpdateSubtaskInput;
}

export function useUpdateSubtask() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: UpdateSubtaskVars) =>
      apiFetch<Subtask>(`/api/subtasks/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        ...jsonBody(patch),
      }),
    onMutate: async (vars) => {
      const key = keys.task(vars.taskId);
      await qc.cancelQueries({ queryKey: key });
      const previous = qc.getQueryData<TaskDetail>(key);
      if (previous) {
        qc.setQueryData<TaskDetail>(key, {
          ...previous,
          subtasks: previous.subtasks.map((s) =>
            s.id === vars.id
              ? {
                  ...s,
                  ...(vars.patch.title !== undefined ? { title: vars.patch.title } : {}),
                  ...(vars.patch.status !== undefined ? { status: vars.patch.status } : {}),
                  ...(vars.patch.notes !== undefined ? { notes: vars.patch.notes } : {}),
                  ...(vars.patch.files !== undefined ? { files: vars.patch.files } : {}),
                  ...(vars.patch.commits !== undefined ? { commits: vars.patch.commits } : {}),
                }
              : s,
          ),
        });
      }
      return { previous };
    },
    onError: (_err, vars, ctx) => {
      if (ctx?.previous) qc.setQueryData(keys.task(vars.taskId), ctx.previous);
    },
    onSettled: (_data, _err, vars) => invalidateSubtask(qc, vars.projectId, vars.taskId),
  });
}

export interface MoveSubtaskVars extends MoveSubtaskInput {
  id: string;
  taskId: string;
  projectId: string;
}

/** `POST /api/subtasks/:id/move`: optimistic reorder of the task detail's subtasks, rolled back on error. */
export function useMoveSubtask() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, beforeId }: MoveSubtaskVars) =>
      apiFetch<Subtask>(`/api/subtasks/${encodeURIComponent(id)}/move`, { method: 'POST', ...jsonBody({ beforeId }) }),
    onMutate: async (vars) => {
      const key = keys.task(vars.taskId);
      await qc.cancelQueries({ queryKey: key });
      const previous = qc.getQueryData<TaskDetail>(key);
      if (previous) {
        qc.setQueryData<TaskDetail>(key, { ...previous, subtasks: moveBefore(previous.subtasks, vars.id, vars.beforeId ?? null) });
      }
      return { previous };
    },
    onError: (_err, vars, ctx) => {
      if (ctx?.previous) qc.setQueryData(keys.task(vars.taskId), ctx.previous);
    },
    onSettled: (_data, _err, vars) => invalidateSubtask(qc, vars.projectId, vars.taskId),
  });
}

export interface DeleteSubtaskVars {
  id: string;
  taskId: string;
  projectId: string;
}

export function useDeleteSubtask() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: DeleteSubtaskVars) =>
      apiFetch<void>(`/api/subtasks/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    onSettled: (_data, _err, vars) => invalidateSubtask(qc, vars.projectId, vars.taskId),
  });
}

export interface AddNoteVars {
  taskId: string;
  projectId: string;
  text: string;
  subtaskId?: string;
}

export function useAddNote() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ taskId, text, subtaskId }: AddNoteVars) =>
      apiFetch<TaskDetail>(`/api/tasks/${encodeURIComponent(taskId)}/notes`, {
        method: 'POST',
        ...jsonBody(subtaskId ? { text, subtaskId } : { text }),
      }),
    onSuccess: (task) => {
      qc.setQueryData(keys.task(task.id), task);
    },
    onSettled: (_data, _err, vars) => {
      invalidateForEvent(qc, {
        type: vars.subtaskId ? 'subtask.changed' : 'task.changed',
        projectId: vars.projectId,
        taskId: vars.taskId,
      });
      invalidateForEvent(qc, {
        type: 'activity.added',
        projectId: vars.projectId,
        taskId: vars.taskId,
      });
    },
  });
}

export interface AddLinksVars {
  taskId: string;
  projectId: string;
  files?: string[];
  commits?: string[];
  subtaskId?: string;
}

/** Appends linked files/commits to a task (or its subtask); the server returns the TaskDetail. */
export function useAddLinks() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ taskId, files, commits, subtaskId }: AddLinksVars) =>
      apiFetch<TaskDetail>(`/api/tasks/${encodeURIComponent(taskId)}/links`, {
        method: 'POST',
        ...jsonBody({
          ...(subtaskId ? { subtaskId } : {}),
          ...(files && files.length > 0 ? { files } : {}),
          ...(commits && commits.length > 0 ? { commits } : {}),
        }),
      }),
    onSuccess: (task) => {
      qc.setQueryData(keys.task(task.id), task);
    },
    onSettled: (_data, _err, vars) => {
      invalidateForEvent(qc, {
        type: vars.subtaskId ? 'subtask.changed' : 'task.changed',
        projectId: vars.projectId,
        taskId: vars.taskId,
      });
      invalidateForEvent(qc, { type: 'activity.added', projectId: vars.projectId, taskId: vars.taskId });
    },
  });
}

export function useUpdateProject() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: UpdateProjectInput }) =>
      apiFetch<Project>(`/api/projects/${encodeURIComponent(id)}`, { method: 'PATCH', ...jsonBody(patch) }),
    onSuccess: (project) => {
      qc.setQueryData(keys.project(project.id), project);
    },
    onSettled: (_data, _err, vars) => {
      invalidateForEvent(qc, { type: 'project.changed', projectId: vars.id });
      invalidateForEvent(qc, { type: 'activity.added', projectId: vars.id });
    },
  });
}

function invalidateTemplates(qc: QueryClient, projectId: string) {
  invalidateForEvent(qc, { type: 'template.changed', projectId });
  invalidateForEvent(qc, { type: 'activity.added', projectId });
}

/** Creates a template as the human (UI); a duplicate name fails with ApiError 409. */
export function useCreateTemplate(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateTemplateInput) =>
      apiFetch<TaskTemplate>('/api/projects/' + encodeURIComponent(projectId) + '/templates', {
        method: 'POST',
        ...jsonBody(input),
      }),
    onSettled: () => invalidateTemplates(qc, projectId),
  });
}

/** Edits a template; renaming to a taken name fails with ApiError 409. */
export function useUpdateTemplate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; projectId: string; patch: UpdateTemplateInput }) =>
      apiFetch<TaskTemplate>('/api/templates/' + encodeURIComponent(id), { method: 'PATCH', ...jsonBody(patch) }),
    onSettled: (_data, _err, vars) => invalidateTemplates(qc, vars.projectId),
  });
}

export function useDeleteTemplate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: { id: string; projectId: string }) =>
      apiFetch<void>('/api/templates/' + encodeURIComponent(id), { method: 'DELETE' }),
    onSettled: (_data, _err, vars) => invalidateTemplates(qc, vars.projectId),
  });
}

function invalidateMilestones(qc: QueryClient, projectId: string) {
  invalidateForEvent(qc, { type: 'milestone.changed', projectId });
  invalidateForEvent(qc, { type: 'activity.added', projectId });
}

/** Creates a milestone as the human (UI); a duplicate name fails with ApiError 409. */
export function useCreateMilestone(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateMilestoneInput) =>
      apiFetch<Milestone>('/api/projects/' + encodeURIComponent(projectId) + '/milestones', {
        method: 'POST',
        ...jsonBody(input),
      }),
    onSettled: () => invalidateMilestones(qc, projectId),
  });
}

/** Edits a milestone; renaming to a taken name fails with ApiError 409. */
export function useUpdateMilestone() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; projectId: string; patch: UpdateMilestoneInput }) =>
      apiFetch<Milestone>('/api/milestones/' + encodeURIComponent(id), { method: 'PATCH', ...jsonBody(patch) }),
    onSettled: (_data, _err, vars) => invalidateMilestones(qc, vars.projectId),
  });
}

/** Deletes a milestone; its tasks stay and lose their milestone (the server emits task.changed). */
export function useDeleteMilestone() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: { id: string; projectId: string }) =>
      apiFetch<void>('/api/milestones/' + encodeURIComponent(id), { method: 'DELETE' }),
    onSettled: (_data, _err, vars) => {
      invalidateMilestones(qc, vars.projectId);
      invalidateForEvent(qc, { type: 'task.changed', projectId: vars.projectId });
    },
  });
}

/** Saves the project notes as the human (UI); a stale `baseVersion` fails with ApiError 409. */
export function useSetProjectNotes(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: SetProjectNotesInput) =>
      apiFetch<ProjectNotes>(`/api/projects/${encodeURIComponent(projectId)}/notes`, {
        method: 'PUT',
        ...jsonBody(input),
      }),
    onSuccess: (notes) => {
      qc.setQueryData(keys.projectNotes(projectId), notes);
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: keys.project(projectId) });
      void qc.invalidateQueries({ queryKey: keys.activity(projectId) });
    },
  });
}

// Questions: the server's question.changed event drives the refresh; invalidate here too so the
// answering tab updates even without SSE.
function invalidateQuestion(qc: QueryClient, q: Pick<Question, 'id' | 'projectId' | 'taskId'>) {
  invalidateForEvent(qc, { type: 'question.changed', projectId: q.projectId, taskId: q.taskId, questionId: q.id });
  invalidateForEvent(qc, { type: 'activity.added', projectId: q.projectId, taskId: q.taskId });
}

export function useAnswerQuestion() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ question, answer }: { question: Question; answer: string }) =>
      apiFetch<Question>(`/api/questions/${encodeURIComponent(question.id)}/answer`, {
        method: 'POST',
        ...jsonBody({ answer }),
      }),
    onSettled: (_data, _err, vars) => invalidateQuestion(qc, vars.question),
  });
}

export function useCancelQuestion() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ question }: { question: Question }) =>
      apiFetch<Question>(`/api/questions/${encodeURIComponent(question.id)}/cancel`, {
        method: 'POST',
        ...jsonBody({}),
      }),
    onSettled: (_data, _err, vars) => invalidateQuestion(qc, vars.question),
  });
}

/** Posts a message as the human (UI): no sender header. */
export function usePostMessage(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: Omit<PostMessageInput, 'projectId' | 'agentId'>) =>
      apiFetch<Message>('/api/messages', { method: 'POST', ...jsonBody({ ...input, projectId }) }),
    onSettled: () => {
      invalidateForEvent(qc, { type: 'message.changed', projectId });
      invalidateForEvent(qc, { type: 'activity.added', projectId });
    },
  });
}

// ---------------------------------------------------------------------------
// Outgoing webhooks (CONTRACT "Webhooks")
// ---------------------------------------------------------------------------

export function useWebhooks(projectId: string) {
  return useQuery({
    queryKey: keys.webhooks(projectId),
    queryFn: () => apiFetch<Webhook[]>(`/api/projects/${encodeURIComponent(projectId)}/webhooks`),
  });
}

/** Last 50 deliveries of a webhook (newest first), optionally by status; fetched only while `enabled`. */
export function useWebhookDeliveries(webhookId: string, status: DeliveryStatus | '', enabled = true) {
  return useQuery({
    queryKey: keys.webhookDeliveriesFor(webhookId, status),
    queryFn: () =>
      apiFetch<WebhookDelivery[]>(
        `/api/webhooks/${encodeURIComponent(webhookId)}/deliveries?limit=50${status ? `&status=${status}` : ''}`,
      ),
    enabled,
    placeholderData: keepPreviousData,
  });
}

/** One delivery with its stored envelope. */
export function useWebhookDelivery(id: string, enabled = true) {
  return useQuery({
    queryKey: keys.webhookDelivery(id),
    queryFn: () => apiFetch<WebhookDeliveryDetail>(`/api/webhook-deliveries/${encodeURIComponent(id)}`),
    enabled,
  });
}

function invalidateWebhooks(qc: QueryClient, projectId: string, webhookId?: string) {
  invalidateForEvent(qc, { type: 'webhook.changed', projectId, ...(webhookId ? { webhookId } : {}) });
  invalidateForEvent(qc, { type: 'activity.added', projectId });
}

/** Creates a webhook; a blocked URL or bad header fails with ApiError 400, the 21st with 409. */
export function useCreateWebhook(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateWebhookInput) =>
      apiFetch<Webhook>(`/api/projects/${encodeURIComponent(projectId)}/webhooks`, { method: 'POST', ...jsonBody(input) }),
    onSettled: () => invalidateWebhooks(qc, projectId),
  });
}

export function useUpdateWebhook(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: UpdateWebhookInput }) =>
      apiFetch<Webhook>(`/api/webhooks/${encodeURIComponent(id)}`, { method: 'PATCH', ...jsonBody(patch) }),
    onSettled: (_data, _err, vars) => invalidateWebhooks(qc, projectId, vars.id),
  });
}

export function useDeleteWebhook(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiFetch<void>(`/api/webhooks/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    onSettled: (_data, _err, id) => invalidateWebhooks(qc, projectId, id),
  });
}

/** "Send test": resolves with the ping delivery after its first attempt (the server waits up to ~11 s). */
export function useTestWebhook(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiFetch<WebhookDelivery>(`/api/webhooks/${encodeURIComponent(id)}/test`, { method: 'POST' }),
    onSettled: (_data, _err, id) => invalidateWebhooks(qc, projectId, id),
  });
}

/** Re-queues a failed delivery; ApiError 409 when it is not failed or the webhook is disabled. */
export function useRetryDelivery(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: { id: string; webhookId: string }) =>
      apiFetch<WebhookDelivery>(`/api/webhook-deliveries/${encodeURIComponent(id)}/retry`, { method: 'POST' }),
    onSettled: (_data, _err, vars) => invalidateWebhooks(qc, projectId, vars.webhookId),
  });
}

// ---------------------------------------------------------------------------
// GitHub issues (CONTRACT "GitHub integration")
// ---------------------------------------------------------------------------

export function useGithubStatus(enabled = true) {
  return useQuery({
    queryKey: keys.githubStatus(),
    queryFn: () => apiFetch<GithubStatus>('/api/github/status'),
    staleTime: Infinity,
    enabled,
  });
}

/** Issues of the project's repository; `search` is the query string (`state`, `labels`, `limit`). */
export function useGithubIssues(projectId: string, search: string, enabled: boolean) {
  return useQuery({
    queryKey: keys.githubIssues(projectId, search),
    queryFn: () => apiFetch<GithubIssueSummary[]>(`/api/projects/${encodeURIComponent(projectId)}/github/issues?${search}`),
    staleTime: 60_000,
    retry: false,
    placeholderData: keepPreviousData,
    enabled,
  });
}

export function useImportGithubIssues(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: ImportGithubIssuesInput) =>
      apiFetch<ImportGithubIssuesResult>(`/api/projects/${encodeURIComponent(projectId)}/github/import`, {
        method: 'POST',
        ...jsonBody(input),
      }),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: keys.githubIssuesOf(projectId) });
      invalidateForEvent(qc, { type: 'task.changed', projectId });
      invalidateForEvent(qc, { type: 'activity.added', projectId });
    },
  });
}

export function useExportTaskToGithub() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ taskId }: { taskId: string; projectId: string }) =>
      apiFetch<TaskDetail>(`/api/tasks/${encodeURIComponent(taskId)}/github/export`, { method: 'POST' }),
    onSuccess: (task) => {
      qc.setQueryData(keys.task(task.id), task);
    },
    onSettled: (_data, _err, vars) => {
      invalidateTask(qc, vars.projectId, vars.taskId);
      void qc.invalidateQueries({ queryKey: keys.githubIssuesOf(vars.projectId) });
    },
  });
}

export function useUnlinkExternalRef() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ taskId }: { taskId: string; projectId: string }) =>
      apiFetch<TaskDetail>(`/api/tasks/${encodeURIComponent(taskId)}/external-ref`, { method: 'DELETE' }),
    onSuccess: (task) => {
      qc.setQueryData(keys.task(task.id), task);
    },
    onSettled: (_data, _err, vars) => {
      invalidateTask(qc, vars.projectId, vars.taskId);
      void qc.invalidateQueries({ queryKey: keys.githubIssuesOf(vars.projectId) });
    },
  });
}
