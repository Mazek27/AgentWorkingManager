# AWM — contract between server and web

All types live in `@awm/shared` (`packages/shared/src/index.ts`). JSON uses camelCase, timestamps are ISO-8601 strings, ids are nanoid strings.

## REST (`/api`)

| Method | Path | Body (zod in shared) | Returns |
|---|---|---|---|
| GET | `/api/meta` | — | `Meta` `{ name: "awm", serverVersion, protocolVersion }` (see "Protocol versioning") |
| GET | `/api/projects` | — | `ProjectWithCounts[]`: `Project` with extra `taskCounts: {total, todo, in_progress, done, blocked}` (archived tasks excluded), `archivedCount` (archived tasks, see "Archiving") and `openQuestions` (open questions across the project, see "Questions") |
| POST | `/api/projects` | `CreateProjectInput` (optional `repoUrl`, see "Links") | `Project` (201; every `Project` has `repoUrl: string \| null`) |
| GET | `/api/projects/:id` | — | `Project` |
| PATCH | `/api/projects/:id` | `UpdateProjectInput` (`repoUrl` http(s) URL, `null` clears; other schemes 400; `definitionOfDone: string[]` replaces the Definition of Done, see "Definition of done": 400 on more than 20 items, an item over 200 chars or empty after trimming, or duplicates (case-insensitive)) | `Project` (every `Project` has `definitionOfDone: DodItem[]`) |
| GET | `/api/projects/:id/notes` | — | `ProjectNotes` `{projectId, notes: string \| null, version, updatedAt, updatedByName}` (see "Project notes"); never written = `version` 0, `notes` null; 404 unknown project |
| PUT | `/api/projects/:id/notes` | `SetProjectNotesInput` `{text (max 10000), mode?: 'replace' \| 'append' (default replace), baseVersion?}` | `ProjectNotes`; 400 invalid, 404 unknown project, 409 stale `baseVersion` or an append past 10000 chars |
| GET | `/api/projects/:id/templates` | — | `TaskTemplate[]` `{id, projectId, name, description, subtasks: string[], createdAt, updatedAt}` ordered by name (case-insensitive), see "Task templates"; 404 unknown project |
| POST | `/api/projects/:id/templates` | `CreateTemplateInput` `{name (trimmed, 1..50), description? (max 2000), subtasks (1..50 titles, each trimmed 1..300)}` | `TaskTemplate` (201); 400 invalid, 404 unknown project, 409 name taken in the project (case-insensitive) |
| GET | `/api/projects/:id/tasks?status=&q=&agent=&updatedFrom=&updatedTo=&includeArchived=` | — (all params optional, see "Task list filters") | `TaskWithCounts[]` matching the filters (archived tasks only with `includeArchived=true`, see "Archiving"), ordered by `position, createdAt, id`; 400 invalid filter, 404 unknown project (each task with `dodCheck`, see "Definition of done", and with `blockedBy` + `isReady`, see "Dependencies", and `orphaned`, see "Agent staleness", and `openQuestions`, see "Questions") |
| POST | `/api/projects/:id/archive-done` | `ArchiveDoneInput` `{olderThanDays: int 0..3650}` | `{archived: number}` (200): archives the project's done tasks untouched for at least `olderThanDays` days (0 = all of them), see "Archiving"; 400 invalid, 404 unknown project |
| GET | `/api/projects/:id/agents` | — | `Agent[]` (each with `staleAt`) |
| GET | `/api/projects/:id/activity?limit=50` | — | `Activity[]` newest first |
| GET | `/api/projects/:id/metrics?from=&to=&includeSubtasks=&includeArchived=` | — (`MetricsQuery`: `from` / `to` ISO-8601, default the last 30 days ending now; `includeSubtasks` / `includeArchived` `stringbool`, default false) | `ProjectMetrics` (see "Metrics"; read-only); 400 invalid query, `from >= to` or a window over 366 days, 404 unknown project |
| GET | `/api/projects/:id/timeline?from=&to=&gapMin=` | — (`TimelineQuery`: `from` / `to` ISO-8601, default the last 24 hours ending now; `gapMin` int 1..120, default 30 = `SESSION_GAP_MS`) | `Timeline` (see "Session timeline"; read-only); 400 invalid query, `from >= to` or a window over 31 days, 404 unknown project |
| GET | `/api/projects/:id/export?format=&since=&until=&includeSubtasks=&includeArchived=` | — (`ExportQuery`: `format` `json` (default) or `md`; `since` / `until` `YYYY-MM-DD` (inclusive UTC day) or ISO-8601; `includeSubtasks` (default false) / `includeArchived` (default true) `stringbool`; empty values = absent) | `json`: `ProjectChangelog`; `md`: `200 text/markdown; charset=utf-8` (see "Changelog export"; read-only; both send `Cache-Control: no-store`); 400 invalid query or `since` after `until`, 404 unknown project (JSON `{error}` for `format=md` too) |
| GET | `/api/projects/:id/messages?limit=50` | — (`ListMessagesQuery`: `limit` 1..200, default 50) | `Message[]` newest first, direct messages included (see "Messages"); 404 unknown project, 400 bad limit |
| GET | `/api/projects/:id/handoffs?limit=5` | — (`ListHandoffsQuery`: `limit` 1..20, default 5) | `HandoffBrief[]` newest first (see "Handoff summary"); 404 unknown project, 400 bad limit |
| GET | `/api/projects/:id/questions?status=` | — (`ListQuestionsQuery`: `open \| answered \| cancelled`) | `Question[]` newest first, max 100 (see "Questions"); 404 unknown project, 400 bad status |
| POST | `/api/tasks` | `CreateTaskInput` (no `agentId` from UI; optional `blockedBy`; optional `template` name, see "Task templates") | `TaskDetail` (201); 404 unknown template (`Template not found: <name> (available: a, b)` / `(none defined)`), nothing created |
| GET | `/api/tasks/:id` | — | `TaskDetail` (archived tasks too, with `archivedAt`; task + counts + assignedAgent + blockedBy/isReady + subtasks (each with `files` / `commits`) + last 50 activity + `blockedByTasks` / `blocks` + `openQuestions` + `questions`, newest first + `summary`, see "Handoff summary" + the task's own `files` / `commits`, see "Links") |
| PATCH | `/api/tasks/:id` | `UpdateTaskInput` (`blockedBy` replaces the set, `[]` clears; `summary {changed, files?, remaining?}` writes the handoff, `null` clears it; `files` / `commits` replace the linked lists, `[]` clears; `dodConfirmed: string[]` = verified DoD item ids, see "Definition of done"; `archived: boolean` archives / restores, see "Archiving") | `TaskDetail`; 400 invalid summary or SHA; 409 unknown `dodConfirmed` ids or `dodConfirmed` on a task that is not (becoming) done, or `archived: true` when the resulting status is not `done`. No `hint` / `dodWarning` over REST. |
| POST | `/api/tasks/:id/links` | `AddLinksInput` `{subtaskId?, files?, commits?}` (at least one entry) | `TaskDetail` (200); appends, see "Links"; 400 invalid (bad SHA, empty, too many per call), 404 unknown task / subtask not in the task, 409 per-entity cap |
| POST | `/api/tasks/:id/claim` | — (none; the agent is the `x-awm-agent-id` header) | `TaskDetail` (200); claims the task for the header agent, same rules and activity as `claim_task` (see "Claiming"); 400 `Claiming requires a registered agent: send x-awm-agent-id` when the header is missing or names no registered agent, 404 unknown task, 409 per "Claiming" (`Agent belongs to another project`, `Task is done`, `Task is blocked; ...`, waiting on dependencies, `Task is held by <name> (last seen <iso>)`) |
| POST | `/api/tasks/:id/release` | `ReleaseTaskBody` `{note?}` (1..20000 chars; body optional, no content type = `{}`; the agent is the `x-awm-agent-id` header) | `TaskDetail` (200); same as `release_task` (see "Claiming"); 400 as for claim (or an invalid body), 404 unknown task, 409 `Task is not assigned to you` / `Task is done` |
| POST | `/api/tasks/:id/move` | `MoveTaskInput` `{status?, beforeId?: id \| null}` | `TaskDetail` (200); reorders (and with `status` re-statuses) the task, see "Reordering"; 400 invalid body, 404 unknown task (never 409: a stale `beforeId` appends at the end); with a valid `x-awm-agent-id`, 409 when `status: in_progress` on a not-ready task (as `PATCH`) |
| DELETE | `/api/tasks/:id` | — | 204 |
| POST | `/api/tasks/:id/subtasks` | `AddSubtasksInput` | `Subtask[]` (201, the created ones) |
| PUT | `/api/tasks/:id/subtasks/sync` | `SyncSubtasksInput` | `TaskDetail` (see "Subtask sync") |
| POST | `/api/tasks/:id/notes` | `AddNoteInput` | `TaskDetail` |
| GET | `/api/tasks/:id/note-versions` | query `subtaskId?` (`ListNoteVersionsQuery`; omit for the task's own notes) | `NoteVersion[]` `{id, taskId, subtaskId: string \| null, body, agentId, agentName, createdAt}`, newest first, at most 20; see "Notes history". 400 invalid query (e.g. empty `subtaskId`), 404 unknown task or a subtask that is missing / belongs to another task |
| PATCH | `/api/subtasks/:id` | `UpdateSubtaskInput` (`files` / `commits` replace the subtask's linked lists) | `Subtask` (with `files`, `commits`) |
| POST | `/api/subtasks/:id/move` | `MoveSubtaskInput` `{beforeId?: id \| null}` | `Subtask` (200); moves it in front of a sibling, see "Reordering"; 400 invalid body, 404 unknown subtask (never 409) |
| DELETE | `/api/subtasks/:id` | — | 204 |
| POST | `/api/questions/:id/answer` | `AnswerQuestionInput` `{answer}` (1..10000 chars) | `Question`; 404 unknown, 409 not open (`Question already answered` / `... cancelled`) |
| POST | `/api/questions/:id/cancel` | — (none or `{}`; ignored) | `Question`; 404 unknown, 409 not open |
| POST | `/api/messages` | `PostMessageInput` `{projectId, text (trimmed, 1..2000), toAgentId?}` (body `agentId` ignored; sender = `x-awm-agent-id` agent, else the human) | `Message` (201); 400 invalid, 404 unknown project/recipient, 409 recipient or sender in another project, or recipient = sender (`Cannot message yourself`) |
| PATCH | `/api/templates/:id` | `UpdateTemplateInput` `{name?, description?: string \| null, subtasks?}` | `TaskTemplate`; 400 invalid, 404 unknown, 409 rename to a name taken in the project |
| DELETE | `/api/templates/:id` | — | 204; 404 unknown. Tasks created from it are unchanged |
| GET | `/api/agents` | — | `Agent[]` (all) |
| POST | `/api/agents/:id/heartbeat` | — | 204; refreshes `lastSeenAt` and resumes a stale agent (see "Agent staleness"); 404 for an unknown agent |
| GET | `/api/agents/:id/inbox` | — | `InboxSummary` `{unread, latest: Message \| null}` (the agent's unread count and newest unread message; does **not** mark read); 404 unknown agent |
| GET | `/api/overview` | — | `Overview` `{agents: OverviewAgent[], tasks: OverviewTask[]}`: cross-project attention list, see "Global overview" (read-only; never 4xx) |
| GET | `/api/events` | — | SSE stream |

Errors: `{ "error": string, "details"?: unknown }` with 400 (validation), 404 (not found), 409 (conflict: duplicate project name; `PATCH /api/tasks/:id` changing `assignedAgentId` with a valid `x-awm-agent-id` while another live agent holds the task, see "Claiming"; dependency on itself, on a task of another project, or closing a cycle; `archived: true` on a task whose resulting status is not `done` (`Only done tasks can be archived (status: todo)`), see "Archiving"; answering or cancelling a question that is not open; a message to an agent of another project or to the sender itself; linking more than 200 files / 100 commits to one task or subtask (`Too many files linked (max 200)`); a project-notes write with a stale `baseVersion` or an append that would exceed 10000 chars, see "Project notes"; a task template name already used in the project (`Template name already exists: <name>`), see "Task templates"; unknown `dodConfirmed` ids (`Unknown DoD item ids: x. Current items: id=text; ...`) or `dodConfirmed` on a task that is not (becoming) done, see "Definition of done"; with a valid `x-awm-agent-id`, starting a task that is not ready via `POST`/`PATCH /api/tasks`, `PATCH /api/subtasks/:id` or `PUT .../subtasks/sync`, see "Dependencies"), 500. An unknown `blockedBy` id is 404 `Task not found: <id>`; more than 20 ids is 400.

## Task list filters

`GET /api/projects/:id/tasks` query (`TaskFilterSchema` in shared; read-only: no activity, no events). All filters combine with AND; without any the full list is returned (the plugin's SessionStart hook relies on that). MCP `list_tasks` keeps only `status` (single value) and `includeArchived` (boolean).

- `status`: one status or a comma list (`todo,blocked`); duplicates dropped. Unknown value -> 400.
- `q`: trimmed, 1..200 chars (> 200 -> 400). Split on whitespace into terms (at most 5; the rest are ignored); **every** term must occur as a case-insensitive substring in the task `title`, `description` or `notes`, or in the `title` / `notes` of one of its subtasks (a subtask-only match returns the parent task; its `subtaskCounts` still count all subtasks). Matching is literal (`%`, `_`, `\` are escaped) and case folding is ASCII-only (SQLite `LIKE`), so non-ASCII letters match case-sensitively. Activity and agent names are not searched.
- `agent`: an agent id (tasks assigned to it) or `none` (unassigned). An unknown id is not an error: the result is `[]`.
- `updatedFrom` / `updatedTo`: ISO-8601 datetimes (an offset is allowed and normalised to UTC), **inclusive** bounds on `updatedAt` ("last updated": every status change, note or edit bumps it). `updatedFrom` after `updatedTo` -> 400.
- `includeArchived`: `true|false|1|0|yes|no|on|off` (zod `stringbool`; anything else -> 400). Default false: archived tasks are left out (see "Archiving").
- Empty or whitespace-only values (`?q=&status=`) are treated as absent.

The web UI keeps its filters in the page URL (`status`, `q`, `agent`, `from` / `to` as local `YYYY-MM-DD` dates sent as local start / end of day in UTC, plus the client-side toggles `orphaned=1` and `needsInput=1`, and `archived=1` = "Show archived", sent as `includeArchived=true`); filtered queries use the key `['tasks', projectId, filter]`, so the `['tasks', projectId]` invalidations below refresh them.

## SSE (`/api/events`)

`text/event-stream`. Each message:

```
event: change
data: {"type":"task.changed","projectId":"...","taskId":"..."}
```

`type` ∈ `project.changed | task.changed | subtask.changed | activity.added | agent.changed | question.changed | message.changed | template.changed` (see `ServerEvent` in shared). `template.changed` `{projectId}` is emitted after a template is created, updated or deleted. `message.changed` `{projectId}` is emitted when a message is posted (retention pruning included). `question.changed` carries `taskId` and `questionId`: `{"type":"question.changed","projectId":"...","taskId":"...","questionId":"..."}`. A comment line `: ping` is sent every 25 s as heartbeat. On connect the server sends `event: hello` with `data: {"ok":true}`.

`activity.added` carries `taskId` and `subtaskId` when the activity row has them, and, for the activity types `task.status_changed`, `subtask.status_changed`, `agent.registered`, `question.asked`, `task.orphaned` and `agent.stale` (`HINTED_ACTIVITY_TYPES`), an `activity` hint (`ActivityHint` in shared) so the UI can show a desktop notification without a fetch:

```
{"type":"activity.added","projectId":"p1","taskId":"t1","activity":{"id":"a9","type":"task.status_changed","agentName":"claude-code","from":"in_progress","status":"blocked","title":"Fix login"}}
```

Hint fields: `id` (activity row id), `type`, `agentName` (null = the UI; for `agent.*` / `task.orphaned` the agent the row is about), `from` / `status` (status before / after, status changes only), `title` / `subtaskTitle` (task / subtask title when the row has one), `question` (`question.asked` only), `isNew` (`agent.registered` only: true when the call created the agent, false on re-registration). Texts are clipped to 120 chars (`ACTIVITY_HINT_TEXT_MAX`, ending in `…`); notes are never copied. Bulk paths that write activity without per-row events (`archiveDone`) emit no hints. Events are published after commit; within one transaction identical events are merged, except that the dedupe key of an event with a hint includes `activity.id`, so each hinted row is delivered (e.g. `sync_subtasks` blocking 3 subtasks emits 3 hinted events).

Desktop notifications (web only; preferences in `localStorage['awm.notifications.v1']`, nothing stored on the server) map hints to kinds: `question.asked` -> needs input, task / subtask -> `blocked`, task -> `done` (subtask `done` never), `agent.registered` with `isNew` -> new agent, `task.orphaned` / `agent.stale` (both off by default). Hints with `agentName: null` (changes made in the UI) never notify. Same-kind hints for one task within 500 ms merge into one notification; the notification tag is `awm-<activity id>` (one notification across tabs).

Web maps events to TanStack Query invalidations:

- `project.changed` → `['projects']`, `['project', projectId]` (prefix of `['project', projectId, 'notes']`, the project notes query, so a notes write refetches it), `['overview']`
- `task.changed` → `['projects']`, `['tasks', projectId]`, `['task', taskId]`, `['note-versions', taskId]` (prefix of the task's and its subtasks' notes-history queries `['note-versions', taskId, subtaskId ?? 'task']`; fetched only while a History panel is open), `['questions', projectId]` (a deleted or finished task drops its open questions), `['overview']`, `['changelog', projectId]` (prefix of every Export preview `['changelog', projectId, search]`; fetched only while the dialog is open)
- `subtask.changed` → `['tasks', projectId]`, `['task', taskId]`, `['note-versions', taskId]`, `['overview']`, `['changelog', projectId]`
- `activity.added` → `['task', taskId]`, `['activity', projectId]`, `['metrics', projectId]` (prefix of every metrics query `['metrics', projectId, range, 'tasks' | 'subtasks']`; the `activity` hint is consumed separately by desktop notifications), `['timeline', projectId]` (prefix of every timeline query `['timeline', projectId, range]`)
- `agent.changed` → `['agents']`, `['agents', projectId]`, `['tasks', projectId]`, `['overview']`, `['metrics', projectId]`, `['timeline', projectId]` (`lastSeenAt` extends the latest session and decides whether a timeline bar is still open)
- `question.changed` → `['projects']`, `['tasks', projectId]`, `['task', taskId]`, `['questions', projectId]`, `['overview']`
- `message.changed` → `['messages', projectId]` (the timeline entry comes via `activity.added`)
- `template.changed` → `['templates', projectId]` (the timeline entry comes via `activity.added`)

## Notes semantics

`add_note` / `POST /api/tasks/:id/notes` appends to `task.notes` (or `subtask.notes` when `subtaskId` is given) as a new paragraph prefixed with an ISO timestamp, e.g. `\n\n[2026-10-07T20:15:00Z] text`, and records an `note.added` activity with `{text, subtaskId}`. Notes and descriptions (task, subtask, project) are Markdown source: the server stores them verbatim and the web UI renders a safe GFM subset (no raw HTML, no images, links limited to http/https/mailto and `#anchor`), with a Rendered / Raw toggle.

`notes` on `update_task` / `PATCH /api/tasks/:id` and `update_subtask` / `PATCH /api/subtasks/:id` REPLACES the notes (`null` clears); the replaced text is kept as a notes version (below), so finishing a task with a summary in `notes` no longer loses the earlier `add_note` paragraphs.

### Notes history

- **Snapshot.** When an update replaces task or subtask notes with different text or clears them (`null`), the previous text is saved as a `NoteVersion` `{id, taskId, subtaskId (null = the task's own notes), body, agentId, agentName, createdAt}` in table `note_versions`, in the same IMMEDIATE transaction as the update (a failed update saves nothing; concurrent replacers serialize, each saving exactly the text it overwrote). Nothing is saved when the previous notes were null or blank, or when the value is unchanged (already a no-op). `body` is the full previous text, including every appended paragraph; `agentId` / `agentName` = who replaced it (the MCP `agentId` or a valid `x-awm-agent-id`; null = the UI); `createdAt` = when it was replaced. Applies to every path through `update`: MCP `update_task` / `update_subtask`, the PATCH routes and the UI's restore.
- **Not versioned.** `add_note` / `POST /api/tasks/:id/notes` appends (each append is a timestamped paragraph plus `note.added` activity), `release_task` notes, `sync_subtasks` (never writes notes), descriptions, titles. No backfill: text replaced before this feature is gone.
- **Retention.** At most `NOTE_VERSIONS_PER_TARGET` = 20 versions per task (own notes) and per subtask; older ones are pruned in the same transaction. Versions are deleted with their task / subtask (FK cascade: task delete, subtask delete, `sync_subtasks` with `prune`); activity rows still outlive them.
- **Read.** `GET /api/tasks/:id/note-versions[?subtaskId=]`, newest first (`createdAt` desc, insertion order for ties). Never returned over MCP and not on `TaskDetail` (keeps agent results small).
- **Restore** is a plain `PATCH /api/tasks/:id {notes}` / `PATCH /api/subtasks/:id {notes}` with an old `body`; the current text is saved first, so a restore can be undone.
- **Activity / events** (no new types): a replace still records `task.updated` / `subtask.updated {changed: [..., 'notes']}` (field names only, never notes text) and emits `task.changed` / `subtask.changed`, which refresh the history (see the invalidation map).

## Activity payloads

- `task.created` `{title, subtaskCount, status, template?}` (`status` = the initial status; absent on rows written before metrics; `template` = the canonical stored name, only when the task was created from a template; `subtaskCount` includes the template's steps)
- `task.status_changed` / `subtask.status_changed` `{from, to}`; a task becoming `done` with a DoD snapshot adds `dod: {confirmed, total}` (see "Definition of done"); a `POST /api/tasks/:id/move` that changes the status and the order adds `position: {from, to}` (1-based index in the project order, see "Reordering")
- `task.updated` / `subtask.updated` `{changed: string[]}` (field names; `'dodCheck'` when the confirmations of a done task's DoD check change); a reorder by the move routes records `{changed: ['position'], from, to}` (1-based index before / after, see "Reordering")
- `project.updated` `{changed: string[]}` (field names: `name`, `rootPath`, `repoUrl`, `description`, `definitionOfDone`)
- `subtask.created` `{title, status}` (one row per subtask; `status` = the initial status, e.g. a `sync_subtasks` item created `done`; absent on rows written before metrics) — when created via `create_task` with subtasks, still one `task.created` + N `subtask.created`
- `task.deleted` / `subtask.deleted` `{title}`
- `agent.registered` `{name, clientProtocol: number | null, protocolStatus: 'current' | 'outdated' | 'newer'}` (`clientProtocol` = the `protocolVersion` the agent passed, null if none; rows from before protocol versioning have only `{name}` and get no chip in the UI)
- `project.created` `{name}`
- `note.added` `{text, subtaskId}`
- `task.claimed` `{previousAgentId: string | null, stale: boolean}` (by `claim_task`, only when the assignee changes; `stale: true` = taken over from a stale agent). A claim that also moves the task to `in_progress` additionally records `task.status_changed`.
- `task.released` `{statusFrom, statusTo}` (by `release_task`; plus `task.status_changed` when `in_progress` -> `todo`, and `note.added` when a note is given)
- `agent.stale` `{name, lastSeenAt, orphanedTaskCount}` (`agentId` = the stale agent, `taskId` null; written by the stale sweep)
- `task.orphaned` `{agentName, lastSeenAt}` (one per open task of an agent the sweep marks stale; `agentId` = that agent)
- `agent.resumed` `{name, staleSince}` (`agentId` = the agent; its first call or heartbeat after being marked stale; `staleSince` = the old `staleAt`)
- `question.asked` `{questionId, question, options: string[] | null}` (`agentId` = the asking agent, `subtaskId` = the question's subtask)
- `question.answered` `{questionId, answer}` (`agentId` = null for the UI, or the agent from `x-awm-agent-id`)
- `question.cancelled` `{questionId, reason: 'cancelled' | 'task_done'}` (`task_done`: closed because the task was set to `done`; attributed to whoever set it)
- `message.posted` `{messageId, toAgentId: string | null, toName: string | null, text}` (`text` truncated to 200 chars with a `…` suffix; `agentId` = the sender, null for the UI; `taskId` / `subtaskId` null)
- `task.handoff` `{changed, files: string[], remaining}` (full, normalised; written when `update_task` / `PATCH` stores a new handoff summary, after `task.status_changed` of the same call; history of handoffs lives in these rows)
- `links.changed` `{subtaskId: string | null, added: {files, commits}, removed: {files, commits}}` (`subtaskId` row id set when the target is a subtask; `removed` is empty for appends; written by `add_links` / `POST .../links`, and by `update_task` / `update_subtask` / PATCH `files` / `commits` or a handoff's `files`, only when a list changes; never listed in `task.updated` / `subtask.updated` `changed`)
- `project.notes_updated` `{mode: 'replace' | 'append', version, length, prevLength, excerpt?}` (`taskId` null; `length` / `prevLength` = chars after / before; `excerpt` = first 120 chars of the appended text, append only; the full text is never copied into activity)
- `task.archived` `{auto: boolean, olderThanDays?: number}` (`auto: true` = the server's sweep, `agentId` null, shown as "AWM"; `olderThanDays` = the threshold of a bulk archive, absent for a single `archived: true`)
- `task.unarchived` `{reason: 'manual' | 'reopened'}` (`manual` = `archived: false`; `reopened` = the status left `done`)
- `task.dependencies_changed` `{added: string[], removed: string[], reason?: 'deleted'}` on the dependent task (`taskId` = the task that waits). Written by `create_task` / `update_task` with `blockedBy` (only when the set changes), and with `{added: [], removed: [id], reason: 'deleted'}` on each dependent when prerequisite `id` is deleted.

`agentId` is `null` for changes made from the UI (REST). `agentName` is denormalized into the activity row for display. The server-initiated rows `agent.stale` and `task.orphaned` are attributed to the agent they are about (not `null`).

## Status rules

- Setting a task to `done` is allowed even with open subtasks (agent decides), but the UI shows a warning badge.
- When a subtask changes status and the parent task is `todo`, the server promotes the task to `in_progress` (records a `task.status_changed`).
- When all subtasks become `done` the task is **not** auto-completed (agent must write the handoff summary and mark done).
- Unconfirmed Definition-of-Done items (see "Definition of done") never block `done`; the UI shows an amber `DoD c/t` chip.
- A handoff `summary` (see "Handoff summary") is optional for `done` and allowed on any status; status changes never touch it.
- Orphaning (see "Agent staleness") never changes a task's status, assignee or `updatedAt`.
- Questions (see "Questions") never change a task's status; setting a task to `done` cancels its open questions.
- Links (see "Links") never change a status and never promote a `todo` parent; they are allowed in every status, `done` included.
- Only `done` tasks can be archived; changing the status away from `done` unarchives the task (see "Archiving").
- A move (see "Reordering") changes only positions, plus the moved task's status when `status` is given; that status change follows every rule of `PATCH /api/tasks/:id` (readiness 409 for agents, DoD snapshot and question cancellation on `done`, unarchive on leaving `done`); moving to `done` with open subtasks is allowed, and no move cascades to subtasks, promotes a parent or changes an assignee.

### Reordering

Tasks are ordered project-wide and subtasks per task by `position, createdAt, id` (the `id` tiebreak makes legacy duplicate positions deterministic). `position` is still writable as a raw int via `update_task` / `update_subtask` / PATCH (no renumbering); the move routes are the "insert between" primitive (REST only, no MCP tool):

- `POST /api/tasks/:id/move {status?, beforeId?}` and `POST /api/subtasks/:id/move {beforeId?}` put the row in front of `beforeId`; `null` / omitted = at the end. A stale `beforeId` (unknown, the row itself, another project / task, or, for a task move with `status`, a task with a different status) also appends at the end: never 404 / 409, since the UI may drag behind an agent.
- Task move with `status`: the target slot is in front of `beforeId` when it has that status, else right after the last task with that status (the end of the list when there is none). Without `status` the move keeps the status and any task of the project is a valid `beforeId` (the UI's mixed-status list). Archived tasks stay in the project order and keep their relative place (they are renumbered with the rest); the UI hides them, so it only reorders while no filter and no "Show archived" is active.
- One IMMEDIATE transaction: every row of the scope (the project's tasks, archived ones included / the task's subtasks) is renumbered `1..N` in the new order; only rows whose position changes are written, and only the moved row's `updatedAt` is bumped (siblings get no activity). A concurrent `create` / `add` (`max + 1`) lands after the normalised range. A move that changes nothing (same slot, same status) writes nothing, records no activity and emits no events.
- Activity: a same-status move records `task.updated` / `subtask.updated {changed: ['position'], from, to}` (1-based); a task move that changes the status records one `task.status_changed {from, to, position?: {from, to}, dod?}` (no separate position row) followed by the usual `task.unarchived` when leaving `done` on an archived task. Events: `task.changed {projectId, taskId}` (task) or `subtask.changed {projectId, taskId, subtaskId}` (subtask), plus `activity.added`.
- Renaming a subtask from the UI changes what `PUT .../subtasks/sync` matches on (exact title): the next TodoWrite sync with the old title creates a new subtask (and `prune` deletes the renamed one). Editing notes from the UI replaces the whole text (last write wins against an agent's concurrent `add_note`).

### Claiming

- An agent is **stale** when the server marked it (`staleAt` set, see "Agent staleness") or its `lastSeenAt` is more than the stale threshold in the past (`isAgentStale` in `@awm/shared`; unparseable = stale). The threshold defaults to `AGENT_STALE_AFTER_MS` (15 min) and is set with `awm serve --stale-after <min>` / `AWM_STALE_AFTER_MIN`; the same value drives the sweep and this rule. With `0` only `staleAt` marks count. This is separate from the 2-minute `AGENT_LIVE_WINDOW_MS` that drives the UI's live dot.
- A task is **claimable** by agent X when its status is `todo` or `in_progress` (`CLAIMABLE_STATUSES`), it is ready (`isReady`, see "Dependencies"), and it is unassigned, assigned to X, or assigned to a stale agent (`isTaskClaimableBy`). `blocked` and `done` tasks are never claimable (unblock with `update_task status` first).
- `register_agent` returns `claimableTasks` (X's own tasks first, then the rest in `position` order) and `otherOpenCount` = open tasks not in that list (blocked, waiting on dependencies, or held by a live other agent).
- `claim_task {taskId, agentId}` runs in one IMMEDIATE transaction. Checks, in order: task and agent exist (not found); agent belongs to the task's project (`Agent belongs to another project`); not `done` (`Task is done`); not `blocked` (`Task is blocked; set it to todo or in_progress first`); not held by a live other agent (`Task is held by <name> (last seen <iso>)`). On success it sets `assignedAgentId` = X and status `in_progress`. Repeating a claim that changes nothing records no activity and emits no events. Emits one `task.changed`.
- `release_task {taskId, agentId, note?}`: only the assignee may release (`Task is not assigned to you`), never a `done` task (`Task is done`). Unassigns; `in_progress` -> `todo`, `todo`/`blocked` stay. Subtasks are left untouched. Emits one `task.changed`.
- Guard on `update_task` / `PATCH /api/tasks/:id`: when the actor is an agent (MCP `agentId`, or a valid `x-awm-agent-id` header) and the change sets `assignedAgentId` (including `null`) on a task held by a live other agent -> 409 / `isError` `Task is held by <name>; use claim_task`. The UI (no actor) is never guarded; it records a plain `task.updated {changed: ['assignedAgentId']}`.
- Nothing else checks ownership: any agent may still write subtasks and notes of any task, and a stale holder's later writes succeed (its next `claim_task` conflicts once the new holder is live). REST has `POST /api/tasks/:id/claim` / `.../release` for agents (header required, used by `awm task claim|release`); the UI unassigns with `PATCH {assignedAgentId: null}`.
- A task that is not ready (see "Dependencies") is not claimable: `isTaskClaimableBy` also requires `isReady`, so it is left out of `claimableTasks` and counted in `otherOpenCount`, and `claim_task` rejects it after the `blocked` check with the "waiting on" message below.

### Dependencies

- Edges live in `task_dependencies (task_id, depends_on_task_id, created_at)` (PK on the pair, `CHECK task_id <> depends_on_task_id`, both FKs `ON DELETE CASCADE`). "B is blocked by A" = row `(B, A)`; both tasks must be in the same project.
- Every `TaskWithCounts` has `blockedBy: string[]` (prerequisite ids, insertion order) and `isReady: boolean` = every prerequisite is `done` (`true` with none). `isReady` is derived and independent of the task's own status; it is orthogonal to the manual `blocked` status (no automatic status changes either way). `TaskDetail` adds `blockedByTasks` and `blocks` (`TaskRef {id, title, status}`: prerequisites in `blockedBy` order; dependents by position).
- `blockedBy` on `create_task` / `POST /api/tasks` sets the prerequisites; on `update_task` / `PATCH` it **replaces** them (`[]` clears). Duplicates are dropped. Max `MAX_DEPENDENCIES` = 20 (400 from schema validation). Rejected, nothing written: unknown id (404 `Task not found: <id>`), the task itself (409 `Task #<id> cannot depend on itself`), a task of another project (409 `Task #<id> belongs to another project`), a cycle (409 `Dependency cycle: #A -> #B -> #A`, path starting at the edited task). An unchanged set writes nothing.
- **Readiness gate**: when the actor is an agent (MCP `agentId`, or a valid `x-awm-agent-id` header), moving a not-ready task to `in_progress` fails with 409 / `isError` `Task #<id> is waiting on: #<a> '<title>' (<status>), ...; finish those first or pick a task with isReady: true`. This covers `update_task status`, `create_task` with `status: "in_progress"` (the whole create rolls back), `claim_task`, and the subtask promotion rule (`update_subtask` / `sync_subtasks` / their REST routes on a `todo` parent roll back entirely). `-> blocked`, `-> done`, `-> todo` and setting `assignedAgentId` are not gated. The UI (no actor) is never gated and may start a task early.
- Events: a status change across `done` (to or from) emits `task.changed` for each dependent; deleting a prerequisite emits `task.changed` for each dependent. No new SSE event types.

### Agent staleness

- **Heartbeat.** Every MCP call that passes `agentId`, every REST mutation with a valid `x-awm-agent-id`, `register_agent` and `POST /api/agents/:id/heartbeat` refresh the agent's `lastSeenAt`. The plugin sends the heartbeat from its Stop and SessionStart hooks; there is no MCP heartbeat tool.
- **Sweep.** `awm serve` runs a sweep every 60 s (first one 60 s after start; off with `--stale-after 0`). In one IMMEDIATE transaction it sets `staleAt` = now on every agent with `staleAt` null and `lastSeenAt` older than the threshold, records `agent.stale` for it and `task.orphaned` for each of its open (not `done`) tasks, and emits `agent.changed` plus `task.changed` per task. An agent is marked once (the `staleAt IS NULL` guard makes it idempotent); a sweep that finds nothing writes nothing and emits nothing. Detection lags by up to 60 s; the claim rule above uses the time threshold directly, so a task may become claimable shortly before it shows as orphaned.
- **`Agent.staleAt`**: ISO time of the mark, or `null`. Migration `0002_agent_stale_at` adds the column and silently (no activity rows) marks agents idle for over 15 min at upgrade time.
- **`orphaned`** (every `TaskWithCounts` / `TaskDetail`) = status is not `done` and `assignedAgent.staleAt` is set. It covers `todo`, `in_progress` and `blocked`. Any agent may take an orphaned `todo`/`in_progress` task over with `claim_task` (`task.claimed {stale: true}`); the UI can unassign it (`PATCH {assignedAgentId: null}`). Both clear `orphaned` for the task; assigning it to another stale agent keeps it.
- **Resume.** The agent's next call (any of the heartbeat paths) clears `staleAt`, records `agent.resumed` (not for `register_agent`, which records `agent.registered` as usual) and emits `agent.changed` plus `task.changed` for each of its open tasks, so they lose `orphaned`. If another agent claimed a task meanwhile, the returning agent is not told; it sees the new holder in `get_task` and `claim_task` fails while that holder is live.
- **Events.** No new SSE event types: the sweep and resume emit `agent.changed` / `task.changed` (and `activity.added` for each row), which already invalidate every view that shows `staleAt` or `orphaned`.

### Questions

- Agents ask the human with MCP `ask_human {taskId, question, subtaskId?, options?}` (no REST ask endpoint). Rows live in `questions` (migration `0003_questions`; `task_id` `ON DELETE CASCADE`, `subtask_id` / `asked_by_agent_id` / `answered_by_agent_id` `ON DELETE SET NULL`). Status `open -> answered | cancelled`, never back.
- **`Question`** `{id, projectId, taskId, subtaskId, askedByAgentId, askedByName, question, options: string[] | null, status, answer, answeredByAgentId, answeredAt, createdAt, updatedAt}` (`askedByName` joined from agents; `answeredByAgentId` null = the human; `answeredAt` is also set on cancel, i.e. "resolved at").
- **Derived flag.** "Needs input" is not a status: every `TaskWithCounts` has `openQuestions` (count of `open` questions) and `TaskDetail.questions` lists all of the task's questions newest first. MCP `get_task` trims them to the 10 newest and omits cancelled ones.
- **Ask** (`AskHumanInput`: `question` 1..2000 chars, `options` 1..6 strings of 1..80 chars): task must exist (404 / `Task not found`), `subtaskId` must belong to it (`Subtask not found`), task not `done` (`Task is done`), fewer than `MAX_OPEN_QUESTIONS_PER_TASK` = 5 open questions (`Task already has 5 open questions; ...`). The task status is unchanged (any of `todo`, `in_progress`, `blocked`); the task's `updatedAt` is bumped. MCP result `{questionId, taskId, status: "open"}`.
- **Answer / cancel** (REST `POST /api/questions/:id/answer|cancel`, MCP `cancel_question`): only an `open` question; otherwise 409 / `isError` `Question already answered|cancelled`. Two concurrent answers: the second gets 409. There is no MCP answer tool.
- **Task done.** Setting a task to `done` (agent or UI) cancels its open questions in the same transaction (`question.cancelled {reason: 'task_done'}`). Re-opening the task does not re-open them.
- **Task deleted.** Questions go by CASCADE; open ones emit `question.changed` (no activity) so waiters wake and get `Question not found`.
- **`wait_for_answer {questionId, timeoutSec?}`** (`WaitForAnswerInput`, 0..`WAIT_FOR_ANSWER_MAX_SEC` = 120, default 60; 0 = just check): returns `{questionId, taskId, status, answer, timedOut}` once the question is answered or cancelled, or with `status: "open", timedOut: true` at the timeout (not an error). It holds no transaction: it reads the row and subscribes to the in-process event bus in the same tick, then re-reads the row on each committed `question.changed` for that question. A client disconnect (or server shutdown) aborts the wait. Writes by another process sharing the DB file do not wake it early; the read at the timeout still sees them. Refreshes the agent's `lastSeenAt` at start and end.
- **Events.** Every ask/answer/cancel emits `question.changed {projectId, taskId, questionId}` and `task.changed` (the count changed), plus `activity.added`.

### Links

- **Stored** as JSON string arrays in `tasks.files` / `tasks.commits` and `subtasks.files` / `subtasks.commits` (migration `0006_links`; existing rows `[]`), plus `projects.repo_url` (nullable). Only `TaskDetail` (the task's own lists) and `Subtask` (its lists) carry them; `TaskWithCounts` lists (`list_tasks`, `register_agent.claimableTasks`, `GET /api/projects/:id/tasks`) never do.
- **Normalisation** (server-side): paths are trimmed, `\` becomes `/`, `//` collapses, a leading `./` and a trailing `/` are stripped; a path under the project's `rootPath` becomes relative to it (case-insensitive when `rootPath` starts with a drive letter); any other path is kept as given (absolute stays absolute, also when `rootPath` is null or later changes). SHAs are lowercased. File de-duplication is exact (case-sensitive) after normalisation, order of first link kept. SHA prefix rule: an incoming SHA that is a prefix of a linked one is skipped; a linked SHA that is a prefix of the incoming one is replaced in place by the longer one.
- **Limits** (`LINK_LIMITS`): path 1..500 chars; SHA 7-40 hex chars (`CommitShaSchema`); per call 100 files / 50 commits (`add_links`) and 200 / 100 (replace); per task or subtask 200 files / 100 commits, exceeding it is 409 / `isError` `Too many files linked (max 200)` / `Too many commits linked (max 100)` and writes nothing.
- **Append** with MCP `add_links {taskId, subtaskId?, files?, commits?}` (result `LinksResult {taskId, subtaskId, files, commits, added}` = the target's full lists and what this call added) or `POST /api/tasks/:id/links` (returns `TaskDetail`). `subtaskId` must belong to the task (404 `Subtask not found`). Read-modify-write inside one IMMEDIATE transaction, so concurrent appends never lose entries. Adding only duplicates records no activity and emits no events.
- **Replace** with `files` / `commits` on `update_task` / `PATCH /api/tasks/:id` and `update_subtask` / `PATCH /api/subtasks/:id` (`[]` clears; normalised and de-duplicated the same way). Same set (in any order) = no-op. Last write wins against a concurrent append.
- **Handoff files**: a new handoff `summary` (see "Handoff summary") also merges its `files` into the task's `files` (normalised, appended in the same transaction, `links.changed` recorded before `task.handoff`); entries beyond the 200 cap are dropped instead of failing the handoff. The handoff itself keeps its `files` as written (a snapshot); the task's `files` are the live, cumulative list.
- **Events**: a change emits `task.changed` (and `subtask.changed` for a subtask target, which also bumps the task's `updatedAt`) plus `activity.added`; no new SSE types. Subtask links go with the subtask when it is deleted or pruned by `sync_subtasks`; the activity rows keep the payloads.
- **`repoUrl`**: `CreateProjectInput` / `UpdateProjectInput` accept an http(s) URL up to 500 chars (`javascript:`, `ftp:` etc. are 400), stored without a trailing `/` and `.git`; `null` clears it (`project.updated {changed: ['repoUrl']}`). The UI links a relative path to `<repoUrl>/blob/HEAD/<path>` and a commit to `<repoUrl>/commit/<sha>`; without `repoUrl` it uses `vscode://file/<rootPath>/<path>` (or the absolute path), else plain text.

### Handoff summary

- **Stored** in `tasks.summary` (migration `0005_task_summary`, JSON text, `NULL` = none): `TaskSummary {changed, files, remaining, agentId, agentName, createdAt}`. Only the latest handoff is kept on the task; earlier ones are in `task.handoff` activity rows. `agentId`/`agentName` = the actor (null = the human / UI, shown as "you (UI)"); `createdAt` = server time of the write.
- **Write** with `summary` on `update_task` / `PATCH /api/tasks/:id` (`SummaryInput`: `changed` trimmed 1..2000 chars; `files` up to 50 paths of 1..500 chars, trimmed and de-duplicated in order, default `[]`; `remaining` trimmed 0..2000, default `''` = nothing left). Allowed on any status (mid-task or blocked handoffs); status changes never touch it, so a reopened task keeps its previous handoff. In the same IMMEDIATE transaction as the rest of the update (and the `done` question cancellation). A new handoff's `files` are also merged into the task's linked `files` (see "Links"). Activity order of one call: `task.status_changed` → `links.changed` → `task.handoff` → `task.updated`; one `task.changed`. Resending an identical `changed`/`files`/`remaining` is a no-op (no activity, no events). `summary: null` clears it (`task.updated {changed: ['summary']}`; nothing when already empty). Last writer wins.
- **Soft enforcement.** `done` without a summary is allowed everywhere. MCP `update_task` adds `hint: "Task done without a handoff. Call update_task with summary {changed, files, remaining}."` to its result when the call passed `status: "done"`, no `summary`, and the task has none. REST never adds a hint; the UI shows a `no handoff` badge on done tasks without a summary.
- **Read.** `summary` is on `TaskDetail` only (`get_task`, `GET /api/tasks/:id`, and every tool returning a task detail), never on `TaskWithCounts` lists. A corrupt stored value reads as `null` and is skipped by the lists below (never a 500).
- **`HandoffBrief`** `{taskId, title, status, agentName, createdAt, changed, remaining}` with `changed`/`remaining` truncated to `HANDOFF_BRIEF_TEXT_MAX` = 300 chars (`…`). Delivered as `register_agent` `recentHandoffs` (`REGISTER_HANDOFF_LIMIT` = 3 newest of the project, by summary `createdAt`), `claim_task` `dependencyHandoffs` (handoffs of the claimed task's `blockedBy` tasks that have one, `blockedBy` order, at most `CLAIM_DEPENDENCY_HANDOFF_LIMIT` = 5) and `GET /api/projects/:id/handoffs` (for hooks; deleted tasks drop out).
- **Events.** No new SSE types: a summary write emits `task.changed` + `activity.added`.

### Messages

- Project-scoped inbox (migration `0004_messages`): table `messages` (`seq INTEGER PRIMARY KEY AUTOINCREMENT` = internal order and cursor target, never exposed or reused; `id` nanoid; `from_agent_id` `ON DELETE SET NULL`, `to_agent_id` `ON DELETE CASCADE`; names denormalized) and `message_cursors` (`agent_id` PK, `last_read_seq`; missing row = 0).
- **`Message`** `{id, projectId, fromAgentId, fromName, toAgentId, toName, text, createdAt}`: `fromAgentId`/`fromName` null = the human (UI); `toAgentId` null = everyone in the project (broadcast). MCP returns `MessageBrief` (without `projectId`).
- **Post** (`post_message {projectId, text, toAgentId?, agentId}` over MCP, `agentId` required; `POST /api/messages` over REST): text trimmed, 1..`MESSAGE_TEXT_MAX` = 2000 chars. The sender must be an agent of that project (409 otherwise); the recipient must exist (404) and be in the same project and not the sender (409). One IMMEDIATE transaction: insert, retention, `message.posted` activity, `message.changed` (after commit). Refreshes the sender's `lastSeenAt`. MCP result `{id, createdAt}`.
- **Visibility.** An agent sees broadcasts and messages addressed to it, never its own and never direct messages between other agents. The UI (`GET /api/projects/:id/messages`) sees all.
- **Read** (`read_messages {agentId, since?, limit?}`, `limit` 1..100, default 20). Without `since`: the agent's unread messages (visible, `seq` > cursor); the newest `limit` are returned oldest first and the cursor moves to the newest returned (`MAX`, so it never moves backwards), i.e. older unread ones are skipped and counted in `skipped`. With `since` (ISO datetime): visible messages created after it, newest `limit` oldest first, `skipped` = older matches not returned; the cursor is untouched. Reads record no activity and emit no event; they refresh `lastSeenAt`. Result `{messages, skipped}`.
- **Inbox.** `register_agent` returns `unreadMessages` (count) and `liveAgents: [{id, name}]` (other agents of the project not marked stale and seen within `AGENT_LIVE_WINDOW_MS`, newest seen first). `GET /api/agents/:id/inbox` → `{unread, latest}` for hooks, read-only.
- **Retention** (`MESSAGE_RETENTION` = `{maxPerProject: 1000, maxAgeDays: 14}`): applied to the posting project on every post, in the same transaction: delete messages older than 14 days, then all but the newest 1000. No activity per deleted row; `message.posted` activity rows (truncated text) remain. No timer sweep, not configurable.
- Each Claude Code session is its own agent (protocol 1), so each session has its own inbox and cursor. Messages never change task status; they are not linked to tasks (mention the task id in the text).

### Project notes

- One free-text notes document per project for durable decisions and conventions (migration `0007_project_notes`): table `project_notes` (`project_id` PK, FK `projects(id) ON DELETE CASCADE`; `text` NOT NULL, `''` = cleared, the row is kept so `version` stays monotonic; `version` 1 on the first write, +1 per effective write; `updated_by_agent_id` (no FK) and denormalised `updated_by_name`, null = the UI; `updated_at`). No row = `version` 0, `notes` null. Notes are not part of `Project` / `list_projects` / `GET /api/projects`.
- **`ProjectNotes`** `{projectId, notes: string | null, version, updatedAt: string | null, updatedByName: string | null}` (`get_project_notes`, `GET /api/projects/:id/notes`); `''` reads as `notes: null`.
- **Write** (`set_project_notes {projectId, text, mode?, baseVersion?, agentId?}`, `PUT /api/projects/:id/notes`; `SetProjectNotesInput`, `text` max `PROJECT_NOTES_MAX` = 10000). One IMMEDIATE transaction, so the version check and the append's read-modify-write are atomic:
  1. unknown project → 404 / `isError` `Project not found: <id>`;
  2. `baseVersion` given and ≠ the current version → 409 / `isError` `Project notes changed (now vN, you sent baseVersion M); re-read with get_project_notes`, nothing written;
  3. `replace` (default): the new text is `text` with trailing whitespace trimmed (`''` / whitespace clears); `append`: `text.trim()`, added after the current text with a blank line (`\n\n`), or as the whole text when empty; an empty append is a no-op;
  4. result longer than 10000 chars (only possible with `append`; a longer `replace` is a 400 / zod `isError`) → 409 / `isError` `Project notes would be N chars (max 10000); condense them with mode "replace"`;
  5. result equal to the current text → no-op (same version, no activity, no event);
  6. otherwise upsert, `version + 1`, author from the actor (MCP `agentId`, REST `x-awm-agent-id`; `updatedByName` null for the UI), activity `project.notes_updated`, events `project.changed` + `activity.added` (after commit).
  `replace` without `baseVersion` is last-writer-wins; the UI always sends `baseVersion` and offers "Load latest" / "Overwrite" on 409. MCP `set_project_notes` returns `{projectId, version, length, truncatedInRegister}` (no text echo; `truncatedInRegister` = longer than the short form).
- **Short form** (`ProjectNotesShort` `{text, truncated, version}`, `shortenProjectNotes` in shared): notes up to `PROJECT_NOTES_SHORT_MAX` = 1500 chars as-is; longer ones are cut at the last line break before 1500 when it lies at or after 1000 (2/3), otherwise hard-cut at 1500, trailing whitespace trimmed, `truncated: true`. `register_agent` returns it as `projectNotes` (null when there are no notes); the plugin's SessionStart hook builds the same short form from `GET /api/projects/:id/notes` (`shortenNotes` in `lib.mjs`, a copy) and shows it before the task list.
- **Events.** No new SSE type. Notes are keyed by `project_id`, so they survive project renames.

### Task templates

Named per-project subtask lists (`task_templates`), e.g. `feature` → implement, tests, docs, typecheck.

- **`TaskTemplate`** `{id, projectId, name, description: string | null, subtasks: string[], createdAt, updatedAt}`. `name` is trimmed, 1..50 chars, free text, unique per project **case-insensitively** (`Feature` == `feature`; stored as first written; the column is `COLLATE NOCASE` with a unique index on `(project_id, name)`). `subtasks` = 1..`TEMPLATE_STEPS_MAX` (50) step titles, each trimmed 1..300 chars. Project-scoped only; no built-in or seeded templates.
- **Expansion** (`create_task` / `POST /api/tasks` with `template: "<name>"`, case-insensitive): in the create transaction the template is read and its steps are **copied** after the explicit `subtasks` (`[...subtasks, ...template.subtasks]`, positions 1..n, all `todo`; no dedupe, no combined cap: at most 100 + 50). The task's status comes from `status` as usual (`done` + template is allowed). An unknown name → 404 / `isError` `Template not found: <name> (available: a, b)` or `(none defined)`; nothing is written. The task keeps no link to its template: editing, renaming or deleting a template never changes existing tasks; only `task.created` records the name.
- **Manage**: REST by id (UI): `GET/POST /api/projects/:id/templates`, `PATCH/DELETE /api/templates/:id`. MCP by name: `list_templates {projectId}` → `{templates: [{name, description, subtasks}]}`; `set_template {projectId, name, subtasks, description?}` upserts (an existing name, any case, gets the new steps and, unless `description` is omitted, the new description; `null` clears it; the stored name keeps its case) → `{name, subtasks, created}`; `delete_template {projectId, name}` → `{deleted: name}` (unknown name: `isError` listing the available names). Concurrent `set_template` for one name: last writer wins.
- **Writes** record `template.created {name, stepCount}`, `template.updated {name, changed}` (field names: `name`, `description`, `subtasks`), `template.deleted {name}` (`taskId` null) and emit `template.changed {projectId}` + `activity.added` after commit. An update that changes nothing writes no activity and emits nothing. A name taken (also by another process, via the unique index) → 409 / `isError` `Template name already exists: <name>`.
- **Discovery**: `register_agent` returns `templates` (names only, sorted case-insensitively); the plugin's SessionStart hook reads `GET /api/projects/:id/templates` and adds `Templates: a, b — create_task template: "<name>" appends their steps.` (max 10 names) before the protocol reminder.

### Definition of done

Per-project completion checklist; marking a task `done` records which items were confirmed. It never blocks.

- **Stored** (migration `0009_definition_of_done`): `projects.definition_of_done` (JSON `DodItem[]`, `NOT NULL DEFAULT '[]'`) and `tasks.dod_check` (JSON `DodCheck`, `NULL` = no check recorded). Existing projects get `[]`, existing tasks (also done ones) `null` (no warning).
- **`DodItem`** `{id, text}`; **`DodCheck`** `{checkedAt, items: [{id, text, confirmed}]}` (a snapshot of the texts; `checkedAt` = when it was taken or its confirmations last changed). `Project.definitionOfDone` is on every `Project`; `dodCheck` is on every `TaskWithCounts` / `TaskDetail` (lists included). `dodSummary(check)` in shared returns `{confirmed, total, missing: string[]}` or null.
- **Edit** only over REST / UI: `PATCH /api/projects/:id` `definitionOfDone: string[]` replaces the list (`DodTextsInput`: each trimmed 1..`DOD_ITEM_TEXT_MAX` = 200 chars, at most `MAX_DOD_ITEMS` = 20, unique case-insensitively; else 400). Order = input order; an item whose trimmed text equals an existing item's text keeps that item's id, others get new ids. A resulting list equal to the current one is a no-op (no activity, no event); otherwise `project.updated {changed: ['definitionOfDone']}` + `project.changed`. No MCP tool edits it. `[]` clears it.
- **Confirm** with `dodConfirmed: string[]` (item ids, de-duplicated, max 20) on `update_task` / `PATCH /api/tasks/:id`, in the same IMMEDIATE transaction as the rest of the update (`nextStatus = status ?? current status`):

  | Case | `dodCheck` | Error (409 / `isError`, nothing written) |
  |---|---|---|
  | becomes `done`, project DoD non-empty | snapshot of the current project DoD, `confirmed` = id in `dodConfirmed` (absent = none) | unknown id: `Unknown DoD item ids: x. Current items: id1=text1; id2=text2` |
  | becomes `done`, project DoD empty | stays `null` | non-empty `dodConfirmed` (unknown ids; `Current items: (none: ...)`) |
  | already `done`, `dodConfirmed` given | confirmed set **replaced** on the snapshot (ids validated against the snapshot's items); without a snapshot and with a non-empty project DoD a snapshot is taken now | unknown id |
  | not done and not becoming done, `dodConfirmed` given | — | `dodConfirmed only applies when the task is or becomes done` |
  | `done` -> other status | `null` (history stays in the activity log); becoming done again takes a fresh snapshot | — |

  A task created with `status: "done"` (`create_task` / `POST /api/tasks`) gets a snapshot with nothing confirmed. Later DoD edits never change an existing snapshot; ids from `register_agent` may go stale when an item's text is edited (the 409 lists the current items; unchanged texts keep their ids).
- **Activity / events** (no new types): becoming done with a snapshot records `task.status_changed {from, to, dod: {confirmed, total}}`; changed confirmations on a done task add `'dodCheck'` to `task.updated.changed` (the same row as other changed fields); an equal confirmed set is a no-op. Events: the usual `task.changed` / `project.changed` + `activity.added`.
- **Never blocks**: done with unconfirmed items is always allowed. MCP `update_task` adds `dodWarning: "<n>/<total> DoD items unconfirmed: <text>; <text>. Verify them and call update_task with dodConfirmed (all verified ids), or explain in add_note."` (next to `hint`) when the call set `status: "done"` or passed `dodConfirmed`, the task is done and its check has unconfirmed items. REST adds nothing; the UI shows an amber `DoD c/t` chip on the task card and page, and checkboxes on the task page (each toggle PATCHes the full confirmed set; a human can confirm items an agent left open).
- **Discovery**: `register_agent` returns `definitionOfDone` (`[{id, text}]`, always present, after `templates`); MCP `get_task` adds `definitionOfDone` (the project's current list) to the task. The plugin's SessionStart hook reads it from `GET /api/projects` and, when non-empty, adds `Definition of done (confirm via update_task dodConfirmed):` + `- <text> #<id>` lines after the templates line.

### Archiving

Old done tasks are hidden (flag, not delete), so lists and agent context stay small.

- **Stored** in `tasks.archived_at` (migration `0010_task_archived_at`, nullable ISO time, index `(project_id, archived_at)`); existing rows `NULL` = not archived. `archivedAt` is on every `Task` / `TaskWithCounts` / `TaskDetail`. Invariant: archived ⇒ `status = 'done'`.
- **Hidden by default** from `list_tasks` and `GET /api/projects/:id/tasks` (opt in with `includeArchived`), from `register_agent` (`claimableTasks` / `otherOpenCount` only cover open tasks anyway), and from project `taskCounts` (`archivedCount` counts them). `get_task` / `GET /api/tasks/:id` return archived tasks normally. `recentHandoffs` / `/handoffs` still include archived tasks' handoffs.
- **Manual** (`archived` on `update_task` / `PATCH /api/tasks/:id`), applied after the status in the same IMMEDIATE transaction: `true` needs the resulting status to be `done`, else 409 / `isError` `Only done tasks can be archived (status: X)` and nothing is written (`{status: 'done', archived: true}` in one call is fine); `false` restores it (`task.unarchived {reason: 'manual'}`). A value equal to the current state is a no-op. Archive / unarchive bump `updatedAt`, so a restored task is not re-archived by the next sweep.
- **Reopen**: any status change away from `done` (agent or UI) on an archived task clears `archivedAt` and records `task.unarchived {reason: 'reopened'}` after `task.status_changed`. Subtask changes, notes and links on an archived task keep it archived.
- **Bulk**: eligible = `status = 'done' AND archived_at IS NULL AND updated_at <= now - N days`. `POST /api/projects/:id/archive-done {olderThanDays}` (UI "Archive done" sends 0) and the server's sweep run `archiveDone`: one IMMEDIATE transaction per 500 tasks (the conditions are re-checked inside it, so a concurrent reopen wins), `archivedAt = updatedAt = now`, one `task.archived {auto, olderThanDays}` row per task. No MCP tool for bulk archiving.
- **Sweep**: `awm serve` archives done tasks untouched for N days at start and then hourly (timer unref'd): `--archive-after-days <n>` > `AWM_ARCHIVE_AFTER_DAYS` > `DEFAULT_ARCHIVE_AFTER_DAYS` (14); `0` disables it; a non-integer or negative value is a CLI error. It logs `[awm] auto-archived N task(s) ...` when N > 0; rows have `agentId` null and `auto: true`. The first sweep after upgrading archives every done task older than N days.
- **Events** (no new types): a single archive / unarchive emits `task.changed {projectId, taskId}` + `activity.added`; a bulk archive emits one `task.changed {projectId}` + one `activity.added {projectId}` per affected project and chunk (no per-task events; open task pages refresh on their next fetch, the UI's own "Archive done" refetches them).

### Global overview

`GET /api/overview` (web page `/overview`, query key `['overview']`) answers "who is working on what and what needs me" across all projects in one request. Pure read: no activity, no events, no MCP tool.

- **Tasks** (`OverviewTask` = `TaskWithCounts` without `description` / `notes`, plus `projectName`): every non-archived task that has open questions (`openQuestions > 0`, any status) or whose status is in `OVERVIEW_STATUSES` (`blocked`, `in_progress`); `todo` / `done` tasks without open questions and archived tasks are left out. Each carries `assignedAgent`, `subtaskCounts`, `orphaned` and `openQuestions` as in lists. Ordered by group (`overviewGroupOf`: `needs_input` when `openQuestions > 0`, else the status; `OVERVIEW_GROUPS` = `needs_input`, `blocked`, `in_progress`), then `updatedAt` desc, then id.
- **Agents** (`OverviewAgent` = `Agent` plus `projectName`): live agents (`lastSeenAt` within `AGENT_LIVE_WINDOW_MS`) plus the assignees of the returned tasks (so idle and stale holders stay visible), newest-seen first. The UI derives the dot state from `staleAt` (stale) and `lastSeenAt` (live / idle) on its 15 s tick and drops agents that went idle without an overview task.
- One read transaction for both lists. No new SSE types: the `['overview']` invalidations above cover every input (`agent.changed` is throttled to one per agent per 10 s).

### Metrics

`GET /api/projects/:id/metrics` (web: collapsible "Metrics" card on the project page, query key `['metrics', projectId, range, 'tasks' | 'subtasks']`, refetched on the invalidations above and every 60 s) derives time in status, agent sessions and completions from the activity log on read. Pure read: no table, no column, no activity, no events, no MCP tool. One read transaction loads the project's activity rows (ordered `createdAt`, then insertion) plus the current tasks, subtasks and agents; the pure `computeMetrics` (`services/metrics.ts`) does the rest. All durations are integer milliseconds clipped to the window.

- **Window.** `to` defaults to now, `from` to `to` - 30 days (`METRICS_DEFAULT_WINDOW_MS`); `from >= to` or `to - from` > 366 days (`METRICS_MAX_WINDOW_MS`) is 400. The effective `from` is never before the project's `createdAt` (the response's `from` / `to` are the effective window). Open intervals end at `min(to, now)`.
- **Status replay** (tasks and subtasks). Start: the `task.created` / `subtask.created` row in `payload.status` (legacy rows without it: `todo`). Transitions: `task.status_changed` / `subtask.status_changed` (`to` is trusted, `from` only seeds entities created before activity existed), `task.claimed` (-> `in_progress`) and `task.released` (-> `statusTo`); a transition to the current status is a no-op, so the `task.status_changed` row that accompanies a claim / release does not double count. Entities without a creation row start at their `createdAt`. The open interval is attributed to the row's **current** status (authoritative; heals missing or legacy rows). `task.deleted` closes the task and all its subtasks (the cascade writes no `subtask.deleted`); `subtask.deleted` closes the subtask. Reorders (`task.updated {changed: [position]}`), archive / unarchive and other rows do not change status.
- **Task list** (`tasks`): tasks with time in the window or a status change / delete in it; deleted tasks flagged `deleted: true` (status = their status when deleted); archived tasks only with `includeArchived=true` (flagged `archived`); most recent activity first (`lastActivityAt`), at most 200 (`METRICS_TASKS_MAX`). `totals.statusMs` and `totals.taskCount` cover every task with time in the window (archived, deleted and capped ones included). With `includeSubtasks=true` each task has `subtasks` (those with time in the window, board order, deleted ones last).
- **Completions.** A task / subtask counts when it is `done` now (deleted: was `done` when deleted) and its latest transition to `done` (creation in `done` included) lies in the window; it is credited to that row's actor (`agentId`, null = the UI). Reopened-and-still-open counts 0; reopened and done again counts once, for whoever finished it last. `totals.cycleMs` = `{count, medianMs, avgMs}` over completed tasks of first `in_progress` -> latest `done` (tasks never `in_progress` are skipped; median / avg null when count is 0).
- **Sessions** (per actor, from that actor's activity rows of any type). A session starts at an `agent.registered` row or at the first row after none / after a gap; it ends at the next `agent.registered`, at a gap over 30 minutes (`SESSION_GAP_MS`) between consecutive rows, or at `agent.stale` (ended at the payload `lastSeenAt` when that is within the gap). The latest open session is extended to the agent's `lastSeenAt` when that is within the gap of its last row (read-only calls write no activity). `agent.stale` / `task.orphaned` (sweep rows) and auto-archive rows are not activity. Sessions overlapping the window are counted; `totalSessionMs` / `longestSessionMs` use the clipped durations. Changes made in the UI form one pseudo agent `{agentId: null, name: "You (UI)"}` (`METRICS_UI_AGENT_NAME`). `agents` lists actors with a session or a completion in the window, longest total first; `lastActiveAt` = newest own row or `lastSeenAt`, whichever is later.

### Session timeline

`GET /api/projects/:id/timeline` (web: page `/projects/:projectId/timeline`, "Timeline" button / `t` on the project page; query key `['timeline', projectId, range]`, refetched on the invalidations above and every 60 s) returns one lane per actor with its sessions as bars. Pure read like metrics: no table, no activity, no events, no MCP tool. One read transaction loads the project's activity rows **inside the window** (index `activity_project_created_idx`, migration `0012`) plus its agents; the pure `buildTimeline` (`services/timeline.ts`) does the rest on the session builder shared with metrics (`buildSessions` in `services/sessions.ts`).

- **Window.** `to` defaults to now, `from` to `to` - 24 hours (`TIMELINE_DEFAULT_WINDOW_MS`); `from >= to` or `to - from` > 31 days (`TIMELINE_MAX_WINDOW_MS`) is 400. The web sends only `from` (1 h / 6 h / 24 h / 7 d, URL `?range=`), so `to` is the server's now and live bars come back open.
- **Cap.** At most the newest 20 000 rows of the window (`TIMELINE_MAX_ROWS`, ordered `createdAt`, then insertion); more sets `truncated: true` (the UI shows a banner) and older sessions are cut off.
- **Sessions** follow the metrics rule ("Metrics", Sessions: `agent.registered` starts one, `agent.stale` ends one, the latest is extended to `lastSeenAt` within the gap; sweep rows `agent.stale` / `task.orphaned` and auto-archive rows are never activity) with gap `gapMs` = `gapMin` minutes (default `SESSION_GAP_MS`, 30 min). Only rows in the window are read, so a session crossing `from` starts at its first in-window row; sessions are clipped to `[from, to]`. A single-row session has `start == end` (the UI draws a minimum-width bar). Each session has `eventCount` and `taskIds` (distinct, most recent first, at most 10). **Open**: the lane's agent is live (seen within `AGENT_LIVE_WINDOW_MS`), `to >= now` and its last session ended within the gap of now; that session's `end` is `now` and the UI grows it with its own clock.
- **Markers** (per lane, on the actor's rows in the window): `task.status_changed` to `done` / `blocked`, `subtask.status_changed` to `blocked` (`subtaskId` set), and `question.asked` (`kind: 'question'`); `{at, kind, taskId, subtaskId}`.
- **Lanes** `{agentId, name, live, lastSeenAt, staleAt, eventCount, sessions, markers}`: one per actor with a session or marker in the window, plus agents of the project seen in the window that wrote nothing (empty `sessions`; read-only calls write no activity, so such agents show no bars). Name = the agent's current name, else the rows' denormalised `agent_name`. UI changes form one lane `{agentId: null, name: "You (UI)"}` (`METRICS_UI_AGENT_NAME`, drawn muted). Order: lanes with an open session first, then newest last session end, the UI lane last. Two concurrent Claude sessions registered under the same name share one agent row, so they share one lane.

### Changelog export

`GET /api/projects/:id/export` (web: "Export" dialog on the project page, which always asks for `format=md`; CLI `awm export`, which reads the database directly) turns a project's done tasks into release notes. Pure read: no table, no column, no activity, no events, no MCP tool. One read transaction loads the done tasks (with subtask counts), their summary / links, the task-level status rows of the project's activity (`task.created`, `task.status_changed`, `task.claimed`, `task.released`, `task.deleted`) and, with `includeSubtasks`, their done subtasks; `changelog.build` / `taskCompletions` (`services/changelog.ts`, `services/metrics.ts`) do the rest.

- **Included**: tasks whose status is `done` now (reopened tasks drop out, deleted ones are gone), archived ones too unless `includeArchived=false` (flagged `archived`).
- **`completedAt` / `completedBy`**: the metrics completion rule ("Metrics", Completions): the latest transition to `done` of the status replay (creation in `done` counts; reopened and done again = the last time) and that row's denormalised `agentName` (null = the UI). Without such a row (legacy data) `completedAt` = the task's `createdAt` and `completedBy` null. `updatedAt` is never used.
- **Range**: `since <= completedAt <= until` (`ProjectChangelog.since` / `until` are the resolved bounds, null = open; `resolveChangelogRange` in shared). A date-only `since` is `T00:00:00.000Z`, a date-only `until` `T23:59:59.999Z` (inclusive UTC days, server-TZ independent).
- **`summary`** (`summarySource`): the handoff's `changed` (`'handoff'`, see "Handoff summary"), else the last timestamped note paragraph (`[<ISO>Z] ` prefix stripped; notes replaced without timestamps = the whole trimmed notes; `'notes'`), else null. Truncated to `EXPORT_SUMMARY_MAX_CHARS` = 2000 (`…`). A reopened task keeps its old handoff and a note written after `done` wins over earlier ones (documented limitations). `remaining` = the handoff's `remaining` (`''` without one); `commits` / `files` = the task's own linked lists ("Links").
- **`openSubtasks`** = subtasks not `done` (done-with-open-subtasks is allowed); with `includeSubtasks=true` each entry has `subtasks`: its done subtasks `{title, status: 'done'}` in board order.
- **Order**: `completedAt` desc, then task id. `total` = number of entries; no pagination.
- **Markdown** (`renderChangelogMarkdown`, deterministic: no `generatedAt`, `
` line endings, trailing newline):

```
# Changelog: <project name>

_Completed 2026-09-01 to 2026-10-07 · 12 tasks_

## 2026-10-07

- **Add dark mode** (claude-3)
  Switched Tailwind to class strategy; toggle in header.
  Commits: `1a2b3c4`, `5d6e7f8`
  - [x] Wire toggle
- **Fix SSE reconnect**
  _(2 subtasks not done)_
```

  Header variants `Completed <since> to <until>` / `Completed since <since>` / `Completed through <until>` / `Completed (all time)` (a bound on a whole UTC day boundary shows as the date, otherwise as the ISO time); one `## YYYY-MM-DD` group per UTC completion day, newest first; `(agent)` omitted when `completedBy` is null; `*` in titles escaped; summary lines indented 2 spaces, runs of blank lines collapsed; `Commits:` with 7-char SHAs only when linked; `_(n subtasks not done)_` only when `openSubtasks > 0`; no summary = title line only; no entries = `_No completed tasks in this range._`.

## Agent attribution from REST (for hooks)

Any `/api` mutation may carry header `x-awm-agent-id: <agentId>`. When present and the agent exists, the server uses it as the actor (activity `agentId`/`agentName` set, `last_seen_at` refreshed). Unknown ids are ignored (actor = null). Requests without the header behave as before (actor = null, "you (UI)"). Exception: `POST /api/tasks/:id/claim` and `/release` need a valid header and answer 400 without one. `POST /api/tasks` still ignores `agentId` in the body, but a valid header assigns the new task to that agent (`assignedAgentId`).

## CLI (`awm task`, `awm status`)

The task commands are a pure REST client of a running server (no direct SQLite access; `awm export` is the exception and reads the database).

- Base URL: `--url` > `AWM_URL` > `http://localhost:${AWM_PORT:-4000}`; a trailing `/` and `/mcp` are stripped (same rule as the plugin hooks).
- Agent: `--agent` > `AWM_AGENT_ID`, sent as `x-awm-agent-id` on every request (not pre-validated: an unknown id makes claim/release 400 and other writes count as the UI).
- Project: `--project` / `AWM_PROJECT` (id, or name case-insensitive); else the project whose `rootPath` is the longest ancestor of (or equal to) the current directory (`\` -> `/`, no trailing slash, case-insensitive on Windows); else the project named like the current folder (case-insensitive). Never creates a project. Ties keep the API order (by name).
- Task ids: a full id (12 chars) is fetched directly; a shorter ref is a prefix of at least 4 chars matched over the project's tasks (archived included); none -> not found, several -> `Ambiguous id "<ref>": <ids>`.
- `task claim` with an agent id calls `POST /api/tasks/:id/claim`; without one (a human) it refuses `done` / `blocked` and otherwise `PATCH {status: 'in_progress'}`, leaving the assignee alone. `task done` posts the `--note` first, then `PATCH {status: 'done'}`; already done = no writes; open subtasks only warn (stderr).
- Exit codes: 0 ok, 1 HTTP / domain error (the server's `error` text on stderr), 2 usage error or server unreachable. `awm status` (one `GET /api/projects`, 800 ms timeout) prints nothing and exits 0 on any failure unless `--verbose`.

## Subtask sync (used by the TodoWrite hook)

`PUT /api/tasks/:id/subtasks/sync` body `{ items: [{ title: string, status: Status }], prune?: boolean }` → `TaskDetail`.

Algorithm (one transaction): match items to existing subtasks by exact title (case-sensitive, trimmed) in order; matched → update status if different (records `subtask.status_changed`); unmatched items → create (`subtask.created`) at the end preserving item order; existing subtasks not in items → left untouched unless `prune: true`, then deleted (`subtask.deleted`). Normal status rules apply (promotes `todo` parent to `in_progress`). Emits one `task.changed` + `subtask.changed` per changed row. Max 100 items. Each existing subtask matches at most one item (duplicate titles match in position order); items whose title is empty after trimming are skipped; a new item created with a non-`todo` status counts as a status change for the promotion rule. A sync that changes nothing records no activity and emits no events. Also exposed as MCP tool `sync_subtasks`. Input schema `SyncSubtasksInput` lives in `@awm/shared`.

## Protocol versioning

The agent-facing protocol (call order, tool names/args/statuses the instructions mention, result fields agents must act on) has one integer version, `AWM_PROTOCOL_VERSION` in `@awm/shared` (currently **11**; unversioned legacy clients count as **0**). The server speaks exactly one version; there is no negotiation and an outdated client is never rejected.

| Version | Lives in | Bumped when |
|---|---|---|
| `AWM_PROTOCOL_VERSION` (int) | `packages/shared/src/index.ts` | Agent behaviour must change. Not for wording fixes or optional new tools. |
| Server semver | `packages/server/package.json` | Releases. Exposed as MCP `serverInfo.version`, `/api/meta.serverVersion`, `awm --version` (`0.1.0 (protocol 11)`). |
| Plugin semver | `plugin/.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, `plugin/package.json` (kept equal) | Any plugin change; **minor** bump when the plugin adopts a new protocol. |
| Plugin protocol | `PROTOCOL_VERSION` in `plugin/hooks/scripts/lib.mjs` | Same commit as an `AWM_PROTOCOL_VERSION` bump (the plugin is zero-dependency and cannot import shared). |

The MCP instructions (`MCP_INSTRUCTIONS`, served live, first line `AWM agent protocol v11.`) are the authority; the CLAUDE.md block, the plugin's SessionStart text and its skills are cached copies tagged with the version they implement. `packages/server/src/protocol.test.ts` records a sha256 of each protocol text per version and checks that the plugin constant equals `AWM_PROTOCOL_VERSION`, so any text change forces a conscious bump decision.

To bump: raise `AWM_PROTOCOL_VERSION` and the plugin's `PROTOCOL_VERSION`; update the protocol texts (`MCP_INSTRUCTIONS`, `claude-md-block.ts`, `protocolLines()` in the plugin, the `awm-start`/`awm-plan` skills, README "Agent protocol"); add a fingerprint entry for the new version; minor-bump the plugin; add a row to the table at the end of this section.

**Handshake.** `register_agent` takes optional `protocolVersion` (int 0..1000) and returns `protocolVersion` (the server's) plus, only on a mismatch, `protocolNotice` (one line the agent relays to the user once). Schema: `RegisterAgentResultSchema`.

| Client | `protocolStatus` | `protocolNotice` (`{c}` client, `{s}` server) |
|---|---|---|
| no `protocolVersion` | `outdated` | `Your AWM instructions are unversioned (protocol 0); this server speaks protocol {s}. Follow the server's MCP instructions. Tell the user once: run "awm init <repo>" to refresh CLAUDE.md, or update the awm plugin.` |
| `{c}` < server | `outdated` | same, with `protocol {c}` |
| `{c}` = server | `current` | absent |
| `{c}` > server | `newer` | `Your AWM instructions are protocol {c}; this AWM server is older (protocol {s}). Some steps may not work. Tell the user once: rebuild and restart AWM.` |

The status is recorded in the `agent.registered` activity payload (not on the agent row) and shown as an amber chip in the timeline for `outdated` / `newer`.

**`GET /api/meta`** → `{ "name": "awm", "serverVersion": "0.1.0", "protocolVersion": 11 }` (schema `MetaSchema`; behind the Host guard like all `/api`). The plugin's SessionStart hook fetches it: server protocol newer than the plugin's → "update the plugin" line; older, or `/api/meta` 404 (pre-versioning server) → "rebuild and restart AWM" line; equal, or any other failure → nothing.

**CLAUDE.md marker.** `awm init` writes `<!-- awm:start protocol=N -->` ... `<!-- awm:end -->`; the legacy `<!-- awm:start -->` counts as protocol 0 (regex `/<!-- awm:start(?:\s+protocol=(\d+))?\s*-->/`). CRLF files are compared as LF and rewritten with CRLF.

| Block | `awm init --check` | Exit | `awm init` |
|---|---|---|---|
| no CLAUDE.md / no block | `missing` | 1 | create / append |
| legacy, or `protocol=N` with N < current | `outdated (vN → vC)` | 1 | replace in place |
| N = current, text differs | `modified` | 1 | replace, prints `replaced locally modified block` |
| N = current, canonical text | `current` | 0 | `unchanged` |
| N > current | `newer` | 2 | refuse (exit 2); `--force` replaces |
| start without end, or more than one start marker | `corrupt` | 2 | refuse (exit 2), also with `--force`; fix by hand |

`--check` never writes; a refused `awm init` writes neither CLAUDE.md nor `.mcp.json`.

**Hooks (`awm init --hooks`).** Not part of the agent protocol: entries in `<repo>/.claude/settings.local.json` that run `plugin/hooks/scripts/*.mjs` from the AWM checkout, generated from `plugin/hooks/hooks.json` and marked by the command suffix `--awm-source=init`. `--check` also prints the hooks state: `none` (exit unaffected), `current`, `outdated` (installed entries differ from what `awm init` with the same `--url` would write now; exit 1 when the block is `current`), or unverifiable (plugin dir not found, invalid JSON; exit unaffected). `awm init` (any mode) reads and validates CLAUDE.md, `.mcp.json` and `settings.local.json` before writing any of them. `--remove` undoes `mcpServers.awm`, the block and the marked hooks (a corrupt block refuses with exit 2 and writes nothing).

| Protocol | Changes |
|---|---|
| 0 | Legacy: unversioned CLAUDE.md block, plugin <= 0.2.0. |
| 1 | `register_agent` takes `protocolVersion`; agents relay `protocolNotice`; per-session unique agent `name`. |
| 2 | `claim_task` / `release_task`; `register_agent` returns `claimableTasks` + `otherOpenCount` instead of `openTasks`; agents take tasks with `claim_task` (never by setting `assignedAgentId`) and release unfinished ones with a note. Plugin 0.4.0. |
| 3 | Task dependencies: tasks carry `blockedBy` + `isReady`; agents only start tasks with `isReady: true` (`claimableTasks` lists only ready ones; the server rejects starting a not-ready task) and record ordering with `blockedBy` on `create_task` / `update_task`. Plugin 0.5.0. |
| 4 | Agent staleness: `agentId` is the heartbeat; agents silent past the stale threshold (default 15 min) are marked stale (`Agent.staleAt`) and their open tasks carry `orphaned: true`; `claimableTasks` includes orphaned tasks, agents take them over with `claim_task` and, after a long pause, re-check with `get_task` that their task is still theirs. Plugin heartbeats from Stop/SessionStart (`POST /api/agents/:id/heartbeat`). Plugin 0.6.0. |
| 5 | Questions to the human: `ask_human` / `wait_for_answer` / `cancel_question`; tasks carry `openQuestions` (derived "needs input", status unchanged) and `get_task` returns `questions`; agents ask instead of setting `blocked` for human decisions, and `done` cancels open questions. Plugin shows `[needs input: N]` and skips the Stop reminder while a task has open questions. Plugin 0.7.0. |
| 6 | Messages: `post_message` / `read_messages`; `register_agent` returns `unreadMessages` + `liveAgents`; agents read their messages when `unreadMessages` > 0 and before picking a new task, follow the human's (`fromName: null`), and announce changes that affect others with `post_message`. Plugin adds an inbox line at session start and a Stop-hook nudge once per newest unread message. Plugin 0.8.0. |
| 7 | Handoff summary: agents finish with `update_task` `status: "done"` + `summary {changed, files, remaining}` (also when handing off unfinished work) and read `recentHandoffs` (`register_agent`), `summary` (`get_task` / `claim_task`) and `dependencyHandoffs` (`claim_task`) before working; MCP `update_task` returns a `hint` when done without one. Plugin lists open follow-ups from recent handoffs at session start (`GET /api/projects/:id/handoffs`) and asks for the summary in its Stop reminder. Plugin 0.9.0. |
| 8 | Linked files and commits: after each commit agents call `add_links` (SHA + key files, repo-relative) on the task or a subtask (`subtaskId`); `get_task` returns `files` / `commits` on the task and each subtask; `update_task` / `update_subtask` `files` / `commits` replace; a handoff's `files` are linked to the task. Plugin 0.10.0 (protocol step 6; `capture-state` makes the `add_links` task current). |
| 9 | Project notes: `register_agent` returns `projectNotes` (short form, first ≤1500 chars; `get_project_notes` when `truncated`), which agents read and follow; agents record project-wide decisions and conventions with `set_project_notes` `mode: "append"` (`replace` with `baseVersion` only to condense or correct). Plugin 0.11.0 (protocol line 11; SessionStart shows the notes' short form before the task list). |
| 10 | Task templates: `register_agent` returns `templates` (names of the project's templates); agents pass `template: "<name>"` to `create_task` when one fits, which appends that template's steps after their own `subtasks` (`list_templates` shows them; `set_template` / `delete_template` manage them). Plugin 0.12.0 (protocol line 2; SessionStart lists the template names before the protocol reminder). |
| 11 | Definition of done: `register_agent` / `get_task` return the project's `definitionOfDone` (`[{id, text}]`); agents finishing a task pass `update_task` `dodConfirmed` = the ids of the items they actually verified (never unchecked ones; unmet items explained in the notes); done is never blocked, but `update_task` returns `dodWarning` for unconfirmed items. Plugin 0.13.0 (protocol line 7; SessionStart lists the DoD items with ids after the templates line; `awm-plan` ends plans with a "Verify Definition of Done" step). |
