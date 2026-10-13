import type { MaybeListView, TaskPageParams } from '@/lib/tasks/taskPages';

export const keys = {
  projects: () => ['projects'] as const,
  project: (id: string) => ['project', id] as const,
  /** Child of keys.project(id), so `project.changed` invalidation refetches it too. */
  projectNotes: (id: string) => ['project', id, 'notes'] as const,
  /** Visibility and members of a project (`GET /api/projects/:id/access`): child of project(id), so `project.changed` refetches it. */
  projectAccess: (id: string) => ['project', id, 'access'] as const,
  tasks: (projectId: string) => ['tasks', projectId] as const,
  /** Task relations edges (`GET /api/projects/:id/relations`, the Graph tab): child of tasks(projectId). */
  taskRelations: (projectId: string) => ['tasks', projectId, 'relations'] as const,
  /** Paged task list (`GET /api/projects/:id/tasks/page`; `params` = filters + limit): child of tasks(projectId). */
  taskPages: (projectId: string, params: TaskPageParams<MaybeListView>) => ['tasks', projectId, 'page', params] as const,
  /** Task index with counts (`GET /api/projects/:id/tasks/index`): child of tasks(projectId). */
  taskIndex: (projectId: string, includeArchived: boolean) => ['tasks', projectId, 'index', includeArchived] as const,
  /**
   * The board at a past moment (`GET /api/projects/:id/time-travel?at=`): child of tasks(projectId), so every task /
   * subtask change refreshes the difference to now and the restore token.
   */
  timeTravel: (projectId: string, at: string) => ['tasks', projectId, 'time-travel', at] as const,
  task: (id: string) => ['task', id] as const,
  /** Watchers of a task (`GET /api/tasks/:id/watchers`): child of task(id), so task events refetch it too. */
  taskWatchers: (id: string) => ['task', id, 'watchers'] as const,
  /** Prefix of every query of the signed-in user's notifications (`notification.changed` invalidates it). */
  notifications: () => ['notifications'] as const,
  /** In-app notification feed (`GET /api/me/notifications`; `unread` = only the unread ones): child of notifications(). */
  notificationFeed: (unread: boolean, kind?: string) => (kind ? (['notifications', 'feed', unread, kind] as const) : (['notifications', 'feed', unread] as const)),
  /** The user's notification settings (`GET /api/me/notification-settings`): child of notifications(). */
  notificationSettings: () => ['notifications', 'settings'] as const,
  /** The project's trash (`GET /api/projects/:id/trash`): deleted tasks and deleted subtasks of live tasks. */
  trash: (projectId: string) => ['trash', projectId] as const,
  /** Badge counts of the project (`GET /api/projects/:id/counts`): trash, archived, tasks per status. */
  projectCounts: (projectId: string) => ['projectCounts', projectId] as const,
  /** Unread notification count without the feed (`GET /api/me/notifications/unread-count`): child of notifications(). */
  unreadCount: () => ['notifications', 'unread-count'] as const,
  activity: (projectId: string) => ['activity', projectId] as const,
  /** Paged activity of a task: child of task(id), so task / activity events refetch it. */
  taskActivity: (id: string, includeDeleted: boolean) => ['task', id, 'activity', includeDeleted] as const,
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
  /** `GET /api/meta` (feature flags). */
  meta: () => ['meta'] as const,
  /** Invites for the Users page (`GET /api/invites`). */
  invites: () => ['invites'] as const,
  /** Public invite preview (`GET /api/invites/:token`). */
  invitePreview: (token: string) => ['invite-preview', token] as const,
  /** Every (user, project) membership the caller can see (`GET /api/users/memberships`): child of users(). */
  memberships: () => ['users', 'memberships'] as const,
  /** Agents including the removed ones (`?includeRemoved=true`): child of agents(), so `agent.changed` refetches it. */
  agentsWithRemoved: () => ['agents', 'with-removed'] as const,
  /** Workers (`GET /api/workers`): child of agents(), so `agent.changed` refetches it too. */
  workers: (projectId?: string, includeStopped = false) => ['agents', 'workers', projectId ?? 'all', includeStopped] as const,
  /** Worker runs of a task (`GET /api/tasks/:id/worker-runs`): child of task(id). */
  taskWorkerRuns: (taskId: string) => ['task', taskId, 'worker-runs'] as const,
  agentsFor: (projectId: string) => ['agents', projectId] as const,
  questions: (projectId: string) => ['questions', projectId] as const,
  /** Questions of every visible project (`GET /api/questions?status=`); invalidated by question.changed / task.changed. */
  questionsAcross: (status?: 'open' | 'answered') => (status ? (['questions-across', status] as const) : (['questions-across'] as const)),
  messages: (projectId: string) => ['messages', projectId] as const,
  templates: (projectId: string) => ['templates', projectId] as const,
  /** Recurring-task schedules of a project (`GET /api/projects/:id/schedules`). */
  schedules: (projectId: string) => ['schedules', projectId] as const,
  /** Milestones of a project with task counts (`GET /api/projects/:id/milestones`). */
  milestones: (projectId: string) => ['milestones', projectId] as const,
  /** Custom field definitions of a project (prefix: both list variants). */
  fields: (projectId: string) => ['fields', projectId] as const,
  fieldsList: (projectId: string, includeArchived: boolean) => ['fields', projectId, { includeArchived }] as const,
  /** Sprints of a project with stats (`GET /api/projects/:id/sprints`). */
  sprints: (projectId: string) => ['sprints', projectId] as const,
  /** Labels of a project with task counts (`GET /api/projects/:id/labels`). */
  labels: (projectId: string) => ['labels', projectId] as const,
  /** Saved filter views of a project (`GET /api/projects/:id/views`). */
  views: (projectId: string) => ['views', projectId] as const,
  /** One page (1-based) of the Milestones tab: child of milestones(projectId). */
  milestonesPage: (projectId: string, page: number) => ['milestones', projectId, 'page', page] as const,
  /** Forecast of one milestone (`GET /api/milestones/:id/forecast`): child of milestones(projectId). */
  milestoneForecast: (projectId: string, milestoneId: string) => ['milestones', projectId, 'forecast', milestoneId] as const,
  /** Paged tasks of one milestone (expanded row): child of tasks(projectId). */
  milestoneTasks: (projectId: string, milestoneId: string) => ['tasks', projectId, 'milestone', milestoneId] as const,
  /** Prefix of every decision-log query of a project (`decision.changed` invalidates it). */
  decisions: (projectId: string) => ['decisions', projectId] as const,
  /** The decision log (`taskId` omitted) or the decisions of one task (`GET /api/projects/:id/decisions?taskId=`). */
  decisionsFor: (projectId: string, taskId?: string) => ['decisions', projectId, taskId ?? 'all'] as const,
  /** Prefix of every notes-history list of a task (the task's own and each subtask's). */
  noteVersionsOf: (taskId: string) => ['note-versions', taskId] as const,
  /** Notes history of the task (`subtaskId` omitted) or of one subtask; child of noteVersionsOf(taskId). */
  noteVersions: (taskId: string, subtaskId?: string) => ['note-versions', taskId, subtaskId ?? 'task'] as const,
  /** Paged comments of a task (`GET /api/tasks/:id/comments`): child of task(id), so task events refetch it too. */
  comments: (taskId: string) => ['task', taskId, 'comments'] as const,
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
  /** Full-text search across projects (`GET /api/search?q=`): child of searches(). */
  search: (q: string) => ['search', q] as const,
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
  /** One Markdown digest preview (`search` = its query string); not SSE-invalidated, fetched while the dialog is open. */
  digestFor: (projectId: string, search: string) => ['digest', projectId, search] as const,
  /** Prefix of every board review query of a project (`review.changed` invalidates it). */
  review: (projectId: string) => ['review', projectId] as const,
  /** Live board review report (`GET /api/projects/:id/review`): child of review(projectId). */
  reviewReport: (projectId: string) => ['review', projectId, 'report'] as const,
  /** The project's review settings + last result (`GET /api/projects/:id/review-settings`): child of review(projectId). */
  reviewSettings: (projectId: string) => ['review', projectId, 'settings'] as const,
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
  /** `GET /api/github/status` (not SSE-invalidated; refetched when the import dialog opens). */
  githubStatus: () => ['github', 'status'] as const,
  /** Prefix of every GitHub issue list of a project. */
  githubIssuesOf: (projectId: string) => ['github-issues', projectId] as const,
  /** One issue list (`search` = its query string); not SSE-invalidated (each refetch spends GitHub rate limit). */
  githubIssues: (projectId: string, search: string) => ['github-issues', projectId, search] as const,
};
