# Plan: task-templates [MCP]

> **task-templates** [MCP] — Named subtask templates per project (e.g. `feature` → implement, tests,
> docs, typecheck). `create_task(template?: string)` expands it; templates manageable in the UI
> and via MCP.

## 1. Problem

Every `create_task` call spells out its plan from scratch (`CreateTaskInput.subtasks`, `packages/shared/src/index.ts`; expanded in `tasks.create`, `packages/server/src/services/tasks.ts`). Recurring finishing steps (tests, docs, typecheck) get forgotten or phrased differently by each agent/session, so plans across tasks are inconsistent and the UI's progress bars mean different things. There is no per-project place to store a standard step list, and neither MCP (`packages/server/src/mcp/tools.ts`) nor the UI (`NewTaskForm` in `packages/web/src/pages/ProjectPage.tsx`) can reuse one.

## 2. Scope

In:
- Per-project named templates: `name`, optional `description`, ordered step titles.
- `create_task` / `POST /api/tasks` accept `template?: string` (by name, case-insensitive); steps are **copied** into subtasks at creation (snapshot).
- Template CRUD: service + REST (UI, by id) + MCP (`list_templates`, `set_template` upsert, `delete_template`, by name).
- `register_agent` result lists template names; SessionStart hook shows them.
- UI: template picker + preview in "New task"; "Templates" modal to create/edit/delete.
- Activity + SSE for template changes.

Out (non-goals):
- Global / cross-project or built-in seeded templates.
- Placeholders/variables in step titles, nested templates, per-step notes/status defaults.
- Template defaults for task title/description/status.
- Linking tasks to their template (no `tasks.template_id`); re-applying an edited template to existing tasks.
- Applying a template to an existing task (agents can use `add_subtasks`).
- Dedupe between explicit `subtasks` and template steps.

## 3. Data model

New table (Drizzle in `packages/server/src/db/schema.ts` + DDL in `migrations.ts`):

| Column | Type | Notes |
|---|---|---|
| `id` | TEXT PK | nanoid |
| `project_id` | TEXT NOT NULL | `REFERENCES projects(id) ON DELETE CASCADE` |
| `name` | TEXT NOT NULL `COLLATE NOCASE` | unique per project |
| `description` | TEXT | nullable |
| `subtasks` | TEXT NOT NULL DEFAULT `'[]'` | JSON `string[]`; Drizzle `text('subtasks', { mode: 'json' }).$type<string[]>()` |
| `created_at` / `updated_at` | TEXT NOT NULL | ISO-8601 |

Index: `CREATE UNIQUE INDEX task_templates_project_name_uq ON task_templates(project_id, name)` (inherits NOCASE).

Migration: append `{ id: '0001_task_templates', sql: 'CREATE TABLE IF NOT EXISTS task_templates ...; CREATE UNIQUE INDEX IF NOT EXISTS ...' }` to `MIGRATIONS`. Additive only; existing DBs migrate via `runMigrations` on `serve` / `migrate`. No backfill (no existing rows). `activity.type` has no CHECK in the DDL, so new activity types need no migration.

`@awm/shared` additions:

| Symbol | Definition |
|---|---|
| `TemplateName` | `z.string().trim().min(1).max(50)` |
| `TemplateSteps` | `z.array(z.string().trim().min(1).max(300)).min(1).max(50)` |
| `TaskTemplateSchema` / `TaskTemplate` | `{ id, projectId, name, description: string \| null, subtasks: string[], createdAt, updatedAt }` |
| `CreateTemplateInput` | `{ name: TemplateName, description?: string (max 2000), subtasks: TemplateSteps }` |
| `UpdateTemplateInput` | `{ name?, description?: string \| null, subtasks? }` |
| `SetTemplateInput` (MCP upsert) | `CreateTemplateInput.extend({ projectId: Id })`; `description` omitted = keep, `null` = clear |
| `CreateTaskInput` (changed) | `+ template: TemplateName.optional()` |
| `ACTIVITY_TYPES` (changed) | `+ 'template.created' \| 'template.updated' \| 'template.deleted'` |
| `ServerEventSchema.type` (changed) | `+ 'template.changed'` |

## 4. Services

New `packages/server/src/services/templates.ts`, `createTemplatesService(ctx, { activity, agents, projects })`, wired in `services/index.ts` **before** `tasks` (tasks gets a `templates` dep). New read helper `templateNamesOf(db, projectId): string[]` in `services/task-queries.ts` so `agents.register` can use it without a service cycle (agents is built before templates).

| Function | Behaviour / invariants |
|---|---|
| `list(projectId): TaskTemplate[]` | `projects.mustGet`; ordered by name. |
| `get(id)` / `mustGet(id)` | `NotFoundError('Template', id)`. |
| `getByName(projectId, name): TaskTemplate \| null` | NOCASE lookup. |
| `mustGetByName(projectId, name)` | `NotFoundError`, message `Template not found: <name> (available: a, b)` or `(none defined)`, so an LLM can self-correct. |
| `create(projectId, input, actor?)` | In `ctx.mutate`: project exists; name free, else `ConflictError('Template name already exists: <name>')`. Activity `template.created {name, stepCount}`. Emit `template.changed`. |
| `update(id, input, actor?)` | Diff fields; rename conflict → `ConflictError`; no-op → no activity/event. Activity `template.updated {name, changed: string[]}`. Emit `template.changed`. |
| `upsertByName(input: SetTemplateInput, actor?): { template, created: boolean }` | One `mutate`: `getByName` → `update` or `create` (nested savepoint). |
| `delete(id, actor?)` / `deleteByName(projectId, name, actor?)` | Hard delete. Activity `template.deleted {name}`. Emit `template.changed`. Tasks untouched. |

All mutations `touch(actor)` after commit (same pattern as the tasks service). Template activity rows have `taskId = null`, `subtaskId = null`.

Changed:

| Function | Change |
|---|---|
| `tasks.create(input, actor)` | Inside the existing `mutate`: if `input.template`, `templates.mustGetByName(projectId, template)` (read in the same IMMEDIATE txn, so a concurrent edit is never half-seen). Titles = `[...(input.subtasks ?? []), ...template.subtasks]`. `task.created` payload `{title, subtaskCount, template}` (`template` key only when used; canonical stored name). Unknown template throws before any insert: nothing written, nothing emitted. |
| `agents.register` | `RegisterResult` gains `templates: string[]` (via `templateNamesOf`). |

Concurrency: name uniqueness is checked inside the IMMEDIATE transaction and backed by the unique index (a `SQLITE_CONSTRAINT_UNIQUE` from another process is mapped to `ConflictError`). Two agents calling `set_template` for the same name: last writer wins.

## 5. MCP tools

| Tool | Status | Purpose | Args | Result | Errors |
|---|---|---|---|---|---|
| `list_templates` | new | Show the project's subtask templates. | `projectId`, `agentId?` | `{ templates: [{ name, description, subtasks }] }` (no ids/timestamps) | unknown project |
| `set_template` | new | Create or replace a template by name. | `projectId`, `name`, `subtasks` (titles, 1–50), `description?`, `agentId?` | `{ name, subtasks, created }` | unknown project, invalid input |
| `delete_template` | new | Delete a template by name (existing tasks unchanged). | `projectId`, `name`, `agentId?` | `{ deleted: name }` | unknown template |
| `create_task` | **changed** | + expand a template. | `+ template?` (describe: "Template name; its steps are appended after your own subtasks.") | unchanged (TaskDetail, activity trimmed) | `+` unknown template (message lists available names) |
| `register_agent` | **changed** | + template discovery. | unchanged | `+ templates: string[]` (names only) | unchanged |

`MCP_INSTRUCTIONS` (`mcp/server.ts`), append to step 2: `If register_agent returns templates, pass template: "<name>" to create_task to add that standard step list after your own subtasks (list_templates shows the steps).`

CLAUDE.md block (`packages/server/src/cli/claude-md-block.ts`), replace item 2 with:

```
2. Before working, either pick an open task from the `register_agent` result or call `create_task` with a short `subtasks` plan (one subtask per concrete step). If `register_agent` lists `templates`, add `template: "<name>"` to `create_task` to append that project's standard steps (e.g. tests, docs) after your own subtasks.
```

`awm init <repo>` already replaces the block between the markers in place (covered by `init.test.ts`); re-run it on existing projects. README "Agent protocol" item 2 gets the same sentence.

## 6. REST & SSE

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/projects/:id/templates` | — | `TaskTemplate[]` by name; 404 unknown project |
| POST | `/api/projects/:id/templates` | `CreateTemplateInput` | `TaskTemplate` 201; 409 duplicate name; 404 project |
| PATCH | `/api/templates/:id` | `UpdateTemplateInput` | `TaskTemplate`; 409 rename conflict; 404 |
| DELETE | `/api/templates/:id` | — | 204; 404 |
| POST | `/api/tasks` (changed) | `CreateTaskInput` + `template?` | `TaskDetail` 201; 404 unknown template |

New router `http/routes/templates.ts` mounted at `/api/templates` in `app.ts`; project-scoped routes added to `projectRoutes`. All honour `x-awm-agent-id` via `actorFrom`. CONTRACT "Errors" line gains 409 (already emitted by `onError`).

SSE: new `ServerEvent` type `template.changed` `{ projectId }`.

| Event | Web invalidation |
|---|---|
| `template.changed` | `['templates', projectId]` |
| `activity.added` (template.*) | unchanged: `['activity', projectId]` |

CONTRACT activity payloads: `template.created {name, stepCount}`, `template.updated {name, changed}`, `template.deleted {name}`, `task.created {title, subtaskCount, template?}`.

## 7. Claude Code plugin

| File | Change |
|---|---|
| `hooks/scripts/capture-state.mjs` | **No code change.** `TOOL_RE` already matches the new tools; they are not in `TASK_TOOLS` and their results carry no `id`/`title`, so the current task is untouched; `args.agentId` capture still applies. `create_task` result shape is unchanged. |
| `hooks/scripts/session-start.mjs` | After loading tasks, `GET /api/projects/:id/templates` (`.catch(() => [])`); when non-empty add the line `Templates: feature, bugfix — create_task template: "<name>" appends their steps.` (max 10 names, then `…`). PROTOCOL line 2 → `2. Pick an open task (update_task assignedAgentId) or create_task with a short "subtasks" plan (+ template: "<name>" if one fits).` |
| `skills/awm-plan/SKILL.md` | Step 4: if the project has templates (register result / session context) and one fits, pass `template` and put only task-specific steps in `subtasks` (template steps come after; the 3–12 count includes them). Mention `list_templates` to inspect steps; call `set_template` only when the user asks to define one. |
| `skills/awm-start/SKILL.md` | Step 2: if `templates` is non-empty, show the names in one line. "New work" hand-off unchanged. |
| `plugin/README.md` | SessionStart row mentions the templates line; `awm-plan` bullet mentions `template`. |
| `test/hooks.test.mjs` | Fake server gets `/api/projects/:id/templates`; new cases in §10. |
| `hooks/hooks.json`, `.mcp.json` | No change. Hook script edits apply immediately; skill edits need `/reload-plugins` or a new session; new MCP tools need `/mcp` reconnect. |
| `plugin/.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json` | Version `0.1.0` → `0.2.0`. |

## 8. Web UI

| Where | Change |
|---|---|
| `api/keys.ts` | `templates: (projectId) => ['templates', projectId]` |
| `api/queries.ts` | `useTemplates(projectId)`, `useCreateTemplate(projectId)`, `useUpdateTemplate()`, `useDeleteTemplate()`; mutations invalidate `templates` + `activity`. `useCreateTask` input gains `template`. |
| `api/invalidate.ts` | `case 'template.changed'`. |
| `pages/ProjectPage.tsx` `NewTaskForm` | `<select>` "Template" (None + names), shown only when templates exist; read-only muted preview of its steps under the subtasks textarea ("+ N template steps"); sends `template`. 404 shown inline via `create.error`. |
| `pages/ProjectPage.tsx` header | "Templates" button next to "New task" opens `TemplatesModal`. |
| new `components/TemplatesModal.tsx` | List (name, description, step count); "New template"; row click opens inline `TemplateForm` (name, description, steps one per line via `splitLines`, max 50); Delete with `confirm()`; 409 shown under the name field. Reuses `Modal` and `lib/ui` classes. |
| `components/ActivityTimeline.tsx` `describeActivity` | Cases `template.created` → `created template "x"`, `template.updated` → `updated template "x" (fields)`, `template.deleted` → `deleted template "x"`; `task.created` appends ` from template "x"` when present. (The switch is exhaustive; typecheck fails without the new cases.) |

UX: Enter submits, Esc closes (existing `Modal`). No new route.

## 9. Status rules / edge cases

| Case | Behaviour |
|---|---|
| Expanded steps | Always `todo`; task status from `input.status` (default `todo`); no parent promotion at create (as today). |
| `create_task` with `status: "done"` + template | Allowed; the existing open-subtasks warning applies. |
| Template edited / renamed / deleted after use | Existing tasks unchanged (snapshot); their `task.created` activity keeps the old name. |
| Unknown / mistyped template name | `NotFoundError` with available names; task not created. |
| Name case | `Feature` == `feature` for lookup and uniqueness; stored as first written. |
| Explicit `subtasks` duplicate a template step | Both kept (no dedupe); `sync_subtasks` already matches duplicate titles in order. |
| Step count | Explicit ≤ 100 + template ≤ 50 → at most 150 subtasks per create; no combined cap. |
| UI-originated changes | `agentId = null`, shown as "you (UI)". |
| Agents disappearing | Templates are project-owned, not agent-owned; no effect. |
| Concurrent `set_template` | Last writer wins inside the IMMEDIATE txn. |
| Deletes | Hard delete; tasks/activity untouched. Projects are not deletable today (FK cascade is future-proofing). |

## 10. Tests

`packages/server/src/services/services.test.ts` — `describe('templates')`:
- `create/list/update/delete record template.* activity and emit template.changed after commit`
- `names are unique per project case-insensitively (ConflictError); same name allowed in another project`
- `update with no changes writes no activity and emits nothing`
- `upsertByName creates, then replaces steps/description and reports created=false`
- `tasks.create with template: explicit subtasks first, then template steps, positions 1..n, all todo`
- `tasks.create with unknown template throws NotFoundError listing available names, writes and emits nothing`
- `task.created payload carries the canonical template name`
- `editing or deleting a template leaves tasks created from it unchanged`
- `register returns template names sorted`

`packages/server/src/db/db.test.ts`:
- `migration 0001 adds task_templates to a DB that only has 0000 and keeps existing rows`

`packages/server/src/mcp/mcp.test.ts`:
- `exposes the server instructions and 13 tools` (updated list)
- `templates: set_template upserts, list_templates shows steps, create_task expands, delete_template removes`
- `register_agent returns templates`
- `create_task / delete_template with unknown template return isError`

`packages/server/src/http/app.test.ts`:
- `templates CRUD: 201, 409 duplicate, PATCH rename conflict 409, DELETE 204, 404 unknown`
- `POST /api/tasks with template expands steps; unknown template 404`

`packages/server/src/cli/init.test.ts`:
- extend the existing block assertion: block contains `template:`.

`plugin/test/hooks.test.mjs`:
- `session-start lists template names when the project has templates`
- `session-start omits the templates line when there are none or the request fails`
- `capture-state ignores set_template / list_templates results (current task unchanged)`

Manual UI checklist:
- [ ] Templates modal: create, edit steps, rename to an existing name (409 shown), delete with confirm.
- [ ] New task form: picker hidden without templates; preview follows the selection; created task shows explicit steps, then template steps.
- [ ] Agent `set_template` from a session → modal and picker update live (SSE).
- [ ] Timeline shows template activity and "from template" on task creation.
- [ ] Dark mode renders the modal correctly.

## 11. Implementation steps

| # | Step | Size |
|---|---|---|
| 1 | shared: `TemplateName`, `TemplateSteps`, `TaskTemplateSchema`, `Create/Update/SetTemplateInput`, `CreateTaskInput.template`, activity types, `template.changed` | S |
| 2 | db: Drizzle table + migration `0001_task_templates` + migration test | S |
| 3 | services: `templates.ts`, `templateNamesOf`, wiring in `index.ts`; service tests | M |
| 4 | services: `tasks.create` expansion, `agents.register` `templates`; tests | S |
| 5 | http: template routes, `POST /api/tasks` template; app tests | S |
| 6 | mcp: `list_templates`, `set_template`, `delete_template`, `create_task.template`, register result, `MCP_INSTRUCTIONS`; mcp tests | M |
| 7 | cli: `claude-md-block.ts` item 2; init test assertion | S |
| 8 | plugin: session-start templates line + protocol line, skills, README, tests, version 0.2.0 | S |
| 9 | web: keys / queries / invalidate, `ActivityTimeline` cases | S |
| 10 | web: `NewTaskForm` picker + preview | S |
| 11 | web: `TemplatesModal` CRUD | M |
| 12 | docs: CONTRACT (REST rows, 409, SSE type + invalidation, activity payloads), README (MCP tools table, agent protocol, data model) | S |

Run `pnpm test` and `pnpm typecheck` before each commit.

## 12. Open questions

| # | Question | Proposed default |
|---|---|---|
| 1 | Order when both `subtasks` and `template` are given: explicit first, template first, or a placeholder step? | Explicit `subtasks` first, template steps appended (templates are typically generic trailing steps: tests, docs, typecheck). |
| 2 | Project-scoped only, or also global templates shared by all projects? | Project-scoped only; copy via `set_template`. |
| 3 | Seed built-in templates (e.g. `feature`, `bugfix`) on project creation? | No seeding. |
| 4 | `register_agent` exposes names only or full templates (with steps)? | Names only (token-cheap); `list_templates` for steps. |
| 5 | Template name rules: free text (1–50, trimmed, case-insensitive) or a slug regex? | Free text, case-insensitive. |
| 6 | May agents delete templates via MCP, or only the UI? | Allow `delete_template` (catalog says "manageable via MCP"). |
| 7 | Persist the template on the task (`tasks.template_name`) for a badge/filter? | No; activity payload only. |
| 8 | New SSE type `template.changed` vs reusing `project.changed`? | New type (keeps project-list queries untouched). |
