# Web pagination: activity (5 at a time), Board/List infinite scroll, Milestones pager

User request (2026-10-08): "w aplikacji web, pobieraj tylko 5 najnowszych activity, tak samo w board oraz list,
milestone też daj paginację i lazy loading listy zadań". Decisions confirmed by the user:

- Activity: List tab aside **and** task page fetch the 5 newest entries; "Earlier activity" loads 5 more per click.
- Board / List: the task lists come from the server in pages (cursor) and load more on scroll (infinite scroll).
- Milestones tab: the milestone list is paginated (10 per page, Prev / Next); expanding a milestone loads its
  tasks lazily, paged ("Load more" / scroll).

Constraints: the existing `GET /api/projects/:id/tasks` (full list, used by the plugin SessionStart hook and the
NewTaskForm / Timeline / TaskPage), MCP tools and the agent protocol stay unchanged, so **no protocol bump**.
All new REST additions go into `docs/CONTRACT.md`; schemas live in `@awm/shared`.

## 1. Server + shared (task "PAG-1")

### 1a. Paged task list

`GET /api/projects/:id/tasks/page` with `TaskPageQuerySchema` = the `TaskFilterSchema` params plus:

- `limit` int 1..200, default 50
- `cursor` opaque string (optional; from the previous page's `nextCursor`; invalid -> 400)
- `orphaned` / `needsInput` `stringbool` (default false): server-side versions of the web's former local-only
  filters (`orphaned: true` tasks; tasks with `openQuestions > 0`), so pages are never thinned client-side.

Response `TaskPage` `{ items: TaskWithCounts[], nextCursor: string | null, total: number }`:
same order as `/tasks` (`position, createdAt, id`; `deleted=true`: newest `deletedAt` first), keyset cursor
(stable while rows are inserted/moved elsewhere), `total` = number of tasks matching all filters. 404 unknown project.

### 1b. Task index (counts + titles without the full payload)

`GET /api/projects/:id/tasks/index?includeArchived=` -> `TaskIndex`
`{ tasks: {id, title, status, archivedAt}[], counts: <whatever web/src/lib/projectTasks.ts countTasks returns: all,
per status, archived, ...> }` so the web can compute counts, `archivableCount` and the `taskIndex` map
(dependency / question titles) without loading every `TaskWithCounts`. Deleted tasks never included. Pick the
exact count fields by reading `countTasks` / `archivableCount` / `TaskCounts` in the web and the board filter
chips' needs (orphaned / needsInput counts if the UI shows them).

### 1c. Activity cursors

- `GET /api/projects/:id/activity?limit=&before=`: `limit` 1..500 (default 50, unchanged); new optional
  `before` = an activity id: only entries strictly older than it (keyset on `createdAt`, `rowid`), still
  `Activity[]` newest first. Unknown `before` id -> 400 (or 404; document it).
- New `GET /api/tasks/:id/activity?limit=&before=` (`limit` 1..200, default 50): the task's activity (task and its
  subtasks, same rows `TaskDetail.activity` has), newest first, same `before` semantics. 404 unknown task.
- `GET /api/tasks/:id` gets `activityLimit` int 0..50 (default 50 = unchanged) so the web can ask for `0`.

### 1d. Paged milestones

`GET /api/projects/:id/milestones/page?limit=&offset=` (`limit` 1..100 default 10, `offset` >= 0 default 0) ->
`{ items: MilestoneWithCounts[], total: number }`, same order as `GET /milestones` (which stays: the web uses
it for milestone names in filters / chips).

Tests for every endpoint (server `app.test.ts` / service tests), CONTRACT.md updated, `pnpm build` + `pnpm test`.

## 2. Web: activity + milestones (task "PAG-2")

- `ACTIVITY_PAGE = 5`; `useProjectActivity` -> `useInfiniteQuery` (`before` = last id of the previous page;
  more pages while a page is full). List aside: 5 newest, "Earlier activity" = `fetchNextPage`.
- Task page `ActivityCard`: new `useTaskActivity(taskId)` infinite query (5 per page, "Earlier activity");
  `useTask` requests `activityLimit=0` if no other consumer needs `task.activity` (check first).
- SSE invalidation (`keys.activity`, task keys) must still refresh the feeds (new keys under existing prefixes).
- Milestones tab: `useMilestonesPage(projectId, page)` (10 per page, Prev / Next, "page X of Y", keep previous
  data while paging); each row gets an expand toggle that mounts a lazy `useInfiniteQuery` over
  `/tasks/page?milestone=<id>&limit=10` with a "Load more" button (or sentinel); rows link to the task page.
- Tests (vitest) for the new helpers / components; update existing ones.

## 3. Web: Board / List infinite scroll (task "PAG-3")

- `useProjectTasks`: replace the two full `useTasks` queries with
  - `useTaskIndex(projectId, includeArchived)` for counts, `archivableCount`, `taskIndex`, and
  - `useInfiniteQuery` over `/tasks/page` with the server filters + `orphaned` / `needsInput` (drop `matchesLocal`
    filtering). List: one query, `limit=50`; Board: one query **per status column** (`status=<col>`, `limit=20`).
- A shared `useInfiniteScroll` / sentinel (IntersectionObserver) loads the next page when the end of the list /
  column comes into view; show a small "Loading more..." row.
- "N of M tasks" uses `total`; keyboard navigation and selection work on the loaded items; drag & drop reorder
  keeps working (beforeId of loaded neighbours; moving to the end of a partially loaded column is fine).
- Query keys stay under `keys.tasks(projectId)` so every existing invalidation refreshes the loaded pages.
- Tests (vitest) for the new hooks / helpers; update existing ones. Visual check in a browser if possible.
