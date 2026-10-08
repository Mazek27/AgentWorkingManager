# Plan: task-documents

Catalog entry:

> **task-documents** - Agents upload longer Markdown (specs, plans, reports, long notes) as **documents attached to a
> task or subtask** with a plugin script that reads a local `.md` file, instead of pasting it into MCP tool
> arguments or leaving it in local files. Appended notes become **note entries** (one row per note) instead of
> growing the `tasks.notes` / `subtasks.notes` text.

Tag: `[MCP]` (new MCP tools, protocol v14, plugin script). Chosen design (approach A, approved 2026-10-08): two
tables `note_entries` + `task_documents` (with `document_versions`), a dependency-free plugin script that talks to
REST, read/attach MCP tools, a minimal read-only entries view in `NotesSection.tsx` now and the full UI after the
`web/src/components` refactor. AWM design task: `#PpKJs73auyv0`.

## 1. Problem

- Long Markdown has no home on the board. Agents either paste it into tool arguments (`add_note.text`, `update_task.description`,
  capped at 20000 / 10000 chars in `packages/shared/src/index.ts:1012-1016`, `:925`) or leave it as local files
  (`docs/plans/*.md`, `~/.awm/...` reports) that the board, its backup and other machines never see.
- `appendNote` (`packages/server/src/services/tasks.ts:87-91`) concatenates `[ts] text` paragraphs into one text
  column with no total cap, called from `addNote` (`:958-990`) and `release` (`:771-797`). Entries have no author,
  cannot be listed or paged, and `changelog.ts:21-35` has to re-parse them with a regex (`NOTE_ENTRY_RE`).

## 2. Scope

| In | Out (deliberately) |
|---|---|
| Table `note_entries`; `add_note`, `release_task` note and `POST /api/tasks/:id/notes` write entries | Splitting existing `[ts]` paragraphs of `tasks.notes` into entries (no backfill; old text stays in `notes`) |
| `notes` stays as a replaceable, versioned scratchpad (`update_task` / `update_subtask` `notes`, `note_versions`) | Dropping `notes` from list payloads (separate task `#QmkGIA6gorI0`) |
| Tables `task_documents` + `document_versions` (same name = new version, 20 kept) | Binary files, images, non-Markdown uploads, object storage |
| Plugin script `plugin/scripts/awm-doc.mjs` (document or `--as note`) | A `awm doc` CLI command in `packages/server` (open question 3) |
| MCP `attach_document`, `list_documents`, `get_document` | MCP delete / rename of documents (REST + UI only) |
| REST for entries and documents; `q` search covers entries and documents (LIKE) | FTS5 (later; see the storage research in task `#6xn-aLNgZ-nk`) |
| Protocol v14, plugin 0.19.0, CLAUDE.md block, skills | Full Documents UI, entries timeline, version browser (follow-up UI task, blocked by the refactor) |
| Minimal read-only entries list in `NotesSection.tsx` | Changes to GitHub import/export bodies |

## 3. Data model

**Migration `0018_note_entries_documents` (`packages/server/src/db/migrations.ts`)** - additive, no backfill:

```sql
CREATE TABLE IF NOT EXISTS note_entries (
  id          TEXT PRIMARY KEY,
  task_id     TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  subtask_id  TEXT REFERENCES subtasks(id) ON DELETE CASCADE,   -- NULL = task-level entry
  body        TEXT NOT NULL,
  agent_id    TEXT,                                             -- no FK, like activity / note_versions
  agent_name  TEXT,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS note_entries_target_idx ON note_entries(task_id, subtask_id, created_at);

CREATE TABLE IF NOT EXISTS task_documents (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id),
  task_id     TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  subtask_id  TEXT REFERENCES subtasks(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,                                    -- e.g. "spec.md"
  content     TEXT NOT NULL,
  size        INTEGER NOT NULL,                                 -- UTF-8 bytes of content
  version     INTEGER NOT NULL DEFAULT 1,
  agent_id    TEXT,
  agent_name  TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS task_documents_target_name_uq
  ON task_documents(task_id, coalesce(subtask_id, ''), name);
CREATE INDEX IF NOT EXISTS task_documents_project_idx ON task_documents(project_id);

CREATE TABLE IF NOT EXISTS document_versions (
  id           TEXT PRIMARY KEY,
  document_id  TEXT NOT NULL REFERENCES task_documents(id) ON DELETE CASCADE,
  version      INTEGER NOT NULL,
  content      TEXT NOT NULL,
  size         INTEGER NOT NULL,
  agent_id     TEXT,
  agent_name   TEXT,
  created_at   TEXT NOT NULL                                    -- when this version was written
);
CREATE UNIQUE INDEX IF NOT EXISTS document_versions_doc_version_uq ON document_versions(document_id, version);
```

Mirror the three tables in `packages/server/src/db/schema.ts` (`noteEntries`, `taskDocuments`, `documentVersions`).
Soft delete needs no column: entries and documents are hidden while their task (or subtask) has `deleted_at`, come
back with `restore`, and are removed by `awm purge` through the cascades (`foreign_keys = ON` in `db/index.ts:24`).

**Shared (`packages/shared/src/index.ts`)**

```
DOCUMENT_MAX_BYTES = 262_144                 // 256 KiB of UTF-8 per document (REST / script)
DOCUMENT_MCP_MAX_CHARS = 20_000              // attach_document inline cap; longer goes through the script
DOCUMENT_VERSIONS_KEPT = 20                  // previous versions kept per document
NOTE_ENTRIES_IN_DETAIL = 100                 // newest entries embedded in TaskDetail
DocumentName = z.string().trim().min(1).max(120)
  .regex(/^[^/\\\0]+\.md$/i)                 // a file name, no path, .md only

NoteEntrySchema    = { id, taskId, subtaskId: Id.nullable(), body, agentId: Id.nullable(), agentName: string.nullable(), createdAt }
DocumentMetaSchema = { id, taskId, subtaskId: Id.nullable(), name, size, version, agentId, agentName, createdAt, updatedAt }
DocumentSchema     = DocumentMetaSchema & { content }
DocumentVersionMetaSchema = { version, size, agentId, agentName, createdAt }

AttachDocumentInput = { name: DocumentName, content: string.min(1)
                        .refine(utf8Bytes <= DOCUMENT_MAX_BYTES), subtaskId?: Id }   // TextEncoder, browser-safe
ListNoteEntriesQuery = { subtaskId?: Id, before?: Timestamp, limit?: 1..200 (default 50) }

TaskDetailSchema += { noteEntries: NoteEntry[] (newest NOTE_ENTRIES_IN_DETAIL, oldest first),
                      noteEntriesTotal: number, documents: DocumentMeta[] }
ACTIVITY_TYPES  += 'document.attached', 'document.deleted'
```

`AddNoteInput` and `ReleaseTaskInput` are unchanged (text <= 20000). `Task.notes` / `Subtask.notes` stay.

## 4. Services

**`services/note-entries.ts`** (`createNoteEntriesService(ctx)`, wired in `services/index.ts` before `tasks`):

| Function | Behavior |
|---|---|
| `add(taskId, {text, subtaskId?}, actor)` | Inside the caller's transaction: validates the task is live and the subtask is a live subtask of it (404 `Subtask not found` otherwise, as `add_note` / `add_links` answer today), inserts a row. Returns the `NoteEntry`. |
| `list(taskId, query)` | Entries of a live task, newest first, paged by `before`; `subtaskId` filters to one subtask, absent = all. |
| `forDetail(taskId)` | Newest `NOTE_ENTRIES_IN_DETAIL` (returned oldest first) + total, for `TaskDetail`. |

`tasks.addNote` and `tasks.release` call `noteEntries.add` instead of `appendNote`; they still bump `updatedAt`,
record `note.added {text, subtaskId, entryId}` and emit `task.changed` / `subtask.changed` as today. `appendNote`
and its export are removed.

**`services/documents.ts`** (`createDocumentsService(ctx)`):

| Function | Behavior |
|---|---|
| `attach(taskId, input, actor)` | One IMMEDIATE transaction (`context.ts:40`). Checks live task / subtask (404); the size cap is enforced by `AttachDocumentInput` at the boundary (400, no new error class). No row with `(task, subtask, name)`: insert version 1. Existing row: copy its current content into `document_versions`, update content / size / author, `version + 1`, prune versions beyond `DOCUMENT_VERSIONS_KEPT` (oldest first). Identical content: no new version, return the existing meta with `unchanged: true`. Records `document.attached {documentId, name, size, version, subtaskId}`, emits `task.changed`. |
| `list(taskId, subtaskId?)` | Metas of a live task, by `subtask_id NULLS FIRST, name`. |
| `get(documentId, version?)` | Content of the current or a kept version; 404 when the task is deleted or the version was pruned. |
| `versions(documentId)` | `DocumentVersionMeta[]`, newest first, including the current one. |
| `delete(documentId, actor)` | Hard delete (versions cascade); `document.deleted {documentId, name, subtaskId}`; `task.changed`. |

**`services/task-queries.ts`** (`:265-316`): the `q` term filter adds `EXISTS` over `note_entries.body` and over
`task_documents.name` / `content` of the task, with the same `likeEsc` escaping. **`services/changelog.ts`**:
`pickSummary` takes the newest task-level entry first and falls back to parsing `notes` (old boards).
`tasks.get` (TaskDetail) adds `noteEntries`, `noteEntriesTotal` and `documents`.

## 5. MCP tools

| Tool | Args (+ `agentId`) | Result | Errors |
|---|---|---|---|
| `add_note` (changed semantics) | unchanged | `TaskDetail` (now with the new entry in `noteEntries`) | as today |
| `attach_document` (new) | `taskId`, `name`, `content` (<= `DOCUMENT_MCP_MAX_CHARS`), `subtaskId?` | `DocumentMeta` (+ `unchanged`) | not found, subtask mismatch, invalid name, too long ("use the plugin script") |
| `list_documents` (new) | `taskId`, `subtaskId?` | `{ documents: DocumentMeta[] }` | not found |
| `get_document` (new) | `documentId`, `version?` | `Document` | not found / version pruned |

`get_task` and the `awm://task/{taskId}` resource return the new `TaskDetail` fields (document metas only, never
content). Field descriptions reuse `MARKDOWN_TEXT` (`mcp/tools.ts:68-70`) for `content`.

## 6. REST & SSE

| Method | Path | Body / query | Response |
|---|---|---|---|
| POST | `/api/tasks/:id/notes` | unchanged | `TaskDetail` (writes an entry) |
| GET | `/api/tasks/:id/note-entries` | `ListNoteEntriesQuery` | `{ entries: NoteEntry[], total }` |
| GET | `/api/tasks/:id/documents` | `?subtaskId=` | `DocumentMeta[]` |
| POST | `/api/tasks/:id/documents` | `AttachDocumentInput` | 201 `DocumentMeta` (200 + `unchanged: true` when identical) |
| GET | `/api/documents/:id` | `?version=` `?raw=1` | `Document`, or `text/markdown; charset=utf-8` with `Content-Disposition: attachment` when `raw=1` |
| GET | `/api/documents/:id/versions` | - | `DocumentVersionMeta[]` |
| DELETE | `/api/documents/:id` | - | 204 |

Attribution through `x-awm-agent-id` (`http/actor.ts`). The body limit (`AWM_MAX_BODY_BYTES`, 1 MiB) stays above
`DOCUMENT_MAX_BYTES` plus JSON escaping; a lower configured limit answers 413 first. No new `ServerEvent` types:
`task.changed` already invalidates the task detail; the web client also invalidates the `note-entries` and
`documents` query keys on it (`api/invalidate.ts`). `docs/CONTRACT.md`: new rows in the REST table, sections
"Note entries" and "Documents", the `note.added` payload gains `entryId`, activity rows for `document.*`, limits.

## 7. Claude Code plugin

- **New `plugin/scripts/awm-doc.mjs`** - the first non-hook script. Not listed in `hooks.json` (the hook command
  rule in `CLAUDE.md` and `plugin/test/hooks.test.mjs:1471-1474` stays as is). Dependency-free; imports
  `baseUrl`, `authToken` and `agentHeaders` from `../hooks/scripts/lib.mjs`; `api()` gets an optional
  `timeoutMs` (the script uses 10 s, hooks keep 3 s). It does **not** use `main()` (no stdin, not fail-open).

  ```
  node "${CLAUDE_PLUGIN_ROOT}/scripts/awm-doc.mjs" --agent <agentId> --task <taskId> [--subtask <id>]
       --file <path.md> [--name <name.md>] [--as note] [--awm-url <url>]
  ```

  - `--agent` falls back to `AWM_AGENT_ID`; required.
  - Document mode (default): `name` = `--name` or the file's basename; POST `/api/tasks/:id/documents`.
  - `--as note`: POST `/api/tasks/:id/notes` with the file content (<= 20000 chars).
  - Reads the file as UTF-8; rejects a missing file, a NUL byte, an empty file or one over the limit before any
    request (exit 1). Prints one JSON line on success (`{documentId, name, version, unchanged}` or
    `{entryId}`), exit 0; server or network error: message on stderr, exit 2.
- **Protocol v14**: `AWM_PROTOCOL_VERSION = 14` (`shared/index.ts:13`), `PROTOCOL_VERSION = 14` and a new
  `protocolLines()` step (`lib.mjs:18`, `:352-368`), `MCP_INSTRUCTIONS` step 12 (`mcp/server.ts`), the CLAUDE.md
  block (`cli/claude-md-block.ts`), both skills (`plugin/skills/awm-*/SKILL.md`), new fingerprints in
  `packages/server/src/protocol.test.ts`. Rule text (MCP / CLAUDE.md variant):
  > Long Markdown (over ~2000 characters, or an existing `.md` file such as a spec, plan or report) does not go
  > into tool arguments: attach it to the task as a document (`attach_document`, or the plugin script
  > `awm-doc.mjs` for files) and mention the document in a short note. `add_note` is for short progress notes;
  > each call is one entry.

  The plugin's `protocolLines` and skills give the exact script command line.
- Plugin 0.19.0 in `plugin/.claude-plugin/plugin.json`, `plugin/package.json`, `.claude-plugin/marketplace.json`;
  `plugin/README.md` documents the script (and fixes its stale "Protocol v11", `:32`).
- `precompact-note.mjs` keeps posting to `/notes` (now one entry per compaction).

## 8. Web UI

- **Now (backend PR)**: `components/task/NotesSection.tsx` (moved to `task/NotesSection/` by `refactor/web-components`,
  so the edit stays an import + one element; the list itself lives in a new file) renders
  `TaskDetail.noteEntries` read-only under the scratchpad notes: author, relative time, `MarkdownText` body, "N
  older entries" hint when `noteEntriesTotal` is larger. The append row (`useAddNote`) stays and now creates an
  entry. Documents get only a count line ("3 documents") so they are discoverable. `describeActivity` in
  `ActivityTimeline.tsx` gets one-line texts for `document.attached` / `document.deleted` now: its `switch` is
  exhaustive over `ActivityType`, so the new activity types do not typecheck without them.
- **Later (UI task, `blockedBy` the refactor task `#NBTnV952C2xO`)**: Documents card (list, Markdown preview, raw /
  download via `?raw=1`, versions, delete), subtask entries in `SubtaskRow`, entry paging via `note-entries`.

## 9. Status rules / edge cases

- Entries and documents do not change task or subtask status. Attaching to a `done` or archived task is allowed
  (handoff artifacts often come last); attaching to a deleted task answers 404 "not found (deleted)".
- A subtask moved to the trash (also by `sync_subtasks` with `prune`) hides its entries and documents; restoring it
  shows them again, and `awm purge` deletes them (cascade), the same as `note_versions`.
- Two agents uploading the same name concurrently: the IMMEDIATE transaction serializes them; both become versions.
- Same name on the task and on one of its subtasks are different documents (the unique index includes `subtask_id`).
- Old boards: `notes` text written by `appendNote` before v14 keeps showing as notes; nothing is lost or moved.
- v13 agents (old plugin) keep working: `add_note` has the same arguments, and they get the usual protocol notice.

## 10. Tests

- `note-entries.test.ts`: add to task / subtask, subtask of another task -> 404, deleted task -> 404, list paging
  and `subtaskId` filter, `forDetail` cap and total, cascade on purge, `release` with note writes an entry.
- `documents.test.ts`: first attach v1, re-attach v2 with version row, identical content -> `unchanged`, prune to
  20, size limit, invalid names (`../x.md`, `a.txt`, empty), same name on task vs subtask, delete, deleted task
  hides documents, restore shows them again, concurrent attach.
- `migrations.test.ts`: 0018 applies on a v0017 DB with notes intact.
- REST (`http/*.test.ts`): every route above incl. `raw=1` headers, 400 over `DOCUMENT_MAX_BYTES`, 413 over the body limit, agent attribution.
- MCP (`mcp/tools.test.ts`): `attach_document` (inline cap message), `list_documents`, `get_document` (version),
  `add_note` returns the entry in `noteEntries`.
- `task-queries.test.ts`: `q` hits an entry body and a document's content.
- `changelog.test.ts`: summary from the newest entry; legacy `notes` fallback.
- `protocol.test.ts`: v14 fingerprints, plugin version, skills mention `protocolVersion ... 14`.
- Plugin (`plugin/test/awm-doc.test.mjs`): mock server; document mode, `--as note`, missing `--agent`, missing
  file, NUL byte, too large, 404 -> exit 2, `AWM_URL` / token handling; `hooks.json` lists no `scripts/` path.
- Web (`NotesSection` test): entries render, hint for older entries.
- Manual: upload a 100 KB spec with the script, see it in `get_task` metas and in the UI count; search finds it.

## 11. Implementation steps

1. Shared schemas and constants; migration 0018 + `schema.ts`; `note-entries` service; switch `addNote` /
   `release`; `TaskDetail.noteEntries`; changelog fallback; tests.
2. `documents` service; REST routes; MCP `attach_document` / `list_documents` / `get_document`; search over
   entries and documents; tests.
3. Read-only entries + documents count in `NotesSection.tsx`; query keys and invalidation; web test.
4. Plugin script `awm-doc.mjs` + `api()` timeout; plugin tests.
5. Protocol v14 texts (MCP instructions, CLAUDE.md block, `protocolLines`, skills), plugin 0.19.0, fingerprints.
6. `docs/CONTRACT.md`, `README.md`, `plugin/README.md`, this plan's index row; `pnpm test`, `pnpm typecheck`.
7. Rebuild the Docker container (`docker compose up -d --build`) and update the plugin.
8. Follow-up UI task (blocked by `#NBTnV952C2xO`): full Documents card and entries timeline.

## 12. Open questions

1. **Document deletion: hard or soft?** Default: hard delete with `document.deleted` activity (versions go too);
   the trash stays task/subtask-level.
2. **Other file types (`.txt`, `.json`, logs)?** Default: `.md` only now; widening is a regex change.
3. **Agents without the plugin** (`awm init` users): Default: they use `attach_document` (<= 20000 chars); an
   `awm doc attach` CLI command is a later addition if needed.
4. **Should `update_task` `notes` (scratchpad) stay writable by agents?** Default: yes, unchanged and versioned;
   the protocol steers progress to `add_note` entries.
