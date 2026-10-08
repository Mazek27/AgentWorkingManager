# Plan: milestones [MCP]

> **milestones** [MCP] — Named per-project groups of tasks (a release, a feature area) so the tasks of one
> can be found together: `tasks.milestoneId`, a `milestone` filter, CRUD in the UI and via MCP.

**Status: implemented** (migration `0016_milestones`; CONTRACT "Milestones"). Written after the fact as the
design record, in the format of the other plans.

## 1. Problem

Tasks of one project are a flat list. Work that belongs together (everything for `v1.0`, everything in
"Onboarding") can only be found by naming conventions in titles or by text search, which neither the UI's
filters nor an agent's `list_tasks` can rely on. There is no per-project place to define such a group, no way
to attach a task to one, and no progress per group.

## 2. Scope

In:
- Per-project named milestones: `name`, optional `description`, optional `dueDate` (`YYYY-MM-DD`, informational).
- A task belongs to at most one milestone (`tasks.milestone_id`, nullable); set on create or later; cleared on
  milestone delete (`ON DELETE SET NULL`).
- Filter tasks by milestone: REST `?milestone=<id>|none`, MCP `list_tasks {milestone: "<name>" | "none"}`,
  UI select in the filter bar (URL `?milestone=`).
- Milestone CRUD: service + REST (UI, by id) + MCP (`list_milestones`, `set_milestone` upsert,
  `delete_milestone`, by name). The list carries task counts by status (progress).
- `register_agent` result lists milestone names.
- UI: "Milestones" dialog (list with progress and "Show tasks", create / edit / delete), "Milestone" select in
  "New task" and on the task page, a milestone chip on task cards.
- Activity + SSE for milestone changes; `task.updated {changed: ['milestoneId']}` for membership changes.

Out (non-goals):
- A milestone status (open / closed) or anything happening when `dueDate` passes; ordering other than by name.
- Cross-project milestones; nested milestones; a task in several milestones.
- Exporting milestones to GitHub issues, or into the changelog export.
- Protocol-text changes (the tools describe themselves; no `AWM_PROTOCOL_VERSION` bump).
- Plugin changes beyond the ignored-tools comment (the SessionStart line keeps templates only).

## 3. Data model

New table `milestones` (Drizzle in `packages/server/src/db/schema.ts` + DDL in `migrations.ts`):

| Column | Type | Notes |
|---|---|---|
| `id` | TEXT PK | nanoid |
| `project_id` | TEXT NOT NULL | `REFERENCES projects(id) ON DELETE CASCADE` |
| `name` | TEXT NOT NULL `COLLATE NOCASE` | unique per project |
| `description` | TEXT | nullable |
| `due_date` | TEXT | nullable, `YYYY-MM-DD` |
| `created_at` / `updated_at` | TEXT NOT NULL | ISO-8601 |

`CREATE UNIQUE INDEX milestones_project_name_uq ON milestones(project_id, name)` (inherits NOCASE).
`ALTER TABLE tasks ADD COLUMN milestone_id TEXT REFERENCES milestones(id) ON DELETE SET NULL` and
`CREATE INDEX tasks_project_milestone_idx ON tasks(project_id, milestone_id)`.

Migration `0016_milestones`, additive only; existing tasks get NULL.

`@awm/shared` additions: `MilestoneName` (trimmed, 1..80), `MilestoneDueDate` (`z.iso.date()`),
`MilestoneSchema`, `MilestoneTaskCountsSchema`, `MilestoneWithCountsSchema`, `CreateMilestoneInput`,
`UpdateMilestoneInput`, `SetMilestoneInput`; `TaskSchema.milestoneId`; `CreateTaskInput` + `milestoneId?` /
`milestone?`; `UpdateTaskInput` + `milestoneId?: Id | null` / `milestone?: name | null`; `TaskFilterBaseSchema`
+ `milestone`; `ListTasksInput` + `milestone`; `RegisterAgentResultSchema.milestones`; `ACTIVITY_TYPES` +
`milestone.created | updated | deleted`; `ServerEventSchema.type` + `milestone.changed`.

## 4. Services

`packages/server/src/services/milestones.ts`, `createMilestonesService(ctx, { activity, agents, projects })`,
built before `tasks` (which gets a `milestones` dep). `milestoneNamesOf(db, projectId)` in `task-queries.ts`
for `agents.register`.

| Function | Behaviour |
|---|---|
| `list(projectId): MilestoneWithCounts[]` | `projects.mustGet`; by name; counts over live tasks grouped by status. |
| `get` / `mustGet` / `getByName` / `mustGetByName` | as templates; `NotFoundError` lists the available names. |
| `create` / `update` / `delete` / `upsertByName` / `deleteByName` | as templates; delete counts the detached live tasks for the payload and emits `task.changed` when > 0. |

`tasks.create` / `applyUpdate` resolve the milestone with `resolveMilestoneId` (name wins over id; the id must
belong to the task's project, else `ConflictError`); `milestoneId` joins `PATCHABLE`, so `task.updated`
records it. `taskFilterWhere` adds the `milestone` condition.

## 5. MCP tools

| Tool | Status | Args | Result |
|---|---|---|---|
| `list_milestones` | new | `projectId`, `agentId?` | `{ milestones: [{ name, description, dueDate, taskCounts }] }` |
| `set_milestone` | new | `projectId`, `name`, `description?`, `dueDate?`, `agentId?` | `{ name, description, dueDate, created }` |
| `delete_milestone` | new | `projectId`, `name`, `agentId?` | `{ deleted: name }` |
| `list_tasks` | changed | `+ milestone?` (name or `none`) | unchanged |
| `create_task` / `update_task` | changed | `+ milestone?` (`update_task`: `null` removes), `milestoneId?` | unchanged |
| `register_agent` | changed | — | `+ milestones: string[]` |

## 6. REST & SSE

See CONTRACT "REST" (`/api/projects/:id/milestones`, `/api/milestones/:id`, `?milestone=` on the task list),
"SSE" (`milestone.changed` → `['milestones', projectId]`; `task.changed` also invalidates it for the counts)
and "Activity payloads".

## 7. Web UI

`components/MilestonesModal.tsx`; `TaskFilterBar` milestone select; `NewTaskForm` select; `TaskPage`
`MilestoneSelect`; `TaskCard` chip via `MilestoneNamesContext` (provided by `ProjectPage`);
`describeActivity` cases; `lib/taskFilters` `milestone` param.

## 8. Tests

`services.test.ts` `describe('milestones')`, `app.test.ts` milestones CRUD + task membership + filter,
`mcp.test.ts` `describe('milestones')` (27 tools), `db.test.ts` `migration 0016_milestones`, web
`invalidate.test.ts`, `ActivityTimeline.test.ts`, `lib/taskFilters.test.ts`.
