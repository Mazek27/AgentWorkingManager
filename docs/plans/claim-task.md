# Plan: claim-task — atomic task claiming

> **claim-task** [MCP] — Atomic task claiming. Add `claim_task(taskId, agentId)` that succeeds only if
> the task is unassigned (or assigned to a stale agent) and sets `in_progress`; otherwise
> `ConflictError`. `register_agent` should return only claimable tasks. Add `release_task`.

## 1. Problem

Agents pick work by reading `openTasks` from `register_agent` (`services/agents.ts` `register()` → `tasksInProject(..., ['todo','in_progress','blocked'])`), then calling `update_task {assignedAgentId}`, as the protocol in `mcp/server.ts` `MCP_INSTRUCTIONS` step 2 and `cli/claude-md-block.ts` step 2 say. `tasks.update()` (`services/tasks.ts`) overwrites `assignedAgentId` with no check, so two agents can both take the same task, and the second one silently wins. `openTasks` also lists tasks that live agents hold, plus `blocked` ones, so agents keep picking work that is already taken. There is no way to hand a task back except a manual `update_task {assignedAgentId: null}`. And all plugin sessions register as `"claude-code"` (`session-start.mjs` PROTOCOL, `awm-start`), which `register()` dedupes by `(projectId, name)` into **one** agent row, so parallel sessions can't be told apart.

## 2. Scope

**In**
- `claim_task(taskId, agentId)`: one IMMEDIATE transaction. Succeeds for an unassigned, self-held or stale-held `todo`/`in_progress` task. Sets the assignee and `in_progress`. Otherwise `ConflictError`.
- `release_task(taskId, agentId, note?)`: unassigns your own task, and moves `in_progress` back to `todo`.
- Agent staleness: `AGENT_STALE_AFTER_MS` plus `isAgentStale()` in `@awm/shared`.
- `register_agent` returns `claimableTasks` (replacing `openTasks`) plus `otherOpenCount`.
- Guard in `tasks.update`: an **agent** actor can't reassign a task that a live other agent holds. UI (actor = null) still can.
- New activity types `task.claimed` and `task.released`.
- Protocol text: `MCP_INSTRUCTIONS`, the CLAUDE.md block, plugin hooks/skills/README, README and CONTRACT.
- Plugin: a distinct agent name per session (`claude-code-<sid6>`) so that parallel sessions are separate agents. Resolved by 0.1 per-session-agent-identity: the plugin now registers each session as `claude-code-<sid6>` (fallback `claude-code`) and the CLAUDE.md block / `MCP_INSTRUCTIONS` ask for a unique name per concurrent session; the server is unchanged.
- Small UI changes: activity labels, a "stale" chip, and an "Unassign" button.

**Out (non-goals)**
- Background sweep / auto-release of stale agents (→ **heartbeat-auto-release**; it reuses `AGENT_STALE_AFTER_MS`).
- Dependencies / `isReady` (→ **task-dependencies**).
- Enforcing ownership on subtask/note writes. Any agent can still write to any task.
- A one-task-per-agent limit.
- REST claim/release endpoints (→ **cli-task-commands** adds `POST /api/tasks/:id/claim|release`). The UI unassigns through the existing `PATCH`.
- Cleanup of old per-session agent rows.
- Claim fields on `list_tasks` / `get_task`.

## 3. Data model

| Item | Change |
|---|---|
| Tables / columns | **None.** Claim state = `tasks.assigned_agent_id` + `agents.last_seen_at`. |
| Migration | **None.** `activity.type` has no CHECK in `0000_init`, and `tasks.status` is unchanged. Existing DBs work as-is. |
| Backfill | None. Existing assigned tasks count as "held"; their claimability follows the assignee's `lastSeenAt`. |
| `shared/src/index.ts` | `ACTIVITY_TYPES` += `'task.claimed'`, `'task.released'` |
| | `export const AGENT_STALE_AFTER_MS = 15 * 60 * 1000;` (separate from `AGENT_LIVE_WINDOW_MS` = 2 min, which only drives the live dot) |
| | `export function isAgentStale(a: Pick<Agent,'lastSeenAt'>, now = Date.now()): boolean` (unparseable → stale) |
| | `export const CLAIMABLE_STATUSES = ['todo','in_progress'] as const;` |
| | `ClaimTaskInput = z.object({ agentId: Id })` (required, unlike other tools) |
| | `ReleaseTaskInput = z.object({ agentId: Id, note: z.string().min(1).max(20000).optional() })` |
| | `RegisterAgentResult` is not added as a zod schema (MCP-only shape); its TS type stays in the server |

## 4. Services

### `tasks` (`services/tasks.ts`)

| Function | Signature | Behaviour |
|---|---|---|
| `claim` | `claim(id: string, agentId: string): TaskDetail` | Runs in `ctx.mutate` (IMMEDIATE). Steps: `mustGetTask`, then `agents.mustGet(agentId)` (404). Rules in the table below. Then `touch(agentId)` → `mustGetDetail`. |
| `release` | `release(id: string, agentId: string, note?: string): { taskId: string; status: Status }` | Runs in `ctx.mutate`. Requires `cur.assignedAgentId === agentId`, else `ConflictError('Task is not assigned to you')`. Sets `assignedAgentId = null`. If status is `in_progress`, sets `todo`. `blocked`/`todo` stay. A `done` task → `ConflictError('Task is done')`. With `note`, appends via `appendNote` (`note.added`). |
| `update` (changed) | unchanged signature | New guard, only when `actor?.agentId` is set and `patch.assignedAgentId !== undefined` changes the assignee. If the current assignee ≠ actor and is not stale → `ConflictError('Task is held by <name>; use claim_task')`. UI (no actor) is not guarded (human override). |

`claim` rules (evaluated in order):

| Condition | Result |
|---|---|
| agent.projectId ≠ task.projectId | `ConflictError('Agent belongs to another project')` |
| status `done` | `ConflictError('Task is done')` |
| status `blocked` | `ConflictError('Task is blocked; set it to todo or in_progress first')` |
| assignee = agentId | ok. Idempotent: `todo` → `in_progress`. If nothing changes, record no activity and emit no events. |
| assignee null | ok, claim |
| assignee other, `isAgentStale` | ok, take over (`previousAgentId` in the payload) |
| assignee other, live | `ConflictError('Task is held by <name> (last seen <iso>)')` |

**Activity (inside the transaction):**
- `task.claimed {previousAgentId: string|null, stale: boolean}`, recorded only when the assignee changes.
- `task.status_changed {from, to}` when the status changes. Kept separate so that time-in-status metrics keep working.
- `task.released {statusFrom, statusTo}`.
- Plus `note.added` when a note is given.

**Bus:** one `task.changed {projectId, taskId}` per claim/release (deduped by `ctx.mutate`). `activity.added` comes from `record`. No new event types.

**Concurrency:**
- better-sqlite3 is synchronous, so check-then-write inside `ctx.mutate` can't interleave in-process.
- `.immediate()` takes the RESERVED lock up front, so a second `awm serve` on the same file serialises on it (busy_timeout).
- A conditional `UPDATE ... WHERE` isn't needed. Optionally assert `changes === 1` as belt-and-braces.
- The `now` used for staleness is read inside the transaction.

### `agents.register` (`services/agents.ts`)

Its result changes to `{ agent, project, claimableTasks: TaskWithCounts[], otherOpenCount: number }`:
- `claimableTasks` = open tasks with `status ∈ CLAIMABLE_STATUSES` and an assignee that is (`null` | this agent | stale). Own tasks come first, then the rest in `position` order.
- `otherOpenCount` = open tasks that are not in `claimableTasks` (blocked, or held by live others).
- Filtering happens in JS on `tasksInProject(..., ['todo','in_progress','blocked'])`. `assignedAgent` is already joined.

## 5. MCP tools

| Tool | Purpose (description line) | Args | Result | Errors (`isError`) |
|---|---|---|---|---|
| **`claim_task`** (new) | "Atomically take a task before working on it: assigns it to you and sets in_progress. Fails if another live agent holds it." | `taskId`, `agentId` (required) | trimmed `TaskDetail` (same as `get_task`) | task/agent not found; done; blocked; held by `<name>`; other project |
| **`release_task`** (new) | "Give a task back (unassign; in_progress → todo), optionally with a handoff note." | `taskId`, `agentId` (required), `note?` | `{ taskId, status }` | not found; not assigned to you; done |
| `register_agent` (**changed**) | "...Returns agentId, projectId and claimableTasks (unassigned, yours, or held by stale agents); otherOpenCount = open tasks held by others or blocked." | unchanged | `{ agentId, projectId, projectName, claimableTasks, otherOpenCount }`; **`openTasks` removed** | unchanged |
| `update_task` (**changed**) | append to the description: "To take a task use claim_task, not assignedAgentId." | unchanged | unchanged | + `Task is held by <name>; use claim_task` |

**`MCP_INSTRUCTIONS` step 2** (`mcp/server.ts`) becomes:
> 2. Before starting work, either call claim_task on a task from register_agent's claimableTasks (it fails if another live agent holds it; then pick another), or call create_task with a short title and a "subtasks" array describing your plan (it is assigned to you). Use add_subtasks if the plan grows. If you stop before finishing, call release_task with a note on where you left off.

**CLAUDE.md block** (`cli/claude-md-block.ts`), steps 1–2 replaced and a step added:
```
1. At session start call `register_agent` with `name` = a short name unique to this session (e.g. `claude-code-2` if another agent works here), `project` = this folder's name and `rootPath` = the current working directory. Keep the returned `agentId` and pass it to every later AWM call.
2. Before working, call `claim_task` on a task from the `register_agent` result (`claimableTasks`), or call `create_task` with a short `subtasks` plan (one subtask per concrete step). If `claim_task` fails, the task is taken: pick another.
...
7. If you stop without finishing, call `release_task` with a short `note` on where you left off.
```
`awm init` already replaces the block in place (`upsertBlock`). Re-run it on configured repos.

## 6. REST & SSE

| Item | Change |
|---|---|
| Endpoints | None new. `PATCH /api/tasks/:id {assignedAgentId}` now returns **409** when the request carries a valid `x-awm-agent-id` and the task is held by another live agent. Without the header (UI) it behaves as before. |
| `ServerEvent` | None new. Claim/release emit `task.changed` + `activity.added`. |
| Invalidation | Unchanged (`task.changed` → `projects`, `tasks(projectId)`, `task(taskId)`). |
| CONTRACT.md | Errors list gains 409. Activity payloads gain `task.claimed`/`task.released`. New "Claiming" subsection under Status rules: claimable definition, `AGENT_STALE_AFTER_MS`, claim/release transitions, the agent-actor guard on PATCH. |

## 7. Claude Code plugin

| File | Change |
|---|---|
| `hooks/scripts/capture-state.mjs` | `TASK_TOOLS` += `'claim_task'`, so the claim result becomes the current task. New branch `tool === 'release_task'`: if `args.taskId === state.taskId`, clear `taskId`/`taskTitle`/`lastRemindedAt`. Tool-name regex unchanged. |
| `hooks/scripts/session-start.mjs` | PROTOCOL line 1 → `register_agent (name "claude-code-<sid6>", ...)`, where `sid6` = first 6 chars of `session_id`. Use the real value in the text. Fallback `claude-code` if there is no session id. Line 2 → `claim_task an open task (fails if a live agent holds it) or create_task with a short "subtasks" plan.` New line 6 → `Stopping unfinished: release_task with a note.` `taskLine`: append ` (held by <name>)` when `assignedAgent` is live (not stale) and ≠ `state.agentId`. |
| `hooks/scripts/lib.mjs` | `AGENT_STALE_AFTER_MS` copy (15 min) + `isStale()`. Comment: "keep in sync with @awm/shared". |
| `skills/awm-start/SKILL.md` | Step 1 name: "the name given in the session-start context, else `claude-code`". Step 2 uses `claimableTasks` (+ "N more held/blocked" from `otherOpenCount`). Step 4 existing task: `claim_task` instead of `update_task assignedAgentId`; on conflict, tell the user and offer another. Blocked task: unblock with `update_task status`, then `claim_task`. Add "Stopping early: `release_task` with a note." |
| `skills/awm-plan/SKILL.md` | Step 1 name as above. No other change (`create_task` assigns). |
| `README.md` (plugin) | capture-state row: add `claim_task`; `release_task` clears the current task. session-start row: per-session agent name, "(held by …)", 6-line protocol. |
| `test/hooks.test.mjs` | New cases (see §10). Update the `register_agent` fixture to `claimableTasks`. |
| `hooks/hooks.json`, `.mcp.json` | **No change.** |
| Version | `0.1.0` → `0.2.0` in `plugin/.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json`. |

Rollout: hook scripts take effect immediately. The skills change needs `/reload-plugins` or a new session. New MCP tools need `/mcp` reconnect after `pnpm build` and a server restart.

## 8. Web UI

| Where | Change |
|---|---|
| `components/ActivityTimeline.tsx` | Cases `task.claimed` → "claimed the task" (+ " from a stale agent" when `stale`), `task.released` → "released the task". Required: the switch over `ActivityType` must stay exhaustive. |
| `components/TaskCard.tsx` | When `assignedAgent` and `isAgentStale(agent, now)` and the status is open: small grey chip "stale · claimable" next to the agent name. |
| `pages/TaskPage.tsx` | "Unassign" text button next to the assignee chip (shown when assigned). Calls the existing `useUpdateTask` with `{assignedAgentId: null}`. Same stale chip as TaskCard. Status is not touched. |
| `lib/format.ts` | Re-export/use `isAgentStale` from shared. No new queries, no new state. |

## 9. Status rules / edge cases

| Case | Behaviour |
|---|---|
| `todo` unassigned | claimable. Claim → `in_progress` + assignee. |
| `in_progress` unassigned (e.g. promoted by a UI subtask edit) | claimable. Status unchanged, assignee set. |
| `blocked` | not claimable, not in `claimableTasks`. Counted in `otherOpenCount`. |
| `done` | not claimable. Release → 409/isError. |
| Held by a live agent | claim → Conflict. Listed for others only via `otherOpenCount` / `list_tasks`. |
| Assignee silent > 15 min | stale → claimable / take-over. The old agent's later writes still succeed (no ownership enforcement). Its next `claim_task` on that task conflicts once the new holder is live. |
| Same agent claims twice | idempotent. No activity when nothing changes. |
| Agent holds several tasks | allowed. |
| Release of a `blocked` task | unassigned, stays `blocked`. |
| Release leaves subtasks untouched | an `in_progress` subtask shows the next claimer where work stopped. |
| UI (`agentId = null`) | PATCH can assign/unassign anything and set any status. No claim check, no `task.claimed` (records `task.updated {changed:['assignedAgentId']}`). |
| Task reopened by UI with the old assignee still set | held by that agent until stale. The UI can Unassign. |
| Task deleted between register and claim | `NotFoundError`. |
| Agent row gone (FK `ON DELETE SET NULL`) | task unassigned → claimable. |
| Subtask promotion rule | unchanged. Does not assign. |
| Same name in two sessions | same agent row → both "own" the task. Mitigated by per-session names (plugin / CLAUDE.md block); see Q2. |

## 10. Tests

**Services** (`services/services.test.ts`, `describe('tasks.claim/release')`). Make agents stale by setting `agents.lastSeenAt` directly via `db`.

| Test name |
|---|
| `claim assigns an unassigned todo task, sets in_progress, records task.claimed + task.status_changed, emits task.changed` |
| `claim is idempotent for the current holder (no activity, no events on repeat)` |
| `claim of a task held by a live agent throws ConflictError and writes nothing` |
| `claim takes over a task held by a stale agent (payload previousAgentId, stale: true)` |
| `claim rejects done and blocked tasks, and agents from another project` |
| `claim throws NotFoundError for unknown task or agent` |
| `release unassigns, moves in_progress to todo, keeps blocked, appends the note` |
| `release by a non-holder or of a done task throws ConflictError` |
| `update with an agent actor cannot reassign a task held by a live agent; UI actor can` |
| `register returns claimableTasks (unassigned, own, stale-held; no blocked/done/live-held) and otherOpenCount` (replaces the `openTasks` assertions) |

**MCP** (`mcp/mcp.test.ts`):
- `exposes the server instructions and 12 tools` (adds `claim_task`, `release_task`)
- `claim_task conflict between two agents returns isError naming the holder`
- `release_task returns {taskId, status} and the task becomes claimable again`
- Update `runs the full agent protocol` to use `claimableTasks` + `claim_task`.

**HTTP** (`http/app.test.ts`): `PATCH assignedAgentId with x-awm-agent-id of a non-holder returns 409 while the holder is live`.

**CLI** (`cli/init.test.ts`): `block mentions claim_task and release_task`.

**Plugin** (`plugin/test/hooks.test.mjs`):
- `capture-state: claim_task sets the current task`
- `capture-state: release_task clears the current task only when it is the current one`
- `session-start: protocol uses a per-session agent name and mentions claim_task`
- `session-start: marks tasks held by a live other agent`

**Manual UI checklist**
- [ ] Two MCP clients: A claims, B gets a conflict naming A.
- [ ] Timeline shows "claimed the task".
- [ ] Set A's `last_seen_at` back 20 min: TaskCard shows "stale · claimable", B claims, and the timeline shows the takeover.
- [ ] Unassign button clears the assignee and keeps the status.
- [ ] `release_task` with a note: the note appears, status → To do.
- [ ] SSE refreshes list/detail without reload.

## 11. Implementation steps

| # | Step | Size |
|---|---|---|
| 1 | shared: `AGENT_STALE_AFTER_MS`, `isAgentStale`, `CLAIMABLE_STATUSES`, `ClaimTaskInput`, `ReleaseTaskInput`, the two new `ACTIVITY_TYPES`. `pnpm build` the shared package. | S |
| 2 | services: `tasks.claim`, `tasks.release`, the agent-actor guard in `tasks.update`, plus their tests | M |
| 3 | services: `agents.register` → `claimableTasks`/`otherOpenCount`, plus a test update | S |
| 4 | mcp: `claim_task`, `release_task`, `register_agent` result + description, `update_task` description, `MCP_INSTRUCTIONS`; mcp tests | M |
| 5 | http: 409 test for the agent-header PATCH guard (no code beyond step 2) | S |
| 6 | cli: CLAUDE.md block text + init test | S |
| 7 | plugin: `lib.mjs` stale helper, `capture-state.mjs`, `session-start.mjs`, skills, plugin README, tests, version bump 0.2.0 (both manifests) | M |
| 8 | web: ActivityTimeline cases, stale chip (TaskCard/TaskPage), Unassign button | S |
| 9 | docs: CONTRACT.md (409, activity payloads, "Claiming" rules) and README (MCP table, agent protocol, data model staleness note). Run `pnpm typecheck && pnpm test`. | S |

## 12. Open questions

| # | Question | Proposed default |
|---|---|---|
| 1 | Stale threshold value, and whether to make it configurable | 15 min shared constant (above the 10 min Stop-hook nudge, which keeps active agents touching). No env var until heartbeat-auto-release. |
| 2 | How to tell parallel sessions apart, given that `register` dedupes by `(project, name)` | Plugin: per-session name `claude-code-<sid6>`. `awm init` block: "unique name per concurrent session". Alternative: server-side, where `register_agent` with a different `sessionLabel` while the same-name agent is live creates `name-2`. |
| 3 | Breaking rename `openTasks` → `claimableTasks` vs keeping the key with new semantics | Rename (the semantics change; old prompts fail loudly rather than silently). Plugin, skills and tests are updated in the same release. |
| 4 | Are `blocked` tasks claimable? | No. Unblock first (`update_task status`), then claim. |
| 5 | Should MCP `update_task {assignedAgentId}` be guarded at all, or removed for agents? | Guard only against live other holders. Keep the field for UI/back-compat. |
| 6 | Should release reset `in_progress` subtasks to `todo`? | No. Leave them as a progress marker. |
| 7 | Should a claim/release REST endpoint ship now? | No. Defer to cli-task-commands. The UI uses PATCH. |
| 8 | Limit agents to one held task at a time? | No limit. |
