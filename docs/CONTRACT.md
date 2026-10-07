# AWM — contract between server and web

All types live in `@awm/shared` (`packages/shared/src/index.ts`). JSON uses camelCase, timestamps are ISO-8601 strings, ids are nanoid strings.

## REST (`/api`)

| Method | Path | Body (zod in shared) | Returns |
|---|---|---|---|
| GET | `/api/projects` | — | `Project[]` with extra `taskCounts: {total, todo, in_progress, done, blocked}` |
| POST | `/api/projects` | `CreateProjectInput` | `Project` (201) |
| GET | `/api/projects/:id` | — | `Project` |
| PATCH | `/api/projects/:id` | `UpdateProjectInput` | `Project` |
| GET | `/api/projects/:id/tasks?status=` | — | `TaskWithCounts[]` ordered by `position, createdAt` |
| GET | `/api/projects/:id/agents` | — | `Agent[]` |
| GET | `/api/projects/:id/activity?limit=50` | — | `Activity[]` newest first |
| POST | `/api/tasks` | `CreateTaskInput` (no `agentId` from UI) | `TaskDetail` (201) |
| GET | `/api/tasks/:id` | — | `TaskDetail` (task + counts + assignedAgent + subtasks + last 50 activity) |
| PATCH | `/api/tasks/:id` | `UpdateTaskInput` | `TaskDetail` |
| DELETE | `/api/tasks/:id` | — | 204 |
| POST | `/api/tasks/:id/subtasks` | `AddSubtasksInput` | `Subtask[]` (201, the created ones) |
| PUT | `/api/tasks/:id/subtasks/sync` | `SyncSubtasksInput` | `TaskDetail` (see "Subtask sync") |
| POST | `/api/tasks/:id/notes` | `AddNoteInput` | `TaskDetail` |
| PATCH | `/api/subtasks/:id` | `UpdateSubtaskInput` | `Subtask` |
| DELETE | `/api/subtasks/:id` | — | 204 |
| GET | `/api/agents` | — | `Agent[]` (all) |
| GET | `/api/events` | — | SSE stream |

Errors: `{ "error": string, "details"?: unknown }` with 400 (validation), 404 (not found), 500.

## SSE (`/api/events`)

`text/event-stream`. Each message:

```
event: change
data: {"type":"task.changed","projectId":"...","taskId":"..."}
```

`type` ∈ `project.changed | task.changed | subtask.changed | activity.added | agent.changed` (see `ServerEvent` in shared). A comment line `: ping` is sent every 25 s as heartbeat. On connect the server sends `event: hello` with `data: {"ok":true}`.

Web maps events to TanStack Query invalidations:

- `project.changed` → `['projects']`, `['project', projectId]`
- `task.changed` → `['projects']`, `['tasks', projectId]`, `['task', taskId]`
- `subtask.changed` → `['tasks', projectId]`, `['task', taskId]`
- `activity.added` → `['task', taskId]`, `['activity', projectId]`
- `agent.changed` → `['agents']`, `['agents', projectId]`, `['tasks', projectId]`

## Notes semantics

`add_note` / `POST /api/tasks/:id/notes` appends to `task.notes` (or `subtask.notes` when `subtaskId` is given) as a new paragraph prefixed with an ISO timestamp, e.g. `\n\n[2026-10-07T20:15:00Z] text`, and records an `note.added` activity with `{text, subtaskId}`.

## Activity payloads

- `task.created` `{title, subtaskCount}`
- `task.status_changed` / `subtask.status_changed` `{from, to}`
- `task.updated` / `subtask.updated` `{changed: string[]}` (field names)
- `subtask.created` `{title}` (one row per subtask) — when created via `create_task` with subtasks, still one `task.created` + N `subtask.created`
- `task.deleted` / `subtask.deleted` `{title}`
- `agent.registered` `{name}`
- `project.created` `{name}`
- `note.added` `{text, subtaskId}`

`agentId` is `null` for changes made from the UI (REST). `agentName` is denormalized into the activity row for display.

## Status rules

- Setting a task to `done` is allowed even with open subtasks (agent decides), but the UI shows a warning badge.
- When a subtask changes status and the parent task is `todo`, the server promotes the task to `in_progress` (records a `task.status_changed`).
- When all subtasks become `done` the task is **not** auto-completed (agent must write final notes and mark done).

## Agent attribution from REST (for hooks)

Any `/api` mutation may carry header `x-awm-agent-id: <agentId>`. When present and the agent exists, the server uses it as the actor (activity `agentId`/`agentName` set, `last_seen_at` refreshed). Unknown ids are ignored (actor = null). Requests without the header behave as before (actor = null, "you (UI)"). `POST /api/tasks` still ignores `agentId` in the body, but a valid header assigns the new task to that agent (`assignedAgentId`).

## Subtask sync (used by the TodoWrite hook)

`PUT /api/tasks/:id/subtasks/sync` body `{ items: [{ title: string, status: Status }], prune?: boolean }` → `TaskDetail`.

Algorithm (one transaction): match items to existing subtasks by exact title (case-sensitive, trimmed) in order; matched → update status if different (records `subtask.status_changed`); unmatched items → create (`subtask.created`) at the end preserving item order; existing subtasks not in items → left untouched unless `prune: true`, then deleted (`subtask.deleted`). Normal status rules apply (promotes `todo` parent to `in_progress`). Emits one `task.changed` + `subtask.changed` per changed row. Max 100 items. Each existing subtask matches at most one item (duplicate titles match in position order); items whose title is empty after trimming are skipped; a new item created with a non-`todo` status counts as a status change for the promotion rule. A sync that changes nothing records no activity and emits no events. Also exposed as MCP tool `sync_subtasks`. Input schema `SyncSubtasksInput` lives in `@awm/shared`.
