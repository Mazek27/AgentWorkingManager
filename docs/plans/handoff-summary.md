# Plan: handoff-summary [MCP]

> **handoff-summary** [MCP] — Structured handoff on completion. `update_task(status: "done")` requires
> (or strongly encourages via the protocol) a `summary` with `changed`, `files`, `remaining`.
> Stored as structured fields, rendered in the UI, and returned to the next agent that claims a
> dependent/related task.

## Update: typed lists (protocol 54)

The free-text `remaining` mixed follow-up work, owner actions and disclaimers. The summary now also takes `followUps: [{title, why}]`, `ownerActions: [{text}]` and `notVerified: [text]` (optional in the API, expand / contract; `[]` = none, list items not repeated in `remaining`). The protocol texts and the `awm-handoff` skill ask for them; `awm-handoff.mjs` drafts them empty; the Stop hook asks to file `followUps` only. Limits and readers: CONTRACT "Handoff summary". The sections below describe the original three-field feature.

## 1. Problem

The finishing step is free text: the protocol (`cli/claude-md-block.ts` step 5, `MCP_INSTRUCTIONS` step 5 in `mcp/server.ts`, `update_task` description in `mcp/tools.ts`) asks for "a final summary in the notes", but `tasks.update()` (`services/tasks.ts`) treats `notes` as an opaque string that `update_task` *replaces*, so the summary is unstructured, easily overwritten and mixed with timestamped progress notes. Nothing checks it: `update_task {status:"done"}` with no summary succeeds silently. Nothing delivers it onward: `agents.register()` returns only open tasks (`tasksInProject(..., ['todo','in_progress','blocked'])`), so the next agent never sees what the previous one changed or left open.

## 2. Scope

**In**
- Structured `summary {changed, files[], remaining}` on tasks (latest one stored; author + timestamp set by the server).
- Settable via `update_task` (MCP) and `PATCH /api/tasks/:id` (REST); `null` clears.
- Soft enforcement: MCP `update_task` that sets `done` without any summary succeeds but returns a `hint`.
- Delivery: `get_task` returns the task's `summary`; `register_agent` returns `recentHandoffs` (≤3, truncated); `GET /api/projects/:id/handoffs` for hooks.
- Activity type `task.handoff`; UI rendering (TaskPage section, "no handoff" badge, timeline entry).
- Protocol text (CLAUDE.md block, MCP instructions, plugin hooks/skills).

**Out (non-goals)**
- Hard requirement (rejecting `done` without summary) — see Q1.
- Dependency-aware delivery ("dependent task" handoffs) — needs **task-dependencies**; forward-compat note in §4.
- Summary history table (history lives in `task.handoff` activity payloads).
- Summaries on subtasks.
- UI form to write/edit a summary (REST supports it; Q5).
- `hasSummary` flag / badge on list cards (Q7); a new MCP tool for handoffs; Stop-hook nudge for a missing summary (Q10).
- Backfilling summaries from existing `notes`.

## 3. Data model

| Layer | Change |
|---|---|
| SQLite | `tasks.summary TEXT NULL`: JSON `{changed, files, remaining, agentId, agentName, createdAt}`. |
| Migration | Append `{ id: '0001_task_summary', sql: 'ALTER TABLE tasks ADD COLUMN summary TEXT;' }` to `MIGRATIONS` (`db/migrations.ts`). Runs once via `_migrations`; existing rows get `NULL`. No backfill. |
| Drizzle (`db/schema.ts`) | `summary: text('summary', { mode: 'json' }).$type<TaskSummary>()` on `tasks`. |
| Activity | No DDL change (`activity.type` has no CHECK); add `'task.handoff'` to `ACTIVITY_TYPES`. |

`packages/shared/src/index.ts`:

```ts
export const SummaryInput = z.object({
  changed: z.string().trim().min(1).max(2000),                            // what was done
  files: z.array(z.string().trim().min(1).max(500)).max(50).default([]),  // paths touched, repo-relative
  remaining: z.string().trim().max(2000).default(''),                     // follow-ups / known issues; '' = none
});
export const TaskSummarySchema = SummaryInput.extend({
  agentId: Id.nullable(), agentName: z.string().nullable(), createdAt: Timestamp,
});
export const HandoffBriefSchema = z.object({   // compact, token-cheap
  taskId: Id, title: z.string(), status: StatusSchema,
  agentName: z.string().nullable(), createdAt: Timestamp,
  changed: z.string(), remaining: z.string(),  // each truncated to 300 chars ("…")
});
// TaskDetailSchema = TaskWithCountsSchema.extend({ summary: TaskSummarySchema.nullable(), subtasks, activity })
// UpdateTaskInput  += summary: SummaryInput.nullable().optional()
// ACTIVITY_TYPES   += 'task.handoff'
// ListHandoffsQuery = z.object({ limit: z.coerce.number().int().min(1).max(20).default(5) })
```

- `summary` is on **`TaskDetail` only**, not on `Task`/`TaskWithCounts` (keeps `list_tasks`, `openTasks`, project lists small).
- `files` normalised on write: trimmed, de-duplicated, order kept. No path validation.

## 4. Services

| Function | Change / signature | Notes |
|---|---|---|
| `task-queries.ts` `queryTasks` | select `getTableColumns(tasks)` minus `summary` | lists stay summary-free. |
| `task-queries.ts` `recentHandoffs(db, projectId, limit): HandoffBrief[]` | new | `WHERE project_id=? AND summary IS NOT NULL ORDER BY json_extract(summary,'$.createdAt') DESC, rowid DESC LIMIT ?`; parse with `TaskSummarySchema.safeParse` (invalid → skipped); truncate `changed`/`remaining` to 300. Lives here to avoid an agents→tasks cycle. |
| `tasks.get(id)` | adds `summary` (parsed; invalid → `null`) | |
| `tasks.update(id, input, actor)` | handles `input.summary` | see invariants. |
| `tasks.recentHandoffs(projectId, limit)` | new; `projects.mustGet` → `NotFoundError` | used by REST. |
| `agents.register()` | `RegisterResult += recentHandoffs: HandoffBrief[]` (limit 3, `REGISTER_HANDOFF_LIMIT`) | read after the mutate, like `openTasks`. |

Invariants for `tasks.update` (inside the existing `ctx.mutate`, IMMEDIATE txn):
- `summary === undefined` → untouched. `null` with a current non-null value → set `NULL`, add `'summary'` to `task.updated {changed}`.
- Object → normalise; if `changed/files/remaining` deep-equal the stored ones → no-op. Else store `{...input, agentId: actor?.agentId ?? null, agentName: <resolved name or null>, createdAt: now()}` and record **`task.handoff`** `{changed, files, remaining}` (full; bounded by the schema, ≈29 KB worst case).
- Activity order in one call: `task.status_changed` → `task.handoff` → `task.updated`. One `task.changed` (deduped by `ctx`) + `activity.added`.
- Summary allowed on **any** status (mid-task handoff, `blocked`). Status changes never touch it (reopen keeps the previous handoff).
- `done` without summary: allowed in the service (soft enforcement is MCP-only).
- Concurrency: last writer wins inside the IMMEDIATE txn; every write is in the activity log. No new locking.
- Forward compat (**task-dependencies**): `get_task` will add `dependencyHandoffs: HandoffBrief[]` for `blockedBy` tasks; not built here.

Bus events: none new.

## 5. MCP tools

| Tool | Status | Args | Result | Errors |
|---|---|---|---|---|
| `update_task` | **changed** | + `summary?: {changed: string, files?: string[], remaining?: string} \| null` | `TaskDetail` (+`summary`); plus `hint: "Task done without a handoff. Call update_task with summary {changed, files, remaining}."` when `status:"done"` was passed, `summary` was not, and the task has none | `isError`: unknown task/agent, invalid summary (empty `changed`, >50 files, >2000 chars) |
| `get_task` | **changed** (result) | — | `TaskDetail` with `summary` (or `null`) | unchanged |
| `register_agent` | **changed** (result) | — | `{agentId, projectId, projectName, openTasks, recentHandoffs: HandoffBrief[] (≤3)}` | unchanged |
| `create_task`, `add_note`, `sync_subtasks` | result gains `summary` (TaskDetail) | — | — | — |
| `list_tasks`, `list_projects`, `add_subtasks`, `update_subtask` | unchanged | | | |

Tool count stays 10. New `update_task` description (`mcp/tools.ts`):
> Updates task fields (title, description, status, notes, summary, assignedAgentId, position). "notes" REPLACES the task notes; use add_note to append. When finishing, set status "done" AND pass summary {changed, files, remaining}: the handoff the next agent reads.

`summary` `.describe`: `Handoff: changed = what you did (1-3 sentences), files = paths you touched (repo-relative), remaining = follow-ups/known issues ("" if none). null clears.`

`MCP_INSTRUCTIONS` (`mcp/server.ts`): step 2 append `Read recentHandoffs (register_agent) and summary (get_task): what previous agents did and left open.`; step 5 → `When finished, call update_task with status "done" and summary {changed, files, remaining} (the handoff for the next agent). Use summary also when handing off unfinished work.`

CLAUDE.md block (`cli/claude-md-block.ts`), exact replacements:
- Step 2 → ``2. Before working, either pick an open task from the `register_agent` result or call `create_task` with a short `subtasks` plan (one subtask per concrete step). Read `recentHandoffs` in that result and the `summary` returned by `get_task`: they say what previous agents did and left open.``
- Step 5 → ``5. When the work is complete, call `update_task` with `status: "done"` and `summary: {changed, files, remaining}` (`changed`: what you did in 1-3 sentences; `files`: paths you created or edited, relative to the repo root; `remaining`: follow-ups or known issues, `""` if none). The next agent reads it. Pass the same `summary` when you hand off unfinished work.``
- Step 6 unchanged. `awm init <repo>` re-applies it (replace between markers, already supported).

## 6. REST & SSE

| Method | Path | Body / query | Returns |
|---|---|---|---|
| PATCH | `/api/tasks/:id` | `UpdateTaskInput` (+`summary`) | `TaskDetail` (+`summary`); 400 invalid summary. No `hint` over REST. |
| GET | `/api/tasks/:id` | — | `TaskDetail` (+`summary`) |
| GET | `/api/projects/:id/handoffs?limit=5` | `ListHandoffsQuery` (1–20) | `HandoffBrief[]` newest first; 404 unknown project; 400 bad limit |

- `x-awm-agent-id` attribution applies (sets `summary.agentId/agentName`).
- SSE: **no new `ServerEvent` types**; summary writes emit `task.changed` + `activity.added`. Invalidation mapping unchanged (`['task', taskId]` covers TaskPage). Web does not use `/handoffs`.

## 7. Claude Code plugin

| File | Change |
|---|---|
| `hooks/scripts/capture-state.mjs` | **No logic change**: no new tools (`TASK_TOOLS`, tool-name regex unchanged); the `update_task` result still has `id/title/status`; extra `summary`/`hint` are ignored; `done` still clears the current task. |
| `hooks/scripts/session-start.mjs` | `PROTOCOL` line 2 → `2. Pick an open task (update_task assignedAgentId) or create_task with a short "subtasks" plan; read recentHandoffs / get_task summary first.`; line 5 → `5. Finished: update_task status "done" + summary {changed, files, remaining} (the handoff the next agent reads).` Fetch `GET /api/projects/:id/handoffs?limit=3` in parallel with tasks (`.catch(() => [])`, so an older server is fine); for entries with non-empty `remaining` add `Open follow-ups from recent handoffs:` + `- '<title>' #<taskId>: <remaining ≤160 chars>`. |
| `hooks/scripts/stop-reminder.mjs` | Reason text: `... (and update_task status done + summary {changed, files, remaining} if finished), then stop.` |
| `skills/awm-start/SKILL.md` | Step 2: mention `recentHandoffs` follow-ups. Step 4 existing task: "If `get_task` returns a `summary`, read it first (previous handoff)." "Finished" bullet → `update_task` `status: "done"` + `summary {changed, files, remaining}`. |
| `skills/awm-plan/SKILL.md` | Step 2: check `recentHandoffs` for related open follow-ups. "Finished" bullet as above. |
| `plugin/README.md` | SessionStart row (follow-ups block), Stop row text, skills section finishing text. |
| `test/hooks.test.mjs` | See §10. |
| `hooks/hooks.json`, `.mcp.json` | **Unchanged** → hook script edits take effect immediately; skill edits need `/reload-plugins` or a new session. |
| `plugin/.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json` | Version `0.1.0` → `0.2.0`. |

## 8. Web UI

| Where | Change |
|---|---|
| `components/HandoffCard.tsx` (new) | Renders `summary`: "Changed" (pre-wrap), "Files" (monospace list, `break-all`, max-height + scroll), "Remaining" (amber tint when non-empty, "nothing" when empty); footer `by <agentName ?? 'you (UI)'> · timeAgo(createdAt)`. |
| `pages/TaskPage.tsx` | Section "Handoff" between Subtasks and Notes: `HandoffCard` if `summary`; else, only for `done` tasks, muted "No handoff written.". Header: amber `no handoff` badge when `status === 'done' && !summary` (next to "done with open subtasks"). Status ≠ done with a summary → section title "Previous handoff". |
| `components/ActivityTimeline.tsx` | `describeActivity` case `'task.handoff'` → `wrote handoff: ${truncate(changed)}` (required: the switch is exhaustive). |
| queries / keys / invalidate | None. |

Read-only rendering; no new shortcuts.

## 9. Status rules / edge cases

| Case | Behaviour |
|---|---|
| `done` without summary via MCP | Succeeds; `hint` in the result; UI badge `no handoff`. |
| `done` without summary via UI/REST | Succeeds; no hint; badge shown. |
| Summary + `done` in one call | One txn: `task.status_changed`, then `task.handoff`. |
| Summary on `todo` / `in_progress` / `blocked` | Allowed (mid-task handoff). |
| Reopen (`done` → `in_progress`) | Summary kept; UI labels it "Previous handoff". A later `done` without a new summary gets **no** hint (stale handoff not detected; accepted). |
| Identical summary resent | No-op, no activity. |
| `summary: null` | Clears; `task.updated {changed: ['summary']}`. |
| UI-originated write (`agentId = null`) | `summary.agentId/agentName = null`, shown as "you (UI)". |
| Author agent disappears / goes stale | Handoff unaffected (`agentName` denormalised). |
| Task deleted | Summary goes with the row; `task.handoff` activity rows remain; `/handoffs` and `recentHandoffs` exclude it. |
| Corrupt JSON in the column | `safeParse` → `null` / skipped, never 500. |
| Old DB | Migration `0001` adds the column; all summaries `NULL`. |

## 10. Tests

Services (`services.test.ts`, `describe('tasks.summary')`):
- `stores summary with author and timestamp and records task.handoff`
- `normalises files (trim, dedupe) and rejects invalid input (empty changed, >50 files, >2000 chars)`
- `identical summary is a no-op (no activity, no events)`
- `summary null clears it and records task.updated {changed: ['summary']}`
- `status + summary in one call: status_changed then task.handoff, single task.changed`
- `done without summary is allowed; reopen keeps the summary`
- `UI write (no actor) stores agentId/agentName null`
- `list / tasksInProject results carry no summary`
- `recentHandoffs: newest first, limit, truncation to 300, skips deleted tasks`
- `register returns recentHandoffs (max 3)`

DB (`db.test.ts`): `migrates a 0000-only database: adds tasks.summary, existing rows NULL, idempotent`.

MCP (`mcp.test.ts`):
- `update_task done with summary returns it; get_task returns it`
- `update_task done without summary succeeds with hint; with an existing summary no hint`
- `register_agent returns recentHandoffs`
- `returns isError for an invalid summary`
- Existing `exposes the server instructions and 10 tools`: assert the instructions contain `summary`.

REST (`app.test.ts`):
- `PATCH summary with x-awm-agent-id attributes the handoff; GET returns it; 400 on invalid summary`
- `GET /api/projects/:id/handoffs: newest first, limit, 404 unknown project, 400 bad limit`

CLI (`init.test.ts`): `block tells the agent to pass summary on done` (`CLAUDE_MD_BLOCK` contains `summary: {changed, files, remaining}`).

Plugin (`hooks.test.mjs`):
- `session-start: lists follow-ups from recent handoffs with non-empty remaining`
- `session-start: still lists tasks when /handoffs returns 404 (older server)`
- Extend `lists open tasks of the project matching the cwd folder name`: protocol mentions `summary`.
- `capture-state: update_task done with summary/hint still clears the current task`
- Extend `blocks once for a stale in_progress task, then stays quiet`: reason contains `summary`.

Manual UI checklist:
- [ ] Agent sets done + summary → TaskPage shows the Handoff card live (SSE); timeline shows "wrote handoff: …".
- [ ] Done without summary (UI status select) → `no handoff` badge + "No handoff written.".
- [ ] Reopen → section titled "Previous handoff".
- [ ] 50 long file paths → card scrolls, no layout overflow; dark mode readable.
- [ ] Existing DB after upgrade → tasks open fine; no handoff section on non-done tasks without a summary.

## 11. Implementation steps

| # | Step | Size |
|---|---|---|
| 1 | shared: `SummaryInput`, `TaskSummarySchema`, `HandoffBriefSchema`, `ListHandoffsQuery`, `TaskDetail.summary`, `UpdateTaskInput.summary`, `'task.handoff'` | S |
| 2 | db: migration `0001_task_summary`, Drizzle column, migration test | S |
| 3 | services: `queryTasks` column omission, `recentHandoffs`, `tasks.get/update/recentHandoffs`, `agents.register` + service tests | M |
| 4 | mcp: `update_task` description/`describe`/`hint`, `register_agent` result, `MCP_INSTRUCTIONS` + MCP tests | S |
| 5 | http: `GET /api/projects/:id/handoffs` (PATCH passes through) + REST tests | S |
| 6 | cli: `claude-md-block.ts` steps 2/5 + init test | S |
| 7 | plugin: session-start, stop-reminder, skills, README, tests, version 0.2.0 | M |
| 8 | web: `HandoffCard`, TaskPage section/badge, `describeActivity` | S |
| 9 | docs: `CONTRACT.md` (PATCH body, `/handoffs`, `task.handoff {changed, files, remaining}`, summary rules under "Status rules"); root `README.md` (tool table, protocol steps 2/5, data model, rollout: re-run `awm init`) | S |

Run `pnpm test` and `pnpm typecheck` before each commit.

## 12. Open questions

| # | Question | Proposed default |
|---|---|---|
| Q1 | Hard-require `summary` on `done` over MCP? | No. Soft: `hint` in the `update_task` result + protocol. Revisit with an opt-in env (`AWM_REQUIRE_SUMMARY=1`) if agents ignore it. |
| Q2 | Name: `summary` (catalog) vs `handoff`? | `summary` in API and DB; activity type `task.handoff`. |
| Q3 | What is a "related task" before **task-dependencies** exists? | Same project: `recentHandoffs` (3) in `register_agent`; dependency-specific handoffs come with that feature. |
| Q4 | Keep the full handoff history in its own table? | No: latest on the task, history in `task.handoff` activity payloads. |
| Q5 | Write/edit summaries from the UI? | Not in this feature (REST supports it); follow-up with **ui-editing**. |
| Q6 | Show handoff follow-ups in the SessionStart hook? | Yes: ≤3 entries, only non-empty `remaining`, 160 chars each. |
| Q7 | `hasSummary` on list items for a card badge? | No (keeps lists lean). |
| Q8 | Limits? | `changed`/`remaining` 2000 chars, `files` 50 × 500; briefs truncated to 300. |
| Q9 | Allow a summary on non-`done` statuses? | Yes (mid-task / blocked handoffs). |
| Q10 | Stop-hook nudge when a task was marked done without a summary? | No; the MCP `hint` arrives in the same turn. |
