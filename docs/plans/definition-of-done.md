# Plan: definition-of-done

<FEATURE>

**definition-of-done** [MCP] — Per-project DoD checklist. Marking a task `done` records which DoD
items the agent confirmed; UI shows a warning when items are unconfirmed. Must not hard-block
agents by default.

</FEATURE>

## 1. Problem

A project has nowhere to store its completion criteria: `ProjectSchema` (`packages/shared/src/index.ts`) only has `name`, `rootPath` and `description`. `tasks.update()` (`packages/server/src/services/tasks.ts`) treats `status: "done"` like any other status change and records just `task.status_changed {from, to}`, so nothing shows whether tests, docs, typecheck etc. were checked. The agent protocol (`cli/claude-md-block.ts` step 5, `MCP_INSTRUCTIONS` in `mcp/server.ts`, plugin `session-start.mjs` PROTOCOL) only asks for "a final summary in the notes". The UI's only completion warning is "done with open subtasks" (`TaskPage.tsx` `doneWithOpen`, `TaskCard.tsx`).

## 2. Scope

**In**
- Per-project ordered DoD list (max 20 items, text ≤ 200 chars), edited in the UI (REST `PATCH /api/projects/:id`).
- `register_agent` and `get_task` return the project's DoD (`[{id, text}]`).
- `update_task` gets `dodConfirmed?: string[]` (item ids). When a task becomes `done`, a snapshot `{checkedAt, items:[{id,text,confirmed}]}` is stored on the task.
- Done with unconfirmed items is **always allowed**; the MCP result carries a one-line `dodWarning`, the UI shows an amber badge.
- Confirmations can be changed later on a done task (agent or UI checkboxes).
- Protocol text (CLAUDE.md block, MCP instructions, plugin hook/skills) mentions `dodConfirmed`.

**Out (non-goals)**
- Strict/enforcing mode (hard block). Not even as an opt-in flag in v1 (see Open questions).
- Editing the DoD via MCP (`set_definition_of_done`).
- DoD for subtasks; per-task DoD overrides; per-item evidence text (use `add_note`).
- Global/default DoD templates for new projects; DoD in `awm init`.
- New activity type, new SSE event type, new MCP tool.
- Filters/metrics over DoD completion.

## 3. Data model

**Drizzle (`packages/server/src/db/schema.ts`)**

| Table | Column | Type | Notes |
|---|---|---|---|
| `projects` | `definition_of_done` | `text({mode:'json'}).$type<DodItem[]>().notNull()` | DDL default `'[]'` |
| `tasks` | `dod_check` | `text({mode:'json'}).$type<DodCheck>()` nullable | `null` = no check recorded |

**Migration** — append to `MIGRATIONS` (`db/migrations.ts`), never edit `0000_init`:

```sql
-- 0001_definition_of_done
ALTER TABLE projects ADD COLUMN definition_of_done TEXT NOT NULL DEFAULT '[]';
ALTER TABLE tasks ADD COLUMN dod_check TEXT;
```

Backfill: none. Existing projects get `[]`, existing tasks (incl. already-done ones) get `null` = "no DoD check recorded" (no warning). Both ALTERs use constant defaults → valid in SQLite, runs in the existing IMMEDIATE migration tx.

**zod (`packages/shared/src/index.ts`)**

| Item | Definition |
|---|---|
| `MAX_DOD_ITEMS` | `20` |
| `DodItemSchema` | `{ id: Id, text: z.string().min(1).max(200) }` |
| `DodCheckSchema` | `{ checkedAt: Timestamp, items: z.array(DodItemSchema.extend({ confirmed: z.boolean() })) }` |
| `ProjectSchema` | `+ definitionOfDone: z.array(DodItemSchema)` |
| `TaskSchema` | `+ dodCheck: DodCheckSchema.nullable()` (flows into `TaskWithCounts`, `TaskDetail`) |
| `UpdateProjectInput` | `+ definitionOfDone: z.array(z.string().trim().min(1).max(200)).max(MAX_DOD_ITEMS).optional()` + refine: no duplicate texts (case-insensitive). Replace semantics. |
| `UpdateTaskInput` | `+ dodConfirmed: z.array(Id).max(MAX_DOD_ITEMS).optional()` |
| `dodSummary(check)` (helper) | `(DodCheck \| null) => { confirmed: number; total: number; missing: string[] } \| null` — used by MCP (`dodWarning`) and web (badges). |

`CreateProjectInput` unchanged (DoD is set after creation). Item ids are nanoids generated server-side.

## 4. Services

| Function | Change | Invariants |
|---|---|---|
| `projects.update(id, input, actor)` | Handles `definitionOfDone: string[]`. Builds new list: for each text, reuse the id of an existing item with the identical trimmed text, else `newId()`. Order = input order. | Only write when the resulting `[{id,text}]` differs (deep compare). `changed` includes `'definitionOfDone'`. |
| `projects.create` | Inserts `definitionOfDone: []`. | — |
| `tasks.update(id, input, actor)` | New DoD branch inside the existing `ctx.mutate` (see below). | All reads (project DoD, current task) and the write happen in the same IMMEDIATE tx → no race with a concurrent DoD edit. |
| `agents.register` | No change (project already in `RegisterResult`). | — |

**`tasks.update` DoD rules** (`nextStatus = input.status ?? cur.status`):

| Case | Effect on `dod_check` | Errors |
|---|---|---|
| → `done` (status changes), project DoD non-empty | Snapshot of current project DoD; `confirmed = id ∈ dodConfirmed` (absent = none). | Unknown id in `dodConfirmed` → `ConflictError("Unknown DoD item ids: x. Current items: id1=text1; …")`, nothing written. |
| → `done`, project DoD empty | stays `null` | Non-empty `dodConfirmed` → `ConflictError` (unknown ids). |
| already `done`, `dodConfirmed` given | **Replace** confirmed set on existing snapshot (validate ids against snapshot items). If snapshot is `null` and project DoD non-empty: take snapshot now. | Unknown id → `ConflictError`. |
| not done and not becoming done, `dodConfirmed` given | — | `ConflictError("dodConfirmed only applies when the task is or becomes done")`. |
| `done` → other status | set `null` (history stays in activity log) | — |

Activity / events (no new types):

| Trigger | Activity | Payload |
|---|---|---|
| status → `done` with snapshot | `task.status_changed` | `{from, to, dod: {confirmed, total}}` (`dod` omitted when no snapshot) |
| confirmations changed on a done task | `task.updated` | `{changed: ['dodCheck']}` (merged into the same row as other changed fields) |
| DoD list edited | `project.updated` | `{changed: ['definitionOfDone', …]}` |

Bus: existing `task.changed` / `project.changed` (+ `activity.added` from `record`). Clearing on `done → other` is implied by the status change (no extra `changed` entry). A `dodConfirmed` equal to the stored set is a no-op (no activity, no event).

## 5. MCP tools

No new tools (count stays 10).

| Tool | Change | Args | Result shape | Errors |
|---|---|---|---|---|
| `register_agent` | **changed** result | — | `+ definitionOfDone: [{id, text}]` (always present, `[]` when none) | — |
| `get_task` | **changed** result | — | `TaskDetail` (now with `dodCheck`) `+ definitionOfDone: [{id, text}]` (project's current list) | — |
| `update_task` | **changed** args + result | `+ dodConfirmed?: string[]` — "Ids of Definition-of-Done items you verified (from register_agent/get_task definitionOfDone). Send with status "done". Replaces the confirmed set." | `TaskDetail` (with `dodCheck`) `+ dodWarning?: string` when `status=done` and items are unconfirmed, e.g. `"2/4 DoD items unconfirmed: Tests pass; Docs updated. Verify them and call update_task with dodConfirmed (all verified ids), or explain in add_note."` | `isError` for unknown ids / `dodConfirmed` on a non-done task (`ConflictError`) |
| `list_tasks`, `create_task`, `add_note`, `sync_subtasks` | result rows carry `dodCheck` (via `TaskSchema`) | — | — | — |

`update_task` description: append `"If the project has a Definition of Done, pass dodConfirmed with the ids you verified when setting done."`.

**CLAUDE.md block (`cli/claude-md-block.ts`) — replace step 5 with:**

```
5. When the work is complete, call `update_task` with `status: "done"`, a final summary in the notes and `dodConfirmed` = the ids of the project's Definition-of-Done items (from `register_agent` / `get_task` `definitionOfDone`) that you actually verified. Never confirm an item you did not check; explain unmet items in the notes.
```

**`MCP_INSTRUCTIONS` (`mcp/server.ts`) — replace step 5 with:**

```
5. When finished, call update_task with status "done", notes summarizing what was done and what remains, and dodConfirmed = ids of the Definition-of-Done items (definitionOfDone from register_agent/get_task) you actually verified. Unconfirmed items do not block you, but say why in the notes.
```

## 6. REST & SSE

| Method | Path | Change |
|---|---|---|
| GET | `/api/projects`, `/api/projects/:id` | `Project` now has `definitionOfDone` |
| PATCH | `/api/projects/:id` | body `+ definitionOfDone?: string[]` (replace; 400 on >20 items, >200 chars, duplicates) |
| GET | `/api/projects/:id/tasks`, `/api/tasks/:id` | tasks now have `dodCheck` |
| PATCH | `/api/tasks/:id` | body `+ dodConfirmed?: string[]`; **409** for unknown ids / non-done task |

No new endpoints, no new `ServerEvent` type. Invalidation mapping unchanged: `project.changed` → `['project', id]` covers the DoD shown on TaskPage (it reads the project via `useProject`); `task.changed` covers `dodCheck`. CONTRACT: add `definitionOfDone`/`dodConfirmed` to the table, a "Definition of done" section (rules from §4), the `dod` payload on `task.status_changed`, `'dodCheck'` in `task.updated`, and 409 to the error list.

## 7. Claude Code plugin

| File | Change |
|---|---|
| `hooks/scripts/capture-state.mjs` | **No change**: `TASK_TOOLS` and tool-name parsing unchanged; `update_task` done still clears the current task. |
| `hooks/scripts/session-start.mjs` | PROTOCOL line 5 → `'5. Finished: update_task status "done" with notes + dodConfirmed (ids of Definition-of-Done items you verified).'`. When the matched project (already in `/api/projects` response) has a non-empty `definitionOfDone`, add `Definition of done (confirm via update_task dodConfirmed):` + `- <text> #<id>` lines. No extra request. |
| `hooks/scripts/stop-reminder.mjs`, `todo-sync.mjs`, `precompact-note.mjs`, `lib.mjs` | no change |
| `skills/awm-start/SKILL.md` | "While working → Finished" and step 1 (keep `definitionOfDone`): pass `dodConfirmed` with verified item ids. |
| `skills/awm-plan/SKILL.md` | Step 3: when the project has a DoD, include a final "Verify Definition of Done" subtask; "Finished" bullet: `dodConfirmed`. |
| `plugin/test/hooks.test.mjs` | new cases (see §10); fake server's project gets `definitionOfDone`. |
| `plugin/README.md` | SessionStart row mentions DoD lines; skills section mentions `dodConfirmed`. |
| `hooks/hooks.json`, `plugin/.mcp.json` | no change (no `/reload-plugins` needed for hooks; skills need reload/new session). |
| `plugin/.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json` | version `0.1.0` → `0.2.0` |

## 8. Web UI

| Where | Change |
|---|---|
| `api/queries.ts` | new `useUpdateProject()` (PATCH, `setQueryData(keys.project)`, invalidate `project.changed`). |
| `ProjectPage.tsx` | New collapsible card "Definition of done (n)" under the header: read view = numbered list; "Edit" → textarea, one item per line (`splitLines`), Save/Cancel, shows 400 errors. Placeholder hint: "e.g. Tests pass". |
| `TaskPage.tsx` | New `DodSection` (uses `useProject(task.projectId)`): **done + `dodCheck`** → checklist from snapshot, header `Definition of done 2/4`, amber when incomplete; toggling a checkbox PATCHes `dodConfirmed` (full set). **done + no snapshot + project DoD non-empty** → "No DoD check recorded" + checkboxes from current DoD (first toggle creates snapshot). **not done** → project DoD read-only, muted "Confirmed when the task is marked done". Next to the status badge: amber chip `DoD 2/4` (like `doneWithOpen`). |
| `TaskCard.tsx` | amber chip `DoD n/m` when done and `dodSummary.missing.length > 0`. |
| `ActivityTimeline.tsx` | `task.status_changed` appends ` · DoD c/t` when `payload.dod`. |

Keyboard/UX: checkbox list is plain `<input type="checkbox">` with labels (tab/space). No optimistic update needed (single PATCH, SSE refresh).

## 9. Status rules / edge cases

| Situation | Behaviour |
|---|---|
| `todo`/`in_progress`/`blocked` → `done` without `dodConfirmed` | Allowed; snapshot with all `confirmed:false`; MCP `dodWarning`; UI badge. |
| `done` → `in_progress`/`todo`/`blocked` (reopen) | `dodCheck = null`; re-done takes a fresh snapshot. |
| DoD edited after task is done | Snapshot unchanged (stores texts); later confirmations validate against the snapshot. |
| DoD edited while agent works | Ids from `register_agent` may be stale → 409 listing current items; agent retries. Unchanged texts keep ids, so only edited items break. |
| Project has no DoD | No snapshot, no warning, `definitionOfDone: []`. |
| UI marks done (`agentId = null`) | Same snapshot (nothing confirmed); human ticks boxes; activity attributed to UI. |
| Agent disappears after done | Nothing pending; human can confirm in UI. |
| Task deleted | Snapshot goes with the row; `task.deleted` unchanged; earlier `status_changed` rows keep `dod` counts. |
| Subtasks / `sync_subtasks` / promotion rule | Unaffected (promotion never sets `done`). "done with open subtasks" warning independent of DoD. |
| Tasks done before migration | `dodCheck = null` → no warning (not "unconfirmed"). |

## 10. Tests

**`services/services.test.ts` — `describe('definition of done')`**
- `projects.update sets definitionOfDone, keeps ids for unchanged texts and records project.updated`
- `projects.update with an identical list is a no-op (no activity, no event)`
- `tasks.update to done snapshots the DoD with confirmed ids and records dod counts on status_changed`
- `tasks.update to done without dodConfirmed succeeds (no hard block) with all items unconfirmed`
- `tasks.update with an unknown dodConfirmed id throws ConflictError and writes nothing`
- `tasks.update dodConfirmed on a done task replaces the set and records task.updated [dodCheck]`
- `tasks.update dodConfirmed on a non-done task throws ConflictError`
- `reopening a done task clears dodCheck`
- `a project without DoD leaves dodCheck null`
- `the snapshot is unaffected by later DoD edits`

**`db/db.test.ts`**
- `migrates a 0000 database: projects get [] and tasks null dod_check`

**`mcp/mcp.test.ts`**
- `register_agent and get_task return definitionOfDone`
- `update_task done returns dodWarning when items are unconfirmed and none when all are confirmed`
- `update_task with unknown dodConfirmed returns isError`
- existing `exposes … 10 tools` stays green.

**`http/app.test.ts`**
- `PATCH /api/projects/:id definitionOfDone round-trips; 400 on >20 items, >200 chars, duplicates`
- `PATCH /api/tasks/:id dodConfirmed returns 409 for unknown ids`

**`cli/init.test.ts`**: block contains `dodConfirmed`.

**`plugin/test/hooks.test.mjs`**
- `session-start lists the project's Definition of Done with ids`
- `session-start omits the DoD section when the list is empty`
- `capture-state: update_task done with dodConfirmed clears the current task`

**Manual UI checklist**
- [ ] Edit DoD on ProjectPage (add, reorder, remove, duplicate → error shown).
- [ ] Mark task done from the select → amber `DoD 0/n` on TaskPage and TaskCard.
- [ ] Tick all boxes → badge disappears; activity shows `updated task (dodCheck)`.
- [ ] Agent `update_task done` with partial `dodConfirmed` → live update via SSE, timeline `· DoD c/t`.
- [ ] Reopen task → DoD section switches to read-only preview.
- [ ] Edit DoD after done → done task's checklist unchanged.
- [ ] Project without DoD → no section noise, no badges.

## 11. Implementation steps

| # | Step | Size |
|---|---|---|
| 1 | shared: `DodItemSchema`, `DodCheckSchema`, `MAX_DOD_ITEMS`, `dodSummary`, fields on `ProjectSchema`/`TaskSchema`, `UpdateProjectInput.definitionOfDone`, `UpdateTaskInput.dodConfirmed` | S |
| 2 | db: migration `0001_definition_of_done`, Drizzle columns, migration test | S |
| 3 | services: `projects.update` DoD list (id reuse), `projects.create` default; tests | S |
| 4 | services: `tasks.update` DoD rules, activity payloads; tests | M |
| 5 | mcp: `register_agent`/`get_task` `definitionOfDone`, `update_task` `dodConfirmed` + `dodWarning`, descriptions, `MCP_INSTRUCTIONS`; tests | S |
| 6 | http: PATCH bodies pass through (schemas), 409 path; app tests | S |
| 7 | cli: CLAUDE.md block step 5; init test | S |
| 8 | plugin: session-start DoD lines + protocol line, skills, README, tests, version bump 0.2.0 | S |
| 9 | web: `useUpdateProject`, ProjectPage DoD editor | M |
| 10 | web: TaskPage `DodSection` + chip, TaskCard chip, ActivityTimeline suffix | M |
| 11 | docs: CONTRACT.md, README (tools table, protocol, data model) | S |

Rollout: `pnpm build`, restart server (migration runs on start), `/mcp` reconnect, `/reload-plugins` for skills, `awm init <repo>` again for `awm init` projects.

## 11a. Item phase (AWM-686)

An item has an optional `phase`: `before-merge` (default, key absent) or `after-merge`, because some items ("merged via PR", "green on the merged main") cannot be true before the merge.

- Stored inside the `projects.definition_of_done` JSON (no column); only `after-merge` is written. The `dodCheck` snapshot has no phase.
- `PATCH /api/projects/:id` takes `definitionOfDone: (string | {text, phase})[]`: a string keeps the phase of the item with that text, so older clients and the text editor do not lose it.
- Defaults: the two "merged" items are `after-merge`, "No commits left on an unpushed branch" is `before-merge`. Migration `0094_dod_phase` applies that to existing projects by exact text.
- UI: a select next to each item in Settings "Definition of Done", saved at once.
- Plugin `push-gate`: `gh pr merge` reports only unconfirmed `before-merge` items.
- Rules: CONTRACT "Definition of done", **Phase**.

## 11b. Not applicable and the merge gate (AWM-686)

- `dodNotApplicable: [{id, reason}]` on `update_task` / `PATCH /api/tasks/:id` marks items that do not apply to a task. The reason is stored in `tasks.dod_check` (`notApplicable` on the item, no migration); such items raise no `dodWarning`, are not counted, and show as `n/a: <reason>` on the task page and in the review panel.
- Plugin `push-gate`: `gh pr merge` skips `after-merge` and n/a items, asks for a handoff summary only under the review gate, and prints an identical warning once.
- Rules: CONTRACT "Definition of done", **Not applicable**.

## 12. Open questions

| # | Question | Proposed default |
|---|---|---|
| 1 | Add an opt-in per-project strict mode (`dodStrict`) that rejects agent `done` with unconfirmed items? | Not in v1; can be added later as a boolean column + one check in `tasks.update` (agents only, never UI). |
| 2 | Let agents edit the DoD via MCP (`set_definition_of_done`)? | No; UI/REST only (DoD is the human's contract). |
| 3 | Unknown ids in `dodConfirmed`: reject the whole call or ignore and report? | Reject with `ConflictError` listing current `id=text` pairs. |
| 4 | `dodConfirmed` on a task that is not (becoming) done: reject or ignore? | Reject (`ConflictError`). |
| 5 | Keep or clear `dodCheck` when a done task is reopened? | Clear; the activity log keeps the history. |
| 6 | Snapshot DoD texts at done time vs referencing live items? | Snapshot. |
| 7 | Allow a `dodConfirmed: "all"` shortcut? | No; explicit ids force per-item verification. |
| 8 | Always include `definitionOfDone` in `register_agent` even when empty? | Yes (`[]`), for a stable shape. |
| 9 | Surface DoD gaps beyond the task (project filter/count of "done with unconfirmed DoD")? | No; badge on TaskCard/TaskPage only. |
| 10 | Per-item evidence/notes on confirmation? | No; agents explain in `add_note`/notes. |
