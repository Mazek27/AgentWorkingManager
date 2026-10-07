# Plan: ui-editing

Feature (catalog, verbatim): **ui-editing** — Full CRUD from the UI: create/edit task and subtasks, inline rename, reorder
by drag & drop (position normalisation), delete with confirm. All via existing REST routes
where possible.

## 1. Problem

The REST layer already supports create/update/delete for tasks and subtasks, but the UI covers only part of it:
`TaskPage` edits the title and status inline, but not the description, task notes or a subtask title/notes
(`SubtaskRow` has only status/block/delete). Tasks and subtasks cannot be reordered from the UI: `position` is only
settable by `PATCH {position}`, which cannot express "insert between" with integer positions
(`tasks.create`/`subtasks.add` use `max+1`, so there are no gaps) and can leave duplicate positions. Deletes use
`window.confirm`, and `TaskCard` (project list) has no delete or edit affordance.

## 2. Scope

| In | Out (deliberate) |
|---|---|
| Inline edit on `TaskPage`: description (multiline), task notes (replace), subtask title, subtask notes (replace) | Assignee reassign/unassign UI (`assignedAgentId` stays agent-managed) |
| Drag & drop reorder: tasks in `ProjectPage`, subtasks in `TaskPage` (mouse, touch, keyboard) | Reorder in a filtered task list (DnD disabled unless filter = All) |
| Server-side position normalisation (dense 1..n) via the `move` routes (`tasks` shared with `kanban-view`, decision 0.2) | Moving a subtask to another task / a task to another project |
| Quick delete on `TaskCard`; shared `ConfirmDialog` replacing `window.confirm` (shows what is deleted) | Undo / soft delete (catalog: `soft-delete`) |
| Reuse existing routes for all other edits | MCP tools for move, bulk edit, multi-select, Markdown rendering, notes history |
| CONTRACT.md + tests | Optimistic concurrency for notes edits (see Open questions) |

## 3. Data model

| Item | Change |
|---|---|
| Tables / columns | none (`tasks.position`, `subtasks.position` exist) |
| Migration | none; no `CHECK` on `activity.type`, and no new activity type is introduced |
| Backfill | none; the first `move` in a scope normalises that scope to 1..n (fixes legacy duplicates/gaps) |
| `shared` | add `MoveTaskInput = z.object({ status: StatusSchema.optional(), beforeId: Id.nullable().optional() })` (shared with `kanban-view`; skip if it already landed) and `MoveSubtaskInput = z.object({ beforeId: Id.nullable().optional() })` + types. `beforeId` = sibling to insert before, `null`/omitted = move to end; here `status` is always omitted (reorder only). Not added to any MCP schema |
| Read ordering | add `asc(id)` tiebreak to `queryTasks` and `subtasksOf` (`ORDER BY position, createdAt, id`) so ties sort deterministically and match the order `move` normalises with |

## 4. Services

| Function | Behaviour |
|---|---|
| `tasks.move(id, input: MoveTaskInput, actor?): TaskDetail` | Specified in `kanban-view` section 4 (single implementation; if this plan lands first it implements that spec and `kanban-view` reuses it). For this plan: `status` omitted; siblings = tasks of the same `projectId` ordered `position, createdAt, id`; unknown / other-project / self `beforeId` -> append at end (no NotFound, no 409); unchanged index -> return, no writes/events/activity; else rewrite `position = index+1` for every row whose value differs; bump `updatedAt` of the moved row only |
| `subtasks.move(id, input: MoveSubtaskInput, actor?): Subtask` | Same algorithm, siblings = subtasks of the same `taskId`; unknown / other-task / self `beforeId` -> append at end (no 409). Owned by this plan |

- Invariants: afterwards positions in the scope are exactly 1..n; status, parent status and counts untouched (a move never promotes a `todo` parent).
- Concurrency: one IMMEDIATE transaction (`ctx.mutate`) serialises against agents' `add`/`create`/`sync` (`max+1`); a concurrent insert lands after the normalised range. The move-before form needs no client-held list, so no stale-list conflicts.
- Activity (reusing existing types, no `ACTIVITY_TYPES` change): `task.updated` / `subtask.updated` with payload `{changed: ['position'], from, to}` (1-based index before/after; extra keys are additive). One record per call. (A task move that also changes status, only via `kanban-view`, logs one `task.status_changed` with position folded in.)
- Bus events: task move -> `task.changed {projectId, taskId}`; subtask move -> `subtask.changed {projectId, taskId, subtaskId}` (+ `activity.added` as emitted by `activity.record`). Existing dedupe in `ctx.mutate` applies.
- `touch(actor)` as in the other services.

## 5. MCP tools

No MCP changes. No tool, arg or result shape changes; the CLAUDE.md block (`claude-md-block.ts`) is unchanged and `awm init` needs no re-run. `move` is deliberately REST-only (agents already have `update_*` with `position`).

| Tool | Change |
|---|---|
| (none) | `UpdateTaskInput` / `UpdateSubtaskInput` untouched, so MCP schemas are unchanged |

## 6. REST & SSE

| Method | Path | Body | Returns | Errors |
|---|---|---|---|---|
| POST | `/api/tasks/:id/move` | `MoveTaskInput` `{status?, beforeId?}` (shared with `kanban-view`) | `TaskDetail` | 400 validation, 404 unknown task |
| POST | `/api/subtasks/:id/move` | `MoveSubtaskInput` `{beforeId?}` | `Subtask` | 400 validation, 404 unknown subtask |

No 409 on either: a stale `beforeId` (unknown, foreign, self) appends at end (decision 0.2). Whichever of this plan / `kanban-view` lands first adds the task route; the other reuses it.

- All other edits use existing routes: `PATCH /api/tasks/:id` (`title`, `description`, `notes`, `status`), `PATCH /api/subtasks/:id` (`title`, `notes`, `status`), `DELETE` routes, `POST /api/tasks`, `POST /api/tasks/:id/subtasks`.
- No new `ServerEvent` types. Invalidation mapping unchanged (`task.changed` -> projects, tasks, task; `subtask.changed` -> tasks, task).
- Routes live in `http/routes/tasks.ts` and `subtasks.ts` (thin: `parseBody` + service + `actorFrom`).
- CONTRACT.md: add the two rows to the REST table; add a "Reordering" paragraph (move-before semantics, stale `beforeId` appends at end, dense renumbering, no-op rule, activity payload with `from`/`to`); note that renaming a subtask changes what `subtasks/sync` matches on.

## 7. Claude Code plugin

No plugin impact. (No MCP tool or protocol change; `capture-state.mjs` `TASK_TOOLS`, `session-start.mjs`, skills, `hooks.json`, `.mcp.json`, plugin tests and versions stay as-is. The `sync` endpoint the TodoWrite hook uses is unchanged.)

## 8. Web UI

| Area | Change |
|---|---|
| deps | `@dnd-kit/core`, `@dnd-kit/sortable`, `@dnd-kit/utilities` (pointer + touch + keyboard sensors; pin exact versions at implementation) |
| `components/InlineText.tsx` (new) | Generic click-to-edit text (single/multiline). Enter saves (Ctrl+Enter for multiline), Esc cancels, blur saves; blank title reverts; blank description/notes sends `null`; `maxLength` mirrors schema (title 300, description 10000, notes 20000). Replaces `EditableTitle` internals |
| `components/ConfirmDialog.tsx` (new) | Built on `Modal`; title, body (e.g. "Delete task X and its 4 subtasks (2 open)? Activity history is kept."), danger confirm button, focus on Cancel, shows mutation error. Replaces both `window.confirm` calls |
| `components/SortableList.tsx` (new) | Wrapper over dnd-kit `DndContext` + `SortableContext` (vertical strategy, keyboard coordinates getter); on drop computes `beforeId` from the new neighbour and calls the move hook. Small `DragHandle` button (aria-label "Reorder", `touch-action: none`) |
| `TaskPage` | Description via `InlineText` (multiline, placeholder "Add description"); notes block gets "Edit notes" (textarea with full text, Save/Cancel, hint "agents append notes; saving replaces the whole text"); subtasks inside `SortableList`; delete uses `ConfirmDialog` |
| `SubtaskRow` | Drag handle; title via `InlineText` (double-click or pencil button); "Edit notes" for subtask notes (replace); delete via parent-supplied confirm |
| `TaskCard` | Becomes a wrapper: drag handle + `Link` + delete icon button as siblings (no button inside the `<a>`); delete opens `ConfirmDialog` |
| `ProjectPage` | Task list inside `SortableList`, enabled only when filter = All (handles hidden otherwise, tooltip "Switch to All to reorder") |
| `api/queries.ts` | `useMoveTask(projectId)`, `useMoveSubtask(taskId, projectId)`: optimistic reorder of `keys.tasks(projectId)` / the subtasks of `keys.task(taskId)` in `onMutate`, rollback on error, invalidate on settle (SSE corrects the rest) |
| UX | Errors inline under the control; dnd-kit live-region announcements for keyboard reorder (Space to lift, arrows, Space to drop, Esc to cancel); no new global state |

## 9. Status rules / edge cases

| Case | Behaviour |
|---|---|
| Move vs status | Never changes any status; does not promote a `todo` parent; counts/progress unchanged |
| `agentId = null` | Moves/edits/deletes from the UI are attributed to "you (UI)" like other REST mutations |
| Agent adds items during a drag | Optimistic order is replaced on SSE refetch; the server placed new rows at max+1, after the normalised range |
| Move target (`beforeId`) deleted meanwhile | appended at end (no error); SSE refetch shows the real order |
| Task deleted in another tab / by agent | `TaskPage` shows "Task not found" (existing); a pending move returns 404 |
| UI deletes a task an agent is working on | Agent's next call gets an `isError` NotFound result (already true); no new handling. Confirm dialog states the number of open subtasks |
| Rename subtask vs `subtasks/sync` | Sync matches by exact title, so after a UI rename the next TodoWrite sync creates a new subtask with the old title (and `prune` deletes the renamed one). Accepted; documented in CONTRACT |
| Notes replace vs agent append | Last write wins; an agent note appended after the UI loaded the text is lost on save. Mitigated by UI hint; see Open questions |
| Legacy duplicate/gapped positions | Deterministic read order (`id` tiebreak); first move renumbers the scope |
| No-op drop (same slot) | No request from the UI; server no-op if sent: no activity, no events |
| `beforeId` = self | UI never sends; server treats as stale -> append at end |

## 10. Tests

vitest, `services.test.ts` (services) and `app.test.ts` (REST):

| Name | Asserts |
|---|---|
| `tasks.move: reorders and renumbers positions to 1..n` | order of `list()` after move; positions dense |
| `tasks.move: beforeId null moves to end` | |
| `tasks.move: normalises duplicate/gapped legacy positions` | rows with equal positions end up 1..n |
| `tasks.move: no-op records no activity and emits no events` | same slot |
| `tasks.move: records task.updated {changed:['position'], from, to} and emits task.changed once` | |
| `tasks.move: NotFoundError for unknown task; stale beforeId (unknown, self, other-project) appends at end, no 409` | skip if covered by `kanban-view` tests |
| `tasks.move: does not change status or touch other rows' updatedAt` | |
| `subtasks.move: reorders within task, renumbers, emits subtask.changed` | |
| `subtasks.move: does not promote a todo parent` | |
| `subtasks.move: NotFound for unknown subtask; stale beforeId (unknown, self, other-task) appends at end, no 409` | |
| `subtasks.move: add after move appends at end of normalised range` | max+1 still valid |
| REST `POST /api/tasks/:id/move`: 200 TaskDetail, 400 bad body, 404 (shared with `kanban-view`) | |
| REST `POST /api/subtasks/:id/move`: 200 Subtask, 400, 404; stale `beforeId` -> 200 append; `x-awm-agent-id` attribution | |
| REST `GET /api/tasks/:id` subtask order is deterministic with duplicate positions | |

Manual UI checklist (web has no tests):
- [ ] Edit task title, description (multiline, Ctrl+Enter), clear description -> stored as null; Esc cancels; blank title reverts
- [ ] Edit task notes and subtask notes; hint visible; saved text replaces; empty -> null
- [ ] Rename subtask (double-click and pencil); Esc/blur behaviour
- [ ] Drag subtask with mouse, touch (devtools), keyboard (Space/arrows/Space); order survives reload; second tab updates live
- [ ] Drag task in project list with filter All; handles hidden on other filters
- [ ] Delete task from card and from page, delete subtask: dialog text shows counts, Cancel focused, Esc cancels, error shown on failure; activity shows `task.deleted`
- [ ] Reorder while an agent calls `add_subtasks`: no lost rows, final order consistent
- [ ] Dark mode, narrow viewport, no button nested inside the card link
- [ ] `pnpm test`, `pnpm typecheck`, `pnpm build`

## 11. Implementation steps

| # | Step (one commit each) | Size |
|---|---|---|
| 1 | shared: `MoveTaskInput` (unless `kanban-view` landed it) + `MoveSubtaskInput` + export | S |
| 2 | services: `id` tiebreak in `queryTasks`/`subtasksOf`; `tasks.move` (unless `kanban-view` landed it); service tests | M |
| 3 | services: `subtasks.move`; service tests | M |
| 4 | http: `POST /tasks/:id/move` (unless landed), `POST /subtasks/:id/move`; REST tests | S |
| 5 | plugin: none (skipped) | - |
| 6 | web: add dnd-kit deps; `useMoveTask`/`useMoveSubtask` with optimistic update | S |
| 7 | web: `InlineText`, `ConfirmDialog`; refactor `EditableTitle`; swap `window.confirm` | M |
| 8 | web: `TaskPage` description/notes editing + `SubtaskRow` title/notes editing | M |
| 9 | web: `SortableList` + subtask reorder | M |
| 10 | web: `TaskCard` restructure (handle + delete) + project list reorder | M |
| 11 | docs: CONTRACT.md (routes, reordering semantics, rename/sync note) | S |
| 12 | manual checklist, `pnpm test && pnpm typecheck && pnpm build` | S |

Total: 2 M server steps, 4 M web steps; no migration.

## 12. Open questions

| # | Question | Proposed default |
|---|---|---|
| 1 | DnD implementation: add `@dnd-kit/*` (touch + keyboard a11y) or native HTML5 DnD (no deps, no touch/keyboard)? | `@dnd-kit` |
| 2 | Reorder API: `POST .../move {beforeId}` (stateless, race-tolerant) or bulk `PUT .../order {orderedIds}` (needs full list, 409 on stale)? | **Decided (0.2):** `move {beforeId}`; one task endpoint `MoveTaskInput {status?, beforeId?}` shared with `kanban-view` (first to land implements it), `MoveSubtaskInput {beforeId?}` for subtasks; stale `beforeId` appends at end, no 409 |
| 3 | Activity for reorder: reuse `task.updated`/`subtask.updated {changed:['position'],from,to}`, add `task.moved`/`subtask.moved` types, or log nothing? | Reuse existing types (no shared enum/UI change) |
| 4 | Notes edit overwrites concurrent agent appends. Accept last-write-wins with a UI hint, or add an `ifUpdatedAt` check (changes `UpdateTaskInput`, therefore the MCP schema and the plugin)? | Last-write-wins + hint |
| 5 | Renaming a subtask breaks TodoWrite title matching in `subtasks/sync`. Accept and document, or block renames of synced subtasks? | Accept, document in CONTRACT |
| 6 | Allow reorder in a filtered list (drop position relative to visible neighbours)? | No, only with filter All |
| 7 | Add assignee reassign/unassign in the UI? | No (out of scope) |
| 8 | Bump `updatedAt` only on the moved row, or on every renumbered row (noisy "updated just now" on cards)? | Moved row only |
| 9 | Replace `window.confirm` with the custom `ConfirmDialog` for all deletes, or only deletes with children? | Custom dialog for all deletes |
| 10 | Expose `move` as an MCP tool later? | No; agents use `update_*` `position` |
