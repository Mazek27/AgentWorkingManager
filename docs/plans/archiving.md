# Plan: archiving

> **archiving** [MCP] — Archive `done` tasks older than N days (flag, not delete). Hidden by default
> in lists and in `register_agent` results; `includeArchived` filter.

## 1. Problem

Done tasks pile up forever: `tasks.list` / `tasksInProject` (`services/task-queries.ts`) return every task of a project, so MCP `list_tasks` (no `status`) and `GET /api/projects/:id/tasks` grow without bound, costing agent tokens and cluttering `ProjectPage` (it fetches all tasks and filters client-side). The only way to shrink the board is `DELETE /api/tasks/:id`, which destroys the task and its subtasks (`tasks.delete`, ON DELETE CASCADE). `projects.list()` `taskCounts.done` and the "All" tab keep counting every finished task ever.

## 2. Scope

| In | Out (non-goals) |
|---|---|
| `tasks.archived_at` (nullable flag + timestamp); archived ⇒ `status = 'done'` | Hard delete / purge of archived tasks (see `soft-delete`) |
| Auto-archive sweep: `done` tasks untouched for N days (`AWM_ARCHIVE_AFTER_DAYS`, default 14, `0` = off) | Per-project N, per-task "never archive" pin |
| Manual archive/unarchive of one task via `update_task` / `PATCH` field `archived` | Archiving subtasks or projects |
| Bulk "archive done now" for a project (REST + UI button) | Bulk archive over MCP (agents should not clean the board) |
| Archived tasks hidden by default from `list_tasks`, `GET .../tasks`, `register_agent.openTasks`, project `taskCounts`; `includeArchived` opt-in | Separate archive page / search inside the archive (use `includeArchived` + `filters-search`) |
| Reopening (status change away from `done`) auto-unarchives | New `ServerEvent` types |
| UI: show-archived toggle, archived chip, archive/unarchive button, "Archive done" button | `awm archive` CLI command (would bypass the running server's event bus) |

## 3. Data model

| Item | Change |
|---|---|
| Drizzle `tasks` | `archivedAt: text('archived_at')` (nullable). Index `tasks_project_archived_idx` on `(projectId, archivedAt)`. |
| Migration | Append `0001_task_archived_at` to `MIGRATIONS`: `ALTER TABLE tasks ADD COLUMN archived_at TEXT;` + `CREATE INDEX IF NOT EXISTS tasks_project_archived_idx ON tasks(project_id, archived_at);`. Runs once (tracked in `_migrations`), so the non-idempotent `ALTER` is safe. If another plan lands a `0001_*` first, take the next free id. |
| Backfill | None: existing rows get `NULL` = not archived. The first sweep after upgrade archives every old `done` task (logged; see Q9). |
| `shared` `TaskSchema` | `+ archivedAt: Timestamp.nullable()` (flows into `TaskWithCounts`, `TaskDetail`). |
| `shared` `UpdateTaskInput` | `+ archived: z.boolean().optional()` (true = archive, false = unarchive). Used by MCP `update_task` (via `.shape`) and `PATCH /api/tasks/:id`. |
| `shared` `ListTasksInput` | `+ includeArchived: z.boolean().optional()` (MCP `list_tasks`). |
| `shared` new `TaskListQuery` | REST query: `{ status?: StatusSchema, includeArchived?: z.stringbool() }` (`z.coerce.boolean` would turn `"false"` into true). Merge into `TaskFilterSchema` if `filters-search` lands first. |
| `shared` new `ArchiveDoneInput` | `{ olderThanDays: z.number().int().min(0).max(3650) }` |
| `shared` new `ProjectWithCountsSchema` | `ProjectSchema.extend({ taskCounts: SubtaskCountsSchema, archivedCount: z.number().int() })`; replaces the server-local `ProjectWithTaskCounts` and web-local `ProjectWithCounts`. |
| `shared` `ACTIVITY_TYPES` | `+ 'task.archived'`, `+ 'task.unarchived'` (activity `type` column has no CHECK, no DDL change). |
| `shared` const | `DEFAULT_ARCHIVE_AFTER_DAYS = 14` |

Age rule: a task is eligible when `status = 'done' AND archived_at IS NULL AND updated_at <= now - N days` (ISO strings compare lexicographically; all written by `util.now`).

## 4. Services

| Function | Signature | Behaviour |
|---|---|---|
| `tasks.update` (changed) | `update(id, input: UpdateTaskInput, actor?)` | Order inside one `mutate`: patch fields, then status, then archive flag. `archived: true` with resulting status ≠ `done` → `ConflictError('Only done tasks can be archived (status: X)')`, nothing written. Status change away from `done` on an archived task → clear `archivedAt` + `task.unarchived {reason:'reopened'}`. `archived` equal to current state → no-op (no activity). Archive/unarchive set `updatedAt = now` (so a manual unarchive is not re-archived by the next sweep). |
| `tasks.list` (changed) | `list(projectId, status?, opts?: { includeArchived?: boolean })` | Default adds `archived_at IS NULL`. |
| `tasksInProject` (changed, `task-queries.ts`) | `(db, projectId, statuses?, includeArchived = false)` | Same filter; `agents.register` openTasks unchanged call → archived never returned (also guaranteed by the archived ⇒ done invariant). |
| `tasks.archiveDone` (new) | `archiveDone(input: { projectId?: string; olderThanDays: number; auto?: boolean }, actor?): { archived: number }` | `projectId` given → `projects.mustGet` (NotFoundError). One `mutate` per chunk of 500: select eligible ids, `UPDATE tasks SET archived_at = ts, updated_at = ts WHERE id IN (...) AND status = 'done' AND archived_at IS NULL` (re-checked in the IMMEDIATE txn, so a concurrent reopen wins). One `task.archived` row per task; events coalesced (below). |
| `projects.list` (changed) | returns `ProjectWithCounts[]` | `taskCounts` counts non-archived tasks only; `archivedCount` = archived tasks. |
| `activity.record` (changed) | `record(input, opts?: { emit?: boolean })` | `emit: false` skips the per-row `activity.added` (bulk path only). |
| `startArchiveSweeper` (new, `services/archive-sweeper.ts`) | `(services, { afterDays, intervalMs = 3_600_000, log }): () => void` | `afterDays <= 0` → no-op. Runs once at start, then `setInterval(...).unref()`; calls `tasks.archiveDone({ olderThanDays: afterDays, auto: true })` with actor `undefined`; catches/logs errors; logs `[awm] auto-archived N task(s)` when N > 0. Returns stop fn, called by `startServer().close()`. |

Activity payloads:

| Type | Payload |
|---|---|
| `task.archived` | `{ auto: boolean, olderThanDays?: number }` (`auto: true` from the sweeper) |
| `task.unarchived` | `{ reason: 'manual' \| 'reopened' }` |

Bus events: single archive/unarchive → `task.changed {projectId, taskId}` + the usual `activity.added`. Bulk → per affected project one `task.changed {projectId}` + one `activity.added {projectId}` (no per-task events; a first sweep may archive hundreds). Concurrency: everything inside `ctx.mutate` (IMMEDIATE); events published after commit.

Config: `startServer({ archiveAfterDays })`; CLI `serve --archive-after-days <n>`; env `AWM_ARCHIVE_AFTER_DAYS`; default `DEFAULT_ARCHIVE_AFTER_DAYS`. CLI > env > default.

## 5. MCP tools

| Tool | Change | Args | Result | Errors |
|---|---|---|---|---|
| `list_tasks` | **changed** | `+ includeArchived?: boolean` (describe: "Include archived (old done) tasks. Default false.") | `{ tasks }`, each task `+ archivedAt` | unchanged |
| `update_task` | **changed** | `+ archived?: boolean` (describe: "true archives a done task (hidden from lists), false restores it.") | `TaskDetail` `+ archivedAt` | `isError` "Only done tasks can be archived (status: X)" |
| `register_agent` | behaviour only | — | `openTasks` never contains archived tasks | — |
| `list_projects` | **changed** result | — | each project `taskCounts` excludes archived, `+ archivedCount` | — |
| `get_task`, `create_task`, others | result `+ archivedAt` | — | — | — |

No new tool (tool count stays 10). `update_task` description gains: `Done tasks are auto-archived after a while; pass archived: false to restore one.`

`MCP_INSTRUCTIONS` (`mcp/server.ts`), append to the last paragraph:

> Done tasks are archived automatically after some days and hidden from list_tasks and register_agent; pass includeArchived: true to list_tasks to see them.

CLAUDE.md agent-protocol block (`cli/claude-md-block.ts`): **no change** (agents never need to archive; open tasks are unaffected). `awm init` re-apply not required.

## 6. REST & SSE

| Method | Path | Body / query | Response | Errors |
|---|---|---|---|---|
| GET | `/api/projects` (changed) | — | `ProjectWithCounts[]` (`taskCounts` excl. archived, `+ archivedCount`) | — |
| GET | `/api/projects/:id/tasks` (changed) | `?status=&includeArchived=true\|false\|1\|0` (`TaskListQuery`) | `TaskWithCounts[]`, archived excluded by default | 400 bad bool/status, 404 |
| PATCH | `/api/tasks/:id` (changed) | `UpdateTaskInput` incl. `archived` | `TaskDetail` | 409 archive non-done, 404 |
| POST | `/api/projects/:id/archive-done` (new) | `ArchiveDoneInput` | `{ archived: number }` (200) | 400, 404 |

- `GET /api/tasks/:id` returns archived tasks normally.
- `x-awm-agent-id` attribution applies to both mutations.
- SSE: no new `ServerEvent` types. Existing mapping covers it: `task.changed` → `['projects']`, `['tasks', projectId]`, `['task', taskId]`; bulk `task.changed` without `taskId` → `['projects']`, `['tasks', projectId]` (open task pages refresh via the `activity.added {projectId}` → `['activity', projectId]` only; acceptable, see Q10).
- `docs/CONTRACT.md`: REST rows above; `taskCounts` note; new activity payloads; new section "Archiving" (eligibility rule, archived ⇒ done, reopen auto-unarchives, `updatedAt` bump, sweeper config, bulk events); status-rules bullet "Changing status away from `done` unarchives the task".

## 7. Claude Code plugin

No hook-script, skill, `hooks.json` or `.mcp.json` change (no new tool name; `TASK_TOOLS` and protocol lines stay valid).

| File | Change |
|---|---|
| `hooks/scripts/capture-state.mjs` | none. `update_task {archived}` returns a `done` task → already clears the current task (correct). |
| `hooks/scripts/session-start.mjs` | none. `GET /api/projects/:id/tasks` without query now excludes archived; it filters to open statuses anyway. |
| `skills/awm-start`, `skills/awm-plan` | none (`openTasks` semantics unchanged). |
| `plugin/README.md` | SessionStart bullet: append "archived tasks are never listed". |
| `plugin/test/hooks.test.mjs` | `capture-state: update_task that archives a done task clears the current task`; `session-start: requests tasks without includeArchived` (asserts `requests[].url`). |
| `plugin.json`, `.claude-plugin/marketplace.json` | version `0.1.0` → `0.1.1`. |

Rollout: hook scripts take effect immediately; open sessions need `/mcp` reconnect to see the new `update_task` / `list_tasks` args.

## 8. Web UI

| Where | Change |
|---|---|
| `api/queries.ts` | `useTasks(projectId, status?, { includeArchived })` key `[...keys.tasks(projectId), { includeArchived }]` (prefix-invalidated); `useArchiveDone(projectId)` mutation (POST, invalidates `task.changed`/`activity.added` for project); `useUpdateTask` unchanged (patch carries `archived`); `ProjectWithCounts` from shared. |
| `ProjectPage` | "Show archived" toggle (checkbox button) next to status tabs, `useState` (URL param `archived=1` if `filters-search` landed); "Archive done" button (visible when ≥1 non-archived done task, `window.confirm`, `olderThanDays: 0`). Tab counts reflect the fetched set. Empty-state text unchanged. |
| `TaskCard` | `archivedAt` → muted card (`opacity-60`) + grey "archived" chip. |
| `TaskPage` | "Archived <timeAgo>" chip; button "Archive" (enabled only when `status === 'done'`) / "Unarchive" next to "Delete task". Status select on an archived task works (server unarchives). |
| `ProjectsPage` `ProjectCard` | `c.total` excludes archived; muted chip "N archived" when `archivedCount > 0`. |
| `ActivityTimeline` | `describeActivity`: `task.archived` → `auto-archived task` (`auto`) / `archived task`; `task.unarchived` → `reopened task (unarchived)` / `unarchived task`. Actor label: `payload.auto === true` → `AWM` instead of `you (UI)`. (The `switch` is exhaustive; TS fails until both cases exist.) |

No new keyboard shortcuts.

## 9. Status rules / edge cases

| Case | Rule |
|---|---|
| Archive a non-`done` task | 409 / `isError`, nothing written |
| `{status:'done', archived:true}` in one call | allowed: status applied first |
| `{status:'todo', archived:true}` | 409 |
| Status `done` → other on archived task (agent, UI, or subtask promotion) | auto-unarchive, `task.unarchived {reason:'reopened'}`. Promotion only fires on `todo` parents, so it cannot hit an archived task. |
| Subtask changes / `add_note` / `sync_subtasks` on an archived task | allowed, stays archived (bumps `updatedAt`, irrelevant once archived) |
| Manual unarchive | `updatedAt = now` → not re-archived for N days |
| Agent disappears | irrelevant: only `done` tasks archive; `assignedAgentId` kept (FK `SET NULL` on agent delete as today) |
| UI-originated (`agentId = null`) | manual UI archive: actor null ("you (UI)"); sweeper: actor null + `auto: true` ("AWM") |
| Delete archived task | allowed as today (`task.deleted`) |
| `get_task` / `GET /api/tasks/:id` on archived | returned normally with `archivedAt` |
| Concurrent reopen during sweep | the bulk `UPDATE` re-checks `status='done' AND archived_at IS NULL` inside the IMMEDIATE txn |
| `AWM_ARCHIVE_AFTER_DAYS=0` / invalid | `0` disables; non-integer or negative → CLI error at start (same style as `parsePort`) |
| Clock skew / `updatedAt` in future | never eligible until passed; acceptable |

## 10. Tests

| File | Case |
|---|---|
| `db.test.ts` | `migration 0001 adds archived_at to an existing 0000 database without data loss` |
| `services.test.ts` | `update archived:true archives a done task, records task.archived, emits task.changed` |
| | `update archived:true on a non-done task throws ConflictError and writes nothing` |
| | `status + archived in one call: done+archive ok, todo+archive conflicts` |
| | `reopening an archived task unarchives it with reason reopened` |
| | `archived:false unarchives (manual) and bumps updatedAt; repeated value is a no-op` |
| | `list excludes archived by default; includeArchived returns them` |
| | `register openTasks never contain archived tasks` |
| | `projects.list taskCounts exclude archived and report archivedCount` |
| | `archiveDone archives only done tasks older than N days, per project or global` |
| | `archiveDone emits one task.changed + one activity.added per project and N task.archived rows` |
| | `archiveDone on unknown project throws NotFoundError` |
| | `sweeper: runs at start, respects afterDays=0, stop() clears the timer` (fake timers) |
| `app.test.ts` | `GET /tasks?includeArchived=true|false|bogus` (incl. `"false"` → excluded, `bogus` → 400) |
| | `PATCH /api/tasks/:id {archived:true} → 409 when not done` |
| | `POST /api/projects/:id/archive-done → {archived}; 404 unknown project` |
| `mcp.test.ts` | `list_tasks hides archived unless includeArchived`; `update_task archived on non-done returns isError`; tool count stays 10 and `update_task` schema has `archived` |
| `plugin/test/hooks.test.mjs` | the two cases in section 7 |

Manual UI checklist:
- [ ] Mark a task done, click Archive: card disappears from list, project card shows "1 archived".
- [ ] Toggle "Show archived": card visible, muted, chip; Unarchive restores it.
- [ ] Change status of an archived task to In progress: archived chip gone, timeline shows "reopened task (unarchived)".
- [ ] Archive button disabled on non-done task.
- [ ] "Archive done" on project page archives all done tasks after confirm; list updates live in a second tab.
- [ ] Start server with `--archive-after-days 0` (off) and with a tiny value against a DB with old done tasks: log line, timeline shows actor "AWM".
- [ ] Dark mode, narrow width.

## 11. Implementation steps

| # | Step | Size |
|---|---|---|
| 1 | `shared`: `archivedAt`, `archived`, `includeArchived`, `TaskListQuery`, `ArchiveDoneInput`, `ProjectWithCountsSchema`, activity types, const; build | S |
| 2 | `db`: Drizzle column + index, migration `0001_task_archived_at`, migration test | S |
| 3 | `task-queries` + `tasks.list` + `projects.list` filtering/counts; `register` test | S |
| 4 | `tasks.update` archive/unarchive/reopen rules + tests | M |
| 5 | `activity.record` `emit` option, `tasks.archiveDone` + tests | M |
| 6 | `archive-sweeper.ts`, `startServer` option, `serve --archive-after-days`, env; tests | S |
| 7 | MCP: `list_tasks` arg, `update_task` description, `MCP_INSTRUCTIONS`; mcp tests | S |
| 8 | REST: `TaskListQuery` on `GET .../tasks`, `POST .../archive-done`; app tests | S |
| 9 | Plugin: README line, 2 hook tests, version bump 0.1.1 | S |
| 10 | Web: queries/keys, `ActivityTimeline`, `TaskCard`, `TaskPage` buttons | M |
| 11 | Web: `ProjectPage` toggle + "Archive done", `ProjectsPage` chip | S |
| 12 | Docs: `CONTRACT.md` (rows, payloads, Archiving section, status rule), README (MCP table args, CLI `--archive-after-days`, env var); `pnpm test`, `pnpm typecheck`, manual checklist | S |

Overall M.

## 12. Open questions

| # | Question | Proposed default |
|---|---|---|
| 1 | Age measure: `updatedAt` (last touch) or time since the last `task.status_changed → done`? | `updatedAt`; no extra query, and "done and untouched for N days" is the useful signal. |
| 2 | Default N? | 14 days; `0` disables. |
| 3 | Sweep on a timer or lazily on read? | Timer: at startup + hourly, `unref()`'d. Reads stay side-effect free. |
| 4 | Single-task archive as an `update_task`/`PATCH` field or a new `archive_task` tool + endpoints? | Field `archived` on `UpdateTaskInput` (no new tool, smallest surface). |
| 5 | Does a status change away from `done` auto-unarchive? | Yes, with `task.unarchived {reason:'reopened'}`; keeps invariant archived ⇒ done. |
| 6 | Should archive/unarchive bump `updatedAt`? | Yes; prevents a manual unarchive being re-archived on the next sweep. |
| 7 | Project `taskCounts`: exclude archived + separate `archivedCount`, or keep counting all? | Exclude + `archivedCount`. |
| 8 | Expose bulk archive (`archiveDone`) over MCP? | No; REST/UI and sweeper only. |
| 9 | First sweep after upgrade archives every old done task at once. OK, or require opt-in (default off)? | OK (logged, reversible via Unarchive). |
| 10 | Bulk path emits project-level events only; an open task page of a bulk-archived task refreshes only on next fetch. Emit per-task `task.changed` instead? | Project-level only; task pages refetch on focus. Revisit if noticed. |
| 11 | Per-project override of N (column on `projects`)? | No; global env/flag in v1. |
| 12 | Plugin version bump for README/test-only change? | Yes, `0.1.1`. |
