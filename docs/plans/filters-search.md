# Plan: filters-search

Filters by status, agent, text, date range on the task list; state kept in the URL; server-side `?q=` parameter on `GET /api/projects/:id/tasks`.

## 1. Problem

The project page loads every task via `useTasks(projectId)` (`GET /api/projects/:id/tasks`, `projects.ts` accepts only `?status=`) and filters by status client-side in `ProjectPage.tsx` (`useState<Filter>`). There is no way to find a task by text, agent or date, and the chosen tab is lost on reload/navigation (`useState`, not URL). With many tasks (agents create many) the board is unusable and links to a filtered view cannot be shared.

## 2. Scope

| In | Out (non-goals) |
|---|---|
| `GET /api/projects/:id/tasks` params: `status` (comma list), `q`, `agent`, `updatedFrom`, `updatedTo` | Changing MCP `list_tasks` (agents keep `status` only) |
| `q`: case-insensitive substring over task title/description/notes + subtask title/notes, all terms AND | FTS5 / ranking / fuzzy search / highlighting |
| Filter bar on `ProjectPage`: status tabs, search box, agent select, date range, "Clear" | Cross-project search (see `global-overview`) |
| Filter state in URL query string (`useSearchParams`), reload/share safe | Saved filters, persisting filters in localStorage |
| Pagination: none (unchanged) | Sorting options, `/` shortcut (belongs to `ui-polish`) |
| Searching activity log / agent names text | Filtering subtask lists inside a task |

## 3. Data model

| Item | Change |
|---|---|
| Drizzle / migration | None. No new table, column or index (LIKE scan within `tasks_project_idx` rows is fine at this scale). Existing DBs unaffected; no backfill. |
| `shared` | New `TaskFilterSchema` / `TaskFilter` type (below). `ListTasksInput` (used by MCP `list_tasks` via `.shape`) is NOT changed, so the tool schema stays identical. |

```ts
// packages/shared/src/index.ts (sketch, not implementation)
TaskFilterSchema = z.object({
  status: StatusList.optional(),            // "todo,blocked" -> Status[] (min 1, dedup); also accepts single value
  q: z.string().trim().min(1).max(200).optional(),
  agent: z.union([Id, z.literal('none')]).optional(),   // agentId or 'none' = unassigned
  updatedFrom: z.iso.datetime().optional(),  // inclusive, compared to tasks.updatedAt
  updatedTo: z.iso.datetime().optional(),    // inclusive
}).refine(f => !f.updatedFrom || !f.updatedTo || f.updatedFrom <= f.updatedTo, 'updatedFrom must be <= updatedTo')
```

Notes: empty-string params (`?q=`) are treated as absent (preprocess `''` -> undefined) so a half-cleared URL never 400s. Timestamps are all `Date#toISOString()` (`util.now`), so lexicographic comparison on `updated_at` is correct.

## 4. Services

| Function | Signature / behaviour |
|---|---|
| `tasks.list` (changed) | `list(projectId: string, filter: TaskFilter = {}): TaskWithCounts[]` (was `(projectId, status?)`). `projects.mustGet` first (NotFoundError). Callers to update: MCP `list_tasks` -> `tasks.list(id, { status })`, 3 call sites in `services.test.ts`. |
| `taskFilterWhere` (new, `task-queries.ts`) | `taskFilterWhere(projectId, filter): SQL` building `and(...)` of: `project_id`; `inArray(status)`; `agent==='none' ? isNull(assigned_agent_id) : eq(...)`; `gte/lte(updated_at)`; per-term `or(title LIKE, description LIKE, notes LIKE, EXISTS(subtask s WHERE s.task_id = tasks.id AND (s.title LIKE OR s.notes LIKE)))`. |
| `tasksInProject` | Keeps its `(db, projectId, statuses?)` signature (used by `agents.register`, openTasks); `list` calls `queryTasks(db, taskFilterWhere(...))` directly. |

Invariants / details:
- LIKE pattern per term: `%` + term with `\`, `%`, `_` escaped + `%`, with `ESCAPE '\'`; terms = whitespace split, max 5 terms (rest ignored). Values are bound parameters (no SQL injection).
- The EXISTS subquery must use a Drizzle `alias(subtasks, 's')`: `queryTasks` -> `subtaskCounts` reuses `where` in a query that already joins `subtasks`/`tasks`, so an unaliased reference would clash. Safer: in `queryTasks` compute counts with `inArray(tasks.id, ids)` when `where` is given (one-line change) so counts always cover ALL subtasks of matched tasks (never only matching subtasks).
- LIKE is case-insensitive for ASCII only (SQLite). Non-ASCII (e.g. Polish diacritics) is case-sensitive; see open question 2.
- Read-only: no transaction, no activity, no bus events, no `touch`.
- Result order unchanged (`position, createdAt`).

## 5. MCP tools

| Tool | Change |
|---|---|
| all | None. `list_tasks` args/result stay `projectId, status?` -> `{tasks}`; internal call updated to the new `list` signature only. |
| CLAUDE.md block (`claude-md-block.ts`) | No change; `awm init` re-apply not needed. |

Rationale: agents get task lists from `register_agent.openTasks` and `list_tasks`; adding text search increases tool surface and tokens for little gain (see open question 4).

## 6. REST & SSE

| Endpoint | Query | Response | Errors |
|---|---|---|---|
| `GET /api/projects/:id/tasks` | `status` (one or comma list), `q`, `agent` (`agentId` or `none`), `updatedFrom`, `updatedTo` (ISO-8601 datetime) | `TaskWithCounts[]` ordered by `position, createdAt` (unchanged shape) | 400 `{error, details}` for bad status / over-long `q` / bad datetime / from > to; 404 unknown project. Unknown `agent` id -> `[]` (not an error). |

- Parse with `parseQuery(c, TaskFilterSchema)` replacing the inline `TasksQuery` in `routes/projects.ts`; keep `status=bogus` -> 400 (existing test).
- SSE: no new `ServerEvent` types. Invalidation mapping unchanged; the filtered queries use keys `['tasks', projectId, filter]` which share the `['tasks', projectId]` prefix, so every existing `task.changed` / `subtask.changed` / `agent.changed` invalidation refreshes them.
- `docs/CONTRACT.md`: update the REST table row (`/tasks?status=` -> new params) and add a short "Task list filters" section (param semantics, `none`, term AND, fields searched, ASCII case-folding note, inclusive date bounds on `updatedAt`).

## 7. Claude Code plugin

**No plugin impact.** MCP tools and results are unchanged. `plugin/hooks/scripts/session-start.mjs` calls `/api/projects/:id/tasks` with no query (still valid and unfiltered). No change to `capture-state.mjs`, skills, `hooks.json`, `.mcp.json`, README, `hooks.test.mjs`; no version bump needed.

## 8. Web UI

| Area | Change |
|---|---|
| `lib/taskFilters.ts` (new) | `parseFilters(URLSearchParams) -> UiFilters`, `toSearchParams(UiFilters)`, `toApiQuery(UiFilters)`. UI date inputs are `YYYY-MM-DD` (local); API gets `updatedFrom = local start of day`, `updatedTo = local end of day` as ISO UTC. Defaults omitted from URL. |
| `api/keys.ts` / `queries.ts` | `useTasks(projectId, filter?: ApiFilter)`; key `[...keys.tasks(projectId), filter]` (normalised, stable key order); build query string from filter; `placeholderData: keepPreviousData` to avoid flicker while typing. Replace the old `status` positional arg (only caller: `ProjectPage`). |
| `pages/ProjectPage.tsx` | Replace `useState<Filter>` with `useSearchParams`. Add `<TaskFilterBar>`. Status tab counts come from `useProjects()` `taskCounts` for this project (project totals, since the task query is now filtered); the visible-count line "N of M tasks" uses `tasks.data.length` / `taskCounts.total`. |
| `components/TaskFilterBar.tsx` (new) | Status tabs (existing look, single select + All), search input (`type=search`, label "Search tasks"), agent `<select>` (All / Unassigned / project agents from `useProjectAgents`; unknown id in URL shown as "Unknown agent"), two `<input type=date>`, "Clear filters" button (visible only when any filter active). |
| Search box state | Local text state, debounced 250 ms (`useDebouncedValue` hook, new) before writing `q` to the URL with `setSearchParams(..., { replace: true })` so history is not spammed; Esc in the box clears it. Other controls use push navigation so Back undoes them. |
| Empty state | When filters active and no result: "No tasks match these filters" + Clear button; otherwise existing "No tasks yet". |
| TaskCard | Unchanged. Link from card to task keeps `?` filters out (Back returns to filtered list via history). |

Kept minimal: no match highlighting, no multi-select status UI (server supports lists; UI uses single select).

## 9. Status rules / edge cases

| Case | Behaviour |
|---|---|
| Status interaction | Filters are read-only views; no change to `todo/in_progress/done/blocked` rules. Subtask-only text match returns the parent task (card shows no hint why; accepted). |
| Task changes while filtered | SSE invalidates the filtered query; a task updated by an agent may enter/leave the result set (e.g. `updatedTo` bound, status tab). Intended. |
| Date range with live tasks | `updatedFrom/To` use `updatedAt`, which every agent note/status change bumps; documented as "last updated". |
| Agent disappears / never seen | `assignedAgentId` is `ON DELETE SET NULL`; deleted agent -> task appears under "Unassigned". Stale `agent=<id>` in a URL -> empty list, UI still shows the chip with "Unknown agent" and Clear. |
| UI-originated changes (`agentId = null`) | Not affected; nothing is written. |
| Deleted task while filtered | Existing `task.changed` invalidation removes it. |
| Special chars in `q` (`%`, `_`, `\`, quotes, emoji) | Escaped and matched literally. |
| Whitespace-only / empty `q` | Treated as no filter. |
| Very long `q` | 400 above 200 chars (UI `maxLength=200`). |
| Time zones | UI converts local dates to UTC ISO bounds; server compares strings only. |

## 10. Tests

Server (vitest, in-memory DB):

| File | Test name |
|---|---|
| `services.test.ts` | `tasks.list filters by status list` |
| | `tasks.list q matches title, description, notes case-insensitively` |
| | `tasks.list q matches subtask title/notes and returns unfiltered subtaskCounts` |
| | `tasks.list q ANDs multiple terms` |
| | `tasks.list q treats % _ and backslash literally` |
| | `tasks.list agent filter: agentId and none (unassigned)` |
| | `tasks.list updatedFrom/updatedTo bounds are inclusive` |
| | `tasks.list combines filters; order stays position,createdAt` |
| | `tasks.list throws NotFoundError for unknown project` |
| `app.test.ts` | `GET /tasks accepts status list, q, agent, dates` |
| | `GET /tasks returns 400 for bad status, q > 200, bad datetime, from > to` |
| | `GET /tasks treats empty params as absent` |
| | `GET /tasks with unknown agent id returns []` |
| `mcp.test.ts` | `list_tasks still filters by status` (regression after signature change) |
| `shared` | No test runner (`echo no tests`); covered through server tests. |

Manual UI checklist:
- [ ] Type in search: list narrows after ~250 ms, URL gets `?q=`, history not flooded.
- [ ] Reload and paste URL in a new tab: same filters and results.
- [ ] Browser Back after changing status/agent undoes it.
- [ ] Status tabs, agent select (incl. Unassigned), date range combine; counts line "N of M" right.
- [ ] Search matches a subtask-only term; task card shown with correct progress bar.
- [ ] Clear filters resets URL; empty state shows with active filters.
- [ ] Agent changes a task via MCP while filtered: list updates live.
- [ ] `?agent=bogus&status=bogus` in URL: no crash (invalid status ignored in UI, unknown agent shown).
- [ ] Dark mode, narrow width (filter bar wraps).

## 11. Implementation steps

| # | Step | Size |
|---|---|---|
| 1 | `shared`: `TaskFilterSchema`/`TaskFilter` (+ empty-string preprocess, refine); build | S |
| 2 | `task-queries.ts`: `taskFilterWhere`, LIKE escape helper, alias for subtask EXISTS; counts via `inArray` ids | M |
| 3 | `tasks.list(projectId, filter)`; update MCP `list_tasks` call and existing service tests; add service tests | M |
| 4 | `routes/projects.ts`: use `TaskFilterSchema`; add REST tests | S |
| 5 | Plugin: verify no impact (run `pnpm test` incl. plugin tests) | S |
| 6 | Web: `taskFilters.ts`, `useDebouncedValue`, `useTasks(filter)` + keys | M |
| 7 | Web: `TaskFilterBar`, `ProjectPage` wiring (URL state, counts from `taskCounts`, empty state) | M |
| 8 | Docs: `CONTRACT.md` (REST row + filters section), README MCP/REST note if wanted; `pnpm test`, `pnpm typecheck`, manual checklist | S |

Each step is one commit; overall M.

## 12. Open questions

| # | Question | Proposed default |
|---|---|---|
| 1 | Which timestamp does the date range filter use: `updatedAt` only, or also `createdAt`? | `updatedAt` only ("last activity"); add `createdFrom/To` later if wanted. |
| 2 | Case-insensitive search for non-ASCII text (Polish etc.): SQLite LIKE folds ASCII only. | Accept ASCII-only for v1; if it matters, register a `better-sqlite3` `db.function('awm_lower', s => s.toLowerCase())` in `openDb` and compare `awm_lower(col) LIKE`. |
| 3 | Status counts on tabs: project totals (from `taskCounts`) or counts within the other active filters? | Project totals (no extra request); "N of M" line shows the filtered result. |
| 4 | Expose `q` (and agent/date) on MCP `list_tasks`? | No; keeps tool schema and plugin unchanged. Revisit with `archiving`/`task-dependencies`. |
| 5 | Should `q` also search activity text (note payloads) or agent names? | No; tasks/subtasks fields only (notes already contain note text). |
| 6 | Status filter UI: single select (as today) or multi-toggle? | Single select in UI; API already accepts a list so multi-toggle is a UI-only follow-up. |
| 7 | Show a hint on the card when only a subtask matched? | No in v1 (no highlighting); revisit with `ui-polish`. |
