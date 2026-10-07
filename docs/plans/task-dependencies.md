# Plan: task-dependencies [MCP]

> **task-dependencies** [MCP] — Task dependencies. `blockedBy: taskId[]` on tasks; a task is not
> claimable until all dependencies are `done`. Cycle detection. Show dependency chips in the UI;
> `register_agent`/`list_tasks` expose `isReady`.

## 1. Problem

Tasks are independent rows (`packages/server/src/db/schema.ts` `tasks`), so "B can only start after A is done" cannot be expressed. `agents.register` returns every `todo|in_progress|blocked` task (`services/agents.ts` → `tasksInProject`), and agents take one via `update_task` (`assignedAgentId` / `status`) or implicitly via `promoteParent` in `services/subtasks.ts`; nothing stops an agent from starting B before A lands. Ordering can only be written into titles/notes, which neither agents nor the UI interpret.

## 2. Scope

**In**
- Dependency edges task → task (same project) in a join table; exposed as `blockedBy: string[]` + derived `isReady: boolean` on every `TaskWithCounts` (so `register_agent`, `list_tasks`, `GET /api/projects/:id/tasks` get them for free).
- Set at creation (`create_task.blockedBy`), replaced via `update_task.blockedBy` (MCP + REST).
- Validation: unknown id → 404 / `NotFoundError`; self, cross-project, cycle → 409 / `ConflictError`; max 20 per task.
- Readiness gate: an **agent** actor (has `agentId`) cannot move a not-ready task to `in_progress` (explicit status, `create_task` with status, subtask-driven promotion). The UI (actor `null`) may override.
- `TaskDetail` gains `blockedByTasks` / `blocks` (small refs) for the UI and `get_task`.
- Activity `task.dependencies_changed`; `task.changed` fan-out to dependents when readiness can change.
- UI: dependency chips on task cards; Dependencies / Blocks section with add/remove on the task page.
- Protocol text: CLAUDE.md block, MCP instructions, plugin session-start + skills.

**Out (non-goals)**
- `claim_task` / `release_task` (separate **claim-task** plan; it will reuse `assertReady`).
- Automatic status changes (no auto-`blocked` when a dependency is added, no auto-start when it becomes ready).
- Cross-project dependencies, dependency types (relates-to, duplicates), subtask-level dependencies.
- New MCP tools (`add_dependency` / `remove_dependency`): replace-set on `update_task` suffices.
- `task.ready` activity/notifications, graph/Gantt view, `?ready=` list filter (see Open questions).

## 3. Data model

**New table** `task_dependencies` (Drizzle in `db/schema.ts`, DDL in `db/migrations.ts`):

| Column | Type | Notes |
|---|---|---|
| `task_id` | TEXT NOT NULL | FK `tasks(id)` ON DELETE CASCADE — the dependent (waits) |
| `depends_on_task_id` | TEXT NOT NULL | FK `tasks(id)` ON DELETE CASCADE — the prerequisite |
| `created_at` | TEXT NOT NULL | ISO-8601 |
| PK | (`task_id`, `depends_on_task_id`) | dedupes edges |
| CHECK | `task_id <> depends_on_task_id` | guards self-edges |
| Index | `task_dependencies_dep_idx (depends_on_task_id)` | reverse lookup (dependents) |

Migration `0001_task_dependencies` (append to `MIGRATIONS`; never edit `0000_init`):

```sql
CREATE TABLE IF NOT EXISTS task_dependencies (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  depends_on_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, depends_on_task_id),
  CHECK (task_id <> depends_on_task_id)
);
CREATE INDEX IF NOT EXISTS task_dependencies_dep_idx ON task_dependencies(depends_on_task_id);
```

- Existing DBs: additive, no backfill (all tasks start with no deps ⇒ `isReady: true`). `activity.type` has no CHECK in the DDL, so the new activity type needs no migration (Drizzle enum is TS-only).
- Join table over a JSON `blocked_by` column: FK cascade on delete, indexed reverse lookup for fan-out, PK dedupe.

**`@awm/shared` (`packages/shared/src/index.ts`)**

| Item | Change |
|---|---|
| `TaskRefSchema` (new) | `{ id, title, status }` |
| `TaskWithCountsSchema` | `+ blockedBy: Id[]` (prerequisite ids, insertion order), `+ isReady: boolean` (every prerequisite `done`; `true` when none) |
| `TaskDetailSchema` | `+ blockedByTasks: TaskRef[]`, `+ blocks: TaskRef[]` (dependents) |
| `CreateTaskInput` | `+ blockedBy: z.array(Id).max(MAX_DEPENDENCIES).optional()` |
| `UpdateTaskInput` | `+ blockedBy: z.array(Id).max(MAX_DEPENDENCIES).optional()` — replaces the set; `[]` clears |
| `ACTIVITY_TYPES` | `+ 'task.dependencies_changed'` |
| `MAX_DEPENDENCIES` (new) | `20` |
| `TaskSchema`, `ServerEventSchema` | unchanged (`blockedBy` is derived, not a column) |

## 4. Services

All writes stay inside `ctx.mutate` (IMMEDIATE transaction ⇒ writers serialize, including across processes via `busy_timeout`), so validate + cycle check + insert are race-free.

**`services/task-queries.ts`** (read helpers, no service deps)

| Function | Behaviour |
|---|---|
| `queryTasks(db, where)` (changed) | one extra query `task_dependencies JOIN tasks dep ON dep.id = depends_on_task_id WHERE task_id IN (...)` → `blockedBy`, `isReady` per row |
| `dependencyRefs(db, taskId): { blockedByTasks: TaskRef[]; blocks: TaskRef[] }` | for `TaskDetail` |
| `unmetDependencies(db, taskId): TaskRef[]` | prerequisites with `status !== 'done'` |
| `dependentIds(db, taskId): string[]` | reverse lookup for fan-out |
| `assertReady(db, task, actor): void` | if `actor?.agentId` and `unmetDependencies` non-empty → `ConflictError("Task #<id> is waiting on: #a 'Title A' (in_progress), ...; finish those first or pick a task with isReady: true")` |

**`services/tasks.ts`**

| Function | Change / invariants |
|---|---|
| `setDependencies(task, ids, actor)` (private) | dedupe; `id === task.id` → Conflict "cannot depend on itself"; each id must exist (`NotFoundError('Task', id)`) and share `projectId` (Conflict); cycle check: load project edges into `Map<taskId, depIds[]>`, apply the proposed set, DFS from each new prerequisite looking for `task.id` → Conflict `"Dependency cycle: #A -> #B -> #A"`. Diff old/new; no-op writes nothing. Insert/delete rows, bump `tasks.updated_at`, activity `task.dependencies_changed {added, removed}`, emit `task.changed`. |
| `create(input, actor)` | after insert, `setDependencies` when `blockedBy` non-empty; if `status === 'in_progress'` → `assertReady` (failure rolls back the whole create). |
| `update(id, input, actor)` | `blockedBy !== undefined` → `setDependencies` first; then if status → `in_progress` → `assertReady`. If status crosses the `done` boundary (from or to `done`) → emit `task.changed` for each `dependentIds(id)`. |
| `delete(id, actor)` | read `dependentIds(id)` before delete; after the cascade, per dependent: activity `task.dependencies_changed {added: [], removed: [id], reason: 'deleted'}` + `task.changed`. |
| `get(id)` | adds `dependencyRefs`. |

**`services/subtasks.ts`**: `promoteParent(task, actor, ts)` calls `assertReady` before `todo → in_progress`. An agent's `update_subtask` / `sync` status change on a not-ready `todo` task throws `ConflictError` and the whole call rolls back. UI actor promotes as today.

**Activity**

| Type | Payload | Row |
|---|---|---|
| `task.dependencies_changed` | `{ added: string[], removed: string[], reason?: 'deleted' }` | `taskId` = dependent |

**Bus events**: only the existing `task.changed` (deduped per transaction by `ctx`). Cycle check cost O(edges in project) — fine for local boards.

## 5. MCP tools

No new tools (count stays 10). Changes in `packages/server/src/mcp/tools.ts`:

| Tool | Change | Args | Result shape | Errors |
|---|---|---|---|---|
| `register_agent` (changed) | description: "...open tasks; each has isReady and blockedBy — only start tasks with isReady: true." | unchanged | `openTasks[]` items `+ blockedBy: string[]`, `+ isReady: boolean` | unchanged |
| `list_tasks` (changed) | description mentions `isReady` / `blockedBy` | unchanged | `tasks[]` items `+ blockedBy`, `+ isReady` | unchanged |
| `get_task` (changed) | — | unchanged | `+ blockedBy`, `isReady`, `blockedByTasks: [{id,title,status}]`, `blocks: [{id,title,status}]` | unchanged |
| `create_task` (changed) | new arg | `+ blockedBy?: string[]` — "Task ids that must be done before this task can start." | TaskDetail (as above) | unknown id → isError "Task not found: x"; cross-project / >20 → isError; `status: "in_progress"` with unmet deps → isError "waiting on ..." |
| `update_task` (changed) | new arg | `+ blockedBy?: string[]` — "Replaces this task's dependencies ([] clears)." | TaskDetail | cycle → isError "Dependency cycle: #a -> #b -> #a"; self → isError; `status: "in_progress"` while not ready → isError "Task #x is waiting on: ..." |
| `update_subtask`, `sync_subtasks` (behaviour) | promotion gate | unchanged | unchanged | status change on a not-ready `todo` task → isError "waiting on ..." |

Token cost: `blockedBy` is an id array (usually `[]`) per task; refs only in detail results.

**CLAUDE.md block** (`packages/server/src/cli/claude-md-block.ts`) — replace step 2 with:

```
2. Before working, either pick an open task with `isReady: true` from the `register_agent` result (a task with `isReady: false` waits on the tasks listed in its `blockedBy`; do not start it until they are done) or call `create_task` with a short `subtasks` plan (one subtask per concrete step). If the new task must wait for another task, pass that task's id in `blockedBy`.
```

**`MCP_INSTRUCTIONS`** (`packages/server/src/mcp/server.ts`) — append to step 2:

```
Only start tasks with isReady: true; isReady: false means a task in its blockedBy list is not done yet (the server rejects moving it to in_progress). When splitting work into several tasks, pass blockedBy (taskIds) to create_task / update_task to record the order.
```

Re-apply: `awm init <repo>` already replaces the marked block in place (`upsertBlock`); no CLI code change. README "Agent protocol" step 2 mirrors the new text.

## 6. REST & SSE

| Method | Path | Change |
|---|---|---|
| GET | `/api/projects/:id/tasks` | items `+ blockedBy`, `+ isReady` |
| GET | `/api/tasks/:id` | `+ blockedBy`, `isReady`, `blockedByTasks`, `blocks` |
| POST | `/api/tasks` | body `blockedBy?`; 404 unknown dep; 409 self / cross-project; readiness gate only with a valid `x-awm-agent-id` |
| PATCH | `/api/tasks/:id` | body `blockedBy?` (replace); 404 unknown dep; 409 self / cross-project / cycle; 409 not-ready → `in_progress` only for agent actors |
| PATCH | `/api/subtasks/:id`; PUT `/api/tasks/:id/subtasks/sync` | 409 when an agent actor's change would promote a not-ready `todo` task |

- Route code: none beyond the shared schemas (services throw, `onError` maps 404/409).
- CONTRACT error list: add **409** (duplicate project name — already the case today, undocumented — dependency self/cross-project/cycle, task not ready).
- SSE: no new `ServerEvent` types; dependents receive `task.changed` when readiness may change.
- Web invalidation: mapping unchanged — `task.changed` → `['projects']`, `['tasks', projectId]`, `['task', taskId]` already covers dependents because the server emits one event per dependent.

## 7. Claude Code plugin

| File | Change |
|---|---|
| `hooks/scripts/session-start.mjs` | `PROTOCOL` line 2 → `'2. Pick an open task with isReady (update_task assignedAgentId) or create_task with a short "subtasks" plan (blockedBy = task ids it waits on).'`. `taskLine`: when `t.isReady === false` append ` waiting on #a, #b` (from `blockedBy`). Sort ready before not-ready within a status. |
| `hooks/scripts/capture-state.mjs` | no code change: no new tools, so `TASK_TOOLS` / `TOOL_RE` stay; rejected calls are `isError` and already ignored. |
| `hooks/scripts/todo-sync.mjs` | on `ApiError` 409: emit `PostToolUse` `additionalContext` once per task (state `waitWarnedTaskId`): "AWM: task #id is waiting on unfinished dependencies; subtasks were not synced. Finish the blocking tasks or pick a ready one." Do not clear `taskId`. |
| `hooks/scripts/lib.mjs` | `ApiError`: include the server's `error` text in the message (read body on non-2xx); `status` unchanged. |
| `skills/awm-start/SKILL.md` | step 2: mark tasks with `isReady: false` as "waiting on #id"; step 4: for a not-ready task show its `blockedByTasks` and ask (pick another / work on a blocker) — do not start it. |
| `skills/awm-plan/SKILL.md` | step 4: pass `blockedBy` when the work depends on an existing open task; when asked for several tasks, create them in order and link later ones with `blockedBy`. |
| `plugin/README.md` | session-start row: "waiting on #id" + ready-first ordering; todo-sync row: 409 notice; skills bullets: dependency handling. |
| `test/hooks.test.mjs` | new cases (see Tests). |
| `hooks/hooks.json`, `plugin/.mcp.json` | unchanged. Hook scripts take effect immediately; skills need `/reload-plugins` or a new session. |
| `plugin/.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json` | version `0.1.0` → `0.2.0`. |

## 8. Web UI

| Where | Change |
|---|---|
| `components/DependencyChips.tsx` (new) | renders `TaskRef[]` as linked chips (status-coloured dot + title), optional `onRemove` (×, `aria-label="Remove dependency <title>"`). |
| `components/TaskCard.tsx` | optional prop `titles: Map<string, string>`; when `!isReady && status !== 'done'` slate chip `waiting on N` (up to 2 titles, tooltip lists all); `status === 'in_progress' && !isReady` → amber `started early`. |
| `pages/ProjectPage.tsx` | build `titles` from `tasks.data`, pass to `TaskCard`. `NewTaskForm`: optional "Blocked by" multi-select of open tasks → `blockedBy`. |
| `pages/TaskPage.tsx` | "Dependencies" section under the status row: "Blocked by" chips (removable) + "Add dependency" `<select>` of other project tasks (`useTasks(projectId)`, excluding self and current deps) → `useUpdateTask({ blockedBy: [...current, id] })`; "Blocks" chips (read-only). `update.error` (409 cycle) shown inline. Badge `waiting on dependencies` when not ready. Status `<select>` unrestricted (UI override). |
| `api/queries.ts`, `api/invalidate.ts` | none (`useUpdateTask` / `useCreateTask` pass `blockedBy` through; invalidation unchanged). |

Keyboard: native `<select>` / buttons; chips are links (Tab-reachable).

## 9. Status rules / edge cases

| Case | Rule |
|---|---|
| `isReady` | all prerequisites `done`; none ⇒ `true`. Independent of the task's own status. |
| Gate | agent actor: `todo|blocked → in_progress` on a not-ready task ⇒ 409 / `isError` (explicit status, create with status, subtask promotion, sync). `→ blocked`, `→ done`, `→ todo` not gated; `assignedAgentId` not gated. |
| UI (`agentId = null`) | never gated; may start a not-ready task (card shows `started early`). |
| Dependency added to an `in_progress` task | allowed; no status change; shows as not ready. |
| Prerequisite reopened (`done → *`) | dependents become not ready; no status change; `task.changed` fan-out. |
| Prerequisite becomes `done` | dependents may become ready; fan-out; no auto-start. |
| `blocked` vs `isReady` | orthogonal: `blocked` is manual (external blocker), `isReady` is derived. No automatic `blocked`. |
| Prerequisite deleted | edges cascade; each dependent gets `task.dependencies_changed {removed:[id], reason:'deleted'}` + `task.changed`. |
| Dependent deleted | edges cascade; nothing recorded on the prerequisite (its `blocks` shrinks; the existing `task.changed` refreshes lists). |
| Agent disappears | no effect (dependencies link tasks, not agents). |
| Cycle / self / cross-project / unknown id | rejected, nothing written. |
| Duplicate ids in input | deduped silently. |
| Hook sync (`x-awm-agent-id`) on a not-ready task | 409; hook shows a one-time notice; board unchanged. |

## 10. Tests

**`packages/server/src/services/services.test.ts`** — `describe('task dependencies')`
- `create with blockedBy stores edges and returns blockedBy / isReady`
- `update blockedBy replaces the set and records task.dependencies_changed {added, removed}; same set is a no-op`
- `rejects self, cross-project and unknown ids without writing`
- `rejects a cycle A -> B -> C -> A with the path in the message`
- `isReady flips when a prerequisite becomes done or is reopened; emits task.changed for dependents`
- `agent cannot move a not-ready task to in_progress (update, create with status); UI actor can`
- `subtask status change / sync by an agent on a not-ready todo task throws ConflictError and rolls back`
- `deleting a prerequisite cascades edges, records activity on dependents and makes them ready`
- `register returns openTasks with blockedBy and isReady`
- `get returns blockedByTasks and blocks`

**`db/db.test.ts`**: `migration 0001 adds task_dependencies to a DB at 0000 and cascades on task delete`.

**`mcp/mcp.test.ts`**: `blockedBy round-trip via create_task / update_task; register_agent and list_tasks expose isReady`; `cycle and not-ready in_progress return isError`; `exposes the server instructions and 10 tools` stays green.

**`http/app.test.ts`**: `PATCH blockedBy: 404 unknown, 409 cycle; GET tasks returns isReady`; `x-awm-agent-id gates not-ready in_progress with 409; UI request is allowed`.

**`cli/init.test.ts`**: `block mentions isReady and blockedBy`.

**`plugin/test/hooks.test.mjs`**: `session-start marks not-ready tasks "waiting on #id" and lists ready ones first`; `todo-sync shows a one-time notice on 409 and keeps the current task`.

**Manual UI checklist**
- [ ] Add/remove a dependency on the task page; chips update live in a second tab.
- [ ] Creating a cycle shows the 409 message inline; nothing changes.
- [ ] Task card shows `waiting on N`; marking the prerequisite done clears it live.
- [ ] Starting a not-ready task from the UI works and shows `started early`.
- [ ] Deleting a prerequisite removes the chip and adds an activity entry on the dependent.
- [ ] An existing DB upgrades cleanly (`pnpm awm migrate` prints `0001_task_dependencies`).

## 11. Implementation steps

| # | Step (one commit each) | Size |
|---|---|---|
| 1 | shared: `TaskRefSchema`, `blockedBy` / `isReady`, detail refs, inputs, activity type, `MAX_DEPENDENCIES` | S |
| 2 | db: Drizzle table + migration `0001_task_dependencies` + db test | S |
| 3 | task-queries: `blockedBy` / `isReady` in `queryTasks`, `dependencyRefs`, `unmetDependencies`, `dependentIds`, `assertReady` | M |
| 4 | tasks service: `setDependencies` (validation + cycle check), create/update/delete/get, fan-out + service tests | M |
| 5 | subtasks service: gate in `promoteParent` + tests | S |
| 6 | MCP: arg/description changes, `MCP_INSTRUCTIONS`, MCP tests | S |
| 7 | REST tests (no route code); `claude-md-block.ts` step 2 + init test | S |
| 8 | plugin: session-start, todo-sync + `ApiError` message, skills, README, tests, version 0.2.0 (plugin.json + marketplace.json) | M |
| 9 | web: `DependencyChips`, TaskCard chips, TaskPage section, ProjectPage titles map (+ NewTaskForm field) | M |
| 10 | docs: CONTRACT (fields, 409, activity payload, status rules / gate), README (tools table, protocol, data model) | S |

## 12. Open questions

| # | Question | Proposed default |
|---|---|---|
| 1 | Hard gate (409) for agents, or advisory only (`isReady` + protocol)? | Hard gate on `→ in_progress` for agent actors; UI overrides. |
| 2 | Subtask promotion / `sync_subtasks` on a not-ready task: fail (409) or silently skip the promotion? | Fail; agent gets clear feedback, hook shows a one-time notice. |
| 3 | Also gate `→ done` when prerequisites are open? | No; only `→ in_progress`. |
| 4 | Gate assignment (`assignedAgentId` = self) on not-ready tasks? | No; assignment is a reservation. `claim_task` (claim-task plan) will call `assertReady`. |
| 5 | Replace-set `blockedBy` on `update_task` vs dedicated `add_dependency` / `remove_dependency` tools? | Replace-set; no new tools. |
| 6 | Allow cross-project dependencies? | No (409). |
| 7 | Max prerequisites per task? | 20. |
| 8 | Order `register_agent.openTasks` ready-first, or add `list_tasks(ready: true)` / `?ready=` filter? | Keep server order, no filter; session-start hook sorts ready-first. Revisit if agents pick not-ready tasks. |
| 9 | Record a `task.ready` activity on dependents when the last prerequisite completes? | No; `task.changed` fan-out only. |
| 10 | Plugin version bump? | `0.2.0` (protocol / behaviour change). |
