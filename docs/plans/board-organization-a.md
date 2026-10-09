# Plan: board organization, wave A (priority + WIP, labels, saved views, dependency graph)

> Note: the version and migration numbers in this plan were superseded during execution. The work shipped as protocol v22 / plugin 0.30.0 and migrations 0025_task_priority_wip, 0026_labels, 0027_views (main took 0019-0024 and v16-v21 meanwhile).

Milestone "Board: organizacja pracy", wave A. Branch `feat/board-organization` (worktree
`.claude/worktrees/board-organization`, based on `main` 37d7929). Five tasks, executed strictly in order.

## Goal

Make a busy board workable for humans and agents:

1. Tasks get a **priority** (`p0`..`p3`) that agents follow when picking work, and projects get an optional
   per-agent **WIP limit** that warns (never blocks) on `claim_task`.
2. Tasks get **labels** (many per task, per-project, 12-colour palette), usable by agents (MCP) and in the UI.
3. Humans can **save filter combinations as named views** (List/Board URL state), open them from the sidebar or
   with `v`, and mark one as the project's default.
4. A new **Graph** tab draws the `blockedBy` DAG with status colours, the critical path, and drag-to-connect.
5. The agent protocol (v16, plugin 0.23.0) tells agents about priority, WIP warnings and labels.

## Architecture summary

- Same layering as every feature since milestones (`docs/plans/milestones.md` is the closest analogue):
  migration in `packages/server/src/db/migrations.ts` (append-only, ids `NNNN_name`) + Drizzle mirror in
  `packages/server/src/db/schema.ts`; zod schemas/types in `packages/shared/src/index.ts`; a service in
  `packages/server/src/services/` (all writes in `ctx.mutate`, activity via `deps.activity.record`, events via
  `ctx.emit` after commit); thin REST routes in `packages/server/src/http/routes/` (mounted in
  `packages/server/src/app.ts`); thin MCP tools in `packages/server/src/mcp/tools.ts`; web queries in
  `packages/web/src/api/queries/`, keys in `packages/web/src/api/keys.ts`, SSE mapping in
  `packages/web/src/api/invalidate.ts`; contract in `docs/CONTRACT.md`.
- Read helpers shared by tasks/agents services live in `packages/server/src/services/task-queries.ts`
  (`queryTasks` = list enrichment, `taskFilterWhere` = list filters, `queryTaskPage` = keyset paging,
  `taskIndexOf` = index + counts).
- Migrations assigned: **`0019_task_priority_wip`** (Task 1), **`0020_labels`** (Task 2), **`0021_views`**
  (Task 3). Tasks 4 and 5 have no migration. The last applied migration on main is `0018_note_entries_documents`.
- Graph (Task 4) is web-only: own layered-layout algorithm in a pure `lib/` module, SVG rendering, no new
  dependencies anywhere.

## Spec

The binding spec is the text of the four AWM board tasks (Polish originals on the board; English rendering of
their requirement bullets is repeated verbatim-ish at the top of each task below). Where this plan makes a
choice the spec leaves open it says **Decision:**. If a decision here contradicts the board text, the board text
wins and the implementer asks the human (`ask_human`) instead of guessing.

## Global Constraints

- **One branch, strictly sequential.** Tasks run in order Task 1 → 2 → 3 → 4 → 5, each by a fresh implementer
  subagent on `feat/board-organization`. Each task starts from the previous task's commits; never rebase or
  rewrite earlier tasks' commits.
- **No protocol bump in Tasks 1-4.** `AWM_PROTOCOL_VERSION` stays **15** and the plugin stays **0.22.0**
  (verified: `packages/shared/src/index.ts:13`, `plugin/hooks/scripts/lib.mjs:20`, `plugin/package.json`,
  `plugin/.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`). Tasks 1-4 MAY change MCP tool
  descriptions and input schemas (`packages/server/src/mcp/tools.ts`), which are not fingerprinted. They MUST
  NOT touch `MCP_INSTRUCTIONS` (`packages/server/src/mcp/server.ts`), `packages/server/src/cli/claude-md-block.ts`,
  `protocolLines()` / `PROTOCOL_VERSION` in `plugin/hooks/scripts/lib.mjs`, `plugin/skills/*/SKILL.md`,
  README "Agent protocol", `packages/server/src/protocol.test.ts` or the "Protocol versioning" table in CONTRACT.
  All of that is Task 5 (protocol **16**, plugin **0.23.0**).
- **Done = green + committed.** Each of Tasks 1-4 ends with `pnpm build && pnpm typecheck && pnpm test` green
  (run from the worktree root) and its own commit(s) with message suffix `[awm:<taskId>]`, and updates
  `docs/CONTRACT.md` for every API change it makes (REST table, "Task list filters", "Pagination", "SSE",
  "Activity payloads", the feature's own section). Task 5 likewise with the id the orchestrator gives it.
- **Services own state.** Every state change goes through a service (`ctx.mutate`, activity row, bus event);
  REST and MCP are thin layers that validate with the `@awm/shared` schemas at the boundary. Domain errors:
  `NotFoundError` → 404 / `isError`, `ConflictError` → 409 / `isError`.
- **Conventions (CLAUDE.md, binding).** ESM, `.js` suffix on relative server/shared imports; zod v4
  (`z.prettifyError`, `z.partialRecord` for optional-key records: `z.record(z.enum(...))` is exhaustive in v4);
  JSON camelCase, ISO timestamps, nanoid ids.
- **Web rules (CLAUDE.md, binding).** shadcn/Radix primitives from `src/components/ui/<Name>/` restyled with AWM
  utilities (no shadcn token classes); one folder per component `<domain>/<Name>/<Name>.tsx` + `index.ts`
  (+ test); pages in `src/pages/...`; `@/` imports, `./x` inside a folder, never `../`, no `.js` suffix; no
  native `<select>`, `window.confirm`, `<dialog>`, DOM `title=` (use `Tip` + `aria-label`); relative times via
  `RelativeTime`; mutation errors via `MutationError`; confirmations via `ConfirmDialog` / `useConfirm`. Tests are
  node-only `renderToStaticMarkup` through `src/test/renderStatic` (assert on triggers, `data-tip`, `aria-*`).
  `src/noLegacy.test.ts` and `ui/noShadcnTokens.test.ts` must stay green.
- **Cross-task interfaces** (each task section repeats the part it needs):
  - The task list filters are one schema (`TaskFilterBaseSchema`) and one SQL builder (`taskFilterWhere`).
    Task 1 adds `priority`, Task 2 adds `label`; both must combine (AND) with each other and with the existing
    filters, in the server parser, the web `UiFilters` / `parseFilters` / `toSearchParams` / `toApiQuery` /
    `taskFilterParams` (`packages/web/src/lib/taskFilters.ts`) and `onlyStatusFilter` in
    `packages/web/src/lib/taskPages.ts`.
  - Task 1 adds the paged-list option `sort=position|priority` (`TaskPageQuerySchema`, URL `sort=priority`).
  - Task 3 stores exactly the URL params List/Board use after Tasks 1-2: `status, q, agent, milestone,
    priority, label, from, to, orphaned, needsInput, archived, sort` (+ the tab). A test pins this list to the
    web `PARAMS` constant so a later filter cannot be forgotten.
  - Task 4 reads `blockedBy` from `GET /api/projects/:id/tasks` and writes edges with
    `PATCH /api/tasks/:id {blockedBy}` (existing cycle check). Labels/priority are not used by the graph except
    as optional node decorations.
  - Task 5 documents for agents what Tasks 1-2 built: `priority` on create/update, `claimableTasks` order,
    `wipWarning`, `labels` on create/update and in `register_agent`.

---

## Task 1: Task priority and WIP limits

**AWM task:** `4yCxQGizRbzd` ("Priorytet zadania i limity WIP"). Commit suffix `[awm:4yCxQGizRbzd]`.

### Spec (board text)

- Model: `priority` (`p0`|`p1`|`p2`|`p3`, default `p2`) on task; migration; zod in shared.
- MCP/REST: `create_task(s)`, `update_task`, filter `?priority=`; `register_agent.claimableTasks` sorted:
  priority, then position.
- WIP: project setting `wipLimit` (number of `in_progress` tasks per agent, 0 = off); `claim_task` returns
  `wipWarning` when exceeded (does not block); In progress column header shows `n / limit` in red.
- UI: priority select in New task and on the task page, colour stripe on Board card, list sorting by priority.
- CONTRACT.md; MCP instructions text (protocol bump) — **the instructions text and the bump are deferred to
  Task 5** (Global Constraints). This task only updates tool descriptions.

### Decisions

- **Decision:** `p0` = Urgent, `p1` = High, `p2` = Normal (default), `p3` = Low. Stored as text; the
  lexicographic order `p0 < p1 < p2 < p3` is the priority order, so SQL sorts on the column directly.
- **Decision:** `wipLimit` is a column on `projects` (`wip_limit INTEGER NOT NULL DEFAULT 0`), edited via
  `PATCH /api/projects/:id` (`UpdateProjectInput.wipLimit`, int 0..100), not a separate settings table.
- **Decision:** "exceeded" = after the claim, the agent holds **more than** `wipLimit` live `in_progress` tasks
  (`count > limit`, limit > 0). Archived tasks never count (they are done). The warning is computed after the
  claim commits; it never changes the claim.
- **Decision:** `claimableTasks` keeps the existing rule "the agent's own tasks first" (CONTRACT "Claiming"), and
  sorts **within each group** by priority, then position. `otherOpenCount` is unchanged.
- **Decision:** The In progress column header keeps its total count and, when `wipLimit > 0`, adds a WIP chip
  `n / limit` where `n` = the highest number of `in_progress` tasks held by one agent (from the task index). The
  chip is red (`text-red-text`/`bg-red-bg` badge tone `red`) when `n > limit`, neutral otherwise; its `Tip`
  lists the agents over the limit (`claude-x: 3 / 2`). Rationale: the limit is per agent, so comparing the
  column total with it would be wrong as soon as two agents work. (Flagged to the human in the final report as
  an interpretation.)
- **Decision:** Priority sorting is server-side for the paged list (`GET /tasks/page?sort=priority`), because the
  List is paged (keyset cursor). Order: `priority, position, createdAt, id`. The Board columns stay in board
  order (drag & drop). `GET /api/projects/:id/tasks` (full list) and MCP `list_tasks` keep board order.
- **Decision:** Card stripe colours: `p0` red (`bg-red`), `p1` amber (`bg-amber`), `p2` none (default: no
  stripe, no visual noise), `p3` grey (`bg-dot-idle`). List rows show a small `PriorityBadge` for `p0`
  (red), `p1` (amber) and `p3` (neutral); `p2` shows nothing.
- **Decision:** The URL filter `priority` is a comma list (`?priority=p0,p1`, OR within the list); the UI uses
  `ui/MultiSelect`. MCP `list_tasks` takes a single `priority`.
- **Decision:** List drag-to-reorder is disabled while `sort=priority` (reordering is about position). `sort` is a
  view option like `archived`: it does not count in `hasActiveFilters`.

### Data model

Migration **`0019_task_priority_wip`** (append to `MIGRATIONS` in `packages/server/src/db/migrations.ts`, with a
comment like the others):

```sql
ALTER TABLE tasks ADD COLUMN priority TEXT NOT NULL DEFAULT 'p2' CHECK (priority IN ('p0', 'p1', 'p2', 'p3'));
ALTER TABLE projects ADD COLUMN wip_limit INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS tasks_project_priority_idx ON tasks(project_id, priority, position);
```

Drizzle (`packages/server/src/db/schema.ts`): `tasks.priority: text('priority', { enum: PRIORITIES }).notNull().default('p2')`,
`projects.wipLimit: integer('wip_limit').notNull().default(0)`. `listColumns` in `task-queries.ts` picks the new
column up automatically (it spreads `getTableColumns(tasks)`).

### Shared (`packages/shared/src/index.ts`)

```ts
export const PRIORITIES = ['p0', 'p1', 'p2', 'p3'] as const;
export const PrioritySchema = z.enum(PRIORITIES);
export type Priority = z.infer<typeof PrioritySchema>;
export const DEFAULT_PRIORITY: Priority = 'p2';
export const WIP_LIMIT_MAX = 100;
export const TASK_SORTS = ['position', 'priority'] as const;
export const TaskSortSchema = z.enum(TASK_SORTS);
export type TaskSort = z.infer<typeof TaskSortSchema>;
```

- `ProjectSchema` + `wipLimit: z.number().int()` (0 = off).
- `UpdateProjectInput` + `wipLimit: z.number().int().min(0).max(WIP_LIMIT_MAX).optional()`.
- `TaskSchema` + `priority: PrioritySchema`.
- `CreateTaskInput` + `priority: PrioritySchema.optional()` (inherited by `CreateTasksItem`).
- `UpdateTaskInput` + `priority: PrioritySchema.optional()`.
- `TaskFilterBaseSchema` + `priority`: a `PriorityList` built like `StatusList` (comma string or array,
  deduplicated, empty = absent; unknown value → 400).
- `ListTasksInput` (MCP) + `priority: PrioritySchema.optional().describe('Only tasks with this priority.')`.
- `TaskPageQuerySchema` + `sort: z.preprocess(emptyAsAbsent, TaskSortSchema.default('position'))`.
- `TaskIndexEntrySchema` + `priority: PrioritySchema`, `assignedAgentId: Id.nullable()` (the web derives the
  per-agent WIP counts from the index without loading every task).
- `RegisterAgentResultSchema.claimableTasks` doc comment: "yours first, then by priority, then position".
- New `ClaimTaskResultSchema = TaskDetailSchema.extend({ wipWarning: z.string().optional() })` (REST claim
  response; MCP adds it to its own result object).

### Server

- `services/task-queries.ts`
  - `taskFilterWhere`: `filter.priority?.length ? inArray(tasks.priority, filter.priority) : undefined`.
  - Keyset cursor: add a third kind to `TaskCursorSchema`:
    `{ k: 'priority', r: PrioritySchema, p: int, c: string, i: string }`; `TaskOrder` becomes
    `'board' | 'priority' | 'deleted'`; `afterCursor` for `priority` = `priority > r OR (priority = r AND
    board-after(p, c, i))`; `queryTaskPage` orders by `priority, position, createdAt, id` for that order and
    encodes the `priority` cursor. A `board` cursor used with `sort=priority` (or vice versa) is the existing 400
    `Invalid cursor: ...`.
  - `taskIndexOf`: select `priority` and `assignedAgentId` too.
  - New `inProgressOf(db, agentId): TaskRef[]` (live, `status = 'in_progress'`, `assignedAgentId = agentId`,
    board order) for the WIP warning.
- `services/tasks.ts`
  - `PATCHABLE` / `TaskPatch` + `'priority'` → `task.updated {changed: ['priority']}` (an equal value is a no-op).
  - `insertTask`: `priority: input.priority ?? 'p2'`; `task.created` payload + `priority` (always).
  - `page()`: `order = filter.deleted ? 'deleted' : sort === 'priority' ? 'priority' : 'board'` (strip `sort`
    from the filter before `taskFilterWhere`).
  - New `wipWarning(agentId: string): string | undefined`: reads the agent's project `wipLimit`; when > 0 and
    `inProgressOf(...).length > limit` returns
    ``WIP limit exceeded: you now have ${n} tasks in progress (limit ${limit}): #a 'Title A', #b 'Title B'. Finish or release_task one before taking more.``
    (titles clipped to 60 chars, at most 5 listed, then `, …`). Read-only, no activity, no event.
- `services/agents.ts` `register`: after filtering `claimable`, sort each group (own / others) stably by
  `PRIORITIES.indexOf(task.priority)`; `tasksInProject` already returns board order.
- `services/projects.ts` `update`: diff `wipLimit` like the other fields → `project.updated {changed: ['wipLimit']}`.
- REST
  - `PATCH /api/projects/:id` accepts `wipLimit`.
  - `GET /api/projects/:id/tasks?priority=p0,p1` and `/tasks/page?priority=&sort=priority`.
  - `POST /api/tasks` / bulk / `PATCH /api/tasks/:id` accept `priority`.
  - `POST /api/tasks/:id/claim` (`packages/server/src/http/routes/tasks.ts`) returns
    `{...TaskDetail, wipWarning?}` (`s.tasks.wipWarning(agentId)` after the claim). `awm task claim`
    (`packages/server/src/cli/task-cmd.ts`) prints the warning on its own line when present.
- MCP (`packages/server/src/mcp/tools.ts`)
  - `create_task` / `create_tasks` items: `priority` described as `'p0' urgent | 'p1' high | 'p2' normal
    (default) | 'p3' low`.
  - `update_task`: `priority` (add it to the description's field list).
  - `list_tasks`: `priority` filter (`status: input.status ? [...] : undefined, priority: input.priority ?
    [input.priority] : undefined`).
  - `claim_task`: result `{ ...detail, dependencyHandoffs, ...(warning ? { wipWarning: warning } : {}) }`;
    description adds "wipWarning is present when you now hold more in_progress tasks than the project's WIP limit
    (never blocks)".
  - `register_agent` description: "claimableTasks ... yours first, then by priority (p0 first), then position".
- Activity payloads: `task.created` + `priority`; `task.updated` `changed` may contain `'priority'`;
  `project.updated` `changed` may contain `'wipLimit'`. No new activity types, no new SSE event types
  (`task.changed` / `project.changed` as today).

### Web

- `src/lib/priority.ts` (+ `priority.test.ts`): `PRIORITY_STYLE: Record<Priority, {label, short, stripe, badge}>`
  (`label`: "Urgent" / "High" / "Normal" / "Low", `short`: "P0".."P3", `stripe` literal Tailwind class or `''`,
  `badge`: `BadgeTone | null`), `priorityOptions()` for selects, `wipStatus(index, agents, limit)` →
  `{ max, limit, over: {name, count}[] }`.
- `components/tasks/PriorityBadge/` (`PriorityBadge.tsx`, `index.ts`, test): `ui/Badge` with the tone, `Tip`
  with the label; renders nothing for `p2`.
- `components/tasks/PrioritySelect/` (`PrioritySelect.tsx`, `index.ts`, test): `ui/Select` with the 4 options,
  shared by `NewTaskForm` and `PropertyCard`.
- `components/tasks/NewTaskForm/NewTaskForm.tsx`: "Priority" field (default `p2`), sent as `priority`.
- `components/task/PropertyCard/PropertyCard.tsx`: "Priority" row with `PrioritySelect`, new prop
  `onPriorityChange(p)`; wired in `components/task/TaskDetail/TaskDetail.tsx` via `useUpdateTask`.
- `components/tasks/TaskCard/TaskCard.tsx`: left colour stripe (3px, `PRIORITY_STYLE[p].stripe`) with
  `aria-label`/`Tip`-free (decorative, `aria-hidden`), plus `PriorityBadge` in the chips area
  (`components/tasks/TaskChips/TaskChips.tsx`).
- `components/tasks/TaskListRow/TaskListRow.tsx`: `PriorityBadge`.
- Filters: `src/lib/taskFilters.ts`: `UiFilters.priority: Priority[]` (URL `priority=p0,p1`), `UiFilters.sort:
  TaskSort` (URL `sort=priority`, default omitted); `PARAMS` += `'priority', 'sort'`; `parseFilters` ignores
  unknown values; `toSearchParams`, `hasActiveFilters` (priority yes, sort no), `toApiQuery` (`priority`),
  `toPageFilter` (+ `sort` when `priority`), `taskFilterParams` (`priority` comma list). `src/lib/taskPages.ts`:
  `TaskPageFilter` + `sort?`; `taskPageQueryString` sets `sort`; `onlyStatusFilter` also requires no `priority`
  and `sort !== 'priority'`. `src/lib/projectTasks.ts` `moreFiltersCount` counts `priority`.
- `components/tasks/TaskFilterBar/TaskFilterBar.tsx` (List): Priority `MultiSelect` + a "Sort" `ui/Select`
  (Board order / Priority). `components/board/BoardFilters/BoardFilters.tsx`: Priority `MultiSelect` behind
  "More filters" (no sort control on the board).
- `hooks/useProjectTasks.ts`: `reorderable = !filtersActive && !filters.archived && filters.sort === 'position'`;
  board ignores `sort` (like `status`). `pages/project/ListPage/ListPage.tsx` footer hint mentions the sort.
- WIP: `components/settings/GeneralSection/GeneralSection.tsx`: "WIP limit per agent" numeric `ui/Input`
  (0 = off, 0..100) sent as `wipLimit`. `components/board/KanbanColumn/KanbanColumn.tsx`: optional prop
  `wip?: { max: number; limit: number; over: {name: string; count: number}[] }` rendered as a `ui/Badge`
  `n / limit` next to the In progress count (tone `red` when `max > limit`), `Tip` listing `over`;
  `KanbanBoard` passes it for `in_progress`; `pages/project/BoardPage/BoardPage.tsx` computes it with
  `wipStatus(pt.index.data, agents, project.wipLimit)`.
- `src/lib/activity.ts`: `project.updated` `wipLimit` and `task.updated` `priority` read naturally ("changed
  priority"); add the `task.created` priority only if `describeActivity` lists payload fields.

### Tests

- `packages/server/src/db/db.test.ts`: `migration 0019_task_priority_wip` (existing rows get `p2` / `0`; the
  CHECK rejects `p9`).
- `packages/server/src/services/services.test.ts` `describe('priority and WIP')`: create default `p2`, create
  with `p0`, update records `task.updated {changed: ['priority']}`, no-op on equal; filter `priority` combines
  with `status`/`milestone`; `page(sort: 'priority')` order + cursor continuity across pages + wrong-kind cursor
  400; `register` claimable order (own first, then `p0..p3`, then position); `wipWarning` undefined at limit 0,
  undefined at `count == limit`, text at `count > limit`, archived/deleted not counted; `project.updated
  {changed: ['wipLimit']}`.
- `packages/server/src/http/app.test.ts`: REST `priority` on create / PATCH / `?priority=` / 400 on `p9`;
  `/tasks/page?sort=priority`; `PATCH /api/projects/:id {wipLimit}` (400 on -1 / 101); claim returns
  `wipWarning`.
- `packages/server/src/mcp/mcp.test.ts`: `create_task priority`, `list_tasks priority`, `claim_task` `wipWarning`
  present/absent, `register_agent` claimable order.
- Web: `src/lib/priority.test.ts`, `src/lib/taskFilters.test.ts` (round-trip `priority`, `sort`),
  `src/lib/taskPages.test.ts` (`sort` in the query string, `onlyStatusFilter`), `PriorityBadge.test.tsx`,
  `PrioritySelect.test.tsx`, `NewTaskForm.test.tsx`, `PropertyCard.test.tsx`, `GeneralSection.test.tsx` (WIP
  field), a `KanbanColumn` WIP chip render test (new `components/board/KanbanColumn/KanbanColumn.test.tsx`).

### CONTRACT.md

REST table rows (`PATCH /api/projects/:id` `wipLimit`; task create/patch `priority`; `/tasks` and `/tasks/page`
query; claim response `wipWarning`), "Task list filters" (`priority`), "Pagination" (`sort`, the `priority`
cursor), "Claiming" (`claimableTasks` order, WIP warning), "Activity payloads", and a new subsection
`### Priority and WIP limit` after "Milestones" (rules above). Do not touch "Protocol versioning".

### Steps (AWM subtasks)

1. Migration `0019_task_priority_wip` + Drizzle schema + db test.
2. Shared schemas (`PRIORITIES`, `TaskSchema.priority`, inputs, filters, `sort`, index entry, `wipLimit`).
3. Services: filter, priority cursor/order, `PATCHABLE`, create payload, claimable order, `wipWarning`,
   project `wipLimit` + service tests.
4. REST + CLI claim output + MCP tool schemas/descriptions + app/mcp tests.
5. Web: priority lib, `PriorityBadge`, `PrioritySelect`, New task + task page, card stripe, list badge.
6. Web: filters (`priority` MultiSelect, List sort), reorder guard, WIP setting + In progress WIP chip, tests.
7. CONTRACT.md updates.
8. `pnpm build && pnpm typecheck && pnpm test`, commit(s) `... [awm:4yCxQGizRbzd]`, `add_links`.

---

## Task 2: Task labels (many per task, per project)

**AWM task:** `-OmNV3FSHvU7` ("Etykiety zadań (wiele na zadanie, per projekt)"). Commit suffix
`[awm:-OmNV3FSHvU7]`. Builds on Task 1 (priority exists in the same filter schema and URL params).

### Spec (board text)

- Model: table `labels` (project, name unique case-insensitive, colour from a 12-colour palette) and
  `task_labels`; migration.
- MCP: `set_label` / `delete_label` / `list_labels`; `create_task(s)` and `update_task` accept `labels: [names]`
  (unknown name → error listing the valid ones); `list_tasks` filters `label`; `register_agent` returns label
  names.
- Templates: optional `labels` applied when creating from a template.
- UI: management in Settings, chips on card and row, filter `?label=` in List/Board, multi-select on task page.
- CONTRACT.md, MCP instructions (bump) — **instructions text and bump deferred to Task 5**; this task only
  updates tool descriptions/schemas.

### Decisions

- **Decision:** Palette = 12 named keys, stored as the key (not hex) so both themes can render it:
  `LABEL_COLORS = ['gray', 'red', 'orange', 'amber', 'yellow', 'lime', 'green', 'teal', 'cyan', 'blue',
  'violet', 'pink']`. Six reuse existing AWM tokens (gray = `chip`/`fg-body`, red = `red-bg`/`red-text`,
  amber = `amber-chip`/`amber-text`, green = `green-chip`/`green-text`, blue = `accent-chip`/`accent-text`,
  violet = `purple-chip`/`purple-text`); six are new CSS variables (values below).
- **Decision:** Label name: trimmed, 1..40 chars, unique per project case-insensitively (`COLLATE NOCASE`, stored
  as first written, like milestones). At most `MAX_LABELS_PER_PROJECT = 50` labels per project and
  `MAX_LABELS_PER_TASK = 10` per task.
- **Decision:** Tasks carry their labels as objects on the list enrichment: `TaskWithCounts.labels:
  {id, name, color}[]` sorted by name (case-insensitive), so cards/rows render chips without a lookup and MCP
  results show names. Not stored on `TaskSchema` (it is derived, like `blockedBy`).
- **Decision:** Inputs mirror milestones: `labels` (names, case-insensitive; agents) and `labelIds` (ids; UI);
  `labels` wins when both are given. On `update_task` / `PATCH` they **replace** the set (`[]` clears). Unknown
  name → `NotFoundError` `Label not found: <name> (available: a, b)` / `(none defined)`; unknown id → 404;
  a label of another project → 409 `Label <name> belongs to another project`. Nothing is written on error.
- **Decision:** Filter semantics: REST `label` = `none` (tasks without labels) or one id / a comma list of ids;
  a task matches when it has **any** of the listed labels. Mixing `none` with ids → 400. Unknown ids are not an
  error (no match). MCP `list_tasks {label: "<name>" | "none"}` (one name; unknown → `isError` listing names).
- **Decision:** Templates store label **ids** internally (`task_templates.label_ids`, JSON), so renaming a label
  never breaks a template; the API exposes and accepts **names** (`TaskTemplate.labels: string[]`). Names are
  validated on template save (unknown → 404 listing). On create-from-template the template's labels are added
  to the explicit `labels` (union, dedupe); ids of labels deleted since are skipped silently; a union over
  `MAX_LABELS_PER_TASK` → 409 `Too many labels (max 10)`.
- **Decision:** `set_label` without `color` on create picks the first palette colour no label of the project
  uses (else `gray`); on an existing label an omitted `color` keeps it. Renames are UI-only (REST PATCH).
- **Decision:** Task label changes record `task.updated {changed: ['labels'], labels: {added: string[],
  removed: string[]}}` (names) and bump `updatedAt`; `task.created` adds `labels: string[]` when non-empty.

### Data model

Migration **`0020_labels`**:

```sql
CREATE TABLE IF NOT EXISTS labels (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE,
  color TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS labels_project_name_uq ON labels(project_id, name);
CREATE TABLE IF NOT EXISTS task_labels (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  label_id TEXT NOT NULL REFERENCES labels(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, label_id)
);
CREATE INDEX IF NOT EXISTS task_labels_label_idx ON task_labels(label_id);
ALTER TABLE task_templates ADD COLUMN label_ids TEXT NOT NULL DEFAULT '[]';
```

Drizzle: `labels` (like `milestones`, `uniqueIndex('labels_project_name_uq')`), `taskLabels`
(`primaryKey({ columns: [t.taskId, t.labelId] })`, index on `labelId`), `taskTemplates.labelIds:
text('label_ids', { mode: 'json' }).$type<string[]>().notNull().$defaultFn(() => [])`. A trashed task keeps its
`task_labels` rows (restore brings them back; `awm purge` cascades).

### Shared

```ts
export const LABEL_COLORS = ['gray', 'red', 'orange', 'amber', 'yellow', 'lime', 'green', 'teal', 'cyan', 'blue', 'violet', 'pink'] as const;
export const LabelColorSchema = z.enum(LABEL_COLORS);
export type LabelColor = z.infer<typeof LabelColorSchema>;
export const MAX_LABELS_PER_PROJECT = 50;
export const MAX_LABELS_PER_TASK = 10;
export const LabelName = z.string().trim().min(1).max(40);
export const LabelSchema = z.object({ id: Id, projectId: Id, name: z.string(), color: LabelColorSchema, createdAt: Timestamp, updatedAt: Timestamp });
export const LabelWithCountSchema = LabelSchema.extend({ taskCount: z.number().int() }); // live tasks, archived included
export const TaskLabelRefSchema = z.object({ id: Id, name: z.string(), color: LabelColorSchema });
export const CreateLabelInput = z.object({ name: LabelName, color: LabelColorSchema.optional() });
export const UpdateLabelInput = z.object({ name: LabelName.optional(), color: LabelColorSchema.optional() });
export const SetLabelInput = z.object({ projectId: Id, name: LabelName, color: LabelColorSchema.optional() });
const LabelNames = z.array(LabelName).max(MAX_LABELS_PER_TASK);
const LabelIds = z.array(Id).max(MAX_LABELS_PER_TASK);
```

- `TaskWithCountsSchema` + `labels: z.array(TaskLabelRefSchema)`.
- `CreateTaskInput` + `labels: LabelNames.optional()`, `labelIds: LabelIds.optional()` (→ `CreateTasksItem`).
- `UpdateTaskInput` + `labels: LabelNames.optional()`, `labelIds: LabelIds.optional()` (replace).
- `TaskFilterBaseSchema` + `label`: preprocess (empty → absent; comma string → list) into
  `z.union([z.literal('none'), z.array(Id).min(1).max(MAX_LABELS_PER_TASK)])`; output type
  `'none' | string[]`. Lives next to Task 1's `priority`.
- `ListTasksInput` + `label: z.string().trim().min(1).max(40).optional()` (name or `none`).
- `TaskTemplateSchema` + `labels: z.array(z.string())`; `CreateTemplateInput` / `UpdateTemplateInput` /
  `SetTemplateInput` + `labels: LabelNames.optional()` (`UpdateTemplateInput`: replaces; `[]` clears).
- `RegisterAgentResultSchema` + `labels: z.array(z.string())` (names sorted case-insensitively).
- `ACTIVITY_TYPES` + `'label.created'`, `'label.updated'`, `'label.deleted'`.
- `ServerEventSchema.type` + `'label.changed'`.

### Server

- `services/labels.ts` — `createLabelsService(ctx, { activity, agents, projects })`, modelled line by line on
  `services/milestones.ts` (`mapUnique`, `withTouch`, `mustGetByName` with the "available" list):

  | Function | Behaviour |
  |---|---|
  | `list(projectId): LabelWithCount[]` | by name; `taskCount` over live tasks (archived included). |
  | `get` / `mustGet` / `getByName` / `mustGetByName` | as milestones. |
  | `create(projectId, input, actor)` | 409 on a taken name or when the project already has 50 labels; default colour = first unused. Records `label.created {name, color}`. |
  | `update(id, input, actor)` | diff `name`, `color`; no-op writes nothing; records `label.updated {name, changed}`; emits `task.changed {projectId}` too when the name or colour changed and tasks carry the label (chips re-render). |
  | `delete(id, actor)` | hard delete (cascade removes `task_labels`); records `label.deleted {name, detachedTasks}`; emits `label.changed` + `task.changed {projectId}` when tasks were detached. |
  | `upsertByName(input, actor)` / `deleteByName(projectId, name, actor)` | MCP. |
  | `resolveNames(projectId, names): Label[]` / `resolveIds(projectId, ids): Label[]` | for tasks and templates (errors as in Decisions). |

  Every write emits `label.changed {projectId}` + `activity.added` (via activity), `taskId` null.
- `services/task-queries.ts`: `labelsByTask(db, scope): Map<taskId, TaskLabelRef[]>` (join `task_labels` →
  `labels`, `ORDER BY labels.name`), used by `queryTasks` (`labels: map.get(id) ?? []`);
  `labelNamesOf(db, projectId)` for `register`; `taskFilterWhere` `label` condition: `none` →
  `NOT EXISTS (SELECT 1 FROM task_labels WHERE task_id = tasks.id)`, ids → `EXISTS (... AND label_id IN (...))`
  (aliased subquery like `match_sub`, bound params). Combines with Task 1's `priority` (AND).
- `services/tasks.ts`: deps + `labels`; `resolveLabelIds(projectId, input)` (names win over ids; undefined = not
  mentioned); `insertTask` writes `task_labels` (explicit ∪ template), payload `labels`; `applyUpdate` diffs the
  set → `task.updated {changed: ['labels'], labels: {added, removed}}` (in the same `task.updated` row as other
  changed fields: merge `labels` diff into its payload) and bumps `updatedAt`. `createMany` per item.
- `services/templates.ts`: deps + `labels`; persist `labelIds` from names; expose `labels` names (filter
  dangling ids); `template.updated changed` may include `'labels'`; `set_template` passes `labels`.
- `services/agents.ts` / `services/protocol.ts`: `RegisterResult.labels` + `registerAgentResult` copies it.
- `services/index.ts`: `const labels = createLabelsService(ctx, { activity, agents, projects })` **before**
  `templates` and `tasks`; pass to both; export the type.
- REST: `packages/server/src/http/routes/projects.ts`: `GET /:id/labels` (`LabelWithCount[]`), `POST /:id/labels`
  (`CreateLabelInput` → 201 `Label`). New `packages/server/src/http/routes/labels.ts` (`labelRoutes`):
  `PATCH /:id` (`UpdateLabelInput` → `Label`), `DELETE /:id` (204); mount `api.route('/labels',
  labelRoutes(services))` in `app.ts`. Task create/patch accept `labels` / `labelIds`; `?label=` on
  `/tasks` and `/tasks/page`.
- MCP tools (total 31 → **34**; update the sorted name list in `mcp.test.ts`):

  | Tool | Args | Result |
  |---|---|---|
  | `list_labels` | `projectId`, `agentId?` | `{ labels: [{ name, color, taskCount }] }` |
  | `set_label` | `projectId`, `name`, `color?` (one of the 12), `agentId?` | `{ name, color, created }` — description: "only when the user asks to define one" |
  | `delete_label` | `projectId`, `name`, `agentId?` | `{ deleted: name }` |
  | `create_task` / `create_tasks` / `update_task` | `+ labels?: string[]` (names; `update_task` replaces, `[]` clears), `labelIds?` | unchanged (+ `labels` objects in task results) |
  | `list_tasks` | `+ label?` (name or `"none"`) | unchanged |
  | `set_template` | `+ labels?: string[]` | `+ labels` |
  | `register_agent` | — | `+ labels: string[]` (describe it) |

### Web

- CSS (`packages/web/src/index.css`): for each of the 6 new hues add `--awm-label-<c>-bg` / `--awm-label-<c>-fg`
  in the light and dark blocks, and `--color-label-<c>-bg` / `--color-label-<c>-fg` in `@theme`. Values:

  | Key | light bg | light fg | dark bg | dark fg |
  |---|---|---|---|---|
  | orange | `#fde8d7` | `#8a3d0a` | `#3a2212` | `#f5b88a` |
  | yellow | `#fbf3c4` | `#6b5a00` | `#343010` | `#ecd97a` |
  | lime | `#e8f5cc` | `#3f5f0a` | `#24320f` | `#bfe08a` |
  | teal | `#d6f2ee` | `#0d5c54` | `#0f2e2b` | `#8fdcd1` |
  | cyan | `#d8f0f8` | `#0b5470` | `#0f2a36` | `#8fd3ec` |
  | pink | `#fbe3f0` | `#8c1d5a` | `#3a1429` | `#f3a6cf` |

- `src/lib/labels.ts` (+ test): `LABEL_COLOR_CLASSES: Record<LabelColor, {chip: string; swatch: string}>`
  (literal class strings: reuse `bg-chip text-fg-body`, `bg-red-bg text-red-text`, `bg-amber-chip
  text-amber-text`, `bg-green-chip text-green-text`, `bg-accent-chip text-accent-text`, `bg-purple-chip
  text-purple-text`, and `bg-label-orange-bg text-label-orange-fg` ...; swatch = the fg colour as `bg-*`),
  `firstUnusedColor(labels)`, `labelOptions(labels)` for MultiSelect.
- `src/api/keys.ts` `labels: (projectId) => ['labels', projectId]`; `src/api/queries/labels.ts` (`useLabels`,
  `useCreateLabel`, `useUpdateLabel`, `useDeleteLabel`; export from `api/queries/index.ts`);
  `src/api/invalidate.ts`: `label.changed` → `keys.labels`; `task.changed` also → `keys.labels` (counts).
- Components:
  - `components/labels/LabelChip/` (chip with the colour classes; `Tip` with the name when truncated).
  - `components/labels/LabelColorPicker/` (12 swatches as `ui/ToggleGroup` items, each `aria-label` = colour).
  - `components/settings/LabelsSection/` (+ test): list with chip, task count, edit (name + colour), delete via
    `useConfirm` ("Delete label X? It is removed from N tasks."), create form; reuse `common/NamedEntityForm` /
    `EntityListSection` like `TemplatesSection`. Add `{ id: 'labels', label: 'Labels' }` to
    `components/settings/SettingsNav/sections.ts` (after Templates) and mount in
    `pages/project/SettingsPage/SettingsPage.tsx`.
  - `components/settings/TemplateForm/TemplateForm.tsx`: optional "Labels" `MultiSelect` (names).
  - Chips: `components/tasks/TaskChips/TaskChips.tsx` renders `task.labels` (max 3 + "+N" with `Tip`) on cards
    (`TaskCard`) and rows (`TaskListRow`).
  - Filter: `src/lib/taskFilters.ts` `UiFilters.label: string[] | 'none'` (URL `label=<id>,<id>` or `label=none`),
    `PARAMS` += `'label'`; `hasActiveFilters`, `toApiQuery`, `taskFilterParams` (`label` comma list);
    `src/lib/taskPages.ts` `onlyStatusFilter` also requires no `label`; `src/lib/projectTasks.ts`
    `moreFiltersCount`. `TaskFilterBar` + `BoardFilters`: "Labels" `MultiSelect` (with a "No labels" option),
    shown when the project has labels or the URL names one.
  - Task page: `components/task/PropertyCard/PropertyCard.tsx` "Labels" row with `ui/MultiSelect` (props
    `labels`, `onLabelsChange(ids)`), wired in `TaskDetail.tsx` (`PATCH {labelIds}`).
    `components/tasks/NewTaskForm/NewTaskForm.tsx`: optional Labels `MultiSelect` (`labelIds`).
  - `src/lib/activity.ts`: `label.created|updated|deleted` texts; `task.updated` with a `labels` diff
    ("added label X, removed Y").
  - `src/lib/webhooks.ts` `GROUP_OF`: `label` → 'Project'.

### Tests

- `db.test.ts`: `migration 0020_labels` (tables, unique NOCASE, cascade on task purge and label delete,
  template column default `[]`).
- New `packages/server/src/services/labels.test.ts` (setup like `documents.test.ts`): CRUD, case-insensitive
  uniqueness, 50-label cap, default colour, rename/colour emits, delete detaches + counts; task create/update
  with names/ids (replace, `[]`, no-op, unknown name message with available list, other project 409, 10 cap);
  template labels (save validation, applied on create, union + dedupe, deleted label skipped, rename-safe);
  filter `label` (`none`, any-of, combined with `priority` and `status`), `queryTasks` `labels` order.
- `app.test.ts`: label REST CRUD, `?label=` (+ 400 mixing `none`), PATCH `labelIds`.
- `mcp.test.ts`: tool list (34), `set_label` / `list_labels` / `delete_label`, `create_task labels`, unknown
  label `isError` text, `list_tasks label`, `register_agent labels`, `set_template labels`.
- Web: `lib/labels.test.ts`, `lib/taskFilters.test.ts` (`label` round trip, with `priority`),
  `lib/taskPages.test.ts`, `LabelsSection.test.tsx`, `TaskChips.test.tsx`, `PropertyCard.test.tsx`,
  `TemplateForm.test.tsx`, `api/invalidate.test.ts` (`label.changed`), `lib/activity.test.ts`.

### CONTRACT.md

REST rows (labels CRUD, task create/patch fields, `?label=`), "Task list filters" (`label`), "SSE"
(`label.changed` and its web invalidation), "Activity payloads" (`label.*`, `task.updated` labels diff,
`task.created labels`), "Task templates" (`labels`), "Bulk create" items, and a new `### Labels` section after
"Priority and WIP limit". No "Protocol versioning" change.

### Steps (AWM subtasks)

1. Migration `0020_labels` + Drizzle + db test.
2. Shared: palette, label schemas, task/template/filter/register fields, activity + event types.
3. `labels` service + wiring + `labels.test.ts`.
4. Tasks/templates integration (resolve, create/update/bulk, payloads, `queryTasks` enrichment, filter).
5. REST routes + MCP tools (`list_labels`, `set_label`, `delete_label`, task/template/list/register fields) +
   app/mcp tests.
6. Web: CSS palette tokens, `lib/labels`, queries/keys/invalidation, `LabelChip`, `LabelColorPicker`,
   Settings `LabelsSection`, template form.
7. Web: chips on card/row, `label` filter in List/Board, task page + New task multi-select, activity texts, tests.
8. CONTRACT.md.
9. `pnpm build && pnpm typecheck && pnpm test`, commit(s) `... [awm:-OmNV3FSHvU7]`, `add_links`.

---

## Task 3: Saved filter views

**AWM task:** `78waSQ9J6s4E` ("Zapisane widoki filtrów"). Commit suffix `[awm:78waSQ9J6s4E]`. Builds on Tasks 1-2:
the URL params List/Board use now include `priority`, `label` and `sort`.

### Spec (board text)

- Model: table `views` (project, name, `query` = filter params as JSON, `isDefault`); migration.
- REST: `GET/POST/PATCH/DELETE /api/projects/:id/views`; no MCP (views are for humans).
- UI: "Save view" button above the List/Board filters, list of views in the sidebar under the project, shortcut
  `v` → pick a view; the default view opens on entering the project; delete with confirmation.
- A view = the same URL with filters as today, so it stays shareable by link.

### Decisions

- **Decision:** A view also stores which tab it opens (`tab: 'board' | 'list'`, column `tab`), because the same
  params mean different things on Board (status ignored) and List. The view URL is
  `projectTabHref(projectId, tab) + '?' + params` — no view id in the URL; the UI recognises the active view by
  comparing the normalised current params + tab with each view (sorted keys, defaults dropped).
- **Decision:** `query` is a flat object of URL params (string values), keys limited to
  `VIEW_QUERY_KEYS = ['status', 'q', 'agent', 'milestone', 'priority', 'label', 'from', 'to', 'orphaned',
  'needsInput', 'archived', 'sort']` (`trash` is never stored). Unknown keys → 400. Values are not
  re-validated beyond `max(500)`: the web parser already ignores invalid values. A web test asserts that
  `VIEW_QUERY_KEYS` equals the web `PARAMS` list of `lib/taskFilters.ts` + `'sort'` handling, so a future filter
  cannot be silently dropped.
- **Decision:** At most one default per project: setting `isDefault: true` clears the previous default in the
  same transaction (enforced by a partial unique index too). `isDefault: false` on the default leaves the
  project without one.
- **Decision:** "Default view opens on entering the project" = when the user navigates **into** a project
  (`projectId` changes, or first load) and lands on the Board or List tab with **no** query string, the web
  replaces the URL with the default view's URL (`navigate(href, { replace: true })`), once per project entry.
  Clicking the Board/List tab later, or opening a URL with params (shared link), never redirects.
- **Decision:** Limits: name trimmed 1..60, unique per project case-insensitively; at most
  `MAX_VIEWS_PER_PROJECT = 50`.
- **Decision:** PATCH/DELETE are nested under the project as the spec lists them:
  `/api/projects/:id/views/:viewId` (404 when the view belongs to another project).
- **Decision:** Views write activity (`view.created|updated|deleted`, `taskId` null) like every other state
  change and emit `view.changed {projectId}`; they are ordinary webhook event types (no exclusion).

### Data model

Migration **`0021_views`**:

```sql
CREATE TABLE IF NOT EXISTS views (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE,
  tab TEXT NOT NULL DEFAULT 'board' CHECK (tab IN ('board', 'list')),
  query TEXT NOT NULL DEFAULT '{}',
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS views_project_name_uq ON views(project_id, name);
CREATE UNIQUE INDEX IF NOT EXISTS views_project_default_uq ON views(project_id) WHERE is_default = 1;
```

Drizzle `views`: `query: text('query', { mode: 'json' }).$type<ViewQuery>().notNull()`, `isDefault:
integer('is_default', { mode: 'boolean' }).notNull().default(false)`, `tab: text('tab', { enum: VIEW_TABS })`.

### Shared

```ts
export const VIEW_TABS = ['board', 'list'] as const;
export const ViewTabSchema = z.enum(VIEW_TABS);
export const VIEW_QUERY_KEYS = ['status', 'q', 'agent', 'milestone', 'priority', 'label', 'from', 'to', 'orphaned', 'needsInput', 'archived', 'sort'] as const;
export const ViewQuerySchema = z.partialRecord(z.enum(VIEW_QUERY_KEYS), z.string().max(500));
export type ViewQuery = z.infer<typeof ViewQuerySchema>;
export const MAX_VIEWS_PER_PROJECT = 50;
export const ViewName = z.string().trim().min(1).max(60);
export const SavedViewSchema = z.object({ id: Id, projectId: Id, name: z.string(), tab: ViewTabSchema, query: ViewQuerySchema, isDefault: z.boolean(), createdAt: Timestamp, updatedAt: Timestamp });
export type SavedView = z.infer<typeof SavedViewSchema>;
export const CreateViewInput = z.object({ name: ViewName, tab: ViewTabSchema, query: ViewQuerySchema, isDefault: z.boolean().optional() });
export const UpdateViewInput = z.object({ name: ViewName.optional(), tab: ViewTabSchema.optional(), query: ViewQuerySchema.optional(), isDefault: z.boolean().optional() });
```

`ACTIVITY_TYPES` + `'view.created'`, `'view.updated'`, `'view.deleted'`; `ServerEventSchema.type` + `'view.changed'`.

### Server

- `services/views.ts` — `createViewsService(ctx, { activity, projects })` (no agent touch: REST/UI only):

  | Function | Behaviour |
  |---|---|
  | `list(projectId): SavedView[]` | by name (case-insensitive); 404 unknown project. |
  | `mustGetIn(projectId, id)` | 404 when missing or of another project. |
  | `create(projectId, input, actor)` | 409 taken name / 50 cap; `isDefault` clears the old default first. `view.created {name, tab, isDefault}`. |
  | `update(projectId, id, input, actor)` | diff `name`, `tab`, `query` (deep-equal on sorted entries), `isDefault`; no-op writes nothing; `view.updated {name, changed}`. |
  | `delete(projectId, id, actor)` | hard delete; `view.deleted {name}`. |

  Every write emits `view.changed {projectId}`. Wire in `services/index.ts` (after `projects`), export the type.
- REST (`packages/server/src/http/routes/projects.ts`): `GET /:id/views` → `SavedView[]`; `POST /:id/views`
  (`CreateViewInput`) → 201; `PATCH /:id/views/:viewId` (`UpdateViewInput`) → `SavedView`;
  `DELETE /:id/views/:viewId` → 204. 400 invalid (unknown query key), 404, 409.
- No MCP tool; the MCP tool list stays at 34.

### Web

- `src/lib/views.ts` (+ test): `viewQueryFrom(params: URLSearchParams): ViewQuery` (whitelisted keys, non-empty
  values, sorted), `viewHref(projectId, view)`, `sameView(view, tab, params)`, `matchingView(views, tab,
  params)`, `defaultViewRedirect(views, { tab, search })` → href | null. Test pins `VIEW_QUERY_KEYS` against the
  `lib/taskFilters.ts` param list (export it as `FILTER_PARAMS`).
- Queries: `keys.views(projectId) = ['views', projectId]`; `src/api/queries/views.ts` (`useViews(projectId,
  {enabled})`, `useCreateView`, `useUpdateView`, `useDeleteView`); `invalidate.ts` `view.changed` →
  `keys.views`.
- Components:
  - `components/views/ViewBar/` (+ test): a row rendered **above** the filters by `ListPage` and `BoardPage`:
    the active view's name (if the URL matches one), a "Save view" `ui/Button` opening
    `components/views/SaveViewDialog/` (`ui/Dialog`: name `Input`, "Open by default" `ui/Toggle`, saves the
    current tab + `viewQueryFrom(searchParams)`; 409 shown via `MutationError`), and, while a view is active, a
    `ui/Popover` menu: Rename, Set / Unset default, Delete (via `useConfirm`: "Delete view X?").
  - `components/views/ViewPicker/` (+ test): `ui/Dialog` with a filter `Input` and the views as buttons
    (ArrowUp/Down + Enter, click); navigates to `viewHref`. Opened by `v`.
  - Sidebar: `components/shell/Sidebar/Sidebar.tsx` gets optional prop `views?: { projectId: string; items:
    { id: string; name: string; href: string; isDefault: boolean; active: boolean }[] }`, rendered as an
    indented `<ul>` under the active project's row (`navItemVariants` small, "default" muted suffix);
    `components/shell/AppShell/AppShell.tsx` fetches `useViews(activeProjectId, { enabled: !!activeProjectId })`
    (`projectIdFromPath(pathname)`) and passes it to `Sidebar` and `MobileNavSheet`.
  - `components/shell/ProjectLayout/ProjectLayout.tsx`: `useHotkeys({ v: openPicker })` (all project tabs) and
    the default-view redirect (a `useRef` holding the last projectId the redirect ran for; runs once views
    load).
  - `src/lib/shortcuts.ts`: `SHORTCUTS` + `{ keys: ['v'], action: 'Pick a saved view', where: 'Project tabs' }`;
    `LIST_SHORTCUTS` + `{ keys: ['v'], label: 'views' }`.
  - `src/lib/activity.ts`: `view.*` texts; `src/lib/webhooks.ts` `GROUP_OF`: `view` → 'Project'.

### Tests

- `db.test.ts`: `migration 0021_views` (partial unique default index rejects a second default row).
- New `packages/server/src/services/views.test.ts`: CRUD, NOCASE uniqueness, cap, default switching (old one
  cleared, one transaction), no-op update, other-project 404, activity + `view.changed`.
- `app.test.ts`: REST CRUD, 400 unknown query key, nested 404.
- `mcp.test.ts`: unchanged tool list (34) — assert no view tool exists.
- Web: `lib/views.test.ts` (normalisation, matching, redirect rules, key pin), `ViewBar.test.tsx`,
  `ViewPicker.test.tsx`, `SaveViewDialog` render test, `Sidebar.test.tsx` (views under the active project),
  `api/invalidate.test.ts` (`view.changed`), `lib/shortcuts.test.ts` if it pins `SHORTCUTS`.

### CONTRACT.md

REST rows, "SSE" (`view.changed` → `['views', projectId]`), "Activity payloads" (`view.*`), the web URL-state
paragraph under "Task list filters" (views store these params), a new `### Saved views` section (rules above,
including the default-view redirect and the localStorage-free design), and the browser-local keys note in "SSE"
stays unchanged (views live on the server).

### Steps (AWM subtasks)

1. Migration `0021_views` + Drizzle + db test.
2. Shared view schemas, activity/event types.
3. `views` service + wiring + `views.test.ts`.
4. REST routes + app tests.
5. Web: `lib/views`, queries/keys/invalidation, `ViewBar` + `SaveViewDialog` on List and Board.
6. Web: sidebar views, `ViewPicker` + `v` hotkey, default-view redirect, delete confirmation, activity texts, tests.
7. CONTRACT.md.
8. `pnpm build && pnpm typecheck && pnpm test`, commit(s) `... [awm:78waSQ9J6s4E]`, `add_links`.

---

## Task 4: Graph tab (blockedBy dependency graph)

**AWM task:** `IGnIqm9NPkf6` ("Zakładka Graph: graf zależności blockedBy"). Commit suffix `[awm:IGnIqm9NPkf6]`.
Web only; no migration, no server change (unless a bug is found), no MCP change.

### Spec (board text)

- New project tab `/projects/:id/graph` with a DAG of tasks linked by `blockedBy`.
- Layered layout (own simple topological algorithm, or a web-only lib like dagre; no runtime deps on server).
- Node colour by status, outline for orphaned / needs input, critical path (longest chain of unfinished tasks)
  bold.
- Click → task page; drag an edge from node to node → `blockedBy` (with confirmation; server rejects cycles).
- Milestone filter and hide `done`.
- Data: `GET /api/projects/:id/tasks` (`blockedBy` in the list is enough).
- shadcn/Radix for the surrounding UI, SVG for the graph.

### Decisions

- **Decision:** Own algorithm, no new dependency: (1) layers by longest path from sources with Kahn's
  topological order (prerequisites on the left, dependents on the right); (2) in-layer order by the barycenter
  heuristic, 4 alternating down/up sweeps, ties by board `position`; (3) fixed geometry: node 208×56 px,
  layer gap 96 px, row gap 16 px; edges are cubic Béziers from the right side of the prerequisite to the left
  side of the dependent (no dummy nodes for long edges). Should a cycle ever reach the client, Kahn leaves its
  nodes unplaced: they go to layer 0 and their edges are drawn dashed (defensive; the server forbids cycles).
- **Decision:** Which tasks: the live, non-archived tasks of the project (`useTasks(projectId, { milestone })`
  → `GET /api/projects/:id/tasks?milestone=<id>|none`). "Hide done" is client-side and **on by default**
  (URL `?done=1` shows them). Edges whose other end is not in the visible set are not drawn; a node with such
  hidden edges shows a small "+N" marker with a `Tip` ("2 dependencies outside this view").
- **Decision:** Tasks with no edges at all are shown in a separate "Unlinked tasks" `ui/Card` list below the
  graph (links to the task page) instead of cluttering layer 0; a "Show unlinked" toggle is not needed.
- **Decision:** Critical path = the longest chain (by node count) over **unfinished** visible tasks (status ≠
  `done`) and the edges between them; ties broken by the smaller board position of the chain's first node.
  Its nodes get `font-semibold` + 2px border, its edges `stroke-width: 2.5`; other edges 1.25.
- **Decision:** Colours: node fill/border from `STATUS_STYLE` in `src/lib/status.ts` (todo grey, in_progress
  accent, blocked amber, done green); outline (`stroke-dasharray`, 2px, offset ring): orphaned = red dashed,
  needs input (`openQuestions > 0`) = purple solid; both → purple solid + red dashed outer ring. Legend in the
  toolbar.
- **Decision:** Edge creation direction: drag **from the prerequisite** (handle on the node's right edge) **to
  the dependent**. Drop → `ConfirmDialog` "Make '#B Title B' wait for '#A Title A'?" → `PATCH /api/tasks/B
  {blockedBy: [...B.blockedBy, A]}` via `useUpdateTask`. Client pre-checks (pure helper, no request): same node,
  existing edge, B already at `MAX_DEPENDENCIES` (20), or a path B → … → A exists (would close a cycle) →
  inline message instead of the dialog. The server stays the authority (409 cycle message shown via
  `MutationError`). Edge deletion is out of scope (the task page edits `blockedBy`).
- **Decision:** Tab order: Board · List · **Graph** · Milestones · Timeline · Metrics · Notes · Settings.
- **Decision:** No zoom/pan library: the SVG sits in an `overflow-auto` container sized to the layout's
  bounding box; clicking a node (or Enter on it — nodes are `<a>` elements inside the SVG, focusable) opens the
  task page (`taskHref`).

### Files

- `src/lib/graphLayout.ts` (+ `graphLayout.test.ts`), pure:
  ```ts
  export interface GraphNode { id: string; task: TaskWithCounts; layer: number; order: number; x: number; y: number; critical: boolean; hiddenEdges: number }
  export interface GraphEdge { from: string; to: string; critical: boolean; path: string; broken: boolean }
  export interface GraphLayout { nodes: GraphNode[]; edges: GraphEdge[]; unlinked: TaskWithCounts[]; width: number; height: number }
  export function buildGraph(tasks: readonly TaskWithCounts[], opts: { showDone: boolean }): { nodes: TaskWithCounts[]; edges: Array<[from: string, to: string]>; hidden: Map<string, number>; unlinked: TaskWithCounts[] };
  export function assignLayers(ids: readonly string[], edges: ReadonlyArray<[string, string]>): { layer: Map<string, number>; cyclic: Set<string> };
  export function orderLayers(layers: string[][], edges: ReadonlyArray<[string, string]>, position: Map<string, number>, sweeps?: number): string[][];
  export function criticalPath(tasks: readonly TaskWithCounts[], edges: ReadonlyArray<[string, string]>): { nodes: Set<string>; edges: Set<string> };
  export function layoutGraph(tasks: readonly TaskWithCounts[], opts: { showDone: boolean }): GraphLayout;
  export function connectProblem(from: string, to: string, tasks: readonly TaskWithCounts[]): string | null; // null = OK to ask
  ```
- `src/lib/nav.ts`: `ProjectTab` + `'graph'`, `PROJECT_TABS` entry `{ id: 'graph', label: 'Graph', segment:
  'graph' }` after List (`activeProjectTab` works via `TAB_BY_SEGMENT`); `nav.test.ts` updated.
- `src/App.tsx`: lazy `GraphPage` + `<Route path="graph" element={page(<GraphPage />)} />` inside the project
  layout.
- `src/pages/project/GraphPage/` (`GraphPage.tsx`, `index.ts`, `GraphPage.test.tsx`): reads `useProjectLayout`,
  URL state (`milestone`, `done`) via `useSearchParams`, `useTasks`, `useMilestones`; renders `GraphToolbar`,
  `DependencyGraph`, the unlinked list, loading / empty ("No dependencies yet: add blockedBy on a task, or drag
  from one node to another") / error states.
- `src/components/graph/GraphToolbar/` (+ test): milestone `ui/Select` (All / No milestone / each), "Show done"
  `ui/Toggle`, legend (status dots, outlines, critical path), counts.
- `src/components/graph/DependencyGraph/` (`DependencyGraph.tsx`, `useEdgeDrag.ts`, `index.ts`, test): the
  `<svg role="img" aria-label="Dependency graph">` with `<defs>` arrow marker, edges, nodes; drag state
  (pointerdown on a node's handle → temporary line following the pointer → pointerup over a node →
  `connectProblem` → confirm); `onConnect(from, to)` prop so the page owns the mutation.
- `src/components/graph/GraphNode/` (+ test): an SVG `<a href>` wrapping a `<rect>` + the title text (clipped
  to fit; the full text goes in `aria-label="#<id> <title> (<status>)"`, never a DOM `title=` attribute, per
  noLegacy), status text, critical styling, outlines, "+N" marker, and the drag handle (`<circle>` with
  `aria-label="Drag to make another task wait for this one"`).
- No changes to `api/keys.ts` (the graph uses `useTasks`, whose key extends `keys.tasks(projectId)`, so
  `task.changed` refreshes it) — note this in CONTRACT's web-keys paragraph.

### Tests

- `src/lib/graphLayout.test.ts`: layering of a chain/diamond/forest, barycenter reduces crossings on a known
  case, hide-done removes nodes and their edges, hidden-edge counts, unlinked separation, critical path (chain
  vs. branch, ties by position, done nodes excluded), cycle fallback (no infinite loop, `broken` edges),
  `connectProblem` (self, duplicate, 20 cap, cycle).
- `src/lib/nav.test.ts` (graph tab), `components/shell/ProjectTabs/ProjectTabs.test.tsx` (tab present).
- `GraphPage.test.tsx`, `GraphToolbar.test.tsx`, `GraphNode.test.tsx`, `DependencyGraph.test.tsx` via
  `renderStatic` (nodes as links with `aria-label`, critical class on the chain, legend).

### CONTRACT.md

Web-only addition: in the "Task list filters" web paragraph (or a short `### Graph tab` section under
"Dependencies"): the tab, its URL params (`milestone`, `done=1`), that it reads `GET /api/projects/:id/tasks`
(live, non-archived) and writes edges only through `PATCH /api/tasks/:id {blockedBy}` (cycle 409 as in
"Dependencies"). No API change.

### Steps (AWM subtasks)

1. `lib/graphLayout.ts` (layers, ordering, geometry, critical path, connect checks) + tests.
2. Route + tab (`nav.ts`, `App.tsx`, `ProjectTabs` test).
3. `GraphNode`, `DependencyGraph` (SVG render, click-through) + tests.
4. `GraphToolbar` (milestone filter, show done, legend) + `GraphPage` with unlinked list and states.
5. Drag-to-connect (`useEdgeDrag`, confirmation, PATCH, error display) + tests.
6. CONTRACT.md note.
7. `pnpm build && pnpm typecheck && pnpm test`, commit(s) `... [awm:IGnIqm9NPkf6]`, `add_links`.

---

## Task 5: Protocol v16 (priority, WIP warning, labels) and plugin 0.23.0

**AWM task:** created by the orchestrator for this step (pass its id to the implementer); commit suffix
`[awm:<that id>]`. Runs after Tasks 1-4 are committed. No migration, no API change.

### What agents must learn (agent behaviour changes → bump)

- `claimableTasks` (and the plugin's open-task list) are ordered by priority: pick the highest-priority ready
  task first (own tasks still come first).
- `create_task` / `create_tasks` / `update_task` take `priority` (`p0` urgent .. `p3` low, default `p2`): set it
  when the user states urgency; do not inflate it.
- `claim_task` may return `wipWarning` (more `in_progress` tasks than the project's WIP limit): finish or
  `release_task` one before claiming more; tell the user if you cannot.
- `register_agent` returns `labels` (the project's label names): pass matching ones as `labels` to
  `create_task` / `update_task`; never invent labels (unknown names fail; `set_label` only when the user asks).

### Changes

- `packages/shared/src/index.ts`: `AWM_PROTOCOL_VERSION = 16`.
- `packages/server/src/mcp/server.ts` `MCP_INSTRUCTIONS`: step 2 gets one sentence on priority order + `priority`
  on create and one on `labels` from `register_agent`; a new step 13 "WIP: if claim_task returns wipWarning,
  finish or release_task a task before claiming more (it never blocks)". Keep wording tight; first line stays
  `AWM agent protocol v${AWM_PROTOCOL_VERSION}.`
- `packages/server/src/cli/claude-md-block.ts`: same content in steps 2 and a new step 15.
- `plugin/hooks/scripts/lib.mjs`: `PROTOCOL_VERSION = 16`; `protocolLines()` step 2 and a new step 14 mirroring
  the above; new `labelsLine(labels, max = 10)` → `Labels: a, b — create_task labels: ["<name>"] tags a task.`
  (empty → `''`).
- `plugin/hooks/scripts/session-start.mjs`: fetch `GET /api/projects/:id/labels` (in the same settled batch as
  templates; failure = no line) and print `labelsLine` after the templates line; open-task lines sorted by
  priority then position (own tasks first is not applicable there) and prefixed with `[p0]` / `[p1]` for urgent
  / high tasks (`- [todo] [p0] Title (1/3) #id`).
- `plugin/skills/awm-start/SKILL.md` (pick by priority; handle `wipWarning`), `plugin/skills/awm-plan/SKILL.md`
  (`priority` + `labels` in `create_task(s)` when they fit), `protocolVersion` `16` in both;
  `plugin/skills/awm-update/SKILL.md` only if its text names the version.
- Plugin version **0.23.0** in `plugin/package.json`, `plugin/.claude-plugin/plugin.json`,
  `.claude-plugin/marketplace.json` (kept equal).
- `README.md` "Agent protocol" section: mirror the CLAUDE.md block changes; `protocolVersion` `16`.
- `packages/server/src/protocol.test.ts`: add `FINGERPRINTS[16]` with the sha256 of the new `claudeMdBlock`,
  `mcpInstructions`, `pluginProtocolLines` (compute with the test's own `sha256`, CRLF-normalised; keep entry 15
  as is).
- `packages/server/src/mcp/mcp.test.ts`: instruction assertions for the new sentences (`wipWarning`,
  `priority`, `labels`).
- `plugin/test/hooks.test.mjs`: `labelsLine`, session-start labels line and `[p0]` prefix / priority order;
  existing version-relative assertions keep working.
- `docs/CONTRACT.md` "Protocol versioning": "currently **16**", `awm --version` example, and a new table row:
  `| 16 | Priority, WIP and labels: claimableTasks ordered by priority (own first); agents set priority (p0..p3,
  default p2) and labels (names from register_agent labels; never invented) on create_task(s) / update_task;
  claim_task may return wipWarning (finish or release before claiming more; never blocks). MCP instructions
  step 2 + 13, CLAUDE.md step 2 + 15, plugin protocol step 2 + 14; SessionStart lists label names and marks
  p0/p1 tasks. Plugin 0.23.0. |`
- Before merging (orchestrator, per memory "protocol version races"): re-check `origin/main` for a concurrent
  bump to 16 / plugin 0.23.0 and renumber if taken.

### Tests

- `pnpm test` covers `protocol.test.ts` (fingerprints, plugin constant = shared constant, every text names
  `protocolVersion` 16), `mcp.test.ts`, `plugin/test/*.test.mjs`, `init.test.ts` (CLAUDE.md marker
  `protocol=16`).

### Steps (AWM subtasks)

1. Bump `AWM_PROTOCOL_VERSION` and plugin `PROTOCOL_VERSION` to 16.
2. Update `MCP_INSTRUCTIONS`, CLAUDE.md block, `protocolLines()`, README "Agent protocol".
3. Plugin SessionStart: labels line, priority order + `[p0]/[p1]` prefixes; skills `awm-start` / `awm-plan`.
4. Plugin version 0.23.0 (three files).
5. Fingerprints for v16 in `protocol.test.ts`; mcp/plugin test assertions.
6. CONTRACT "Protocol versioning" (current version + row 16).
7. `pnpm build && pnpm typecheck && pnpm test`, commit `... [awm:<id>]`, `add_links`.
