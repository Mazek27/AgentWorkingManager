export const keys = {
  projects: () => ['projects'] as const,
  project: (id: string) => ['project', id] as const,
  tasks: (projectId: string) => ['tasks', projectId] as const,
  task: (id: string) => ['task', id] as const,
  activity: (projectId: string) => ['activity', projectId] as const,
  agents: () => ['agents'] as const,
  agentsFor: (projectId: string) => ['agents', projectId] as const,
  questions: (projectId: string) => ['questions', projectId] as const,
  messages: (projectId: string) => ['messages', projectId] as const,
};
