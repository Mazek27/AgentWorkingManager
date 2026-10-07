# Plan: metrics

Time-in-status per task/subtask, agent session duration, tasks completed per agent. Read-only, derived from the activity log. `GET /api/projects/:id/metrics` + a small panel on the project page.

## 1. Problem

Nothing answers "how long did this sit in `blocked`", "how long did that agent work", "who finished what". The data exists only as raw rows: `task.status_changed` / `subtask.status_changed` `{from,to}` (`services/tasks.ts:137`, `subtasks.ts:112,173`, promotion at `subtasks.ts:48`) and `agent.registered` (`agents.ts` `register`), but the UI only shows the newest 50 rows (`ProjectPage` -> `useProjectActivity`, `GET /api/projects/:id/activity?limit=`) and has no aggregation. `agents.lastSeenAt` is overwritten on every call, so session history is lost.

## 2. Scope

| In | Out (non-goals) |
|---|---|
| `GET /api/projects/:id/metrics` (window, optional subtask detail) | New MCP tool / protocol change (human-facing only) |
| Time-in-status per task, optional per subtask | Materialised columns / `status_since` / new tables |
| Per-agent: session count, total/longest session time, tasks (and subtasks) completed | Per-task page metrics, charts, history graphs (see `session-timeline` plan) |
| Pure `computeMetrics()` + thin service + `ProjectMetricsPanel` | Cross-project metrics (see `global-overview`) |
| Additive `status` field in `task.created` / `subtask.created` payloads (accuracy fix, section 3) | Backfill / rewriting old activity rows |
| | Idle/active time inside a session (only heartbeat-free activity gaps are known) |
| | Export (see `export-changelog`) |

## 3. Data model

Decision: **compute from the activity log on read; no new tables, columns or migration.** Rationale: activity is append-only, already transactional with every state change (single writer path), and survives deletes (no FKs). Materialised columns would need a backfill that has the same information gaps and add write-path risk.

| Item | Change |
|---|---|
| DB / migration | none. Existing DBs work unchanged. (Optional index `activity(project_id, created_at)` deferred: see Q4.) |
| `shared`: `ACTIVITY_TYPES` | unchanged |
| `shared`: payloads (CONTRACT only, not zod-typed) | `task.created` `{title, subtaskCount, status}`; `subtask.created` `{title, status}`. Additive; old rows lack `status` |
| `shared`: new `MetricsQuery` | `{ from?: Timestamp, to?: Timestamp, includeSubtasks?: boolean (coerce from "true"/"1") }`; default window = last 30 days ending now; reject `from >= to`; max window 366 d |
| `shared`: new `ProjectMetricsSchema` | see below |
| `shared`: consts | `SESSION_GAP_MS = 30 * 60 * 1000` (idle gap that ends a session) |

Why the payload fix: tasks can be created non-`todo` (`create_task status`) and `subtasks.sync` can create subtasks in a non-`todo` state, but neither records the initial status, so replay would assume `todo`. For legacy rows the replay falls back to `todo` and then self-corrects (below).

`ProjectMetrics` (all durations in ms, integers; everything clipped to `[from, to]`):

```
{
  projectId, from, to, generatedAt,
  totals: { statusMs: {todo,in_progress,done,blocked}, tasksCompleted, subtasksCompleted,
            cycleMs: { count, medianMs, avgMs } },        // task: first in_progress -> last done, completed in window
  tasks: [{ id, title, status, deleted: boolean,
            statusMs: {todo,in_progress,done,blocked},
            subtasks?: [{ id, title, status, statusMs }] }],   // subtasks only if includeSubtasks
  agents: [{ agentId: string|null, name,            // null = "UI"
             sessions, totalSessionMs, longestSessionMs,
             tasksCompleted, subtasksCompleted, lastActiveAt }]
}
```

Replay rules (the invariants `computeMetrics` implements):

| Rule | Detail |
|---|---|
| Start state | `task.created`/`subtask.created` row: `payload.status ?? 'todo'` at `createdAt` |
| Transitions | `*.status_changed` rows in `(createdAt, rowid)` order; `to` is trusted, `from` ignored (tolerates gaps) |
| Open interval | Last state runs to `min(to, now)`; its status is the row's **current** status (authoritative; self-heals missing/legacy events) |
| Delete | `task.deleted` closes the task interval and (cascade writes no `subtask.deleted`) all its subtasks; `subtask.deleted` closes that subtask |
| Tasks with no creation row (pre-activity) | start = `tasks.createdAt`, status `todo` |
| Window clip | Intervals clipped to `[from, to]`; tasks with zero ms in window omitted unless they changed status in it |
| Cap | `tasks` array limited to 200 (most recent activity first), `totals` still cover all |

## 4. Services

New `services/metrics.ts`: `createMetricsService(ctx)` -> `{ forProject(projectId, query, nowMs = Date.now()): ProjectMetrics }`. Not wired into `createServices` deps of others; added to the returned object (`Services.metrics`).

| Function | Behaviour |
|---|---|
| `forProject` | `projects.mustGet` semantics (`NotFoundError`); one read-only query: `activity` rows for the project with `type IN (task.created, task.status_changed, task.deleted, subtask.created, subtask.status_changed, subtask.deleted, agent.registered)` ordered `createdAt, rowid`; current rows from `tasks` / `subtasks` (join on project) and `agents`; then pure `computeMetrics(input)` |
| `computeMetrics({rows, tasks, subtasks, agents, from, to, now})` (exported, pure) | all logic above; no DB, no clock; unit-testable |

Sessions (per `agentId`, from that agent's activity rows of *any* type, including `note.added`):

| Rule | Detail |
|---|---|
| Start | an `agent.registered` row, or the first row when none precedes it |
| End | next `agent.registered` for the same agent, or a gap `> SESSION_GAP_MS` between consecutive rows; duration = last row - first row (min 0) |
| Latest session | if `agents.lastSeenAt` is within `SESSION_GAP_MS` of the last row, end = `lastSeenAt` (read-only calls write no activity) |
| `agentId = null` (UI) | one pseudo agent `name: "You (UI)"`, sessions counted the same way |
| Completed | `task.status_changed to=done` counts for the actor (`agentId`/`agentName`) only if the task's current status is `done` and this is its latest `done` transition (reopen+redone counts once; reopened-and-still-open counts 0); subtasks likewise |

Concurrency / writes: none. Read path uses better-sqlite3 synchronously, so it sees a consistent committed snapshot; no `ctx.mutate`, no activity rows, no bus events (reads are not state changes). Cost O(activity rows in project); fine for a local tool, mitigated by the window not limiting the row scan (needed for state at `from`). If it becomes slow, add the Q4 index.

Activity changes: only the additive `status` in the two `*.created` payloads: `tasks.create` (`tasks.ts:101,108` area), `subtasks.add` (`subtasks.ts:79`), `subtasks.sync` (`subtasks.ts:188`, pass item status). No new activity types, no new bus events.

## 5. MCP tools

No MCP tool added or changed; results of existing tools unchanged. The CLAUDE.md block in `claude-md-block.ts` is unchanged and `awm init` needs no re-run.

| Tool | Change |
|---|---|
| (none) | Agents do not need metrics to do their work. Q2 asks whether a `get_metrics` tool is wanted |

## 6. REST & SSE

| Method | Path | Query | Returns |
|---|---|---|---|
| GET | `/api/projects/:id/metrics` | `from?`, `to?` (ISO), `includeSubtasks?` | `ProjectMetrics` |

Errors: 400 invalid query (`parseQuery(c, MetricsQuery)` as in `routes/projects.ts`), 404 unknown project. Route added to `routes/projects.ts` next to `/:id/activity`; `createServices` return gains `metrics`.

SSE: **no new `ServerEvent` types.** Web invalidation mapping (`api/invalidate.ts`, `api/keys.ts` gets `metrics: (projectId) => ['metrics', projectId]`):

| Event | Also invalidate |
|---|---|
| `activity.added` | `['metrics', projectId]` (every state change emits it; covers status, create, delete, register) |
| `agent.changed` | `['metrics', projectId]` (session end extended by `lastSeenAt`; already throttled to 10 s) |

Plus `refetchInterval: 60_000` on the query so open intervals keep growing while the page is idle.

`docs/CONTRACT.md` updates: REST table row; "Activity payloads" (`status` on `*.created`, noted as absent on pre-existing rows); new "Metrics" section (replay rules, session rule, completion rule, clipping); invalidation list.

## 7. Claude Code plugin

no plugin impact. (No MCP tool, protocol line, hook or skill changes; hooks do not read activity payloads. No version bump in `plugin/.claude-plugin/plugin.json` / `.claude-plugin/marketplace.json`.) Rollout: `pnpm build`, restart `pnpm serve`; no `/mcp` reconnect or `/reload-plugins`.

## 8. Web UI

| Piece | Detail |
|---|---|
| `useProjectMetrics(projectId, {includeSubtasks})` in `api/queries.ts` | key `keys.metrics(projectId)` (+ subtask flag in key suffix so it stays a prefix match) |
| `components/ProjectMetricsPanel.tsx` (new) | collapsible card on `ProjectPage` under the Agents strip; collapsed state in `localStorage` (try/catch), default collapsed |
| Content | (a) totals row: tasks completed, median cycle time; (b) agents table: name, sessions, total time, completed; (c) "Time in status" table: task, stacked bar of the 4 status colours (`statusClasses`) + durations; row expand loads subtasks (`includeSubtasks=true`) |
| Window | select: 24 h / 7 d / 30 d (default) / all (omit `from` -> server uses project createdAt capped at 366 d); state in component, not URL |
| Formatting | `formatDuration(ms)` in `lib/format.ts` (`1h 05m`, `<1m`); deleted tasks shown muted with "deleted" tag |
| States | `Loading`, `EmptyState` ("No activity in this window"), error text as in activity aside |

Keep out: charts library, TaskPage metrics, per-agent drill-down.

## 9. Status rules / edge cases

| Case | Behaviour |
|---|---|
| `todo -> in_progress` auto-promotion | recorded as `task.status_changed` already; counted like any change |
| Task created `done`/`blocked` | needs payload `status`; legacy rows assumed `todo` start, self-healed by the current-status rule on the open interval |
| Subtask completed but task never closed | subtask counted in `subtasksCompleted`; task not counted |
| Task `done` then reopened | `done` time counted while done; completion counted only if currently `done` |
| Agent disappears (no calls) | session ends at last activity/`lastSeenAt`; no "stale" notion added (that is `heartbeat-auto-release`) |
| UI-originated (`agentId = null`) | attributed to pseudo agent "You (UI)" |
| Header-attributed REST (`x-awm-agent-id`) | counts as that agent (actor already in activity) |
| Task deleted | interval closed at delete; task appears with `deleted: true` if it had time in window; its completions still count toward the agent's total |
| Agent renamed / re-registered | same `agents` row (unique project+name); each `agent.registered` starts a new session |
| Clock skew / equal timestamps | order by `createdAt, rowid`; negative durations clamped to 0 |
| Project deleted | n/a (no project delete) |

## 10. Tests

Pure `computeMetrics` and service in `services/metrics.test.ts` (rows built by direct inserts with explicit `createdAt`, fixed `now`), REST in `http/app.test.ts`.

| Name | Asserts |
|---|---|
| `metrics: time in status sums through todo/in_progress/blocked/done` | per-status ms from synthetic transitions |
| `metrics: open interval uses current status and runs to now` | self-heal with missing event |
| `metrics: window clips intervals at from/to` | partial overlap |
| `metrics: task created with non-todo status (payload.status) starts there` | and legacy row without payload.status -> todo |
| `metrics: task delete closes task and cascaded subtasks` | no `subtask.deleted` rows needed; `deleted: true` |
| `metrics: subtask detail only with includeSubtasks` | shape |
| `metrics: sessions split on SESSION_GAP_MS and on re-register` | counts, total, longest |
| `metrics: latest session extended by agent.lastSeenAt` | boundary at gap |
| `metrics: completion counts only latest done transition of currently-done tasks` | reopen case, actor attribution |
| `metrics: UI actor grouped as null agent` | name "You (UI)" |
| `metrics: median cycle time` | even/odd counts |
| `services: created payloads carry status` | `tasks.create`, `subtasks.add`, `subtasks.sync` |
| `metrics: unknown project -> NotFoundError` | service |
| `GET /metrics returns 200 shape, 404 unknown project, 400 bad window` | REST |
| `metrics: read does not write activity or emit events` | row count + bus listener |

Manual UI checklist:
- [ ] Panel collapsed by default; state persists across reload
- [ ] Window switch refetches; empty window shows empty state
- [ ] Change a task status via agent/UI: panel updates live, no reload
- [ ] Open `in_progress` task keeps growing after 60 s idle
- [ ] Delete a task: appears muted "deleted", agent totals unchanged
- [ ] Expand a row: subtask bars appear
- [ ] Dark mode legible; narrow width does not overflow

## 11. Implementation steps

| # | Step | Size |
|---|---|---|
| 1 | `shared`: `MetricsQuery`, `ProjectMetricsSchema`/types, `SESSION_GAP_MS`; `pnpm build` | S |
| 2 | Services: add `status` to `task.created` / `subtask.created` payloads (tasks, subtasks add/sync) + tests | S |
| 3 | `services/metrics.ts`: pure `computeMetrics` (status replay, clipping, delete cascade) + tests | M |
| 4 | `computeMetrics`: sessions + completion attribution + cycle time + tests | M |
| 5 | `createMetricsService` DB loading, wire into `createServices` + service tests | S |
| 6 | REST route + `app.test.ts` cases | S |
| 7 | Web: `keys`, `invalidate`, `useProjectMetrics`, `formatDuration` | S |
| 8 | Web: `ProjectMetricsPanel` + `ProjectPage` integration | M |
| 9 | `docs/CONTRACT.md` + README endpoint/feature line; `pnpm test && pnpm typecheck && pnpm build` | S |

## 12. Open questions

| # | Question | Proposed default |
|---|---|---|
| Q1 | Derive on read (this plan) vs materialise columns/table? | Derive on read; revisit only if projects exceed ~50k activity rows |
| Q2 | Should agents get a `get_metrics` MCP tool (and plugin sync)? | No; human-facing only |
| Q3 | Session idle gap | 30 min (`SESSION_GAP_MS`), constant, not configurable |
| Q4 | Add index `activity(project_id, created_at)` via migration `0001`? | No now; add when scan time is noticeable |
| Q5 | Include deleted tasks in per-task list and agent completion totals? | Yes, flagged `deleted`; completions kept |
| Q6 | Credit completion to the actor who set `done` or to the assignee? | Actor (the activity row); assignee not tracked historically |
| Q7 | Default window | Last 30 days; "all" capped at 366 days |
| Q8 | Is the additive `status` in `*.created` payloads acceptable (CONTRACT-visible, not backfilled)? | Yes |
| Q9 | Cap of 200 tasks in `tasks[]` | Keep; totals unaffected |
