# Plan: project-memory

Feature (verbatim from `docs/FEATURE_PLANNING_PROMPT.md`):

> **project-memory** [MCP] — Per-project notes (decisions, conventions) editable in the UI and via
> `set_project_notes` / returned by `register_agent`. Size cap and a short-form variant for the
> register result.

## 1. Problem

Durable project knowledge (conventions, decisions, "don't touch X") has nowhere to live: `task.notes` dies with the task, and `project.description` (max 5000, `UpdateProjectInput`) is a human header line with no MCP write path. `register_agent` (`services/agents.ts` `register` → `mcp/tools.ts`) returns only `agentId/projectId/projectName/openTasks`, so every new session starts without context, and the SessionStart hook (`plugin/hooks/scripts/session-start.mjs`) only injects open tasks. Agents re-discover (or contradict) earlier decisions.

## 2. Scope

**In**
- One free-text notes document per project (max 10,000 chars), versioned by an integer counter.
- MCP: `get_project_notes`, `set_project_notes` (`replace` | `append`, optional optimistic `baseVersion`).
- `register_agent` result gains `projectNotes` short form (first ≤1,500 chars, cut at a line break, `truncated` flag).
- REST `GET/PUT /api/projects/:id/notes`; activity `project.notes_updated`.
- UI: notes panel on the project page (view, edit, conflict handling).
- Plugin: SessionStart injects the short form; skills/protocol mention notes.

**Out (non-goals)**
- Version history / diffs of notes (see catalog `notes-history`).
- Structured entries (tagged decisions, per-entry ids, per-entry delete).
- Markdown rendering (see `markdown-notes`); plain `whitespace-pre-wrap` only.
- Notes on `list_projects` / `GET /api/projects` (kept small).
- Search, cross-project/global notes, per-agent notes.
- Auto-summarising/condensing notes when the cap is hit (agent must `replace`).

## 3. Data model

**New table** (separate from `projects` so `projects.list()` / `list_projects` / `GET /api/projects` stay cheap and `ProjectSchema` is unchanged):

| Column | Type | Notes |
|---|---|---|
| `project_id` | TEXT PK, FK `projects(id)` ON DELETE CASCADE | 1:1 with project |
| `text` | TEXT NOT NULL | `''` = cleared (row kept so `version` stays monotonic) |
| `version` | INTEGER NOT NULL | 1 on first write, +1 per effective write |
| `updated_by_agent_id` | TEXT NULL | no FK (like `activity`) |
| `updated_by_name` | TEXT NULL | denormalized agent name; null = UI |
| `updated_at` | TEXT NOT NULL | ISO |

- Drizzle: `projectNotes = sqliteTable('project_notes', …)` in `packages/server/src/db/schema.ts`.
- Migration: append `{ id: '0001_project_notes', sql: 'CREATE TABLE IF NOT EXISTS project_notes (…)' }` to `MIGRATIONS` in `db/migrations.ts`. Additive only; existing DBs migrate cleanly. **No backfill**: missing row ⇒ `version: 0`, `notes: null`.
- `activity.type` has no CHECK in DDL → new activity type needs no migration.

**`@awm/shared` additions**

| Name | Definition |
|---|---|
| `PROJECT_NOTES_MAX` | `10_000` |
| `PROJECT_NOTES_SHORT_MAX` | `1_500` |
| `ProjectNotesSchema` | `{ projectId: Id, notes: string \| null, version: int ≥0, updatedAt: Timestamp \| null, updatedByName: string \| null }` |
| `ProjectNotesShortSchema` | `{ text: string, truncated: boolean, version: int }` |
| `SetProjectNotesInput` | `{ text: z.string().max(PROJECT_NOTES_MAX), mode: z.enum(['replace','append']).optional() /* default replace */, baseVersion: z.number().int().min(0).optional() }` |
| `shortenProjectNotes(text, max = PROJECT_NOTES_SHORT_MAX)` | pure fn → `{ text, truncated }`; ≤max ⇒ as-is; else cut at last `\n` in `[0,max)` if that index ≥ `max*2/3`, otherwise hard cut at `max`; trailing whitespace trimmed |
| `ACTIVITY_TYPES` | + `'project.notes_updated'` |

## 4. Services

Added to `createProjectsService` (`services/projects.ts`; no new wiring, `agents` already depends on `projects`).

| Function | Signature | Behaviour / invariants |
|---|---|---|
| `getNotes` | `(projectId: string) => ProjectNotes` | `mustGet(projectId)` (NotFoundError); no row ⇒ `{notes:null, version:0, updatedAt:null, updatedByName:null}`; `''` ⇒ `notes: null`. |
| `getNotesShort` | `(projectId: string) => ProjectNotesShort \| null` | null when no/empty notes; else `shortenProjectNotes` + `version`. |
| `setNotes` | `(projectId: string, input: SetProjectNotesInput, actor?: Actor) => ProjectNotes` | In one `ctx.mutate` (IMMEDIATE txn ⇒ append read-modify-write and version check are atomic): 1) `mustGet`; 2) if `baseVersion !== undefined && baseVersion !== current.version` ⇒ `ConflictError('Project notes changed (now vN); re-read with get_project_notes')`; 3) next = replace: `text.trimEnd()`; append: `text.trim() === ''` ⇒ no-op, else `cur ? cur + '\n\n' + text.trim() : text.trim()`; 4) `next.length > PROJECT_NOTES_MAX` ⇒ `ConflictError('Project notes would be N chars (max 10000); condense with mode "replace"')`; 5) `next === current` ⇒ return current (no activity, no event); 6) upsert row, `version+1`, `updated_by_*` from actor (name looked up from `agents`); 7) activity + emit. |

- Activity: `project.notes_updated`, `projectId`, `taskId: null`, payload `{ mode: 'replace' | 'append', version, length, prevLength, excerpt? }` (`excerpt` = first 120 chars of the appended text, append only). Full text is never copied into activity.
- Bus: reuse `project.changed` (`{type:'project.changed', projectId}`) + the `activity.added` that `activity.record` already emits. No new `ServerEvent` type.
- `agents.register`: `RegisterResult` gains `projectNotes: ProjectNotesShort | null` (read after the mutate, alongside `openTasks`).
- Actor `lastSeenAt`: MCP tools call `touch(agentId)`; REST route touches via the existing `touch(actor)` helper in `http/routes/projects.ts`.

## 5. MCP tools

| Tool | Status | Purpose | Args | Result | Errors (`isError`) |
|---|---|---|---|---|---|
| `register_agent` | **changed** | + project notes short form | unchanged | `{ agentId, projectId, projectName, projectNotes: {text, truncated, version} \| null, openTasks }` | unchanged |
| `get_project_notes` | **new** | Read the full project notes | `projectId`, `agentId?` | `{ projectId, notes, version, updatedAt, updatedByName }` | unknown project |
| `set_project_notes` | **new** | Replace or append durable project notes | `projectId`, `text`, `mode?` (`replace`\|`append`, default `replace`), `baseVersion?`, `agentId?` | `{ projectId, version, length, truncatedInRegister }` (no text echo) | unknown project; stale `baseVersion`; append over cap; `text` > 10000 (zod) |

Descriptions (one line each):
- `get_project_notes`: "Returns the project's full notes (durable decisions/conventions) and their version."
- `set_project_notes`: "Saves project notes: durable decisions and conventions for all future agents (not task progress). mode \"append\" adds a paragraph (preferred); \"replace\" rewrites all (pass baseVersion from get_project_notes). Max 10000 chars; agents see the first 1500 at register_agent, so keep key rules at the top."
- `register_agent`: append "…and projectNotes (short form; call get_project_notes when truncated). Follow them."

`MCP_INSTRUCTIONS` (`mcp/server.ts`): after step 1 add: "1a. Read projectNotes from the register_agent result (get_project_notes if truncated) and follow them. When you make a decision or learn a convention that future sessions need, record it with set_project_notes mode \"append\" (one or two sentences)."

**CLAUDE.md block** (`packages/server/src/cli/claude-md-block.ts`) — new text between the markers:

```
## AWM task board

This project is tracked on the local AWM task board (MCP server `awm`). Follow this protocol:

1. At session start call `register_agent` with `project` = this folder's name and `rootPath` = the current working directory. Keep the returned `agentId` and pass it to every later AWM call.
2. Read `projectNotes` in the `register_agent` result (call `get_project_notes` if `truncated` is true) and follow them.
3. Before working, either pick an open task from the `register_agent` result or call `create_task` with a short `subtasks` plan (one subtask per concrete step).
4. Set a subtask to `in_progress` before you start it and to `done` right after you finish it (`update_subtask`).
5. If you get stuck, set the subtask or task to `blocked` and explain why with `add_note`.
6. When you make a project-wide decision or learn a convention future sessions need, record it with `set_project_notes` and `mode: "append"` (one or two sentences; task progress belongs in task notes).
7. When the work is complete, call `update_task` with `status: "done"` and a final summary in the notes.
8. Always pass `agentId`. Keep notes short and factual (what changed, what is left).
```

`awm init` already replaces the block in place (`upsertBlock`); users re-run `awm init <repo>`.

## 6. REST & SSE

| Method | Path | Body | Returns | Errors |
|---|---|---|---|---|
| GET | `/api/projects/:id/notes` | — | `ProjectNotes` | 404 |
| PUT | `/api/projects/:id/notes` | `SetProjectNotesInput` | `ProjectNotes` | 400 (zod), 404, 409 (stale `baseVersion`, append over cap) |

- `x-awm-agent-id` honoured (actor + `updatedByName`), as for other mutations.
- SSE: no new type. `setNotes` emits `project.changed` + `activity.added` (no `taskId`).
- Web key `keys.projectNotes(id) = ['project', id, 'notes']` — a prefix-child of `keys.project(id)`, so the existing `project.changed → ['project', projectId]` invalidation already refetches it. `invalidate.ts` unchanged; CONTRACT documents the extra key.

## 7. Claude Code plugin

| File | Change |
|---|---|
| `hooks/scripts/lib.mjs` | + `shortenNotes(text, max = 1500)` mirroring `shortenProjectNotes` (plugin is dependency-free). |
| `hooks/scripts/session-start.mjs` | When a project matches: `GET /api/projects/:id/notes` (failure ⇒ skip silently); if non-empty, add after the header line: `Project notes (v<version>):` + short text + (if truncated) `… (truncated; get_project_notes for the rest)`. Add protocol line: `Project notes hold durable decisions/conventions: follow them; record new ones with set_project_notes mode "append".` (PROTOCOL becomes 6 lines). |
| `hooks/scripts/capture-state.mjs` | **No code change.** `TASK_TOOLS` stays; `get_project_notes`/`set_project_notes` results lack `id`+`title` so they never touch the current task; `agentId` arg capture already generic; `register_agent` parsing ignores the new field. |
| `skills/awm-start/SKILL.md` | Step 1: "Read `projectNotes` (call `get_project_notes` if `truncated`) and follow them." Step 2: show a one-line notes summary if present. "While working": record durable decisions with `set_project_notes` `mode: "append"`. |
| `skills/awm-plan/SKILL.md` | Step 2: "Read the project notes (from `register_agent` or `get_project_notes`) before writing the plan." "Executing the plan": same `set_project_notes` append line. |
| `test/hooks.test.mjs` | Fake-server route `GET /api/projects/p1/notes`; new cases (see §10). |
| `README.md` (plugin) | SessionStart row: mention notes + 6-line protocol; capture-state row: "project-notes tools are ignored"; Skills bullets mention notes. |
| `.claude-plugin/plugin.json`, `/.claude-plugin/marketplace.json` | version `0.1.0` → `0.2.0`. |
| `hooks/hooks.json`, `.mcp.json` | **No change.** |

Rollout: hook scripts take effect immediately; skill edits need `/reload-plugins` or a new session; new MCP tools need `/mcp` reconnect.

## 8. Web UI

| Item | Change |
|---|---|
| `api/keys.ts` | + `projectNotes: (id) => ['project', id, 'notes'] as const` |
| `api/queries.ts` | + `useProjectNotes(projectId)`, `useSetProjectNotes(projectId)` (PUT; `onSuccess` sets cache; `onSettled` invalidates `keys.project(id)` + `keys.activity(id)`) |
| `components/ProjectNotesPanel.tsx` (new) | Card at the top of the `<aside>` in `ProjectPage.tsx`, above "Recent activity". View: `whitespace-pre-wrap` text, footer "v3 · edited by <name \| you (UI)> · 5m ago" (`timeAgo`, `useTick`), empty state "No project notes. Agents read these at registration." + Edit button. Edit: textarea (draft held in local state, initialised on entering edit, so SSE refetches don't clobber it), counter `n / 10000`, a marker/hint once `n > 1500` ("agents see the first 1,500 chars at registration"), Save / Cancel; Save sends `{text, mode:'replace', baseVersion}`. 409 ⇒ inline error "Notes were changed by <name> meanwhile" with "Load latest" (discard draft) / "Overwrite" (resend with new `baseVersion`). `Ctrl/Cmd+Enter` saves, `Esc` cancels. |
| `pages/ProjectPage.tsx` | Render `<ProjectNotesPanel projectId=… />` in the aside. |
| `components/ActivityTimeline.tsx` | `describeActivity` case `project.notes_updated` (switch is exhaustive, TS fails otherwise): append ⇒ `added to project notes: <excerpt>`; replace ⇒ `updated project notes (<length> chars)`. |

## 9. Status rules / edge cases

| Case | Behaviour |
|---|---|
| Task/subtask statuses | Orthogonal; no status rule changes. |
| Agent disappears / renamed | `updated_by_name` denormalized; no FK, so nothing dangles. Notes outlive agents. |
| UI edit (`agentId = null`) | `updatedByName: null` ⇒ UI shows "you (UI)"; activity `agentId: null`. |
| Concurrent writers | Serialized by IMMEDIATE txn. `append` never loses data. `replace` without `baseVersion` = last write wins (documented); UI always sends `baseVersion`. |
| Cleared notes | `replace` with `''`/whitespace ⇒ row text `''`, `version` still increments, `getNotes` → `notes: null`, register → `projectNotes: null`. |
| Over cap | `replace` > 10000 ⇒ 400 / zod `isError`; `append` making total > 10000 ⇒ 409 / `isError` with hint to condense. |
| No-op | identical `replace`, empty `append` ⇒ no write, no activity, no event, same `version`. |
| Project rename | Notes keyed by `project_id` ⇒ survive renames; `register_agent` by name (NOCASE) finds them. |
| Project delete | No delete path exists today; FK `ON DELETE CASCADE` covers a future one. Task deletes unaffected. |
| Secrets | README security note already applies; protocol text says "decisions/conventions" only. |

## 10. Tests

**`services/services.test.ts`** — `describe('project notes')`
- `getNotes returns version 0 and null notes for a project without notes; NotFoundError for unknown id`
- `setNotes replace stores trimmed text, bumps version, records project.notes_updated and emits project.changed after commit`
- `append adds a paragraph separated by a blank line; first append has no leading separator`
- `identical replace and empty append are no-ops (no activity, no event, same version)`
- `stale baseVersion throws ConflictError and writes nothing`
- `append beyond PROJECT_NOTES_MAX throws ConflictError`
- `clearing keeps the row and increments version; getNotes returns notes null`
- `records updatedByName from the actor and null for UI writes`
- `shortenProjectNotes: short text unchanged; long text cut at a line break; hard cut when no break in the last third`
- `agents.register returns projectNotes null / full / truncated short form`

**`mcp/mcp.test.ts`**
- `exposes the server instructions and 12 tools` (was 10)
- `project notes round-trip: set replace, append, get, register_agent shows short form`
- `set_project_notes returns isError for unknown project, stale baseVersion and over-cap append`

**`http/app.test.ts`**
- `GET/PUT /api/projects/:id/notes: round-trip, 404 unknown project, 400 invalid body, 409 stale baseVersion`
- `x-awm-agent-id` block: `attributes notes edits to the agent (updatedByName, activity agentName)`

**`db/db.test.ts`**
- table list includes `project_notes`
- `applies 0001_project_notes to a database migrated only to 0000_init`

**`cli/init.test.ts`** — existing tests cover block replacement; add `block mentions get_project_notes and set_project_notes`.

**`plugin/test/hooks.test.mjs`**
- session-start: `includes shortened project notes before the task list` · `omits notes when empty or when the notes request fails` · protocol contains `set_project_notes`
- capture-state: `ignores get_project_notes / set_project_notes results (current task unchanged)`

**Manual UI checklist**
- [ ] Empty project shows empty state + Edit.
- [ ] Edit, save → text, version, "you (UI)" shown; activity entry appears.
- [ ] Agent `set_project_notes append` while page open → panel updates live.
- [ ] Agent writes while UI draft open → draft kept; Save → conflict message; Load latest / Overwrite both work.
- [ ] Counter, >1500 hint, 10000 limit enforced.
- [ ] Ctrl/Cmd+Enter saves, Esc cancels; dark mode readable.

## 11. Implementation steps

| # | Step | Size |
|---|---|---|
| 1 | `shared`: constants, `ProjectNotesSchema`, `ProjectNotesShortSchema`, `SetProjectNotesInput`, `shortenProjectNotes`, activity type | S |
| 2 | `db`: Drizzle `projectNotes` table + migration `0001_project_notes`; db tests | S |
| 3 | `services`: `getNotes` / `getNotesShort` / `setNotes` in projects service; `RegisterResult.projectNotes`; service tests | M |
| 4 | `mcp`: `get_project_notes`, `set_project_notes`, `register_agent` result + description, `MCP_INSTRUCTIONS`; MCP tests | S |
| 5 | `http`: `GET/PUT /api/projects/:id/notes`; REST tests | S |
| 6 | `cli`: CLAUDE.md block text; init test | S |
| 7 | `plugin`: `lib.mjs` `shortenNotes`, session-start notes + protocol line, skills, plugin README, tests, version bump 0.2.0 (plugin.json + marketplace.json) | M |
| 8 | `web`: keys, queries, `ProjectNotesPanel`, ProjectPage wiring, `describeActivity` case | M |
| 9 | `docs`: CONTRACT (REST rows, `ProjectNotes`, activity payload, query-key note, "Project notes" semantics section), README (MCP tools table, agent protocol, data model, plugin hooks line); `pnpm test && pnpm typecheck` | S |

## 12. Open questions

| # | Question | Proposed default |
|---|---|---|
| 1 | Separate `project_notes` table vs. a `notes` column on `projects` (or reuse `project.description`)? | Separate table: keeps `Project`, `list_projects` and `GET /api/projects` small; description stays a human header. |
| 2 | Caps: full 10,000 / short 1,500 chars? | Yes; constants in `@awm/shared`. |
| 3 | Should `append` prefix an ISO timestamp like `add_note`? | No — notes are durable rules, timestamps are noise; activity log keeps the when/who. |
| 4 | Optimistic concurrency via `baseVersion` (optional for agents, always sent by the UI)? | Yes; `replace` without it is last-write-wins. |
| 5 | Inject the short form into SessionStart context (plugin) in addition to `register_agent`? | Yes — agents get the context before any tool call; duplicated truncation helper in `lib.mjs`. |
| 6 | Over-cap `append`: reject (409) or auto-truncate oldest text? | Reject with a hint to condense via `replace`. |
| 7 | Activity payload: store excerpt only, or full previous text (enables later `notes-history`)? | Excerpt (120 chars, append only) + lengths; full history is the `notes-history` feature's job. |
| 8 | Also show a notes indicator on `ProjectsPage` cards? | No (out of scope). |
