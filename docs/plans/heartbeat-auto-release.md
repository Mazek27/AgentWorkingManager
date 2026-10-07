# Plan: heartbeat-auto-release

> **heartbeat-auto-release** [MCP] — Stale-agent handling. Define agent staleness (reuse
> `AGENT_LIVE_WINDOW_MS` or a separate threshold); a background sweep marks the agent `stale`,
> unassigns (or flags as orphaned) its `in_progress` tasks and logs an activity. UI shows
> orphaned work. Decide: sweep on a timer vs on read.

## 1. Problem

`agents.lastSeenAt` is refreshed by `agents.touch()` (`services/agents.ts`) but nothing ever reads it except the web `isLive()` dot (`web/src/lib/format.ts`, 2 min window). When a Claude session dies or is closed, its tasks stay `in_progress` and assigned forever (`tasks.assignedAgentId`), `register_agent` returns them to other agents looking owned, and no activity row or SSE event records that the work was abandoned. Humans must notice grey dots by eye.

## 2. Scope

**In**
- `agents.stale_at` column; `Agent.staleAt`; derived `TaskWithCounts.orphaned`.
- `agents.sweepStale()` + 60 s timer in `startServer`; `--stale-after <min>` / `AWM_STALE_AFTER_MIN` (0 = off).
- Auto-resume: `touch()` / `register()` clear `staleAt` (activity `agent.resumed`).
- Activity types `agent.stale`, `agent.resumed`, `task.orphaned`.
- `POST /api/agents/:id/heartbeat` (204).
- Protocol text (MCP instructions, tool descriptions, CLAUDE.md block, plugin) explains orphaned tasks and takeover.
- Plugin: heartbeat from Stop + SessionStart(resume), orphaned marker in session-start list, stop-reminder ignores `task.orphaned` rows.
- UI: stale agent dot, "orphaned" pill on cards, banner + "Unassign" on task page, "Orphaned" filter tab, timeline texts.

**Design choices**

| Question | Decision | Why |
|---|---|---|
| Threshold | Separate `staleAfterMs`, default **15 min** (`DEFAULT_AGENT_STALE_AFTER_MS` in shared), configurable; `AGENT_LIVE_WINDOW_MS` (2 min) stays the UI "live" dot | Agents often go >2 min without an AWM call (long builds, thinking, user idle). 2 min would orphan healthy work. |
| Unassign vs flag | **Flag**: the agent gets `staleAt`; its open tasks keep `assignedAgentId` and get a derived `orphaned: true` | Reversible on false positives (agent's next call clears it), no task migration, keeps "who had it" for free, matches the claim-task definition "claimable if unassigned or assigned to a stale agent". "Release" = the task becomes free to take over via the existing `update_task assignedAgentId`. |
| Timer vs on read | **Timer** (every 60 s in `awm serve`), service function `sweepStale(now)` is pure and testable | On-read sweeps would make GETs write activity; a timer gives one activity row at a deterministic time and one SSE push. Lag ≤ 60 s. |
| Heartbeat | Any call that passes `agentId` / `x-awm-agent-id` (already `agents.touch`) + new `POST /api/agents/:id/heartbeat`, pinged by plugin Stop/SessionStart hooks. **No** MCP heartbeat tool | Zero extra tokens for the agent; hooks run every turn end anyway. |

**Out (non-goals)**
- Atomic claiming / `claim_task` / `release_task` tools, conflict on takeover (→ **claim-task**).
- Changing task `status` on orphaning (no auto-revert to `todo`).
- Per-session agent identity (all sessions named `claude-code` in a project share one agent row; see §9). Resolved by 0.1 per-session-agent-identity: the plugin now registers each session as `claude-code-<sid6>` (fallback `claude-code`) and the CLAUDE.md block / `MCP_INSTRUCTIONS` ask for a unique name per concurrent session; the server is unchanged.
- `SessionEnd` hook that marks the agent stale immediately (Open question 4).
- Orphaned counts on the projects overview / cross-project view (→ **global-overview**).
- Deleting or hiding long-stale agents; agent retention.
- MCP `list_tasks` `orphaned` filter, REST `?orphaned=` filter (client-side filter is enough).

## 3. Data model

| Change | Detail |
|---|---|
| `agents.stale_at TEXT NULL` | ISO time the server declared the agent stale; `NULL` = not stale. Drizzle: `staleAt: text('stale_at')` in `db/schema.ts`. |
| Migration `0001_agent_stale_at` (append to `MIGRATIONS`) | `ALTER TABLE agents ADD COLUMN stale_at TEXT;` then silent backfill `UPDATE agents SET stale_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE last_seen_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-15 minutes');` (no activity rows for historical agents, avoids a burst on first start). `ALTER ... ADD COLUMN` is safe on existing DBs; runs inside the existing per-migration IMMEDIATE transaction. |
| No task columns | `orphaned` is derived at read time. |
| No index | `agents` is tiny; sweep scans it. |

`packages/shared/src/index.ts`:

| Symbol | Change |
|---|---|
| `AgentSchema` | `+ staleAt: Timestamp.nullable()` |
| `TaskWithCountsSchema` | `+ orphaned: z.boolean()` — `status !== 'done' && assignedAgent?.staleAt != null` (inherited by `TaskDetailSchema`) |
| `ACTIVITY_TYPES` | `+ 'agent.stale', 'agent.resumed', 'task.orphaned'` (activity `type` column has no CHECK in DDL, only the Drizzle enum; no migration needed) |
| `DEFAULT_AGENT_STALE_AFTER_MS` | `15 * 60 * 1000` (doc comment: must be ≥ `AGENT_LIVE_WINDOW_MS`) |
| `ServerEventSchema` | unchanged |

ISO strings from `toISOString()` compare lexicographically, so `last_seen_at < cutoff` works in SQL.

## 4. Services

`services/agents.ts` (deps unchanged: `activity`, `projects`; reads tasks via a raw Drizzle query on `tasks`, like `task-queries.ts`, to avoid a cycle).

| Function | Signature | Behaviour / invariants |
|---|---|---|
| `sweepStale` (new) | `sweepStale(staleAfterMs: number, nowMs = Date.now()): { agentIds: string[]; taskIds: string[] }` | One `ctx.mutate` (IMMEDIATE). `UPDATE agents SET stale_at = :now WHERE stale_at IS NULL AND last_seen_at < :cutoff RETURNING *`. Per agent: select open tasks (`assigned_agent_id = id AND status != 'done'`); record `agent.stale` (agentId = the agent); per task record `task.orphaned`; emit `agent.changed {projectId}` + `task.changed {projectId, taskId}`. Idempotent (guard `stale_at IS NULL`); nothing stale → no writes, no events. Does not bump `tasks.updated_at`. |
| `touch` (changed) | `touch(agentId): Agent \| null` | Hot path unchanged: `UPDATE agents SET last_seen_at=? WHERE id=? AND stale_at IS NULL RETURNING *` (1 statement). If no row: in `ctx.mutate` load agent; unknown → `null`; stale → set `last_seen_at`, `stale_at = NULL`, record `agent.resumed`, emit `agent.changed` + `task.changed` for each open assigned task (orphaned flag flips back). Resume emits are not throttled. |
| `register` (changed) | same | Existing-agent update also sets `staleAt: null`. If it was stale, emit `task.changed` for its open tasks (no `agent.resumed`; `agent.registered` already logged). |
| `heartbeat` (new) | `heartbeat(agentId): void` | `mustGet` (→ `NotFoundError`) then `touch`. Used by REST. |
| `queryTasks` (`task-queries.ts`) | same | Adds `orphaned` to each row from the joined agent. All task reads (`list`, `get`, `register.openTasks`, MCP results) get it for free. |

`src/stale-sweeper.ts` (new): `startStaleSweeper(agents, { staleAfterMs, intervalMs = 60_000, log? }): { stop(): void }` — `setInterval(...).unref()`, each tick `try { agents.sweepStale(staleAfterMs) } catch { console.error }`; `staleAfterMs <= 0` → no-op. First run after one interval (not at boot). Wired in `server.ts` (`StartServerOptions.staleAfterMs`), stopped in `close()` before `sqlite.close()`.

Concurrency: better-sqlite3 is synchronous, so a sweep and a `touch` in the same process never interleave; across processes on one DB file the IMMEDIATE transaction + `stale_at IS NULL` guard make the sweep record each agent once. A `touch` committed before the sweep wins (agent not past cutoff).

Activity payloads:

| Type | Row fields | Payload |
|---|---|---|
| `agent.stale` | `agentId` = stale agent, `taskId` null | `{ name, lastSeenAt, orphanedTaskCount }` |
| `task.orphaned` | `agentId` = stale agent, `taskId` set | `{ agentName, lastSeenAt }` |
| `agent.resumed` | `agentId` = agent, `taskId` null | `{ name, staleSince }` |

These are server-initiated rows attributed to the subject agent (not `null`, which means "UI").

## 5. MCP tools

No new tools; tool count stays 10. Result shapes change (additive).

| Tool | Change | Result delta | Errors |
|---|---|---|---|
| `register_agent` | **changed** description + clears `staleAt` | `openTasks[].orphaned`, `openTasks[].assignedAgent.staleAt` | unchanged |
| `list_tasks`, `get_task`, `create_task`, `update_task`, `sync_subtasks`, `add_note` | result shape only | `orphaned`, `assignedAgent.staleAt` | unchanged |
| `update_task` | **changed** description | — | unchanged |
| any tool with `agentId` | `touch` resumes a stale agent | — | unknown agentId still ignored (touch returns null) |

Description text:
- `register_agent`: append " Tasks with orphaned: true belong to an agent that stopped responding; you may take one over with update_task assignedAgentId = your agentId."
- `update_task`: append " To take over an unassigned or orphaned task, set assignedAgentId to your agentId."

`MCP_INSTRUCTIONS` (`mcp/server.ts`) step 2 → "...pick a matching task from register_agent's openTasks (if it is unassigned or orphaned: true, set assignedAgentId to your agentId with update_task)..." and append after step 1: "AWM marks you stale after ~15 min without a call that passes agentId; your open tasks then show as orphaned and others may take them over. Your next call un-marks you."

CLAUDE.md block (`cli/claude-md-block.ts`) — replace lines 2 and 6:

```
2. Before working, either pick an open task from the `register_agent` result (if it is unassigned or `orphaned: true`, take it with `update_task` `assignedAgentId` = your `agentId`) or call `create_task` with a short `subtasks` plan (one subtask per concrete step).
6. Always pass `agentId`: it is your heartbeat. After ~15 min without an AWM call you are marked stale and your open tasks show as orphaned (other agents may take them over); your next call clears it. Keep notes short and factual (what changed, what is left).
```

`awm init` already replaces the block in place; re-run `awm init <repo>` per project.

## 6. REST & SSE

| Method | Path | Body | Returns | Errors |
|---|---|---|---|---|
| POST | `/api/agents/:id/heartbeat` (**new**) | none | 204 | 404 unknown agent |
| GET | `/api/agents`, `/api/projects/:id/agents` | — | `Agent[]` now with `staleAt` | — |
| GET | `/api/projects/:id/tasks`, `/api/tasks/:id`, all `TaskDetail` responses | — | + `orphaned` | — |

SSE: no new `ServerEvent` type. Sweep/resume emit existing `agent.changed` + `task.changed` (+ `activity.added` from rows). Invalidation mapping unchanged: `agent.changed` → `['agents']`, `['agents', projectId]`, `['tasks', projectId]`; `task.changed` → `['task', taskId]` etc. — covers every view that renders `orphaned`/`staleAt`.

`docs/CONTRACT.md` updates: heartbeat row in REST table; new activity payloads; new section "Agent staleness" (threshold, sweep interval, `staleAt`, `orphaned` derivation, resume, server-attributed rows); status-rules bullet "orphaning never changes task status".

## 7. Claude Code plugin

`hooks.json` and `.mcp.json`: **unchanged** (only scripts/skills change; scripts apply immediately, skills need `/reload-plugins`).

| File | Change |
|---|---|
| `hooks/scripts/lib.mjs` | `heartbeat(agentId)` helper: `POST /api/agents/:id/heartbeat`, swallow errors; on 404 return false. |
| `hooks/scripts/stop-reminder.mjs` | Call `heartbeat(state.agentId)` first (before the `stop_hook_active` early return is fine too — ping is side-effect only). When computing `lastActivity`, skip activity rows of type `task.orphaned` (server-written, would reset the quiet timer). |
| `hooks/scripts/session-start.mjs` | If `state.agentId`, `heartbeat()` (resume after idle). `taskLine` appends ` (orphaned — take over with update_task assignedAgentId)` when `t.orphaned`; sort orphaned before other `todo`. `PROTOCOL` line 2 → "Pick an open task (unassigned or orphaned: update_task assignedAgentId = yours) or create_task ...". Add line 6: "Pass agentId on every call; ~15 min silence marks you stale and your tasks orphaned." |
| `hooks/scripts/capture-state.mjs` | No change (`TASK_TOOLS` and tool-name regex unaffected; no new tools). |
| `skills/awm-start/SKILL.md` | Step 2: mark orphaned tasks "(orphaned: previous agent stopped responding)". Step 4: "If it is unassigned **or orphaned**, call `update_task` ...". |
| `skills/awm-plan/SKILL.md` | IDs section: one sentence "agentId is your heartbeat; ~15 min without AWM calls marks you stale". |
| `plugin/README.md` | Hooks table: Stop + SessionStart heartbeat, orphaned marker, stop-reminder ignores `task.orphaned`. |
| `plugin/test/hooks.test.mjs` | Cases in §10; fake server gains `POST /api/agents/:id/heartbeat`. |
| `plugin/.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json` | `0.1.0` → `0.2.0`. |

## 8. Web UI

| Where | Change |
|---|---|
| `lib/format.ts` | `agentState(agent, now): 'live' \| 'idle' \| 'stale'` (`staleAt` wins). |
| `components/LiveDot.tsx` | Prop `state` instead of `live`; `stale` = hollow red ring, title "Stale since …". |
| `components/AgentChip.tsx` | Uses `agentState`; stale → muted name + "stale". |
| `components/TaskCard.tsx` | `orphaned` → rose pill "orphaned" next to `StatusBadge`; agent line shows stale dot. |
| `pages/TaskPage.tsx` | `orphaned` → banner under the header: "Orphaned: {agent} stopped responding {timeAgo(staleAt)}. Another agent can take it over." + `Unassign` button (`useUpdateTask` with `assignedAgentId: null`). |
| `pages/ProjectPage.tsx` | Filter tab "Orphaned" (client-side `t.orphaned`, count shown, hidden when 0). Agents strip: stale agents sorted last. |
| `components/ActivityTimeline.tsx` | `describeActivity` cases: `agent.stale` → "stopped responding (N open tasks orphaned)", `agent.resumed` → "is back", `task.orphaned` → "task orphaned: {agentName} stopped responding" (exhaustive switch forces this). |

No new queries, keys or stores. No keyboard changes.

## 9. Status rules / edge cases

| Case | Behaviour |
|---|---|
| `todo` / `in_progress` / `blocked` task, agent stale | `orphaned: true`; status unchanged. |
| `done` task | Never orphaned; no `task.orphaned` row. |
| Agent returns (any call with `agentId`, heartbeat, re-register) | `staleAt` → null, `agent.resumed`, tasks lose `orphaned`. If another agent took a task over meanwhile, the returning agent is not told (claim-task will add the conflict). |
| Takeover | `update_task assignedAgentId = me` (existing `task.updated {changed:['assignedAgentId']}`) → `orphaned: false` if the new agent is live. Assigning to another stale agent keeps `orphaned: true`. |
| UI (`agentId = null`) | Unassign / set `done` clears orphaned; UI changes never touch agents. |
| Same agent name across sessions | No longer applies: since 0.1 per-session-agent-identity every session registers its own name (`claude-code-<sid6>`), so each session has its own agent row and goes stale on its own. |
| Server down for > threshold | No sweep while down; first sweep after restart (+60 s) marks agents stale; they resume on their next call. Acceptable noise. |
| Task deleted | Activity rows kept (no FK); nothing to un-orphan. |
| Agent row deleted | No delete path exists; FK `ON DELETE SET NULL` → task unassigned, not orphaned. |
| `--stale-after 0` | Sweeper off; existing `staleAt` values are still cleared by `touch`. |
| `staleAfter < AGENT_LIVE_WINDOW_MS` | CLI rejects (`InvalidArgumentError`). |

## 10. Tests

Server (vitest):

| File | Test name |
|---|---|
| `db/db.test.ts` | `migration 0001 adds agents.stale_at and silently backfills long-idle agents` (DB migrated with only `0000_init`, insert old/fresh agents, run all) |
| `services/services.test.ts` (`describe('stale agents')`) | `sweepStale marks agents past the threshold stale once and records agent.stale + task.orphaned` |
| | `sweepStale skips fresh agents, already-stale agents and done tasks; no-op emits nothing` |
| | `sweepStale emits agent.changed and task.changed after commit` |
| | `orphaned is true only for non-done tasks assigned to a stale agent` |
| | `touch on a stale agent clears staleAt, records agent.resumed and emits task.changed for its open tasks` |
| | `touch on a non-stale agent records no activity` |
| | `register clears staleAt of an existing agent` |
| | `unassigning or reassigning to a live agent clears orphaned` |
| `stale-sweeper.test.ts` (new) | `runs sweepStale every interval, is disabled with 0 and stops on stop()` (fake timers) |
| `http/app.test.ts` | `POST /api/agents/:id/heartbeat returns 204, resumes a stale agent; 404 for unknown` |
| | `task and agent JSON carry orphaned and staleAt` |
| `mcp/mcp.test.ts` | `register_agent returns orphaned tasks of a stale agent and a tool call with agentId resumes it` (tool count still 10) |
| `cli/init.test.ts` | existing idempotency tests cover the new block; add `block mentions orphaned takeover` |

Plugin (`plugin/test/hooks.test.mjs`):
- `stop-reminder pings heartbeat with the session agentId`
- `stop-reminder ignores task.orphaned rows when measuring quiet time`
- `session-start heartbeats when state has an agentId and marks orphaned tasks`
- `heartbeat failures never fail the hook`

Manual UI checklist:
- [ ] `pnpm serve --stale-after 3`; register an agent via MCP, assign an `in_progress` task, wait ~4 min → dot turns stale, card shows "orphaned", timeline shows both rows, no page reload needed.
- [ ] Task page banner + `Unassign` → pill disappears, "Unassigned".
- [ ] Any MCP call with that `agentId` → agent live again, pill gone, "is back" in timeline.
- [ ] "Orphaned" filter tab count matches; hidden at 0.
- [ ] Done task of a stale agent shows no pill.
- [ ] Dark mode colours of the new pill/dot/banner.

## 11. Implementation steps

| # | Step | Size |
|---|---|---|
| 1 | shared: `AgentSchema.staleAt`, `TaskWithCountsSchema.orphaned`, 3 activity types, `DEFAULT_AGENT_STALE_AFTER_MS` | S |
| 2 | db: Drizzle `staleAt`, migration `0001_agent_stale_at` + backfill, db test | S |
| 3 | services: `queryTasks.orphaned`, `sweepStale`, `touch` resume path, `register` clear, `heartbeat`; service tests | M |
| 4 | server: `stale-sweeper.ts`, `startServer` option + close, CLI `--stale-after` / `AWM_STALE_AFTER_MIN`; sweeper test | S |
| 5 | http: `POST /api/agents/:id/heartbeat`; app tests | S |
| 6 | mcp: descriptions, `MCP_INSTRUCTIONS`; CLAUDE.md block; mcp + init tests | S |
| 7 | plugin: `lib.mjs` heartbeat, stop-reminder, session-start, skills, README, tests, version bump 0.2.0 | M |
| 8 | web: `agentState`, `LiveDot`/`AgentChip`, `TaskCard` pill, `TaskPage` banner + Unassign, filter tab, timeline texts | M |
| 9 | docs: CONTRACT (heartbeat, activity payloads, "Agent staleness", status rule), README (CLI flag, env var, agent protocol, data model `staleAt`) | S |

`pnpm test` + `pnpm typecheck` before each commit.

## 12. Open questions

| # | Question | Proposed default |
|---|---|---|
| 1 | Flag (keep `assignedAgentId`, derived `orphaned`) or really unassign on stale? | Flag. Reversible, no task migration, aligns with claim-task ("assigned to a stale agent" = claimable). |
| 2 | Default threshold and config unit? | 15 min; `--stale-after <minutes>` / `AWM_STALE_AFTER_MIN`; 0 disables. |
| 3 | Should `blocked` and assigned `todo` tasks count as orphaned, or only `in_progress`? | All non-`done` tasks (a blocked task with a dead owner also needs a human). |
| 4 | Add a `SessionEnd` plugin hook that marks the agent stale immediately (needs `hooks.json` change + reload, and a `POST /api/agents/:id/stale` endpoint)? | No for now; shared agent rows (`claude-code` per project) make "this session ended" ≠ "agent gone". Revisit with per-session agents. |
| 5 | Attribute `agent.stale` / `task.orphaned` rows to the stale agent, or add a `system` actor (`agentId = null`, `agentName = 'awm'`)? | Attribute to the subject agent; no schema change, timeline reads "alice — stopped responding". |
| 6 | Backfill on migration: silently mark agents idle > 15 min as stale (no activity rows)? | Yes, silent backfill to avoid a burst of rows for historical agents. |
| 7 | Run a sweep inside `register_agent` so a new agent sees freshly orphaned tasks without the ≤ 60 s lag? | No; timer only (keeps register side-effect free beyond its own agent). |
