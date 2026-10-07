import type { Db } from '../db/index.js';
import type { EventBus } from '../events.js';
import { createActivityService } from './activity.js';
import { createAgentsService, type AgentsConfig } from './agents.js';
import { createContext } from './context.js';
import { createProjectsService } from './projects.js';
import { createSubtasksService } from './subtasks.js';
import { createTasksService } from './tasks.js';

export type { Actor } from './context.js';
export type { ActivityService, RecordActivityInput } from './activity.js';
export type { AgentsConfig, AgentsService, RegisterResult, SweepResult } from './agents.js';
export { protocolNotice } from './protocol.js';
export type { ProjectsService, ProjectWithTaskCounts } from './projects.js';
export type { SubtasksService } from './subtasks.js';
export type { TasksService } from './tasks.js';

export type ServicesConfig = AgentsConfig;

export function createServices(db: Db, bus: EventBus, config: ServicesConfig = {}) {
  const ctx = createContext(db, bus);
  const activity = createActivityService(ctx);
  const projects = createProjectsService(ctx, { activity });
  const agents = createAgentsService(ctx, { activity, projects }, config);
  const tasks = createTasksService(ctx, { activity, agents, projects });
  const subtasks = createSubtasksService(ctx, { activity, agents, tasks });
  return { projects, agents, tasks, subtasks, activity };
}

export type Services = ReturnType<typeof createServices>;
