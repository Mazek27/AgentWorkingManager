# Plan: kanban-view

Feature (verbatim from catalog):

> **kanban-view** — Kanban board per project (columns by status, drag & drop changes status and
> position) as an alternative to the list. Persist the chosen view per project.

Tag: none (server/UI only). Size: M overall.

## 1. Problem

`ProjectPage.tsx` renders tasks only as a vertical list filtered by status tabs (`FILTERS`, `visible`), so what is in each status at once is not visible, and changing a status from the UI means opening `TaskPage`. The only reorder primitive is `UpdateTaskInput.position` via `PATCH /api/tasks/:id`, which writes one raw int and needs the client to know every other task's position (`tasks.position` is a project-wide int, `max+1` on create, ties broken by `createdAt` in `queryTasks`), so a drag-drop "insert between two cards" cannot be expressed without N PATCHes or fractional positions (column is `INTEGER`).

## 2. Scope

| In | Out (non-goals) |
|---|---|
| Board view on `ProjectPage`: 4 columns `todo / in_progress / blocked / done`, cards = compact `TaskCard` | Swimlanes, WIP limits, custom/renamed columns |
| Drag card to another column (status change) or within a column (reorder) | Touch-screen drag (list view remains the touch path; see Q3) |
| Keyboard alternative: Alt+Arrows on a focused card | Subtask-level board |
| List/Board toggle, choice persisted per project (localStorage) | Server-side/shared view preference (see Q2) |
| One new service fn + REST endpoint `POST /api/tasks/:id/move` (atomic status + position, renumbering); shared with `ui-editing` (decision 0.2: whichever lands first implements it, the other reuses it) | New MCP tool (agents use `update_task status`; board is a human UI) |
| Optimistic UI + rollback | New npm dependency (native HTML5 DnD; see Q1) |
| CONTRACT.md + README updates | Changes to `update_task` / `PATCH /api/tasks/:id` semantics |

## 3. Data model

| Item | Change |
|---|---|
| Drizzle / DDL | none. Reuses `tasks.status`, `tasks.position` |
| Migration | none (no new migration id; existing DBs untouched) |
| Backfill | none. Ties/gaps in existing `position` values (possible via `update_task position`) are normalised lazily on the first move (renumber 1..N in `position, createdAt` order) |
| `shared` | add `MoveTaskInput = z.object({ status: StatusSchema.optional(), beforeId: Id.nullable().optional() })` + type (decision 0.2: one schema shared with `ui-editing`; skip if already present). `status` omitted = reorder keeping the current status; `beforeId` = task the moved task is dropped in front of; `null`/omitted = end. Stale `beforeId` never errors (below). No change to entities, `ServerEvent`, `ACTIVITY_TYPES` |
| Web-only state | `localStorage['awm.view.<projectId>'] = 'list' \| 'board'`, default `list`; reads/writes wrapped in try/catch |

## 4. Services

`packages/server/src/services/tasks.ts` (skip if `ui-editing` already landed `tasks.move`; then only add what is missing, e.g. the cross-column case):

```
move(id: string, input: MoveTaskInput, actor?: Actor): TaskDetail
```

Algorithm (inside one `ctx.mutate`, i.e. IMMEDIATE transaction, so a concurrent agent write cannot interleave):

1. `cur = mustGetTask(id)` (NotFoundError). Load project task order: `SELECT id, status, position FROM tasks WHERE project_id=? ORDER BY position, created_at, id` (same order as `queryTasks`, with the `id` tiebreak from `ui-editing`). Target status `S = input.status ?? cur.status`.
2. Remove `id` from the sequence. Insert index: if `beforeId` is set and that task exists, is in the same project, is not `id` itself and (when `input.status` is given) has `status == S` -> its index. Anything else (null, omitted, unknown, other project, itself, or other column when `status` is given) -> append at end: just after the last task whose status is `S` (end of list if that column is empty) when `status` is given, end of the whole sequence when `status` is omitted. A stale `beforeId` degrades to "append at end" with no 409 (the UI may be a drag behind an agent). When `status` is omitted any in-project `beforeId` is valid, so `ui-editing`'s mixed-status project list can drop between cards of different statuses.
3. Renumber the sequence 1..N; `UPDATE` only rows whose position differs. Non-moved rows: position only, `updatedAt` untouched (no activity, no "updated Xs ago" churn on cards). Moved row: set `status` if different, set position, `updatedAt = now()` only if status or position changed.
4. No-op (status and the whole order unchanged) -> return without writes, activity or events.

Invariants: positions are 1..N unique per project after any move; relative order of non-moved tasks never changes; only the moved task's status changes; subtasks/assignee untouched (no auto-assign, no subtask status cascade).

| Concern | Decision |
|---|---|
| Activity | status changed -> one `task.status_changed {from,to}` (position change folded in, avoids two rows per drag). Same-status move -> one `task.updated {changed:["position"], from, to}` (1-based index in project order before/after). Renumbered siblings -> no activity. `agentId` = actor (null from UI) |
| Bus events | one `task.changed {projectId, taskId}` for the moved task (ctx dedupes). Sibling renumbering is covered because the web invalidates the whole `['tasks', projectId]` list on `task.changed`. No new event types |
| Touch | `touch(actor)` as in `update` |
| Errors | `NotFoundError('Task', id)` only. No ConflictError, no NotFound for `beforeId` (stale hints degrade) |
| Concurrency | two simultaneous moves serialise on the IMMEDIATE tx; last writer wins on order. Agent `update_task position` racing a move is fine: renumber reads committed state |
| Cost | O(N) reads/writes per move, N = tasks in project (small); one tx |

## 5. MCP tools

| Tool | Change |
|---|---|
| all 10 existing tools | none. Names, args, results unchanged |
| new tool | none (deliberate: `update_task status` already covers agents; a `move_task` tool would cost tokens in every session for no agent benefit) |

Note for `update_task.position`: still a raw int write without renumbering; the next UI move normalises it. No tool description change.

CLAUDE.md agent-protocol block (`claude-md-block.ts`): **no change**; `awm init` re-apply not needed.

## 6. REST & SSE

| Method | Path | Body | Returns | Errors |
|---|---|---|---|---|
| POST | `/api/tasks/:id/move` | `MoveTaskInput` `{status?, beforeId?: id\|null}` | `TaskDetail` (200) | 400 invalid body, 404 unknown task (never 409) |

- Route in `http/routes/tasks.ts`: `parseBody(c, MoveTaskInput)` -> `s.tasks.move(id, input, actorFrom(c, s))`. Honors `x-awm-agent-id` like other mutations.
- SSE: no new `ServerEvent` type. Existing mapping `task.changed -> ['projects'], ['tasks', projectId], ['task', taskId]` and `activity.added` already refresh board, counts and timeline.
- `docs/CONTRACT.md`: add the endpoint row; Status rules bullet ("a board move sets status and project-wide position; positions are renumbered 1..N; moving to `done` is allowed with open subtasks, no subtask cascade"); Activity payloads note (position folded into `task.status_changed` on a cross-column move; `task.updated {changed:["position"], from, to}` on reorder). SSE mapping section unchanged.
- README: one line about the Board view in the overview/UI text (REST details defer to CONTRACT, so no table edit).

## 7. Claude Code plugin

**No plugin impact.** No MCP tool/args/result change, no protocol line change, no hooks/skills/`.mcp.json`/`hooks.json` change. So no edits to `capture-state.mjs` (`TASK_TOOLS`), `session-start.mjs`, `awm-start`, `awm-plan`, `plugin/README.md`, `plugin/test/hooks.test.mjs`, and no version bump in `plugin.json` / `marketplace.json`. Hooks only use MCP tool results and `PUT /subtasks/sync`, both unchanged. No `/reload-plugins` or MCP reconnect needed.

## 8. Web UI

| Piece | Detail |
|---|---|
| `pages/ProjectPage.tsx` | add `useProjectView(projectId)` hook (localStorage key `awm.view.<id>`, default `list`). List/Board toggle next to "New task". Board mode: hide status filter tabs (columns are the filter); render board full-width and move "Recent activity" below it. List mode unchanged |
| `components/KanbanBoard.tsx` (new) | takes `tasks: TaskWithCounts[]`; groups by status preserving server order; renders 4 columns in `BOARD_STATUSES` order; owns drag state (`draggingId`, `overStatus`, `overBeforeId`) |
| `components/KanbanColumn.tsx` (new) | header = `StatusBadge` + count; scrollable list (`max-h` + `overflow-y-auto`); whole column is the drop target (works for empty columns); drop indicator line before the hovered card; `onDragOver` derives `beforeId` by comparing pointer Y with card midpoints |
| `components/TaskCard.tsx` | add `compact` prop (omit status badge since the column states it; keep title, progress, agent/live dot, time, "open subtasks" warning on `done`) and drag props (`draggable`, handlers). Still a `Link` (browsers suppress click after a drag) |
| `api/queries.ts` | `useMoveTask(projectId)`: `POST /api/tasks/:id/move`; `onMutate` cancels `keys.tasks(projectId)` and optimistically reorders the cached `TaskWithCounts[]`; `onError` restores snapshot; `onSettled` -> `invalidateForEvent` `task.changed` + `activity.added` |
| `lib/format.ts` | export `BOARD_STATUSES` (column order) |
| Keyboard | card is focusable (a link); `Alt+ArrowLeft/Right` = move to adjacent column (end of column), `Alt+ArrowUp/Down` = reorder within column; `aria-live="polite"` region announces "Moved X to In progress". Cards keyed by task id so focus survives re-render |
| Visual | reuse `card` and tailwind dark classes; dragged card `opacity-50`; column ring on drag-over; empty column shows muted "No tasks"; horizontal scroll on narrow widths |
| Errors | failed move -> rollback + inline red message above the board (as `NewTaskForm` does) |

State rule: the board uses the unfiltered `useTasks(projectId)` cache entry (`keys.tasks(projectId)`), which SSE already invalidates; the optimistic update targets that same key.

## 9. Status rules / edge cases

| Case | Behaviour |
|---|---|
| Drag to `done` with open subtasks | allowed (CONTRACT rule); card shows existing "open subtasks" badge |
| Drag to `todo` / `blocked` / `in_progress` | status only; subtasks, notes, assignee untouched; no auto-assignment of the human |
| Agent changes status (or subtask rule promotes `todo -> in_progress`) mid-drag | SSE refetch updates the board; `draggingId` survives; drop sends the target status; server wins, UI converges on next refetch |
| Agent/other tab deletes the dragged card | 404 -> rollback + message |
| Agent/other tab deletes the `before` card | append to target column |
| Agent disappears | irrelevant: no agent state used; chip live/stale dot unchanged |
| UI-originated | `agentId = null` in activity ("you (UI)"); a valid `x-awm-agent-id` header attributes it (not used by web) |
| Delete task | unchanged; position gaps normalised on next move |
| Duplicate positions (via `update_task position`) | `createdAt` tiebreak drives order; first move renumbers |
| Drop in same place | client skips the request if status and index unchanged; server no-op as safety net |
| Zero / one task | empty columns still render and accept drops |
| localStorage unavailable | falls back to `list`; toggle still works for the session |

## 10. Tests

vitest on the server (`services.test.ts`, `http/app.test.ts`). `packages/web` has no test runner (`"test": "echo ..."`), so the UI is manual.

| Name | Asserts |
|---|---|
| `tasks.move changes status and places task before target` | status updated, order as expected, positions 1..N unique |
| `tasks.move to empty column appends` | works with `beforeId` omitted |
| `tasks.move without status reorders and keeps status` | `status` omitted; `beforeId` in another column is honoured (project-wide order); null -> end of list |
| `tasks.move within column reorders` | siblings keep relative order; other columns' relative order unchanged |
| `tasks.move records task.status_changed only on cross-column move` | exactly one activity row, payload `{from,to}` |
| `tasks.move records task.updated {changed:[position],from,to} on reorder` | one row, no status row |
| `tasks.move is a no-op when nothing changes` | no activity, no events, `updatedAt` same |
| `tasks.move leaves siblings' updatedAt and activity alone` | only their position changes |
| `tasks.move degrades stale beforeId` | deleted / other-column (with `status`) / other-project / self id -> end, no throw, no 409 |
| `tasks.move normalises tied and gapped positions` | seed 5,5,9 -> 1,2,3 in `createdAt` tiebreak order |
| `tasks.move throws NotFoundError for unknown task` | |
| `tasks.move emits one task.changed` | bus listener sees exactly 1 event |
| `tasks.move with actor attributes activity and touches agent` | `agentId` set, `lastSeenAt` refreshed |
| `tasks.move does not cascade to subtasks or reassign` | counts and assignee unchanged |
| http `POST /api/tasks/:id/move returns TaskDetail` | 200 + new status |
| http `POST /api/tasks/:id/move validates body` | 400 on bad status |
| http `POST /api/tasks/:id/move 404 on unknown task` | |
| mcp: existing `update_task` position test still passes | regression guard, no MCP change |

Manual UI checklist:
- [ ] Toggle List/Board; reload: choice remembered per project; other project unaffected; works with localStorage blocked
- [ ] Drag a card across every column pair; header counts and `ProjectsPage` counts update
- [ ] Drag within a column to top / middle / bottom; order survives reload
- [ ] Drop into an empty column and on the column header area
- [ ] Alt+Arrow keyboard moves; live-region text announced
- [ ] Agent (MCP) changes a status while board is open: card jumps column live
- [ ] Two browser tabs: move in one, other updates via SSE
- [ ] Stop the server mid-drop: card snaps back, error shown
- [ ] Click still opens the task page; a drag does not navigate
- [ ] Dark mode; narrow window scrolls columns horizontally
- [ ] Card moved to `done` with open subtasks shows the warning badge
- [ ] Activity timeline shows the status change / position update as "you (UI)"

## 11. Implementation steps

| # | Step (one commit each) | Size |
|---|---|---|
| 1 | `shared`: `MoveTaskInput` schema + type (unless `ui-editing` landed it); build | S |
| 2 | `server/services/tasks.ts`: `move()` (+ ordered-ids helper in `task-queries.ts`) and its service tests (unless landed by `ui-editing`) | M |
| 3 | `server/http/routes/tasks.ts`: `POST /:id/move`; http tests (unless landed by `ui-editing`) | S |
| 4 | Plugin: no change (just confirm plugin suite green in `pnpm test`) | S |
| 5 | `web/api/queries.ts`: `useMoveTask` (optimistic + rollback); `useProjectView` hook; `BOARD_STATUSES` | S |
| 6 | `web`: `TaskCard` `compact` + drag props, `KanbanColumn`, `KanbanBoard` (DnD, drop indicator) | M |
| 7 | `web`: `ProjectPage` toggle + board layout + error banner + keyboard moves + aria-live | M |
| 8 | Docs: `docs/CONTRACT.md` (endpoint, status rule, activity note), README line | S |
| 9 | `pnpm typecheck && pnpm test && pnpm build`; run the manual checklist | S |

## 12. Open questions

| # | Question | Proposed default |
|---|---|---|
| Q1 | Add `@dnd-kit/core` or use native HTML5 DnD? | Native, no dependency. Revisit only if touch/auto-scroll is needed |
| Q2 | Persist view per project in localStorage (per browser) or on the server (`projects.viewMode` column + migration, shared across devices)? | localStorage; no migration, no API change |
| Q3 | Support touch/phone drag (HTML5 DnD does not fire on touch)? | Out of scope; list view stays the mobile path. Later option: "Move to" `<select>` per card |
| Q4 | Column set/order and whether `blocked` is a column | `todo, in_progress, blocked, done` (all four) |
| Q5 | Cap the `done` column (e.g. last 20 + "show all")? | No cap now; column scrolls. Revisit with `archiving` |
| Q6 | Activity for a cross-column drag: fold position into `task.status_changed` (proposed) or also emit `task.updated {changed:[position]}` like `PATCH`? | Fold (one row per drag) |
| Q7 | Stale `beforeId`: degrade to append or 409 `ConflictError`? | **Decided (0.2):** degrade to append at end, no 409; same rule for `ui-editing` and `subtasks/:id/move` |
| Q10 | One move endpoint or two (`{status, beforeTaskId}` here vs `{beforeId}` in `ui-editing`)? | **Decided (0.2):** one `POST /api/tasks/:id/move` with `MoveTaskInput {status?, beforeId?}`; whichever plan lands first implements it |
| Q8 | Should a human drag into `in_progress` assign nothing, or count as a claim? | Assign nothing (UI has no agent identity) |
| Q9 | Also keep `?view=board` in the URL (shareable)? | No; belongs with `filters-search` URL-state work |
