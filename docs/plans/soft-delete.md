# Plan: soft-delete — recoverable deletes for tasks and subtasks

> **soft-delete** [MCP] — Tasks/subtasks get `deletedAt`; lists exclude them; activity rows keep
> pointing at a real row; `restore` endpoint/tool; hard purge via `awm` CLI.

## 1. Problem

`tasks.delete()` (`services/tasks.ts`) runs `DELETE FROM tasks`. The `subtasks.task_id ... ON DELETE CASCADE` FK (`db/migrations.ts` `0000_init`) then wipes every subtask. `subtasks.delete()` and `subtasks.sync({prune:true})` (`services/subtasks.ts`) hard-delete rows too. A misclick in the UI (`TaskPage.tsx` `window.confirm`) or a careless `prune` loses the task and its notes for good. The `activity` table has no FKs on purpose (`db/schema.ts`), so its rows are left with `task_id`/`subtask_id` values that point at nothing. The UI works around this by never linking `task.deleted` entries (`ActivityTimeline.tsx` `LINKABLE_EXCLUDED`), but the other activity rows of a deleted task (`task.created`, `note.added`, ...) still link to a "Task not found" page. Nothing can be restored, and nothing cleans up.

## 2. Scope

**In**
- Nullable `deleted_at` column on `tasks` and `subtasks` (migration `0001_soft_delete`).
- `DELETE /api/tasks/:id`, `DELETE /api/subtasks/:id` and `sync {prune:true}` become soft deletes. The API shapes (204 / `TaskDetail`) do not change.
- Deleted rows disappear from every list, count, detail and mutation path (`register_agent.openTasks`, `list_tasks`, `get_task`, project `taskCounts`, subtask counts, `subtasksOf`).
- Restore: `POST /api/tasks/:id/restore`, `POST /api/subtasks/:id/restore`, and the MCP tool `restore_task(taskId, subtaskId?)`.
- Trash listing: `GET /api/projects/:id/trash`, MCP `list_tasks {deleted:true}`, and `GET /api/tasks/:id?includeDeleted=true` for the UI.
- New activity types `task.restored`, `subtask.restored`, `trash.purged`.
- `awm purge [--older-than <days>] [--all] [--project <name|id>] [--dry-run] [--db <path>]`. It hard-deletes soft-deleted rows and detaches the activity rows that pointed at them.
- Web: a trash view on ProjectPage, a deleted banner with Restore on TaskPage, confirm texts, and timeline labels.

**Out (non-goals)**
- A `delete_task` MCP tool. Deleting stays a human (UI/REST) action; agents only soft-delete subtasks via `sync_subtasks prune`. See OQ1.
- Undo toasts and an optimistic undo (→ **ui-editing**).
- Automatic or scheduled purge (→ **db-backup-vacuum** may add a schedule).
- Project deletion and archiving (→ **archiving**, which is a separate flag with separate semantics).
- `deletedBy` columns. The actor is already in the `task.deleted` / `subtask.deleted` activity row.
- Tombstones for tasks hard-deleted before this migration (OQ4).
- `sync_subtasks` resurrecting a soft-deleted subtask whose title matches (OQ6).
- REST/MCP purge. Purge is CLI-only, so neither the browser nor agents can do it.

## 3. Data model

| Item | Change |
|---|---|
| `db/schema.ts` `tasks` | `deletedAt: text('deleted_at')` (nullable) + `index('tasks_project_deleted_idx').on(t.projectId, t.deletedAt)` |
| `db/schema.ts` `subtasks` | `deletedAt: text('deleted_at')` (nullable) |
| `db/schema.ts` `activity` | Unchanged. Update the comment: "activity rows keep pointing at soft-deleted rows; `awm purge` nulls `task_id`/`subtask_id` of purged rows". |
| `db/migrations.ts` | Append `0001_soft_delete`: `ALTER TABLE tasks ADD COLUMN deleted_at TEXT; ALTER TABLE subtasks ADD COLUMN deleted_at TEXT; CREATE INDEX IF NOT EXISTS tasks_project_deleted_idx ON tasks(project_id, deleted_at);` |
| Migration safety | `ADD COLUMN` with a NULL default is O(1) in SQLite and runs in `runMigrations`' IMMEDIATE txn. `ALTER ... ADD COLUMN` has no `IF NOT EXISTS`, but `_migrations` tracking prevents a re-run. Existing DBs: all rows get `NULL` = live. |
| Backfill | None. Activity rows of tasks hard-deleted before `0001` stay orphaned, as today (OQ4). |
| FK cascade | `subtasks ON DELETE CASCADE` stays. It now fires only on purge. |
| `shared` `TaskSchema` | `+ deletedAt: Timestamp.nullable()` |
| `shared` `SubtaskSchema` | `+ deletedAt: Timestamp.nullable()` |
| `shared` `ACTIVITY_TYPES` | `+ 'task.restored', 'subtask.restored', 'trash.purged'` (`activity.type` has no CHECK in the DDL, so no migration is needed) |
| `shared` `ListTasksInput` | `+ deleted: z.boolean().optional()` (true = only deleted tasks) |
| `shared` new | `RestoreTaskInput = z.object({ subtaskId: Id.optional() })` |
| `shared` new | `DeletedSubtaskSchema = SubtaskSchema.extend({ taskTitle: z.string() })`; `TrashSchema = z.object({ tasks: z.array(TaskWithCountsSchema), subtasks: z.array(DeletedSubtaskSchema) })` |

Semantics: a **task is deleted** iff `tasks.deleted_at IS NOT NULL`. A **subtask is visible** iff its own `deleted_at IS NULL` **and** its parent is live. Deleting a task does **not** stamp its subtasks. When the task is restored, its subtasks come back exactly as they were, and the ones deleted earlier on their own stay in the trash.

## 4. Services

### Read paths (exclude deleted by default)

| Location | Change |
|---|---|
| `task-queries.ts` `tasksInProject(db, projectId, statuses?, opts?: {deleted?: boolean})` | adds `deleted ? isNotNull(tasks.deletedAt) : isNull(tasks.deletedAt)` |
| `task-queries.ts` `subtaskCounts` | adds `isNull(subtasks.deletedAt)` |
| `task-queries.ts` `subtasksOf` | adds `isNull(subtasks.deletedAt)` |
| `task-queries.ts` new `deletedSubtasksInProject(db, projectId)` | subtasks with `deleted_at` set whose parent is live, joined to `tasks.title` → `DeletedSubtask[]`, ordered by `deletedAt desc` |
| `projects.ts` `list()` grouped counts | adds `isNull(tasks.deletedAt)` |
| `agents.ts` `register()` | unchanged code (gets the filter through `tasksInProject`) |
| `tasks.ts` `get(id, opts?: {includeDeleted?: boolean})` | default → `null` for a deleted task |
| `tasks.ts` / `subtasks.ts` `mustGetTask` | deleted → `NotFoundError('Task', id, 'deleted; restore_task to undo')` |
| `subtasks.ts` `mustGetWithTask`, `tasks.addNote` subtask lookup | deleted subtask → `NotFoundError('Subtask', id, 'deleted')`. A deleted parent → the task error above. |
| `errors.ts` `NotFoundError(entity, id, hint?)` | message `Task not found: <id> (deleted; restore_task to undo)`. Still a 404 / `isError`. |

So every mutation on a deleted task or subtask (`update`, `addNote`, `subtasks.add/update/delete/sync`, a second `delete`) fails with `NotFoundError`. Position `max()` queries keep counting deleted rows (harmless; restored rows keep their slot).

### Mutations

| Function | Signature | Behaviour (all in `ctx.mutate`, IMMEDIATE) |
|---|---|---|
| `tasks.delete` (changed) | `delete(id, actor?): void` | `mustGetTask` (live only) → `SET deleted_at = now, updated_at = now`. Activity `task.deleted {title}` (unchanged). Emit `task.changed`. The subtask rows are not touched. |
| `tasks.restore` (new) | `restore(id, actor?): TaskDetail` | Loads the row including deleted. A missing row (never existed / purged) → `NotFoundError`. `deleted_at IS NULL` → `ConflictError('Task is not deleted')`. Otherwise `SET deleted_at = NULL, updated_at = now`. Activity `task.restored {title}`. Emit `task.changed`. Status, assignee, notes and position stay as they were. |
| `tasks.list` (changed) | `list(projectId, status?, opts?: {deleted?: boolean})` | `deleted:true` → only deleted tasks, ordered by `deletedAt desc` |
| `tasks.trash` (new) | `trash(projectId): Trash` | `{ tasks: tasksInProject(..., {deleted:true}), subtasks: deletedSubtasksInProject(...) }`. `mustGet` on the project. |
| `subtasks.delete` (changed) | unchanged | `SET deleted_at = now`. Bumps `tasks.updated_at`. Activity `subtask.deleted {title}`. Emits `subtask.changed` + `task.changed` (counts change). |
| `subtasks.restore` (new) | `restore(id, actor?): Subtask` | Missing → `NotFoundError`. Parent deleted → `ConflictError('Parent task is deleted; restore the task first')`. Not deleted → `ConflictError('Subtask is not deleted')`. Otherwise `SET deleted_at = NULL`. Activity `subtask.restored {title}`. Emits `subtask.changed` + `task.changed`. **No** parent promotion (not a status change). |
| `subtasks.sync` (changed) | unchanged | `prune` → soft delete (same activity as today). `existing` is live subtasks only, so soft-deleted subtasks are never matched; a matching item creates a new row. |
| `trash.purge` (new, `services/trash.ts`) | `purge(opts: {olderThanMs?: number; projectId?: string; dryRun?: boolean}): PurgeResult` | See below. |

`PurgeResult = { projects: { projectId; projectName; tasks: number; subtasks: number }[] }`

**Purge algorithm** (one `ctx.mutate`):
1. `cutoff = now − olderThanMs` (`undefined` = no age limit, i.e. `--all`).
2. Select the deleted tasks with `deleted_at <= cutoff` (scoped to `projectId` if given) → `T`. Select the deleted subtasks of live tasks with `deleted_at <= cutoff` → `S`. The subtasks of tasks in `T` go with the cascade and are counted in `subtasks`.
3. With `dryRun`, return the counts and write nothing.
4. `UPDATE activity SET task_id = NULL, subtask_id = NULL WHERE task_id IN T`, then `UPDATE activity SET subtask_id = NULL WHERE subtask_id IN S`. History stays in the project feed (titles live in the payloads), and no activity row points at a missing row (OQ2).
5. `DELETE FROM subtasks WHERE id IN S`, then `DELETE FROM tasks WHERE id IN T` (the FK cascade removes their subtasks). Chunk the `IN` lists at 500 ids.
6. Per affected project: activity `trash.purged {tasks, subtasks, olderThanDays|null}` (taskId null, agentId null). Emit `task.changed {projectId}` for that project.

**Concurrency:** better-sqlite3 is synchronous and every mutation is IMMEDIATE. A `restore` racing with an out-of-process `awm purge` serialises on the RESERVED lock (`busy_timeout = 5000`). If the restore loses, it gets `NotFoundError`. Purge emits on the CLI process's own bus, which nobody listens to, so open UIs catch up on their next refetch or SSE event (§9).

**Bus events:** none new. Delete and restore reuse `task.changed` / `subtask.changed` / `activity.added`.

## 5. MCP tools

| Tool | Purpose (description line) | Args | Result | Errors (`isError`) |
|---|---|---|---|---|
| **`restore_task`** (new) | "Restore a deleted task (or, with subtaskId, one deleted subtask of a live task). Returns the task." | `taskId`, `subtaskId?`, `agentId?` | trimmed `TaskDetail` (as `get_task`) | task/subtask not found or purged; subtask not in task; not deleted; parent task deleted |
| `list_tasks` (**changed**) | "...Pass deleted: true to list only deleted tasks (trash)." | `+ deleted?: boolean` | `{ tasks }` | unchanged |
| `get_task`, `update_task`, `add_note`, `add_subtasks`, `update_subtask`, `sync_subtasks` (**changed behaviour**) | unchanged descriptions, except that `sync_subtasks` says "prune: true moves subtasks not in items to the trash" | unchanged | unchanged | a deleted task/subtask → `Task not found: <id> (deleted; restore_task to undo)` |
| `register_agent` (**changed behaviour**) | unchanged | unchanged | `openTasks` excludes deleted tasks | unchanged |

Token economy: agent-facing results only contain live rows, except `list_tasks {deleted:true}` and `restore_task`. A `lean()` helper in `mcp/tools.ts` drops `deletedAt` when it is `null` (on the task and on each subtask), next to `trim()`. REST always includes it.

Tool handler: `restore_task` → `subtaskId ? (subtasks.restore(subtaskId) after checking sub.taskId === taskId, else NotFoundError) : tasks.restore(taskId)`, then `trim(lean(tasks.get(taskId)))`.

**`MCP_INSTRUCTIONS`** (`mcp/server.ts`): append one sentence to the last paragraph:
> Deleted tasks are hidden and report "not found (deleted)"; list_tasks with deleted: true shows them and restore_task brings one back. Do not keep working on a deleted task; tell the user.

**CLAUDE.md block** (`cli/claude-md-block.ts`): **no change.** The workflow steps are the same; deletion is rare and the error message is self-explanatory. `awm init` does not need to be re-run.

## 6. REST & SSE

| Method | Path | Body | Returns | Notes |
|---|---|---|---|---|
| DELETE | `/api/tasks/:id` | — | 204 | **now soft**. 404 if unknown or already deleted. |
| DELETE | `/api/subtasks/:id` | — | 204 | **now soft**. 404 if unknown, deleted, or the parent is deleted. |
| POST | `/api/tasks/:id/restore` | none (no body, so no 415) | `TaskDetail` 200 | 404 unknown/purged, 409 not deleted |
| POST | `/api/subtasks/:id/restore` | none | `Subtask` 200 | 404 unknown/purged, 409 not deleted / parent deleted |
| GET | `/api/tasks/:id?includeDeleted=true` | — | `TaskDetail` (with `deletedAt`) | default (no flag) → 404 for deleted tasks, so the plugin hooks keep working |
| GET | `/api/projects/:id/trash` | — | `Trash` `{tasks, subtasks}` | newest deleted first |
| GET | `/api/projects/:id/tasks?status=&deleted=true` | — | `TaskWithCounts[]` | `deleted` mirrors `ListTasksInput.deleted` |
| GET | `/api/projects` | — | `taskCounts` exclude deleted | behaviour change |
| PUT | `/api/tasks/:id/subtasks/sync` | unchanged | unchanged | `prune` soft-deletes |

- Query schemas: `TasksQuery += deleted: z.enum(['true','false']).transform(...)`, and a `TaskQuery` with `includeDeleted` in `routes/tasks.ts`. Restore routes use `actorFrom(c, s)`.
- `ServerEvent`: **no new types.**
- Web invalidation: new key `keys.trash(projectId) = ['trash', projectId]`. `task.changed` and `subtask.changed` additionally invalidate `['trash', projectId]`.
- CONTRACT.md: the rows above; Errors gain 409 for restore; new **"Soft delete"** section (semantics, visibility rule, restore rules, `includeDeleted`, purge detaches activity ids); activity payloads `task.restored {title}`, `subtask.restored {title}`, `trash.purged {tasks, subtasks, olderThanDays}` (taskId null); "Subtask sync" `prune` wording; invalidation list.

## 7. Claude Code plugin

| File | Change |
|---|---|
| `hooks/scripts/capture-state.mjs` | `TASK_TOOLS` += `'restore_task'` (its result is a `TaskDetail`, so the restored task becomes current, same as `get_task`). Regex unchanged. |
| `hooks/scripts/session-start.mjs` | **No change.** `GET /api/projects/:id/tasks` already excludes deleted tasks, and the protocol lines are unchanged. |
| `hooks/scripts/todo-sync.mjs`, `stop-reminder.mjs` | **No change.** A deleted current task still answers 404 on `PUT .../sync` / `GET /api/tasks/:id` (no `includeDeleted`), so both keep clearing `taskId`. Add a test that pins this. |
| `skills/awm-start/SKILL.md` | One bullet under "IDs": "If a task answers 'not found (deleted)', it was moved to the trash: tell the user; `restore_task` brings it back if they ask." |
| `skills/awm-plan/SKILL.md` | **No change.** |
| `plugin/README.md` | capture-state row: add `restore_task` to the tool list. todo-sync/stop-reminder rows: "a deleted (trashed) task is forgotten like a missing one". |
| `test/hooks.test.mjs` | New cases (§10). |
| `hooks/hooks.json`, `.mcp.json` | **No change.** |
| Version | Next minor: `0.1.0` → `0.2.0` (or the minor after whichever plan lands first) in `plugin/.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json`. |

Rollout: hook-script edits take effect immediately. The skill text needs `/reload-plugins`. The new tool needs `pnpm build`, a server restart and an `/mcp` reconnect.

## 8. Web UI

| Where | Change |
|---|---|
| `api/keys.ts` | `trash: (projectId) => ['trash', projectId]` |
| `api/invalidate.ts` | `task.changed` / `subtask.changed` → also `keys.trash(projectId)` |
| `api/queries.ts` | `useTrash(projectId)`. `useTask(id)` fetches with `?includeDeleted=true`. `useRestoreTask()` and `useRestoreSubtask()` (invalidate task, tasks, trash, projects, activity). `useDeleteTask` stops calling `removeQueries`. |
| `pages/ProjectPage.tsx` | A "Trash (n)" toggle at the end of the status filter row (shown only when n > 0), with `n = tasks + subtasks` from `useTrash`. When on, it renders `TrashList` in place of the task list. |
| `components/TrashList.tsx` (new) | Two sections. **Tasks**: title (links to TaskPage), `subtaskCounts`, "deleted {timeAgo}", Restore button. **Subtasks**: title, "in {taskTitle}" (link), "deleted {timeAgo}", Restore button. Empty → `EmptyState "Trash is empty"`. Footer hint: "Deleted items are removed permanently with `awm purge`." |
| `pages/TaskPage.tsx` | When `task.deletedAt` is set: an amber banner "In trash since {timeAgo} · Restore". All edit controls disabled (`readOnly` prop on `EditableTitle`, status select, `SubtaskRow`, note forms). Delete button hidden. Confirm texts: `Move task "X" and its subtasks to the trash?` / `Move subtask "X" to the trash?`. After a task delete it still navigates to the project. |
| `components/ActivityTimeline.tsx` | `describeActivity`: `task.restored` → `restored task "X"`; `subtask.restored` → `restored subtask "X"`; `trash.purged` → `purged N tasks and M subtasks from the trash`. Remove `task.deleted` from `LINKABLE_EXCLUDED` (TaskPage now shows trashed tasks). Rows with `taskId = null` (purged) are not links anyway. |

No keyboard additions.

## 9. Status rules / edge cases

| Case | Rule |
|---|---|
| Delete in any status (`todo`/`in_progress`/`done`/`blocked`) | allowed; status preserved; no `status_changed` |
| Restore | Status, `assignedAgentId`, notes and position are restored unchanged. An `in_progress` task whose agent has gone stays `in_progress` (→ heartbeat-auto-release). |
| Subtask delete/restore | not a status change → no parent promotion. Counts on the parent change; no auto-complete (as today). |
| `done` task + open subtask warning | computed on live subtasks only; deleting an open subtask can clear the warning |
| Task deleted while an agent works on it | The agent's next call gets `isError "Task not found: <id> (deleted; restore_task to undo)"`. Plugin hooks clear `taskId` on the 404. |
| Subtask of a deleted task | invisible; any mutation → task NotFound; restore only via the task |
| Subtask deleted individually, then task deleted, then task restored | the subtask stays in the trash (own `deletedAt`) and is restorable afterwards |
| Restore a subtask whose title now duplicates a live one (e.g. sync re-created it) | allowed; duplicates are already legal; sync matches the first by position |
| `sync_subtasks` item matching a trashed subtask's title | creates a new subtask; the trashed one is left alone (OQ6) |
| UI-originated delete/restore | `agentId = null` activity ("you (UI)"). `x-awm-agent-id` is honoured as today. |
| Agent row disappears | agents are never deleted; `assigned_agent_id ON DELETE SET NULL` unchanged |
| Purge while a UI is open | the CLI's bus is local, so there is no SSE. The trash refreshes on the next refetch (window focus / next event). Documented. |
| Purge of tasks referenced by activity | the ids are nulled, so the rows stay in the project feed as plain text |
| Legacy (pre-`0001`) hard-deleted tasks | orphaned activity unchanged; those links show "Task not found" (as today for non-`task.deleted` rows) |
| `PATCH` with `deletedAt` | not in `UpdateTaskInput`/`PATCHABLE`, so it is ignored; delete/restore only via the dedicated endpoints |

## 10. Tests

**Services** (`services/services.test.ts`, new `describe('soft delete')`):
- `tasks.delete sets deletedAt and hides the task from list, get, register openTasks and project taskCounts`
- `tasks.delete keeps subtask rows and activity rows pointing at the task`
- `mutations on a deleted task throw NotFoundError with the restore hint (update, addNote, subtasks.add/update/delete/sync, delete again)`
- `tasks.restore brings back the task with its subtasks, records task.restored and emits task.changed`
- `tasks.restore throws ConflictError for a live task and NotFoundError for an unknown id`
- `subtasks.delete soft-deletes: excluded from subtasksOf and subtaskCounts; emits subtask.changed + task.changed`
- `subtasks.restore records subtask.restored and does not promote the parent`
- `subtasks.restore throws ConflictError when the parent is deleted or the subtask is not deleted`
- `a subtask deleted before its task stays deleted after the task is restored`
- `sync prune soft-deletes; trashed subtasks are never matched or resurrected`
- `tasks.list({deleted:true}) and trash() list deleted tasks and deleted subtasks of live tasks, newest first`
- `trash.purge removes only soft-deleted rows older than the cutoff, nulls activity ids and records trash.purged per project`
- `trash.purge dryRun reports counts and writes nothing; projectId scopes it`

**DB** (`db/db.test.ts`): `migration 0001 adds deleted_at to an existing 0000 database; existing rows stay live`.

**MCP** (`mcp/mcp.test.ts`):
- `exposes the server instructions and 11 tools` (update the count and list)
- `restore_task restores a deleted task and, with subtaskId, a deleted subtask`
- `list_tasks deleted: true lists only trashed tasks; live results omit deletedAt`
- `get_task on a deleted task returns isError mentioning restore_task`
- `restore_task returns isError for a live task and for a subtask of another task`

**REST** (`http/app.test.ts`):
- `DELETE is soft: GET 404, GET ?includeDeleted=true returns deletedAt, POST /restore returns the task`
- `restore returns 409 for live rows and 404 for unknown ids; works without a body`
- `GET /api/projects/:id/trash lists deleted tasks and subtasks`

**CLI** (`cli/purge.test.ts`): `parsePurgeArgs requires --older-than or --all, rejects negative days`; `runPurge prints per-project counts and supports --dry-run` (temp DB file).

**Plugin** (`plugin/test/hooks.test.mjs`):
- `stores the current task after restore_task`
- `forgets a trashed task (404) in todo-sync and stop-reminder` (fake server answers 404, as for a missing task)

**Manual UI checklist**
- [ ] Delete a task from TaskPage, then go back to ProjectPage: the task is gone, "Trash (1)" appears, and the project card counts drop.
- [ ] Open the trashed task from the trash: banner shown, controls disabled; Restore brings it back with its subtasks and notes.
- [ ] Delete a subtask: it disappears and the progress bar updates; restore it from the trash.
- [ ] Delete a subtask, then its task; restore the task: the subtask is still in the trash.
- [ ] A second browser tab updates live on delete and restore (SSE).
- [ ] `awm purge --all --dry-run`, then `awm purge --all`: the trash is empty after a refresh, the feed shows a "purged …" entry, and old entries are no longer links.
- [ ] Timeline labels for restored and purged entries read correctly.

## 11. Implementation steps

| # | Step | Size |
|---|---|---|
| 1 | `shared`: `deletedAt` on Task/Subtask, activity types, `ListTasksInput.deleted`, `RestoreTaskInput`, `DeletedSubtaskSchema`, `TrashSchema` | S |
| 2 | `db`: `schema.ts` columns + index, migration `0001_soft_delete`, db test | S |
| 3 | services read paths: `task-queries` filters, `projects.list`, `tasks.get(includeDeleted)`, `mustGet*` with the `NotFoundError` hint (`errors.ts`) + tests | M |
| 4 | services mutations: soft `tasks.delete`, `subtasks.delete`, `sync prune`; `tasks.restore`, `subtasks.restore`, `tasks.list({deleted})`, `tasks.trash` + tests | M |
| 5 | `services/trash.ts` `purge` (detach activity, chunked deletes, `trash.purged`) wired into `createServices` + tests | M |
| 6 | MCP: `restore_task`, `list_tasks.deleted`, `lean()`, `sync_subtasks` description, `MCP_INSTRUCTIONS` sentence + mcp tests | S |
| 7 | REST: restore routes, `/trash`, `?deleted`, `?includeDeleted` + app tests | S |
| 8 | CLI: `awm purge` (`src/cli/purge.ts` + `cli.ts` command) + test; README "CLI reference" | S |
| 9 | Plugin: `TASK_TOOLS`, awm-start bullet, README rows, tests, version bump | S |
| 10 | Web: keys/invalidate/queries, TaskPage banner + read-only + confirm texts, `TrashList` + ProjectPage toggle, timeline labels | M |
| 11 | Docs: `docs/CONTRACT.md` "Soft delete" section, REST table, payloads, invalidation; README data/CLI notes | S |

Run `pnpm test` and `pnpm typecheck` before every commit.

## 12. Open questions

| # | Question | Proposed default |
|---|---|---|
| OQ1 | Should agents get a `delete_task` MCP tool now that delete is reversible? | **No.** Deleting stays human-only. Revisit if agents need to clean up their own duplicate tasks. |
| OQ2 | On purge, should activity rows of purged items be detached (ids → NULL, history kept) or deleted (true erasure, e.g. of note text)? | **Detach.** Add `--with-activity` later if erasure is needed. |
| OQ3 | Default `awm purge` age when neither flag is given? | Require an explicit choice: `--older-than 30` is the documented recommendation; with neither flag the CLI errors and prints usage. |
| OQ4 | Backfill tombstone rows for tasks hard-deleted before `0001` (from the `task.deleted` payloads) so old activity links resolve? | **No.** Legacy orphans stay as today. |
| OQ5 | Auto-purge (on server start or a timer, e.g. older than 30 days)? | **No.** CLI only; leave scheduling to **db-backup-vacuum**. |
| OQ6 | Should `sync_subtasks` restore a trashed subtask whose title matches an item instead of creating a duplicate? | **No.** Keep sync matching live rows only (simpler, predictable). |
| OQ7 | Should `GET /api/tasks/:id` return trashed tasks by default (200 + `deletedAt`) instead of needing `?includeDeleted=true`? | **No.** A 404 by default keeps the plugin hooks' "forget missing task" logic unchanged. |
| OQ8 | Should purge go through the running server (REST, live SSE) instead of opening the DB directly? | **Direct DB.** It works with the server down; the UI catches up on refetch. |
| OQ9 | Keep `window.confirm` on subtask delete now that it is restorable? | **Keep**, with "trash" wording. Removing it plus an undo toast belongs to **ui-editing**. |
