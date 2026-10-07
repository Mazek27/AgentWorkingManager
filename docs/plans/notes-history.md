# Plan: notes-history

Catalog entry (verbatim):

> **notes-history** — Keep previous versions of notes (activity payload carries a diff or full
> previous text, or a `note_versions` table). UI shows history per task/subtask.

Tag: none (server/UI only). Chosen design: `note_versions` table, snapshot of the **previous** text whenever notes are **replaced or cleared**.

## 1. Problem

`tasks.update` / `subtasks.update` (`packages/server/src/services/{tasks,subtasks}.ts`) overwrite `notes` in place and record only `task.updated {changed: ['notes']}` (field names, no text). The agent protocol tells agents to finish with `update_task` `notes` = summary (`claude-md-block.ts`, `plugin/skills/awm-*`; MCP description says "notes REPLACES"), which silently destroys all progress notes written earlier via `add_note`. `note.added` activity keeps appended text, but the UI truncates it to 120 chars (`describeActivity`) and nothing records replaced text. There is no way to see or recover what a task's/subtask's notes said before.

## 2. Scope

| In | Out (deliberately) |
|---|---|
| Table `note_versions`: full previous text, per task or subtask notes | Diffs / diff view (store full text; diff is a later UI nicety) |
| Snapshot on replace/clear via `update_task`, `update_subtask`, REST PATCH, UI restore | Versioning of `add_note` appends (new text is a superset of old; each append is already a timestamped paragraph + `note.added` activity) |
| Retention cap per target (20) | History of `description`, title, status (status is in activity) |
| `GET /api/tasks/:id/note-versions[?subtaskId=]` | New MCP tool / MCP result changes (history is a human feature; keeps agent tokens flat) |
| UI: History panel for task notes and per-subtask notes, copy + restore | New activity types, new SSE event types, notes editing UI (separate `ui-editing` feature) |
| Cascade delete with task/subtask | Backfill (old text was never stored, cannot be reconstructed) |

Non-goals: authorship of the *old* text (we record who replaced it), cross-task search, export.

## 3. Data model

**Drizzle (`packages/server/src/db/schema.ts`)** – new table `note_versions`:

| Column | Type | Notes |
|---|---|---|
| `id` | text PK | nanoid |
| `task_id` | text NOT NULL | FK `tasks(id)` ON DELETE CASCADE |
| `subtask_id` | text NULL | FK `subtasks(id)` ON DELETE CASCADE; NULL = task-level notes |
| `body` | text NOT NULL | full previous notes text (non-blank) |
| `agent_id` | text NULL | actor who replaced it (NULL = UI/REST without header); no FK (agents may vanish) |
| `agent_name` | text NULL | denormalized, like `activity` |
| `created_at` | text NOT NULL | ISO-8601; moment the text was replaced |

Index `note_versions_target_idx` on `(task_id, subtask_id, created_at)`. FK cascade works because `openDb` sets `foreign_keys = ON`; `tasks -> subtasks -> note_versions` cascades via task delete, subtask delete and `sync` with `prune`.

**Migration (`db/migrations.ts`)** – append `0001_note_versions`: `CREATE TABLE IF NOT EXISTS note_versions (...)` + `CREATE INDEX IF NOT EXISTS ...`. Purely additive; existing DBs (only `0000_init` applied) migrate on `serve`/`migrate`. No backfill. Keep `schema.ts` and the DDL in sync (per the file header comment).

**Shared (`packages/shared/src/index.ts`)**

```
NoteVersionSchema = { id, taskId, subtaskId: Id.nullable(), body: string,
                      agentId: Id.nullable(), agentName: string.nullable(), createdAt: Timestamp }
NOTE_VERSIONS_PER_TARGET = 20            // retention cap; shared by server, tests, UI
ListNoteVersionsQuery = { subtaskId?: Id }   // REST query
```

No change to `Task`, `Subtask`, `TaskDetail`, `ACTIVITY_TYPES` or `ServerEvent`.

## 4. Services

New `packages/server/src/services/note-versions.ts`, wired in `services/index.ts` before `tasks` (`createNoteVersionsService(ctx)`), type `NoteVersionsService` exported.

| Function | Signature | Behavior |
|---|---|---|
| `snapshot` | `(target: {taskId: string; subtaskId?: string}, previous: string \| null, actor: Actor): void` | **Must run inside the caller's `ctx.mutate`.** No-op when `previous` is null or blank (`trim() === ''`). Inserts a row (agent name looked up like `activity.record`), then prunes rows of the same `(task_id, subtask_id)` beyond the newest `NOTE_VERSIONS_PER_TARGET` (order `created_at desc, rowid desc`). Emits nothing itself. |
| `list` | `(taskId: string, subtaskId?: string, limit = NOTE_VERSIONS_PER_TARGET): NoteVersion[]` | Newest first. `NotFoundError('Task')` for unknown task; with `subtaskId`, `NotFoundError('Subtask')` if missing or belonging to another task. `subtaskId` absent = task-level rows only (`subtask_id IS NULL`). |

Changed functions:

| Function | Change |
|---|---|
| `tasks.update` | After `patch` is computed (it already compares against `cur`), if `patch.notes !== undefined` call `deps.noteVersions.snapshot({taskId: id}, cur.notes, actor)` inside the existing `ctx.mutate`, before the `UPDATE`. |
| `subtasks.update` | Same for `patch.notes` with `{taskId: task.id, subtaskId: id}`, previous = `sub.notes`. |
| `tasks.addNote`, `subtasks.sync`, status promotion | Unchanged (append / no notes write). |
| `tasks.delete`, `subtasks.delete`, `sync` prune | Code unchanged; rows removed by FK cascade. |

Invariants: a version row exists iff a non-blank notes value was overwritten with different text or cleared with `null` (identical writes are already no-ops via `value !== cur[key]`). Snapshot, update and prune share one IMMEDIATE transaction, so concurrent replacers serialize and each captures exactly the text it overwrote; a failing update rolls the snapshot back.

Activity: no new type; `task.updated` / `subtask.updated` `{changed: [..., 'notes']}` unchanged.
Bus events: none new; existing `task.changed` / `subtask.changed` from `update` are the invalidation signal (section 6).

## 5. MCP tools

No new tools, no changed args or result shapes. Results stay token-cheap (history is never returned over MCP).

| Tool | Change |
|---|---|
| `update_task`, `update_subtask` | Behavior only: replaced `notes` are now preserved server-side. Optional text-only tweak of the description: `"notes" REPLACES the notes (the previous text stays in the UI history); use add_note to append.` |
| all others | none |

CLAUDE.md agent-protocol block (`claude-md-block.ts`): **no change** (protocol unchanged), so `awm init` need not re-apply.

## 6. REST & SSE

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/tasks/:id/note-versions?subtaskId=` | none | `NoteVersion[]` newest first; omit `subtaskId` for the task's own notes. 404 unknown task / subtask not in task; 400 invalid query. |

Restore uses the existing `PATCH /api/tasks/:id {notes}` and `PATCH /api/subtasks/:id {notes}` (the current text is snapshotted first, so a restore is reversible). No new endpoint for it.

Route goes in `http/routes/tasks.ts`; validate the query with `ListNoteVersionsQuery` (add a query-parsing variant next to `parseBody` in `validate.ts` if none exists).

SSE: no new `ServerEvent` types. Web invalidation mapping additions:

- `task.changed` → also `['note-versions', taskId]`
- `subtask.changed` → also `['note-versions', taskId]`

(prefix key refreshes the task variant and all subtask variants). Update `api/invalidate.ts`, `api/keys.ts` and `docs/CONTRACT.md`.

## 7. Claude Code plugin

**No plugin impact.** No MCP tool names/args/results change; no hook, skill, test or README change; `hooks.json` / `.mcp.json` untouched; no version bump. (`awm-plan` / `awm-start` already tell agents to finish with `update_task` notes; history now makes that non-destructive.)

## 8. Web UI

| Where | Change |
|---|---|
| `components/NoteHistory.tsx` (new) | Props `{taskId, projectId, subtaskId?}`. Collapsed "History" button (`aria-expanded`); opening enables `useNoteVersions`. List newest first: relative time (`timeAgo` + `useTick`), "replaced by {agentName ?? 'you (UI)'}", 2-line preview, click to expand full text (`whitespace-pre-wrap break-words`, same styling as notes). Per item: **Copy** and **Restore** (`window.confirm`, then `useUpdateTask` / `useUpdateSubtask` with `patch: {notes: body}`). Empty state "No earlier versions." |
| `pages/TaskPage.tsx` Notes section | Render `<NoteHistory>` under the notes block, also when notes are empty (cleared notes stay recoverable). |
| `components/SubtaskRow.tsx` | Inside the expanded notes area add `<NoteHistory subtaskId=...>`; add `taskId` / `projectId` props (TaskPage passes them). |
| `api/queries.ts`, `keys.ts` | `useNoteVersions(taskId, subtaskId?, enabled)`, key `['note-versions', taskId, subtaskId ?? 'task']`, `apiFetch` GET. |

UX: lazy fetch (no cost on page load), refresh only via SSE invalidation, all controls keyboard-reachable.

## 9. Status rules / edge cases

| Case | Behavior |
|---|---|
| `todo/in_progress/done/blocked` | No interaction. `update_task {status:'done', notes}` records the version and the status change in one transaction. |
| Agent replaces notes after appending | Version holds the full pre-replace text, including every appended paragraph. |
| First write (notes null/blank before) | No version (nothing to keep). |
| Clear with `notes: null` | Version of old text; History still reachable on TaskPage (shown even when notes empty). Subtask: History lives inside the notes toggle, so a cleared subtask has no entry point (accepted, Q5). |
| Same text written again | Existing no-op; no version. |
| UI-originated (`agentId = null`) | `agent_id/name` NULL, shown "you (UI)". `x-awm-agent-id` header attributes as usual. |
| Agent disappears | Name denormalized; no FK to `agents`. |
| Delete task / subtask / sync prune | Versions cascade-deleted (no orphan growth); activity rows still outlive, unchanged. |
| Retention | Max 20 per target, oldest pruned in the same transaction (worst case ~20 x 20 000 chars per target). |
| `add_note` | Never versioned (append-only). |

## 10. Tests

Service/DB (vitest; `services.test.ts`, `db.test.ts`):

- `note versions: replacing task notes stores previous text and actor`
- `note versions: first write to null/blank notes creates no version`
- `note versions: add_note appends do not create versions`
- `note versions: clearing notes with null stores the old text`
- `note versions: unchanged notes value is a no-op (no version, no activity)`
- `note versions: subtask replace is scoped to the subtask; task list excludes subtask rows`
- `note versions: list throws NotFoundError for unknown task and for subtask of another task`
- `note versions: retention keeps newest NOTE_VERSIONS_PER_TARGET`
- `note versions: task delete, subtask delete and sync prune cascade-delete rows`
- `note versions: failing update rolls back the snapshot`
- `note versions: restore via update snapshots the current text (reversible)`
- `migration 0001 applies on a DB with only 0000_init and keeps existing rows` (extend `db.test.ts`)

REST (`http/app.test.ts`):

- `GET /api/tasks/:id/note-versions returns newest-first after two PATCHes`
- `GET ...?subtaskId= returns subtask versions; 404 for foreign subtask and unknown task`
- `x-awm-agent-id header is recorded as agentName on the version`

MCP (`mcp/mcp.test.ts`):

- `update_task with notes replaces and result shape is unchanged (no version fields)`
- `tool list and input schemas unchanged`

Manual UI checklist:

1. Add two notes, then replace notes via agent `update_task`: History shows the pre-replace text with all paragraphs.
2. Open History on a task with no versions: empty state, no error.
3. Restore an old version: confirm dialog, notes update live (SSE), a new entry holding the replaced text appears.
4. Subtask notes: expand notes, History shows only that subtask's versions.
5. Delete subtask/task: no errors, no orphan rows in the DB.
6. 21+ replacements: list length stays 20.
7. Keyboard: Tab to History/Copy/Restore, Enter toggles; dark mode renders correctly.

## 11. Implementation steps

| # | Step | Size |
|---|---|---|
| 1 | shared: `NoteVersionSchema`, `NOTE_VERSIONS_PER_TARGET`, `ListNoteVersionsQuery`; `pnpm build` | S |
| 2 | db: `schema.ts` table + migration `0001_note_versions`; migration upgrade test | S |
| 3 | services: `note-versions.ts` (`snapshot`, `list`), wire in `index.ts`, hook into `tasks.update` / `subtasks.update`; service tests | M |
| 4 | http: `GET /api/tasks/:id/note-versions` + query validation; REST tests | S |
| 5 | mcp: optional description text on `update_task` / `update_subtask`; MCP tests | S |
| 6 | plugin: none | - |
| 7 | web: keys/queries/invalidate, `NoteHistory`, wire into `TaskPage` and `SubtaskRow` | M |
| 8 | docs: `CONTRACT.md` (REST row, notes semantics, invalidation mapping), `README.md` (data model + REST mention); run `pnpm test` and `pnpm typecheck` | S |

Total: M.

## 12. Open questions

| # | Question | Proposed default |
|---|---|---|
| 1 | Version `add_note` appends too? | No: appends are additive and already logged; only replace/clear loses data. |
| 2 | Retention cap per target? | 20 (shared constant); revisit if storage matters. |
| 3 | Include `description` history now (add a `field` column)? | No, notes only; a `field` column can be added later via an additive migration. |
| 4 | Restore via existing PATCH (no new endpoint)? | Yes. |
| 5 | Entry point for subtasks whose notes were cleared? | Accept the gap; revisit with `ui-editing`. |
| 6 | Expose history to agents (`get_note_history` MCP tool)? | No; keeps tools and plugin untouched. |
| 7 | Tweak `update_task` / `update_subtask` MCP descriptions to mention preserved history? | Yes, text-only, no plugin or protocol impact. |
| 8 | Purge versions when the task/subtask is deleted (cascade) vs keep like activity? | Cascade; versions are unreachable once the parent is gone. |
