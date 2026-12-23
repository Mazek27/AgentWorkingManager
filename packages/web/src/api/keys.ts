import type { SearchKind, SearchMode, Status } from '@awm/shared';
import type { MaybeListView, TaskPageParams } from '@/lib/tasks/taskPages';

export const keys = {
  projects: () => ['projects'] as const,
  project: (id: string) => ['project', id] as const,
  /** Child of keys.project(id), so `project.changed` invalidation refetches it too. */
  /** Daily Features tips reports of a project (`GET /api/projects/:id/tips`): `tips.changed` invalidates it. */
  projectTips: (id: string, days: number) => ['tips', id, days] as const,
  /** Grouped retro friction of a project (`GET /api/projects/:id/friction`). */
  projectFriction: (id: string, days: number) => ['tips', id, 'friction', days] as const,
  /** Daily Features tips reports across all projects (`GET /api/tips`). */
  globalTips: (days: number) => ['tips', 'global', days] as const,
  /** Prefix of every tips query (project and global). */
  tipsAll: () => ['tips'] as const,
  projectNotes: (id: string) => ['project', id, 'notes'] as const,
  /** Visibility and members of a project (`GET /api/projects/:id/access`): child of project(id), so `project.changed` refetches it. */
  projectAccess: (id: string) => ['project', id, 'access'] as const,
  // Task-list families. Each has its own root, so an event refetches only the shapes it changes (api/invalidate.ts);
  // taskListPrefixes(projectId) / taskRowPrefixes(projectId) below list them for mutations and optimistic moves.
  /**
   * The full task list (`GET /api/projects/:id/tasks`, useTasks), also the prefix of its filtered variants
   * (`[...tasks(projectId), filter]`).
   */
  tasks: (projectId: string) => ['task-list', projectId] as const,
  /** Task relations edges (`GET /api/projects/:id/relations`, the Graph tab); only task.changed (link / unlink) moves them. */
  taskRelations: (projectId: string) => ['task-relations', projectId] as const,
  /** Prefix of every paged task list of a project (List tab, Board columns). */
  taskPagesOf: (projectId: string) => ['task-pages', projectId] as const,
  /** Paged task list (`GET /api/projects/:id/tasks/page`; `params` = filters + limit): child of taskPagesOf(projectId). */
  taskPages: (projectId: string, params: TaskPageParams<MaybeListView>) => ['task-pages', projectId, params] as const,
  /**
   * An invalidation target, never a query key: the paged lists of the project that can hold a task of `status` (a
   * status filter that includes it, or none). keysForEvent emits it for a `task.changed` with `status` / `from`;
   * api/invalidate.ts turns it into a predicate over taskPagesOf(projectId), so one Board column refetches, not all.
   */
  taskPagesWithStatus: (projectId: string, status: Status) =>
    ['task-pages', projectId, { withStatus: status }] as const,
  /** Prefix of both task index variants of a project. */
  taskIndexOf: (projectId: string) => ['task-index', projectId] as const,
  /** Task index with counts (`GET /api/projects/:id/tasks/index`): child of taskIndexOf(projectId). */
  taskIndex: (projectId: string, includeArchived: boolean) => ['task-index', projectId, includeArchived] as const,
  /** Prefix of every time-travel board of a project. */
  timeTravelOf: (projectId: string) => ['time-travel', projectId] as const,
  /**
   * The board at a past moment (`GET /api/projects/:id/time-travel?at=`): child of timeTravelOf(projectId); task and
   * subtask events refresh the difference to now and the restore token.
   */
  timeTravel: (projectId: string, at: string) => ['time-travel', projectId, at] as const,
  /** Prefix of every sprint-planning panel list of a project. */
  sprintPlansOf: (projectId: string) => ['sprint-plan', projectId] as const,
  /** Tasks of one planning panel (`GET /tasks?sprint=..&status=..`, `statuses` comma-joined): child of sprintPlansOf. */
  sprintPlan: (projectId: string, sprint: string, statuses: string) =>
    ['sprint-plan', projectId, sprint, statuses] as const,
  /** Prefix of every expanded milestone row's paged task list of a project. */
  milestoneTasksOf: (projectId: string) => ['milestone-tasks', projectId] as const,
  /** Paged tasks of one milestone (expanded row): child of milestoneTasksOf(projectId). */
  milestoneTasks: (projectId: string, milestoneId: string) => ['milestone-tasks', projectId, milestoneId] as const,
  /**
   * One task's detail (`GET /api/tasks/:id`). Its watchers, activity, comments and worker runs have roots of their own,
   * so `['task']` (taskDetails()) and `task(id)` match the detail only.
   */
  task: (id: string) => ['task', id] as const,
  /** Prefix of every open task detail (label renames / recolours, bulk changes). */
  taskDetails: () => ['task'] as const,
  /** Watchers of a task (`GET /api/tasks/:id/watchers`); refreshed by `watchers.changed`. */
  taskWatchers: (id: string) => ['task-watchers', id] as const,
  /** Prefix of every query of the signed-in user's notifications (`notification.changed` invalidates it). */
  notifications: () => ['notifications'] as const,
  /** In-app notification feed (`GET /api/me/notifications`; `unread` = only the unread ones): child of notifications(). */
  notificationFeed: (unread: boolean, kind?: string) =>
    kind ? (['notifications', 'feed', unread, kind] as const) : (['notifications', 'feed', unread] as const),
  /** The shell badge's unread count (`GET /api/me/notifications/unread-count`): child of notifications(). */
  notificationUnreadCount: () => ['notifications', 'unread-count'] as const,
  /** The newest unread notifications the desktop notifier toasts (`GET /api/me/notifications?unread=1&limit=10`): child of notifications(). */
  notificationToasts: () => ['notifications', 'toasts'] as const,
  /** The user's notification settings (`GET /api/me/notification-settings`): child of notifications(). */
  notificationSettings: () => ['notifications', 'settings'] as const,
  /** The project's trash (`GET /api/projects/:id/trash`): deleted tasks and deleted subtasks of live tasks. */
  trash: (projectId: string) => ['trash', projectId] as const,
  /** Badge counts of the project (`GET /api/projects/:id/counts`): trash, archived, tasks per status. */
  projectCounts: (projectId: string) => ['projectCounts', projectId] as const,
  activity: (projectId: string) => ['activity', projectId] as const,
  /** Prefix of both paged activity variants of a task (`activity.added` with the task invalidates it). */
  taskActivityOf: (id: string) => ['task-activity', id] as const,
  /** Paged activity of a task: child of taskActivityOf(id). */
  taskActivity: (id: string, includeDeleted: boolean) => ['task-activity', id, includeDeleted] as const,
  /** Every registered agent across projects (`GET /api/agents`); the other agent lists have roots of their own. */
  agents: () => ['agents'] as const,
  /** Web Push config of the server (`GET /api/push`). */
  pushConfig: () => ['push-config'] as const,
  /** The signed-in user (`GET /api/auth/me`). */
  me: () => ['me'] as const,
  /** Named users (`GET /api/users`). */
  users: () => ['users'] as const,
  /** Outbox status (`GET /api/mail`, admin). */
  mail: () => ['mail'] as const,
  /** Mail log (`GET /api/mail/deliveries`, admin): child of mail(). */
  mailDeliveries: (status?: string) => ['mail', 'deliveries', status ?? 'all'] as const,
  /** Server health detail (`GET /api/health/details`, admin). */
  healthDetails: () => ['health-details'] as const,
  /** `GET /api/meta` (feature flags). */
  meta: () => ['meta'] as const,
  /** Invites for the Users page (`GET /api/invites`). */
  invites: () => ['invites'] as const,
  /** Devices for the Devices page (`GET /api/devices`); `device.changed` invalidates it. */
  devices: () => ['devices'] as const,
  /** Public state of this browser's device request (`GET /api/devices/request`); polled, not event driven. */
  deviceRequest: () => ['device-request'] as const,
  /** Public invite preview (`GET /api/invites/:token`). */
  invitePreview: (token: string) => ['invite-preview', token] as const,
  /** Every (user, project) membership the caller can see (`GET /api/users/memberships`): child of users(). */
  memberships: () => ['users', 'memberships'] as const,
  /** Agents including the removed ones (`GET /api/agents?includeRemoved=true`). */
  agentsWithRemoved: () => ['agents-with-removed'] as const,
  /** Under the `agentsWithRemoved` prefix, so whatever refreshes that list refreshes this one. */
  agentsWithRelatives: () => ['agents-with-removed', 'relatives'] as const,
  /** Measured effort cost per agent (`GET /api/agents/effort`); polled, a heartbeat does not refetch it. */
  agentsEffort: () => ['agents-effort'] as const,
  /** Project leases (`GET /api/projects/:id/leases`); refreshed by `lease.changed`. */
  leases: (projectId: string) => ['leases', projectId] as const,
  /** Number reservations (`GET /api/projects/:id/counters`); refreshed by `reservation.changed`. */
  counters: (projectId: string) => ['counters', projectId] as const,
  /** Prefix of every workers list (any project / includeStopped). */
  allWorkers: () => ['workers'] as const,
  /** Workers (`GET /api/workers`): child of allWorkers(). */
  workers: (projectId?: string, includeStopped = false) => ['workers', projectId ?? 'all', includeStopped] as const,
  /** Path reservations of a task (`GET /api/tasks/:id/paths`): child of task(id), so task.changed refreshes it. */
  taskPaths: (taskId: string) => ['task', taskId, 'paths'] as const,
  /** Trace of a task (`GET /api/tasks/:id/trace`): child of task(id), so task.changed refreshes it. */
  taskTrace: (taskId: string) => ['task', taskId, 'trace'] as const,
  /** Worker runs of a task (`GET /api/tasks/:id/worker-runs`); refreshed by `worker.changed` with the task. */
  taskWorkerRuns: (taskId: string) => ['task-worker-runs', taskId] as const,
  /** An agent's live tool-call trace (`GET /api/agents/:id/tool-calls`): `agent.tool_calls` invalidates it. */
  agentToolCalls: (agentId: string) => ['tool-calls', agentId] as const,
  /** Handoff history of a task (`GET /api/tasks/:id/handoffs`); refreshed by task.changed (a handoff write emits it). */
  taskHandoffs: (taskId: string) => ['task-handoffs', taskId] as const,
  /** Prefix of the agent lists of every project. */
  agentsForAll: () => ['project-agents'] as const,
  /** Agents of one project (`GET /api/projects/:id/agents`): child of agentsForAll(). */
  agentsFor: (projectId: string) => ['project-agents', projectId] as const,
  /** Agents of one project including those removed by the cleanup (`?includeRemoved=true`): child of agentsFor(), so its invalidation covers it. */
  agentsForWithRemoved: (projectId: string) => ['project-agents', projectId, 'with-removed'] as const,
  questions: (projectId: string) => ['questions', projectId] as const,
  /** Questions of every visible project (`GET /api/questions?status=`); invalidated by question.changed / task.changed. */
  questionsAcross: (status?: 'open' | 'answered' | 'provisional') =>
    status ? (['questions-across', status] as const) : (['questions-across'] as const),
  /** `GET /api/waiting` (owner inbox); invalidated by question.changed / task.changed. */
  waiting: () => ['waiting'] as const,
  messages: (projectId: string) => ['messages', projectId] as const,
  templates: (projectId: string) => ['templates', projectId] as const,
  /** Recurring-task schedules of a project (`GET /api/projects/:id/schedules`). */
  schedules: (projectId: string) => ['schedules', projectId] as const,
  /** Milestones of a project with task counts (`GET /api/projects/:id/milestones`); also the prefix of milestonesPage. */
  milestones: (projectId: string) => ['milestones', projectId] as const,
  /** Custom field definitions of a project (prefix: both list variants). */
  fields: (projectId: string) => ['fields', projectId] as const,
  fieldsList: (projectId: string, includeArchived: boolean) => ['fields', projectId, { includeArchived }] as const,
  /** Sprints of a project with stats (`GET /api/projects/:id/sprints`). */
  sprints: (projectId: string) => ['sprints', projectId] as const,
  /** Labels of a project with task counts (`GET /api/projects/:id/labels`). */
  labels: (projectId: string) => ['labels', projectId] as const,
  /** App types of a project with counts (`GET /api/projects/:id/app-types`). */
  appTypes: (projectId: string) => ['app-types', projectId] as const,
  /** Saved filter views of a project (`GET /api/projects/:id/views`). */
  views: (projectId: string) => ['views', projectId] as const,
  /** One page (1-based) of the Milestones tab: child of milestones(projectId). */
  milestonesPage: (projectId: string, page: number) => ['milestones', projectId, 'page', page] as const,
  /** Prefix of every milestone forecast of a project. */
  milestoneForecastsOf: (projectId: string) => ['milestone-forecast', projectId] as const,
  /** Forecast of one milestone (`GET /api/milestones/:id/forecast`): child of milestoneForecastsOf(projectId). */
  milestoneForecast: (projectId: string, milestoneId: string) =>
    ['milestone-forecast', projectId, milestoneId] as const,
  /** Prefix of every decision-log query of a project (`decision.changed` invalidates it). */
  decisions: (projectId: string) => ['decisions', projectId] as const,
  /** The decision log (`taskId` omitted) or the decisions of one task (`GET /api/projects/:id/decisions?taskId=`). */
  decisionsFor: (projectId: string, taskId?: string) => ['decisions', projectId, taskId ?? 'all'] as const,
  /** Voters of one decision (`GET /api/decisions/:id/votes`): child of decisions(projectId), so a vote refreshes it. */
  decisionVoters: (projectId: string, decisionId: string) => ['decisions', projectId, 'voters', decisionId] as const,
  /** Prefix of every notes-history list of a task (the task's own and each subtask's). */
  noteVersionsOf: (taskId: string) => ['note-versions', taskId] as const,
  /** Notes history of the task (`subtaskId` omitted) or of one subtask; child of noteVersionsOf(taskId). */
  noteVersions: (taskId: string, subtaskId?: string) => ['note-versions', taskId, subtaskId ?? 'task'] as const,
  /** Paged comments of a task (`GET /api/tasks/:id/comments`); refreshed by `comment.changed`. */
  comments: (taskId: string) => ['task-comments', taskId] as const,
  /** Who can be @mentioned in a project (`GET /api/projects/:id/mentionables`): child of project(id). */
  mentionables: (projectId: string) => ['project', projectId, 'mentionables'] as const,
  /** Prefix of every paged note-entry list of a task (`task.changed` invalidates it). */
  noteEntries: (taskId: string) => ['note-entries', taskId] as const,
  /** Paged note entries of the task (all) or of one subtask (`GET /api/tasks/:id/note-entries`): child of noteEntries. */
  noteEntryPages: (taskId: string, subtaskId?: string) => ['note-entries', taskId, subtaskId ?? 'all'] as const,
  /** Prefix of the document queries of a task that change with it (`task.changed` invalidates it). */
  documents: (taskId: string) => ['documents', taskId] as const,
  /** Kept versions of one document (`GET /api/documents/:id/versions`): child of documents(taskId). */
  documentVersions: (taskId: string, documentId: string) => ['documents', taskId, 'versions', documentId] as const,
  /**
   * Content of one version of a document (`GET /api/documents/:id?version=`). Immutable, so outside the documents
   * prefix: a new upload has a new version number (the meta in TaskDetail changes) and therefore a new key.
   */
  document: (documentId: string, version: number) => ['document', documentId, version] as const,
  /** Every search of the command palette (refetched after a palette action changes a task). */
  searches: () => ['search'] as const,
  /** Search across projects (`GET /api/search?q=&mode=&kinds=`): child of searches(); kinds sorted and comma-joined (empty = all kinds). */
  search: (q: string, mode: SearchMode, kinds: readonly SearchKind[] = []) =>
    ['search', q, mode, [...kinds].sort().join(',')] as const,
  /** Cross-project attention list (`GET /api/overview`). */
  overview: () => ['overview'] as const,
  /** `GET /api/overview?view=summary` (child of `overview()`, so its invalidations cover it). */
  overviewSummary: () => ['overview', 'summary'] as const,
  /** Prefix of every metrics query of a project (any window / subtask detail). */
  metrics: (projectId: string) => ['metrics', projectId] as const,
  /** One metrics query: child of metrics(projectId). */
  metricsFor: (projectId: string, range: string, includeSubtasks: boolean, weeks: number) =>
    ['metrics', projectId, range, includeSubtasks ? 'subtasks' : 'tasks', weeks] as const,
  /** Prefix of every session-timeline query of a project (any range). */
  timeline: (projectId: string) => ['timeline', projectId] as const,
  /** One timeline query: child of timeline(projectId). */
  timelineFor: (projectId: string, range: string) => ['timeline', projectId, range] as const,
  /** The project's digest schedule (`GET /api/projects/:id/digest-settings`): child of project(id). */
  digestSettings: (id: string) => ['project', id, 'digest-settings'] as const,
  /** Why the digest is off after its webhook was deleted (`GET /api/projects/:id/digest-notice`). */
  digestNotice: (id: string) => ['project', id, 'digest-notice'] as const,
  /** One Markdown digest preview (`search` = its query string); not invalidated by live events, fetched while the dialog is open. */
  digestFor: (projectId: string, search: string) => ['digest', projectId, search] as const,
  /** What changed in a project since `since` (`GET /api/projects/:id/changes`): child of project(id). */
  changes: (id: string, since: string) => ['project', id, 'changes', since] as const,
  /** Prefix of every board review query of a project (`review.changed` invalidates it). */
  review: (projectId: string) => ['review', projectId] as const,
  /** The project's review settings + last result (`GET /api/projects/:id/review-settings`): child of review(projectId). */
  reviewSettings: (projectId: string) => ['review', projectId, 'settings'] as const,
  /** The project's flaky-test registry (`GET /api/projects/:id/flaky-tests`); not covered by live events. */
  flakyTests: (projectId: string) => ['flaky-tests', projectId] as const,
  /** Prefix of every changelog preview of a project. */
  changelog: (projectId: string) => ['changelog', projectId] as const,
  /** One changelog preview (`search` = its query string): child of changelog(projectId). */
  changelogFor: (projectId: string, search: string) => ['changelog', projectId, search] as const,
  /** Outgoing webhooks of a project. */
  webhooks: (projectId: string) => ['webhooks', projectId] as const,
  /** Prefix of every delivery-log query of a webhook (any status filter). */
  webhookDeliveries: (webhookId: string) => ['webhookDeliveries', webhookId] as const,
  /** One delivery-log query: child of webhookDeliveries(webhookId). */
  webhookDeliveriesFor: (webhookId: string, status: string) => ['webhookDeliveries', webhookId, status] as const,
  /** One delivery with its envelope (`GET /api/webhook-deliveries/:id`). */
  webhookDelivery: (id: string) => ['webhookDelivery', id] as const,
  /** `GET /api/github/status` (not invalidated by live events; refetched when the import dialog opens). */
  githubStatus: () => ['github', 'status'] as const,
  /** Prefix of every GitHub issue list of a project. */
  githubIssuesOf: (projectId: string) => ['github-issues', projectId] as const,
  /** One issue list (`search` = its query string); not invalidated by live events (each refetch spends GitHub rate limit). */
  githubIssues: (projectId: string, search: string) => ['github-issues', projectId, search] as const,
};

/**
 * Prefixes of every cached query that holds task rows / index entries of the project: the full and filtered lists,
 * the paged lists, the task index, the sprint-planning panels and the expanded milestone rows. The optimistic reorder
 * (useMoveTask, applyTaskMove) walks these.
 */
export function taskRowPrefixes(projectId: string) {
  return [
    keys.tasks(projectId),
    keys.taskPagesOf(projectId),
    keys.taskIndexOf(projectId),
    keys.sprintPlansOf(projectId),
    keys.milestoneTasksOf(projectId),
  ] as const;
}

/**
 * Prefixes of every agent list (all agents, with the removed ones, per project, and the workers, which embed their
 * agent): what an agent write by this tab (pause, stop, role) refreshes.
 */
export function agentListPrefixes() {
  return [keys.agents(), keys.agentsWithRemoved(), keys.agentsForAll(), keys.allWorkers()] as const;
}

/**
 * Prefixes of every task-list family of the project (taskRowPrefixes plus the relations and the time-travel boards):
 * what a task write by this tab refreshes (`task.changed` invalidates the same set).
 */
export function taskListPrefixes(projectId: string) {
  return [...taskRowPrefixes(projectId), keys.taskRelations(projectId), keys.timeTravelOf(projectId)] as const;
}
