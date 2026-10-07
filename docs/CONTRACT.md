# AWM — contract between server and web

All types live in `@awm/shared` (`packages/shared/src/index.ts`). JSON uses camelCase, timestamps are ISO-8601 strings, ids are nanoid strings.

## REST (`/api`)

| Method | Path | Body (zod in shared) | Returns |
|---|---|---|---|
| GET | `/api/meta` | — | `Meta` `{ name: "awm", serverVersion, protocolVersion }` (see "Protocol versioning") |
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

Errors: `{ "error": string, "details"?: unknown }` with 400 (validation), 404 (not found), 409 (conflict: duplicate project name; `PATCH /api/tasks/:id` changing `assignedAgentId` with a valid `x-awm-agent-id` while another live agent holds the task, see "Claiming"), 500.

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
- `agent.registered` `{name, clientProtocol: number | null, protocolStatus: 'current' | 'outdated' | 'newer'}` (`clientProtocol` = the `protocolVersion` the agent passed, null if none; rows from before protocol versioning have only `{name}` and get no chip in the UI)
- `project.created` `{name}`
- `note.added` `{text, subtaskId}`
- `task.claimed` `{previousAgentId: string | null, stale: boolean}` (by `claim_task`, only when the assignee changes; `stale: true` = taken over from a stale agent). A claim that also moves the task to `in_progress` additionally records `task.status_changed`.
- `task.released` `{statusFrom, statusTo}` (by `release_task`; plus `task.status_changed` when `in_progress` -> `todo`, and `note.added` when a note is given)

`agentId` is `null` for changes made from the UI (REST). `agentName` is denormalized into the activity row for display.

## Status rules

- Setting a task to `done` is allowed even with open subtasks (agent decides), but the UI shows a warning badge.
- When a subtask changes status and the parent task is `todo`, the server promotes the task to `in_progress` (records a `task.status_changed`).
- When all subtasks become `done` the task is **not** auto-completed (agent must write final notes and mark done).

### Claiming

- An agent is **stale** when its `lastSeenAt` is more than `AGENT_STALE_AFTER_MS` (15 min, `@awm/shared`, `isAgentStale`; unparseable = stale) in the past. This is separate from the 2-minute `AGENT_LIVE_WINDOW_MS` that drives the UI's live dot.
- A task is **claimable** by agent X when its status is `todo` or `in_progress` (`CLAIMABLE_STATUSES`) and it is unassigned, assigned to X, or assigned to a stale agent (`isTaskClaimableBy`). `blocked` and `done` tasks are never claimable (unblock with `update_task status` first).
- `register_agent` returns `claimableTasks` (X's own tasks first, then the rest in `position` order) and `otherOpenCount` = open tasks not in that list (blocked, or held by a live other agent).
- `claim_task {taskId, agentId}` runs in one IMMEDIATE transaction. Checks, in order: task and agent exist (not found); agent belongs to the task's project (`Agent belongs to another project`); not `done` (`Task is done`); not `blocked` (`Task is blocked; set it to todo or in_progress first`); not held by a live other agent (`Task is held by <name> (last seen <iso>)`). On success it sets `assignedAgentId` = X and status `in_progress`. Repeating a claim that changes nothing records no activity and emits no events. Emits one `task.changed`.
- `release_task {taskId, agentId, note?}`: only the assignee may release (`Task is not assigned to you`), never a `done` task (`Task is done`). Unassigns; `in_progress` -> `todo`, `todo`/`blocked` stay. Subtasks are left untouched. Emits one `task.changed`.
- Guard on `update_task` / `PATCH /api/tasks/:id`: when the actor is an agent (MCP `agentId`, or a valid `x-awm-agent-id` header) and the change sets `assignedAgentId` (including `null`) on a task held by a live other agent -> 409 / `isError` `Task is held by <name>; use claim_task`. The UI (no actor) is never guarded; it records a plain `task.updated {changed: ['assignedAgentId']}`.
- Nothing else checks ownership: any agent may still write subtasks and notes of any task, and a stale holder's later writes succeed (its next `claim_task` conflicts once the new holder is live). There are no REST claim/release endpoints yet; the UI unassigns with `PATCH {assignedAgentId: null}`.

## Agent attribution from REST (for hooks)

Any `/api` mutation may carry header `x-awm-agent-id: <agentId>`. When present and the agent exists, the server uses it as the actor (activity `agentId`/`agentName` set, `last_seen_at` refreshed). Unknown ids are ignored (actor = null). Requests without the header behave as before (actor = null, "you (UI)"). `POST /api/tasks` still ignores `agentId` in the body, but a valid header assigns the new task to that agent (`assignedAgentId`).

## Subtask sync (used by the TodoWrite hook)

`PUT /api/tasks/:id/subtasks/sync` body `{ items: [{ title: string, status: Status }], prune?: boolean }` → `TaskDetail`.

Algorithm (one transaction): match items to existing subtasks by exact title (case-sensitive, trimmed) in order; matched → update status if different (records `subtask.status_changed`); unmatched items → create (`subtask.created`) at the end preserving item order; existing subtasks not in items → left untouched unless `prune: true`, then deleted (`subtask.deleted`). Normal status rules apply (promotes `todo` parent to `in_progress`). Emits one `task.changed` + `subtask.changed` per changed row. Max 100 items. Each existing subtask matches at most one item (duplicate titles match in position order); items whose title is empty after trimming are skipped; a new item created with a non-`todo` status counts as a status change for the promotion rule. A sync that changes nothing records no activity and emits no events. Also exposed as MCP tool `sync_subtasks`. Input schema `SyncSubtasksInput` lives in `@awm/shared`.

## Protocol versioning

The agent-facing protocol (call order, tool names/args/statuses the instructions mention, result fields agents must act on) has one integer version, `AWM_PROTOCOL_VERSION` in `@awm/shared` (currently **2**; unversioned legacy clients count as **0**). The server speaks exactly one version; there is no negotiation and an outdated client is never rejected.

| Version | Lives in | Bumped when |
|---|---|---|
| `AWM_PROTOCOL_VERSION` (int) | `packages/shared/src/index.ts` | Agent behaviour must change. Not for wording fixes or optional new tools. |
| Server semver | `packages/server/package.json` | Releases. Exposed as MCP `serverInfo.version`, `/api/meta.serverVersion`, `awm --version` (`0.1.0 (protocol 2)`). |
| Plugin semver | `plugin/.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, `plugin/package.json` (kept equal) | Any plugin change; **minor** bump when the plugin adopts a new protocol. |
| Plugin protocol | `PROTOCOL_VERSION` in `plugin/hooks/scripts/lib.mjs` | Same commit as an `AWM_PROTOCOL_VERSION` bump (the plugin is zero-dependency and cannot import shared). |

The MCP instructions (`MCP_INSTRUCTIONS`, served live, first line `AWM agent protocol v2.`) are the authority; the CLAUDE.md block, the plugin's SessionStart text and its skills are cached copies tagged with the version they implement. `packages/server/src/protocol.test.ts` records a sha256 of each protocol text per version and checks that the plugin constant equals `AWM_PROTOCOL_VERSION`, so any text change forces a conscious bump decision.

To bump: raise `AWM_PROTOCOL_VERSION` and the plugin's `PROTOCOL_VERSION`; update the protocol texts (`MCP_INSTRUCTIONS`, `claude-md-block.ts`, `protocolLines()` in the plugin, the `awm-start`/`awm-plan` skills, README "Agent protocol"); add a fingerprint entry for the new version; minor-bump the plugin; add a row to the table at the end of this section.

**Handshake.** `register_agent` takes optional `protocolVersion` (int 0..1000) and returns `protocolVersion` (the server's) plus, only on a mismatch, `protocolNotice` (one line the agent relays to the user once). Schema: `RegisterAgentResultSchema`.

| Client | `protocolStatus` | `protocolNotice` (`{c}` client, `{s}` server) |
|---|---|---|
| no `protocolVersion` | `outdated` | `Your AWM instructions are unversioned (protocol 0); this server speaks protocol {s}. Follow the server's MCP instructions. Tell the user once: run "awm init <repo>" to refresh CLAUDE.md, or update the awm plugin.` |
| `{c}` < server | `outdated` | same, with `protocol {c}` |
| `{c}` = server | `current` | absent |
| `{c}` > server | `newer` | `Your AWM instructions are protocol {c}; this AWM server is older (protocol {s}). Some steps may not work. Tell the user once: rebuild and restart AWM.` |

The status is recorded in the `agent.registered` activity payload (not on the agent row) and shown as an amber chip in the timeline for `outdated` / `newer`.

**`GET /api/meta`** → `{ "name": "awm", "serverVersion": "0.1.0", "protocolVersion": 2 }` (schema `MetaSchema`; behind the Host guard like all `/api`). The plugin's SessionStart hook fetches it: server protocol newer than the plugin's → "update the plugin" line; older, or `/api/meta` 404 (pre-versioning server) → "rebuild and restart AWM" line; equal, or any other failure → nothing.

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

| Protocol | Changes |
|---|---|
| 0 | Legacy: unversioned CLAUDE.md block, plugin <= 0.2.0. |
| 1 | `register_agent` takes `protocolVersion`; agents relay `protocolNotice`; per-session unique agent `name`. |
| 2 | `claim_task` / `release_task`; `register_agent` returns `claimableTasks` + `otherOpenCount` instead of `openTasks`; agents take tasks with `claim_task` (never by setting `assignedAgentId`) and release unfinished ones with a note. Plugin 0.4.0. |
