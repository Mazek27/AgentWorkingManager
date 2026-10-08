# Plan: global-overview

> **global-overview** — Cross-project dashboard: live agents, `in_progress` / `blocked` /
> `needs_input` tasks across all projects, one click to the task.

Type: server read endpoint + web page. No MCP change, no DB change, no new events.

## 0. As implemented (2026-10-08): updates to the plan's assumptions

The plan predates needs-input, heartbeat-auto-release, archiving and kanban-view. What changed in the build:

| Plan assumption | Current codebase / as built |
|---|---|
| `needs_input` would become a status (Q1) | needs-input landed as a `questions` table with derived `TaskWithCounts.openQuestions` and `question.changed` SSE. The overview has a third group: `OVERVIEW_GROUPS = ['needs_input', 'blocked', 'in_progress']` with `overviewGroupOf(task)` (open questions win over the status). The server returns tasks with `openQuestions > 0` (any status) plus `OVERVIEW_STATUSES` (`blocked`, `in_progress`), ordered by group then `updatedAt` desc, then id. `['overview']` is also invalidated on `question.changed`. |
| Agents: live only (Q3); idle hint client-side | Agents now have `staleAt` and tasks a derived `orphaned`. The server returns live agents **plus the assignees of the returned tasks**, so idle and stale holders appear with their dot state (web `agentState`: stale / live / idle); the client drops agents that went idle without an overview task on its 15 s tick. Rows show the `orphaned` pill (stale holder) and an amber "agent idle" chip (in progress, holder neither live nor stale). |
| All `in_progress` / `blocked` tasks | Archived tasks are excluded (`archived_at IS NULL`, as the `taskFilterWhere` default). |
| `OverviewTaskRow` (new component) | Reused `TaskCard` (list form, `deletable={false}`, read-only) with new optional props `projectName` and `idleHint`; its prop type is `CardTask = Omit<TaskWithCounts, 'description' \| 'notes'>`. `groupByStatus` did not fit (the needs-input group is not a status); grouping uses `overviewGroupOf`. |
| `OverviewTask` omits description / notes | As planned; list items never carry `summary` / `files` / `commits` anyway. `dodCheck` stays (null for open tasks in practice). |
| Read transaction | `db.$client.transaction(fn)()` (deferred) around the project-name, task and agent selects. |
| Nav link | `NavLink`s "Projects" / "Overview" with an active style; `/` stays the landing page (Q2). |

## 1. Problem

Everything in the UI is per project: `ProjectsPage` shows only `taskCounts` per project and `ProjectPage` shows that project's agents/tasks (`useProjectAgents`, `useTasks`). To see "who is working on what and what is stuck" across N projects the user must open every project. The REST surface has `GET /api/agents` (all agents, no project name, no tasks) and no cross-project task query (`GET /api/projects/:id/tasks` is the only task list), so the web cannot build this without N+1 requests. `needs_input` is not a status yet (`STATUSES` in `packages/shared/src/index.ts` = `todo|in_progress|done|blocked`; see open question 1).

## 2. Scope

| In | Out (non-goals) |
|---|---|
| One read-only endpoint `GET /api/overview` returning live agents + attention tasks (`in_progress`, `blocked`) with project names | New MCP tools (agents gain nothing from this; humans only) |
| `/overview` page: Live agents, Blocked, In progress; each task row links to `/projects/:pid/tasks/:tid` | Any write action from the overview (status change, assign) |
| Shared zod schemas + status list constant so `needs_input` is a one-line addition later | Implementing `needs_input` (separate catalog feature) |
| Query invalidation for the new cache key | Filters/search, per-project collapse state, drag & drop |
| CONTRACT.md + README updates | Nav badge with blocked count (extra always-on query), desktop notifications |
| | New DB index / materialised data (see section 3) |

## 3. Data model

| Item | Change |
|---|---|
| Drizzle tables / columns | none |
| Migration | none. Read-only query over `tasks` (filter on `status`), `agents` (filter on `last_seen_at`), `projects` (id, name). Open-status rows only, so the scan stays small; a `tasks_status_idx` is deferred until needed. |
| Backfill | none |

`packages/shared/src/index.ts` additions:

```ts
/** Statuses shown on the global overview. Add 'needs_input' here when that status exists. */
export const OVERVIEW_STATUSES = ['blocked', 'in_progress'] as const satisfies readonly Status[];

export const OverviewAgentSchema = AgentSchema.extend({ projectName: z.string() });
export const OverviewTaskSchema = TaskWithCountsSchema
  .omit({ description: true, notes: true })   // keep payload small
  .extend({ projectName: z.string() });
export const OverviewSchema = z.object({
  agents: z.array(OverviewAgentSchema),        // live agents only (see below), newest-seen first
  tasks: z.array(OverviewTaskSchema),          // status in OVERVIEW_STATUSES; blocked first, then in_progress; updatedAt desc inside each
});
export type OverviewAgent/OverviewTask/Overview = z.infer<...>;
```

"Live" reuses `AGENT_LIVE_WINDOW_MS` (server filters `lastSeenAt >= now - window`; the web additionally re-checks `isLive` on its 15 s `useTick`, so agents fade out without a refetch).

## 4. Services

New file `packages/server/src/services/overview.ts`, wired in `services/index.ts` (`createServices` returns `overview`).

| Function | Signature | Behaviour |
|---|---|---|
| `overview.get` | `get(): Overview` | 1) `queryTasks(db, inArray(tasks.status, OVERVIEW_STATUSES))` from `task-queries.ts` (already joins assigned agent + subtask counts, works without a project filter). 2) `projects` rows -> `Map<id,name>`. 3) agents with `lastSeenAt >= new Date(Date.now()-AGENT_LIVE_WINDOW_MS).toISOString()` joined with project name, ordered `lastSeenAt desc`. 4) strip `description`/`notes`, add `projectName`, sort (status rank per `OVERVIEW_STATUSES`, then `updatedAt desc`). |

| Aspect | Decision |
|---|---|
| Invariants | Pure read; no `ctx.mutate`, no activity row, no bus event (nothing changes state). |
| Concurrency | Run the three selects inside one `db.transaction` (better-sqlite3 sync, read snapshot) so agents/tasks are consistent. |
| Activity types / payloads | none |
| Bus events | none new; existing `task.changed`, `subtask.changed`, `agent.changed`, `project.changed` already fire for every input that changes the overview |
| Timestamp format | ISO strings compare lexicographically; use the same `now()` format from `util.ts` for the cutoff |

## 5. MCP tools

No MCP impact. No change to tools, results or the CLAUDE.md agent-protocol block (`claude-md-block.ts` untouched; `awm init` re-apply not needed).

## 6. REST & SSE

| Method | Path | Body | Response | Errors |
|---|---|---|---|---|
| GET | `/api/overview` | none | `Overview` (200) | none expected (500 only) |

- New `packages/server/src/http/routes/overview.ts` (`app.get('/', c => c.json(s.overview.get()))`), mounted in `app.ts` as `api.route('/overview', overviewRoutes(services))`. Inherits host/origin guards.
- SSE: no new `ServerEvent` types.
- Web query key: `keys.overview = () => ['overview'] as const`. Invalidation mapping in `web/src/api/invalidate.ts` (and CONTRACT.md list):

| Event | Add invalidation |
|---|---|
| `project.changed` | `['overview']` (rename) |
| `task.changed` | `['overview']` |
| `subtask.changed` | `['overview']` (subtask counts / parent promotion) |
| `agent.changed` | `['overview']` (new / live agent; throttled 10 s server-side) |
| `activity.added` | none |

- `docs/CONTRACT.md`: add the endpoint row, the `Overview` shape, the "live = within `AGENT_LIVE_WINDOW_MS`" rule and the invalidation lines.

## 7. Claude Code plugin

no plugin impact. (No MCP tool, protocol line, hook or skill changes; no `hooks.json`/`.mcp.json` change; no version bump.)

## 8. Web UI

| Piece | Change |
|---|---|
| `api/keys.ts` | add `overview` |
| `api/queries.ts` | `useOverview()` -> `apiFetch<Overview>('/api/overview')` |
| `api/invalidate.ts` | add `['overview']` invalidations per section 6 |
| `App.tsx` | route `/overview` -> `OverviewPage` |
| `components/Layout.tsx` | nav link "Overview" next to "Projects" |
| `pages/OverviewPage.tsx` (new) | See below |
| `components/OverviewTaskRow.tsx` (new) | Link row to `/projects/${projectId}/tasks/${id}`: project name chip, title, `StatusBadge`, `ProgressBar` (if subtasks), assignee (`LiveDot` + name), `timeAgo(updatedAt)`. If status `in_progress` and the assigned agent is not live -> amber "agent idle" hint (client-side `isLive`). |

`OverviewPage` layout (reuses `card`, `EmptyState`, `Loading`, `AgentChip`, `useTick`):

1. **Live agents** strip: one chip per agent = `AgentChip` + project name + current task link (first `in_progress` overview task with `assignedAgentId === agent.id`, else "no task"). Filtered by `isLive(agent, now)`. Empty: "No agents connected".
2. **Sections rendered from `OVERVIEW_STATUSES`** (so `needs_input` appears by adding it to the constant plus a label/class in `lib/format.ts`): heading + count, then rows. Blocked first (attention). Empty section is hidden; if everything is empty show `EmptyState` "All quiet".
3. Rows grouped flat (not by project) so cross-project urgency stays visible; project name is on each row.

State: server data only (TanStack Query); no URL/localStorage state. UX: whole row is a link (keyboard focusable); no polling (SSE + `refetchOnWindowFocus`). `ProjectsPage` unchanged.

## 9. Status rules / edge cases

| Case | Behaviour |
|---|---|
| `todo` / `done` tasks | Not shown (by design); the page is an attention list |
| Task changes status | `task.changed` -> overview refetch; row moves/disappears |
| Subtask change promotes `todo` parent to `in_progress` | Emits `task.changed` too -> task appears |
| Agent stops calling the server | Drops from Live agents after 2 min via client tick; its `in_progress` tasks stay and get the "agent idle" hint (no automatic unassign - that is `heartbeat-auto-release`) |
| Task assigned to an agent in another project / unassigned | `assignedAgent` null -> "Unassigned" |
| UI-originated changes (`agentId = null`) | Same events; no special handling |
| Task/project deleted | `task.changed` / `project.changed` -> refetch; a stale row clicked before refetch hits the existing 404 path on `TaskPage` |
| Project with no activity | Not represented; there is no per-project list here |
| Many projects/tasks | Only open-status tasks and live agents are returned; payload excludes notes/description |

## 10. Tests

vitest (server only; web has no test runner - `"test": "echo no tests in web"`).

| File | Test name |
|---|---|
| `services/services.test.ts` (`describe('overview')`) | `returns only in_progress and blocked tasks across projects, blocked first` |
| | `includes projectName and assignedAgent, omits notes and description` |
| | `lists only live agents (fake timers past AGENT_LIVE_WINDOW_MS drops them)` |
| | `reflects status changes and deletes` |
| | `get() writes no activity and emits no events` |
| `http/app.test.ts` (`describe('GET /api/overview')`) | `returns agents and tasks across two projects and validates against OverviewSchema` |
| | `is host-guarded like other /api routes` (reuse the DNS-rebinding case) |

Manual UI checklist:

- [ ] Two projects, two agents: both appear under Live agents with project names.
- [ ] Mark a task `blocked` via an agent: appears in Blocked within ~1 s, no reload.
- [ ] Click a row -> lands on the task page; browser back returns to the overview.
- [ ] Stop an agent (no calls) for >2 min: it leaves Live agents; its task shows "agent idle".
- [ ] Mark the task `done`: row disappears; with nothing open the "All quiet" state shows.
- [ ] Rename a project: row chips update. Offline server: header indicator shows Offline, page keeps last data.
- [ ] Dark mode renders correctly; narrow viewport does not overflow.

## 11. Implementation steps

| # | Step | Size |
|---|---|---|
| 1 | shared: `OVERVIEW_STATUSES`, `OverviewAgent/Task/Overview` schemas + types | S |
| 2 | server: `services/overview.ts`, wire in `createServices`, service tests | M |
| 3 | server: `routes/overview.ts`, mount in `app.ts`, REST test | S |
| 4 | web: key, `useOverview`, invalidation mapping | S |
| 5 | web: `OverviewTaskRow`, `OverviewPage`, route + nav link | M |
| 6 | docs: CONTRACT.md (endpoint, shape, invalidation), README (REST/UI mention); run `pnpm test`, `pnpm typecheck`, `pnpm build` | S |

Each step is one commit; total size M.

## 12. Open questions

| # | Question | Proposed default |
|---|---|---|
| 1 | `needs_input` does not exist yet. Ship overview without it? | Yes. `OVERVIEW_STATUSES` is the single place to extend; the needs-input feature adds the status and one constant entry + label. |
| 2 | Landing page: make `/overview` the default instead of the projects list? | No. Keep `/` = projects, add "Overview" nav link; revisit after use. |
| 3 | Show recently idle agents (not just live)? | No, live only; idle agents are visible via their tasks' "agent idle" hint. |
| 4 | Should `in_progress` tasks of an idle agent be flagged or sorted first? | Flag only (client-side hint), no re-sorting. |
| 5 | Include task `description`/`notes` snippets in rows? | No; keep payload small, open the task for details. |
| 6 | Add `tasks_status_idx` migration now? | No; open-status scan is cheap. Add when profiling shows need. |
| 7 | Nav badge with blocked count on every page? | Not in this plan; separate small follow-up (always-on query). |
