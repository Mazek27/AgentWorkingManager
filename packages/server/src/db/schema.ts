import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { ACTIVITY_TYPES, STATUSES } from '@awm/shared';

// Runtime DDL lives in ./migrations.ts; keep both in sync.
// Note: projects.name is UNIQUE COLLATE NOCASE in the DDL (not expressible here).

export const projects = sqliteTable('projects', {
  id: text('id').primaryKey(),
  name: text('name').notNull().unique(),
  rootPath: text('root_path'),
  description: text('description'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const agents = sqliteTable(
  'agents',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id),
    sessionLabel: text('session_label'),
    registeredAt: text('registered_at').notNull(),
    lastSeenAt: text('last_seen_at').notNull(),
  },
  (t) => [uniqueIndex('agents_project_name_uq').on(t.projectId, t.name)],
);

export const tasks = sqliteTable(
  'tasks',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id),
    title: text('title').notNull(),
    description: text('description'),
    status: text('status', { enum: STATUSES }).notNull().default('todo'),
    assignedAgentId: text('assigned_agent_id').references(() => agents.id, { onDelete: 'set null' }),
    notes: text('notes'),
    position: integer('position').notNull().default(0),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [index('tasks_project_idx').on(t.projectId)],
);

export const subtasks = sqliteTable(
  'subtasks',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    status: text('status', { enum: STATUSES }).notNull().default('todo'),
    notes: text('notes'),
    position: integer('position').notNull().default(0),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [index('subtasks_task_idx').on(t.taskId)],
);

// No FKs on purpose: activity rows outlive deleted tasks/subtasks.
export const activity = sqliteTable(
  'activity',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').notNull(),
    taskId: text('task_id'),
    subtaskId: text('subtask_id'),
    agentId: text('agent_id'),
    agentName: text('agent_name'),
    type: text('type', { enum: ACTIVITY_TYPES }).notNull(),
    payload: text('payload', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('activity_task_idx').on(t.taskId), index('activity_project_idx').on(t.projectId)],
);
