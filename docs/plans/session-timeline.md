# Plan: session-timeline

> **session-timeline** — Gantt-style timeline of agent activity per project (one row per agent,
> bars from activity timestamps). Read-only view built on the activity log.

## 1. Problem

The project page shows only the last 50 activity entries as a flat feed (`ActivityTimeline`, `GET /api/projects/:id/activity`, `activity.listForProject`) and a live/idle dot per agent (`AgentChip`, `lastSeenAt`). You cannot see *when* each agent worked, for how long, in parallel with whom, or where it went quiet or got blocked. The feed is capped (max 500, default 50) and unaggregated, so a busy hour hides the earlier sessions; `lastSeenAt` is overwritten on every call, so history is lost.

## 2. Scope

| In | Out (non-goals) |
|---|---|
| New read-only endpoint `GET /api/projects/:id/timeline` returning per-agent "sessions" computed from `activity` rows | Any new write path, activity type, bus event, MCP tool or agent protocol change |
| Pure builder `buildTimeline()` (gap-based clustering) + thin service method | New table / materialised sessions / heartbeat log |
| Index `activity(project_id, created_at)` (migration `0001`) | Logging read-only tool calls (`list_tasks`, `get_task`) as activity |
| Web page `/projects/:projectId/timeline`: lanes per agent (+ one lane for UI edits), time axis, range presets, now-line, blocked/done markers, hover/focus details, link bars to tasks | Per-task swimlanes, zoom/pan, drag, export, charting library |
| Live refresh via existing SSE (`activity.added`, `agent.changed`) | Cross-project timeline (belongs to `global-overview`) |
| `docs/CONTRACT.md` + README line | Plugin / CLAUDE.md block changes |

## 3. Data model

**DB.** No new table or column. One migration appended to `packages/server/src/db/migrations.ts`:

| id | SQL |
|---|---|
| `0001_activity_project_created_idx` | `CREATE INDEX IF NOT EXISTS activity_project_created_idx ON activity(project_id, created_at);` |

Mirror in `schema.ts`: `index('activity_project_created_idx').on(t.projectId, t.createdAt)`. Existing DBs migrate by `runMigrations` (id not in `_migrations` -> runs, idempotent). No backfill; `activity_project_idx` stays.

**Shared zod (`packages/shared/src/index.ts`)** — new, nothing existing changes:

```
TimelineQuery   { from?: ISO datetime, to?: ISO datetime, gapMin?: int 1..120 (default 10) }   // query string, z.coerce for gapMin
TimelineSession { start: Timestamp, end: Timestamp, open: boolean, eventCount: int, taskIds: Id[] (<=10, most recent first) }
TimelineMarker  { at: Timestamp, kind: 'blocked' | 'done', taskId: Id | null, subtaskId: Id | null }
TimelineLane    { agentId: Id | null, name: string, live: boolean, lastSeenAt: Timestamp | null,
                  eventCount: int, sessions: TimelineSession[], markers: TimelineMarker[] }
Timeline        { projectId: Id, from: Timestamp, to: Timestamp, now: Timestamp, gapMs: int,
                  truncated: boolean, lanes: TimelineLane[] }
```

`agentId: null` lane = changes made from the UI (name `you (UI)`). Defaults: `to` = now, `from` = `to - 24h`. Validation (in service, `ValidationError` via zod refine on the route): `from < to`, span <= 31 days.

## 4. Services

New file `packages/server/src/services/timeline.ts`; wired in `services/index.ts` as `timeline` (deps: `ctx`/`db`, `agents`, `projects`).

| Function | Signature | Notes |
|---|---|---|
| `buildTimeline` (pure, exported for tests) | `(rows: TimelineRow[], agents: Agent[], opts: {from, to, now, gapMs, truncated}) => Timeline` | No DB access, deterministic given `now` |
| `timeline.get` | `(projectId: string, q: TimelineQuery, nowMs = Date.now()) => Timeline` | `projects.mustGet` -> `NotFoundError`; single SELECT; no transaction (read-only) |

**Query.** `SELECT agent_id, agent_name, task_id, subtask_id, type, payload, created_at FROM activity WHERE project_id=? AND created_at >= from AND created_at <= to ORDER BY created_at DESC, rowid DESC LIMIT 20001`; if 20001 rows -> `truncated=true`, drop the extra (oldest) row; reverse to ascending. `from`/`to` normalised with `new Date(x).toISOString()` so string comparison matches the stored `now()` format.

**Algorithm (`buildTimeline`).**

1. Group rows by lane key `agentId ?? null`; lane name = `agents.name` if known, else the denormalised `agent_name`, else `you (UI)`.
2. Per lane, walk rows ascending: a row starts a new session if `row.at - session.end > gapMs`, else extends it (`end = row.at`, `eventCount++`, push `taskId` into a recency-ordered set capped at 10).
3. Single-event session -> `start == end` (UI draws a minimum-width bar).
4. Markers: `task.status_changed` with `payload.to === 'done'|'blocked'` and `subtask.status_changed` with `to === 'blocked'` (subtask `done` is noise).
5. `live` = `now - agents.lastSeenAt < AGENT_LIVE_WINDOW_MS`. `open` = lane `live` AND last session `end >= now - gapMs` AND `to >= now`; for an open session `end` is set to `now` (bar grows to the now-line).
6. Lanes also created for project agents with `lastSeenAt >= from` but zero rows (empty `sessions`), so a connected-but-silent agent is visible. Agents with neither are omitted.
7. Order: lanes with an open session first, then by last session end desc, UI lane last.
8. Sessions are clipped to `[from, to]` (rows outside the window are not loaded; a session crossing `from` starts at its first in-window event).

**Invariants.** No writes, no activity rows, no bus events, no `mutate`. SQLite WAL: a read never blocks writers. Cost: bounded by the 20k row cap and the new index.

**Activity types / bus events:** none new. Reuses existing `activity.added` / `agent.changed` as refresh triggers.

## 5. MCP tools

**No MCP changes.** Agents do not need the timeline; adding a tool would cost tokens in every session. CLAUDE.md block (`packages/server/src/cli/claude-md-block.ts`) unchanged; `awm init` re-apply not required.

| Tool | Change |
|---|---|
| (all existing) | none |

## 6. REST & SSE

| Method | Path | Query | Response | Errors |
|---|---|---|---|---|
| GET | `/api/projects/:id/timeline` | `from?`, `to?` (ISO-8601), `gapMin?` (1-120, default 10) | `Timeline` | 400 invalid/`from>=to`/span > 31d; 404 unknown project |

Route added in `http/routes/projects.ts` next to `/:id/activity`, using `parseQuery(c, TimelineQuery)` then `s.timeline.get(...)`.

**SSE:** no new `ServerEvent` types. Web mapping additions (`web/src/api/invalidate.ts`, `keys.ts`):

| Event | New invalidation |
|---|---|
| `activity.added` | `['timeline', projectId]` |
| `agent.changed` | `['timeline', projectId]` (liveness; server throttles to 1 per 10 s per agent) |

`keys.timeline = (projectId) => ['timeline', projectId] as const`; the query key is `[...keys.timeline(projectId), range]` so the prefix invalidates all ranges.

**CONTRACT.md updates:** add the REST row; extend the invalidation list; new section "Timeline" (query params, lane/session/marker semantics, gap clustering, cap 20000 rows -> `truncated`, "reads are not activity so bars show write activity only").

## 7. Claude Code plugin

**No plugin impact.** No tool, hook, skill, `hooks.json`, `.mcp.json` or protocol change; no version bump of `plugin.json` / `marketplace.json`. (Only the README "REST & SSE API" paragraph in the repo root README gets one sentence.)

## 8. Web UI

| Item | Detail |
|---|---|
| Route | `/projects/:projectId/timeline` in `App.tsx` -> `pages/TimelinePage.tsx` |
| Entry | `ProjectPage` header: `Timeline` button (`btn` style) beside `New task`; page has back link to the project |
| Query hook | `useTimeline(projectId, range)` in `api/queries.ts` (`staleTime` default 5 s, refetched by SSE invalidation) |
| Range state | URL search param `?range=1h\|6h\|24h\|7d` (default `24h`), segmented control styled like the status filter tabs; `from`/`to` computed at fetch time |
| `components/timeline/TimelineChart.tsx` | Div + percentage `left/width` layout, no chart lib. Left column: lane label (`LiveDot`, name, event count); right: track with time axis ticks (hourly / 6-hourly / daily by range), vertical "now" line, `useTick(30_000)` to move it |
| Bars | One `<Link>`/button per session; min width 6 px; `open` bars have a pulsing right edge; title/`aria-label` = `name, 14:02-14:37 (35m), 12 events` |
| Details | Hover/focus tooltip (and tap on touch): duration, event count, up to 10 task titles (resolved from `useTasks(projectId)`; deleted/unknown ids shown as "deleted task") each linking to `/projects/:p/tasks/:t` |
| Markers | Small diamonds on the lane: amber = blocked, emerald = done (same palette as `statusClasses`); focusable, link to the task |
| UI lane | `you (UI)` lane, muted bars, last |
| States | `Loading`, `EmptyState` ("No agent activity in this range" + hint to widen the range), error message, "Showing the most recent 20 000 events" banner when `truncated`, caption "Bars reflect writes (task/subtask/note changes), not read-only calls" |
| Keyboard | Bars and markers are tab-focusable; `Esc` closes tooltip; range control is `role="tablist"` like the existing filter |
| Dark mode | Reuse existing `dark:` classes; bar colours blue-500 / zinc for UI lane |

## 9. Status rules / edge cases

| Case | Behaviour |
|---|---|
| Task status rules (`todo/in_progress/done/blocked`) | Untouched; feature is read-only. Only `done`/`blocked` transitions are rendered as markers |
| Agent stops calling tools | Bar ends at its last write (+ nothing); live dot turns idle after 2 min; an `open` bar closes once `end < now - gapMs` |
| Agent only reads (no writes) | No bar; lane appears (empty) if `lastSeenAt` in range, with live dot — documented limitation |
| Same agent name, two concurrent Claude sessions | Share one `agents` row (unique `(project, name)`), so their writes merge into one lane/bars; documented |
| `agent.registered` | Counts as an event (a re-register starts/extends a session) |
| UI edits (`agentId = null`) | Separate `you (UI)` lane |
| Task/subtask deleted | Activity rows survive (no FK); task ids in `taskIds` may not resolve -> "deleted task" label, no link |
| Agent row gone / renamed | Lane name falls back to denormalised `agent_name` |
| Project with no activity | Empty state; no lanes |
| Huge history | Capped at 20 000 newest rows in range, `truncated: true`; range limit 31 d |
| Clock skew / same-ms rows | Ordered by `created_at, rowid`; durations never negative (`end = max(end, at)`) |
| Window edge | Sessions clipped to the window (first event may appear later than true start) |

## 10. Tests

**Server (vitest, `services/timeline.test.ts` pure + service; HTTP cases in `http/app.test.ts`; migration case in `db/db.test.ts`):**

| Name | Asserts |
|---|---|
| `buildTimeline: groups events within gap into one session` | 3 events 2 min apart -> 1 session, eventCount 3 |
| `buildTimeline: splits sessions on gap > gapMs` | events 15 min apart, gap 10 -> 2 sessions |
| `buildTimeline: single event gives zero-length session` | start == end |
| `buildTimeline: separate lane per agent and one for UI` | `agentId=null` lane named `you (UI)`, ordered last |
| `buildTimeline: open session extends to now for live agent` | `open=true`, `end=now`; false when `to < now` or agent idle |
| `buildTimeline: includes silent live agent as empty lane` | `sessions=[]` |
| `buildTimeline: markers for done/blocked only` | task done, task+subtask blocked yes; subtask done no |
| `buildTimeline: taskIds distinct, recent-first, capped at 10` | |
| `buildTimeline: falls back to agent_name when agent row missing` | |
| `timeline.get: truncates to 20000 newest rows` | `truncated=true` (seed via raw insert) |
| `timeline.get: unknown project throws NotFoundError` | |
| `timeline.get: does not write activity or emit events` | activity count and `events` unchanged |
| `REST GET /timeline: 200 shape matches TimelineSchema` | |
| `REST GET /timeline: 400 for from>=to, span>31d, bad gapMin` | |
| `REST GET /timeline: 404 unknown project` | |
| `migrations: 0001 creates activity_project_created_idx; rerun is a no-op; existing DB with data migrates` | |

**Manual UI checklist:**
- [ ] Seed with 2 agents + UI edits; lanes, bars, now-line render at 1h/6h/24h/7d; range persists in URL on reload
- [ ] Make an agent write; bar grows live without refresh; idle agent's bar stops
- [ ] Set a task `blocked` / `done` -> marker appears and links to the task
- [ ] Hover, keyboard focus and touch tap show the tooltip; task links work; deleted task shows "deleted task"
- [ ] Empty project, error (server down), truncated banner
- [ ] Dark mode, narrow (phone) width scrolls horizontally inside the chart only
- [ ] `pnpm test`, `pnpm typecheck`, `pnpm build` green

## 11. Implementation steps

| # | Step | Size |
|---|---|---|
| 1 | shared: `TimelineQuery`, `TimelineSession/Marker/Lane`, `Timeline` schemas + types | S |
| 2 | db: migration `0001` + `schema.ts` index; migration test | S |
| 3 | services: `timeline.ts` (`buildTimeline`, `get`), wire in `services/index.ts`; unit tests | M |
| 4 | http: `GET /api/projects/:id/timeline` + REST tests | S |
| 5 | docs: `CONTRACT.md` (REST row, SSE invalidation, Timeline section), README sentence | S |
| 6 | web: `keys.timeline`, `invalidate.ts` mapping, `useTimeline` hook | S |
| 7 | web: `TimelineChart` (axis, lanes, bars, markers, now-line) + tooltip | L |
| 8 | web: `TimelinePage`, route in `App.tsx`, `Timeline` button on `ProjectPage`, states/banners | M |
| 9 | Final pass: manual checklist, `pnpm test && pnpm typecheck && pnpm build` | S |

Plugin step: none (no plugin impact).

## 12. Open questions

| # | Question | Proposed default |
|---|---|---|
| 1 | Compute sessions on the server or ship raw activity and cluster in the browser? | Server (`buildTimeline`): smaller payloads, testable, one rule shared with future `metrics` |
| 2 | Session gap threshold? | 10 min (matches the Stop-hook idle window), overridable via `gapMin` |
| 3 | Reads are not logged, so a read-heavy agent shows no bar. Add a lightweight heartbeat/touch log? | No; accept and caption it. Revisit with `metrics` / `heartbeat-auto-release` |
| 4 | Show the `you (UI)` lane? | Yes, muted, always last |
| 5 | Row cap and max range? | 20 000 newest rows, 31 days; `truncated` banner |
| 6 | Page placement: separate route or a tab inside `ProjectPage`? | Separate route `/projects/:id/timeline` with a button on the project page |
| 7 | Same agent name in concurrent sessions merges into one lane. Split by `sessionLabel`? | No (not stored per activity row); document |
| 8 | Markers: only task `done` and `blocked` (+ subtask `blocked`)? | Yes; nothing else to avoid clutter |
| 9 | Clip sessions at the window start, or query extra history before `from` to find the true start? | Clip (simple); revisit if confusing |
