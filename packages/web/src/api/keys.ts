export const keys = {
  projects: () => ['projects'] as const,
  project: (id: string) => ['project', id] as const,
  /** Child of keys.project(id), so `project.changed` invalidation refetches it too. */
  projectNotes: (id: string) => ['project', id, 'notes'] as const,
  tasks: (projectId: string) => ['tasks', projectId] as const,
  task: (id: string) => ['task', id] as const,
  activity: (projectId: string) => ['activity', projectId] as const,
  agents: () => ['agents'] as const,
  agentsFor: (projectId: string) => ['agents', projectId] as const,
  questions: (projectId: string) => ['questions', projectId] as const,
  messages: (projectId: string) => ['messages', projectId] as const,
  templates: (projectId: string) => ['templates', projectId] as const,
  /** Prefix of every notes-history list of a task (the task's own and each subtask's). */
  noteVersionsOf: (taskId: string) => ['note-versions', taskId] as const,
  /** Notes history of the task (`subtaskId` omitted) or of one subtask; child of noteVersionsOf(taskId). */
  noteVersions: (taskId: string, subtaskId?: string) => ['note-versions', taskId, subtaskId ?? 'task'] as const,
  /** Cross-project attention list (`GET /api/overview`). */
  overview: () => ['overview'] as const,
  /** Prefix of every metrics query of a project (any window / subtask detail). */
  metrics: (projectId: string) => ['metrics', projectId] as const,
  /** One metrics query: child of metrics(projectId). */
  metricsFor: (projectId: string, range: string, includeSubtasks: boolean) =>
    ['metrics', projectId, range, includeSubtasks ? 'subtasks' : 'tasks'] as const,
};
