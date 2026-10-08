# Task Documents + Note Entries Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Agents attach long Markdown to tasks as versioned documents (MCP tools, REST, a plugin upload script) and every `add_note` / `release_task` note becomes one `note_entries` row instead of growing `tasks.notes`.

**Architecture:** Migration `0018` adds `note_entries`, `task_documents` and `document_versions`. Two new services (`note-entries`, `documents`) own all writes (activity + bus events through `ctx.mutate`), REST routes and MCP tools stay thin. `TaskDetail` embeds the newest entries and the document metas. A dependency-free plugin script uploads local `.md` files over REST. Protocol v14 tells agents to use documents for long Markdown.

**Tech Stack:** TypeScript (ESM, `.js` import suffixes), zod v4, Hono, Drizzle + better-sqlite3, `@modelcontextprotocol/sdk`, React 19 + TanStack Query, vitest 4, plain Node >= 20 ESM for the plugin.

**Spec:** `docs/plans/task-documents.md` (approved 2026-10-08, open questions resolved with their defaults: hard delete, `.md` only, no `awm doc` CLI, `update_task` `notes` stays writable).

## Global Constraints

- `DOCUMENT_MAX_BYTES = 262_144` (256 KiB of UTF-8 per document, REST / script).
- `DOCUMENT_MCP_MAX_CHARS = 20_000` (`attach_document` inline cap; longer goes through the plugin script).
- `DOCUMENT_VERSIONS_KEPT = 20` (previous versions kept per document, oldest pruned first).
- `NOTE_ENTRIES_IN_DETAIL = 100` (newest entries embedded in `TaskDetail`, returned oldest first, plus `noteEntriesTotal`).
- `ListNoteEntriesQuery`: `subtaskId?`, `before?` (ISO, exclusive), `limit` 1..200, default 50.
- Migration id `0018_note_entries_documents`, additive, **no backfill**; old `[ts] text` paragraphs stay in `notes`. Mirror the three tables in `packages/server/src/db/schema.ts` (`noteEntries`, `taskDocuments`, `documentVersions`).
- `AddNoteInput` and `ReleaseTaskInput` are unchanged (text <= 20000). `Task.notes` / `Subtask.notes` stay as the replaceable, versioned scratchpad.
- Documents: `.md` only; same `(task, subtask, name)` = new version; identical content = no write, `unchanged: true`; delete is a hard delete (REST only, versions cascade); attaching to done / archived tasks is allowed, to deleted tasks 404.
- Entries and documents never change a task or subtask status. A trashed subtask hides its entries and documents; `awm purge` deletes them (FK cascade, `foreign_keys = ON`).
- New activity types `document.attached {documentId, name, size, version, subtaskId}` and `document.deleted {documentId, name, subtaskId}`; `note.added` gains `entryId`. **No new `ServerEvent` types**: `task.changed` is the signal.
- MCP: new tools `attach_document`, `list_documents`, `get_document`; `get_task` / the `awm://task/{taskId}` resource return document metas only, never content.
- Plugin script `plugin/scripts/awm-doc.mjs`: dependency-free, imports `baseUrl` / `agentHeaders` / `api` from `../hooks/scripts/lib.mjs`, 10 s timeout (hooks keep 3 s), not listed in `hooks.json`, does **not** use `main()`. Exit 0 = one JSON line on stdout, 1 = usage / file error before any request, 2 = server or network error.
- Protocol v14: `AWM_PROTOCOL_VERSION = 14`, plugin `PROTOCOL_VERSION = 14`, plugin `0.19.0` in `plugin/.claude-plugin/plugin.json`, `plugin/package.json`, `.claude-plugin/marketplace.json`.
- Repo conventions (CLAUDE.md): ESM with `.js` suffixes in server imports; validate at the boundary with `@awm/shared` schemas; every state change goes through a service (activity + bus events); domain errors `NotFoundError` -> 404, `ConflictError` -> 409, MCP `isError`; update `docs/CONTRACT.md` with every API change.
- `@awm/shared` is consumed from its `dist/`: after **every** edit to `packages/shared/src/index.ts` run `pnpm --filter @awm/shared build` before server / web tests or typecheck.
- Web scope is only the read-only entries list + document count (plus the two `describeActivity` cases the new activity types force). No new queries in `api/queries.ts`.
- Every commit message ends with:
  ```
  Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_01EWBmbtkV2GVQ8fjSx7WGbT
  ```

## Review Focus

1. **Document names in the download header.** `GET /api/documents/:id?raw=1` puts the name into `Content-Disposition`. A name with CR/LF or `"` would inject or break the header, and a non-ASCII name (`plan ł.md`) makes `Headers.set` throw a TypeError (header values must be Latin-1). Expected: control characters and `"` are rejected at the boundary, and non-ASCII names download with an ASCII fallback plus `filename*=UTF-8''…`. The spec's regex `^[^/\\\0]+\.md$` is tightened here (Task 1 schema test + Task 4 raw-download test).
2. **Entries and documents of a trashed subtask.** `sync_subtasks` `prune` and the UI move subtasks to the trash. Their entries and documents must disappear from `TaskDetail`, the lists and the `q` search, and come back on restore. Expected: hidden but not deleted (Task 2 entries test, Task 3 documents + search tests).
3. **Size of MCP task results.** `TaskDetail` embeds up to 100 entries of up to 20000 chars each, and every task-returning tool (`get_task`, `add_note`, `update_task`, …) would send them all. Expected: MCP results keep only the newest 20 entries (`MCP_TASK_NOTE_ENTRIES_LIMIT`) and `noteEntriesTotal` says how many exist; REST keeps 100 (Task 2 MCP test).
4. **Files saved on Windows.** Editors add a UTF-8 BOM. Without stripping it, an otherwise identical re-upload is a "changed" version and the rendered document starts with an invisible character. Expected: the script drops a leading BOM before sending (Task 7 test).
5. **Boards from before v14.** Existing `notes` hold `[2026-…Z] text` paragraphs written by the old `appendNote`. Expected: they keep showing as the scratchpad, nothing is moved, and the changelog summary still falls back to them when a task has no entries (Task 2 changelog test).

**Merge-conflict note.** Another session is refactoring `packages/web/src/components` on `refactor/web-components` (spec `docs/plans/web-components-refactor.md` on that branch). It moves `components/task/NotesSection.tsx` to `task/NotesSection/` and `describeActivity` from `components/ActivityTimeline.tsx` to `lib/activity.ts`, and splits `api/queries.ts` into `api/queries/*`. `api/keys.ts` and `api/invalidate.ts` only get import changes there. To keep the conflict small, this plan touches `NotesSection.tsx` with one import + one element, puts the list into a **new** file `components/task/NoteEntriesList.tsx`, adds two `case`s to `describeActivity`, and does not touch `api/queries.ts`. Whichever branch merges second re-applies those three small edits at the new paths.

## File Structure

| File | Responsibility |
|---|---|
| `packages/shared/src/index.ts` | Constants, `DocumentName`, `utf8Bytes`, `NoteEntrySchema`, `DocumentMetaSchema`, `TaskDocumentSchema`, `DocumentVersionMetaSchema`, `AttachDocumentInput` / `AttachDocumentMcpInput` / `AttachDocumentResultSchema`, `ListNoteEntriesQuery`, `NoteEntriesPageSchema`, `ListDocumentsQuery`, `GetDocumentQuery`; `TaskDetailSchema` += `noteEntries`, `noteEntriesTotal`, `documents`; `ACTIVITY_TYPES` += `document.*`; `AWM_PROTOCOL_VERSION = 14` |
| `packages/server/src/db/migrations.ts`, `db/schema.ts` | Migration `0018_note_entries_documents`, Drizzle tables |
| `packages/server/src/services/task-queries.ts` | Shared read helpers `mustGetLiveTaskRef`, `assertLiveSubtaskOf`, `authorOf`; `q` search over entries and documents |
| `packages/server/src/services/note-entries.ts` (new) | `add`, `list`, `forDetail` |
| `packages/server/src/services/documents.ts` (new) | `attach`, `list`, `forDetail`, `get`, `versions`, `delete` |
| `packages/server/src/services/tasks.ts` | `addNote` / `release` write entries; `get` embeds entries + documents; `appendNote` removed |
| `packages/server/src/services/changelog.ts` | `noteSummary`: newest task-level entry, else legacy `notes` |
| `packages/server/src/services/index.ts` | Wiring (both new services before `tasks`) |
| `packages/server/src/http/routes/tasks.ts`, `http/routes/documents.ts` (new), `app.ts` | REST |
| `packages/server/src/mcp/tools.ts`, `mcp/results.ts`, `mcp/server.ts` | MCP tools, result trimming, instructions step 12 |
| `packages/server/src/cli/format.ts` | `awm task show` lists the newest entries |
| `packages/server/src/cli/claude-md-block.ts`, `protocol.test.ts` | CLAUDE.md step 14, fingerprints v14 |
| `packages/web/src/components/task/NoteEntriesList.tsx` (new), `task/NotesSection.tsx`, `components/ActivityTimeline.tsx`, `api/keys.ts`, `api/invalidate.ts` | Minimal web |
| `plugin/scripts/awm-doc.mjs` (new), `plugin/hooks/scripts/lib.mjs`, `session-start.mjs`, `capture-state.mjs`, skills, manifests | Plugin |
| `docs/CONTRACT.md`, `README.md`, `plugin/README.md`, `docs/plans/README.md` | Docs |

---

### Task 0: Prepare the worktree

Not a code task; no commit.

- [ ] **Step 1: Install and build shared**

Run (from the worktree root):
```bash
pnpm install
pnpm --filter @awm/shared build
```
Expected: install finishes; `packages/shared/dist/index.js` exists.

- [ ] **Step 2: Baseline**

Run: `pnpm test`
Expected: every package passes (server, web, plugin). If something already fails on a clean checkout, stop and report it before changing code.

---

### Task 1: Shared schemas, migration 0018 and Drizzle tables

**Files:**
- Modify: `packages/shared/src/index.ts` (new section before the `// Handoff summaries (CONTRACT "Handoff summary")` section header; query schemas right after `ListNoteVersionsQuery`)
- Modify: `packages/server/src/db/migrations.ts` (append entry)
- Modify: `packages/server/src/db/schema.ts` (after `noteVersions`)
- Modify: `packages/server/src/db/db.test.ts`
- Create: `packages/server/src/documents-schemas.test.ts`

**Interfaces:**
- Consumes: nothing new.
- Produces (all exported from `@awm/shared`): `DOCUMENT_MAX_BYTES`, `DOCUMENT_MCP_MAX_CHARS`, `DOCUMENT_VERSIONS_KEPT`, `NOTE_ENTRIES_IN_DETAIL`, `NOTE_ENTRIES_PAGE_DEFAULT` (50), `NOTE_ENTRIES_PAGE_MAX` (200); `utf8Bytes(text: string): number`; `DocumentName`; `NoteEntrySchema` / `NoteEntry`; `DocumentMetaSchema` / `DocumentMeta`; `TaskDocumentSchema` / `TaskDocument` (meta + `content`; named `TaskDocument`, not `Document`, to avoid shadowing the DOM global in the web package); `DocumentVersionMetaSchema` / `DocumentVersionMeta`; `AttachDocumentInput` (schema + type); `AttachDocumentMcpInput`; `AttachDocumentResultSchema` / `AttachDocumentResult` (meta + `unchanged: boolean`); `ListNoteEntriesQuery` (schema + `z.output` type); `NoteEntriesPageSchema` / `NoteEntriesPage` (`{entries, total}`); `ListDocumentsQuery`; `GetDocumentQuery` (`{version?: number, raw?: boolean}`).
- Produces (server): Drizzle tables `noteEntries`, `taskDocuments`, `documentVersions` in `db/schema.ts`.

- [ ] **Step 1: Write the failing schema test**

Create `packages/server/src/documents-schemas.test.ts`:
```ts
import { describe, expect, it } from 'vitest';
import {
  AttachDocumentInput,
  AttachDocumentMcpInput,
  DOCUMENT_MAX_BYTES,
  DOCUMENT_MCP_MAX_CHARS,
  DocumentName,
  GetDocumentQuery,
  ListNoteEntriesQuery,
  utf8Bytes,
} from '@awm/shared';

describe('document and note-entry schemas', () => {
  it('utf8Bytes counts UTF-8 bytes', () => {
    expect(utf8Bytes('abc')).toBe(3);
    expect(utf8Bytes('ł')).toBe(2);
    expect(utf8Bytes('€')).toBe(3);
    expect(utf8Bytes('😀')).toBe(4);
    expect(utf8Bytes('')).toBe(0);
  });

  it('DocumentName accepts .md file names and rejects paths, other extensions and header-breaking characters', () => {
    for (const ok of ['spec.md', 'PLAN.MD', 'report 2026-10-08.md', 'ł-notatki.md']) {
      expect(DocumentName.safeParse(ok).success, ok).toBe(true);
    }
    expect(DocumentName.parse('  spec.md  ')).toBe('spec.md');
    for (const bad of ['', '.md', 'a.txt', 'a.md.txt', '../x.md', 'dir/x.md', 'dir\\x.md', 'a\nb.md', 'a\rb.md', 'a"b.md', 'C:x.md', `${'a'.repeat(118)}.md`]) {
      expect(DocumentName.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('AttachDocumentInput caps content at DOCUMENT_MAX_BYTES UTF-8 bytes and rejects empty content', () => {
    const ok = (content: string) => AttachDocumentInput.safeParse({ name: 'a.md', content }).success;
    expect(ok('x'.repeat(DOCUMENT_MAX_BYTES))).toBe(true);
    expect(ok('x'.repeat(DOCUMENT_MAX_BYTES + 1))).toBe(false);
    expect(ok('ł'.repeat(DOCUMENT_MAX_BYTES / 2))).toBe(true);
    expect(ok(`${'ł'.repeat(DOCUMENT_MAX_BYTES / 2)}x`)).toBe(false);
    expect(ok('')).toBe(false);
  });

  it('AttachDocumentMcpInput caps inline content at DOCUMENT_MCP_MAX_CHARS and points to the plugin script', () => {
    expect(AttachDocumentMcpInput.safeParse({ name: 'a.md', content: 'x'.repeat(DOCUMENT_MCP_MAX_CHARS) }).success).toBe(true);
    const tooLong = AttachDocumentMcpInput.safeParse({ name: 'a.md', content: 'x'.repeat(DOCUMENT_MCP_MAX_CHARS + 1) });
    expect(tooLong.success).toBe(false);
    expect(JSON.stringify(tooLong.error?.issues)).toContain('awm-doc.mjs');
  });

  it('ListNoteEntriesQuery defaults limit to 50, bounds it to 1..200 and normalises before to UTC', () => {
    const defaults = ListNoteEntriesQuery.parse({});
    expect(defaults.limit).toBe(50);
    expect(defaults.subtaskId).toBeUndefined();
    expect(defaults.before).toBeUndefined();
    expect(ListNoteEntriesQuery.parse({ limit: '200' }).limit).toBe(200);
    expect(ListNoteEntriesQuery.safeParse({ limit: '0' }).success).toBe(false);
    expect(ListNoteEntriesQuery.safeParse({ limit: '201' }).success).toBe(false);
    expect(ListNoteEntriesQuery.parse({ before: '2026-10-08T10:00:00+02:00' }).before).toBe('2026-10-08T08:00:00.000Z');
    expect(ListNoteEntriesQuery.safeParse({ before: 'yesterday' }).success).toBe(false);
  });

  it('GetDocumentQuery parses version and raw', () => {
    expect(GetDocumentQuery.parse({ version: '2', raw: '1' })).toEqual({ version: 2, raw: true });
    const none = GetDocumentQuery.parse({});
    expect(none.version).toBeUndefined();
    expect(none.raw).toBeUndefined();
    expect(GetDocumentQuery.safeParse({ version: '0' }).success).toBe(false);
    expect(GetDocumentQuery.parse({ raw: '' }).raw).toBeUndefined();
  });
});
```

- [ ] **Step 2: Write the failing migration test**

In `packages/server/src/db/db.test.ts`, add `'document_versions'`, `'note_entries'` and `'task_documents'` to the `expect.arrayContaining([...])` table list of `creates all tables, enables foreign keys and is idempotent`, then append after the `migration 0015_soft_delete` describe (before `describe('EventBus'`):
```ts
describe('migration 0018_note_entries_documents', () => {
  it('adds note_entries, task_documents and document_versions to a DB at 0017 with notes intact; unique name per target; cascades; idempotent', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    runMigrations(sqlite, MIGRATIONS.filter((m) => m.id < '0018'));
    const ts = '2026-01-01T00:00:00.000Z';
    sqlite.prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)').run('p', 'demo', ts, ts);
    const addTask = sqlite.prepare(
      'INSERT INTO tasks (id, project_id, title, status, notes, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    addTask.run('t', 'p', 'Existing', 'in_progress', '[2026-01-01T00:00:00Z] old note', 1, ts, ts);
    addTask.run('u', 'p', 'Other', 'todo', null, 2, ts, ts);
    sqlite
      .prepare('INSERT INTO subtasks (id, task_id, title, status, notes, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('s', 'u', 'Step', 'todo', 'sub notes', 1, ts, ts);

    const upTo0018 = MIGRATIONS.filter((m) => m.id < '0019');
    expect(runMigrations(sqlite, upTo0018)).toEqual(['0018_note_entries_documents']);
    expect(runMigrations(sqlite, upTo0018)).toEqual([]);
    // No backfill: the old notes text stays where it was.
    expect(sqlite.prepare('SELECT notes FROM tasks WHERE id = ?').pluck().get('t')).toBe('[2026-01-01T00:00:00Z] old note');
    expect(sqlite.prepare('SELECT notes FROM subtasks WHERE id = ?').pluck().get('s')).toBe('sub notes');
    expect(sqlite.prepare('SELECT COUNT(*) FROM note_entries').pluck().get()).toBe(0);

    const entry = sqlite.prepare('INSERT INTO note_entries (id, task_id, subtask_id, body, created_at) VALUES (?, ?, ?, ?, ?)');
    entry.run('e1', 't', null, 'a', ts);
    entry.run('e2', 'u', 's', 'b', ts);
    expect(() => entry.run('e3', 'nope', null, 'x', ts)).toThrow(/FOREIGN KEY/);

    const doc = sqlite.prepare(
      'INSERT INTO task_documents (id, project_id, task_id, subtask_id, name, content, size, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    doc.run('d1', 'p', 't', null, 'spec.md', '# Spec', 6, ts, ts);
    doc.run('d2', 'p', 'u', 's', 'spec.md', '# Sub', 5, ts, ts);
    doc.run('d3', 'p', 'u', null, 'spec.md', '# Task', 6, ts, ts); // same name on the task and on its subtask
    expect(() => doc.run('d4', 'p', 't', null, 'spec.md', 'dup', 3, ts, ts)).toThrow(/UNIQUE/);
    expect(() => doc.run('d5', 'p', 'u', 's', 'spec.md', 'dup', 3, ts, ts)).toThrow(/UNIQUE/);
    expect(sqlite.prepare('SELECT version FROM task_documents WHERE id = ?').pluck().get('d1')).toBe(1);
    sqlite
      .prepare('INSERT INTO document_versions (id, document_id, version, content, size, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('v1', 'd2', 1, 'old', 3, ts);
    expect(() =>
      sqlite
        .prepare('INSERT INTO document_versions (id, document_id, version, content, size, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run('v2', 'd2', 1, 'again', 5, ts),
    ).toThrow(/UNIQUE/);

    sqlite.prepare('DELETE FROM subtasks WHERE id = ?').run('s');
    expect(sqlite.prepare('SELECT id FROM note_entries ORDER BY id').pluck().all()).toEqual(['e1']);
    expect(sqlite.prepare('SELECT id FROM task_documents ORDER BY id').pluck().all()).toEqual(['d1', 'd3']);
    expect(sqlite.prepare('SELECT COUNT(*) FROM document_versions').pluck().get()).toBe(0);
    sqlite.prepare('DELETE FROM tasks WHERE id = ?').run('t');
    expect(sqlite.prepare('SELECT id FROM note_entries').pluck().all()).toEqual([]);
    expect(sqlite.prepare('SELECT id FROM task_documents').pluck().all()).toEqual(['d3']);
    sqlite.close();
  });
});
```

- [ ] **Step 3: Run the tests to verify they fail**

Run: `pnpm --filter @awm/server exec vitest run src/documents-schemas.test.ts src/db/db.test.ts`
Expected: FAIL. The schema test fails with `utf8Bytes is not a function` (or "does not provide an export named"), the migration test with `expected [] to deeply equal [ '0018_note_entries_documents' ]`, and the table-list test is missing the three tables.

- [ ] **Step 4: Add the shared schemas (block A)**

In `packages/shared/src/index.ts`, insert this block directly above the `// ---` line that precedes `// Handoff summaries (CONTRACT "Handoff summary")` (it must come before `TaskDetailSchema`, which Tasks 2 and 3 extend):
```ts
// ---------------------------------------------------------------------------
// Note entries and task documents (CONTRACT "Note entries", "Documents")
// ---------------------------------------------------------------------------

/** Max UTF-8 bytes of one document's content (REST / the plugin script `awm-doc.mjs`). */
export const DOCUMENT_MAX_BYTES = 262_144;
/** Max chars of `attach_document` content over MCP; longer files go through the plugin script. */
export const DOCUMENT_MCP_MAX_CHARS = 20_000;
/** Previous versions kept per document; older ones are pruned. */
export const DOCUMENT_VERSIONS_KEPT = 20;
/** Newest note entries embedded in TaskDetail (`noteEntriesTotal` counts all of them). */
export const NOTE_ENTRIES_IN_DETAIL = 100;
/** `GET /api/tasks/:id/note-entries` default / max `limit`. */
export const NOTE_ENTRIES_PAGE_DEFAULT = 50;
export const NOTE_ENTRIES_PAGE_MAX = 200;

/** UTF-8 byte length of `text` (a lone surrogate counts 3 bytes, as TextEncoder writes U+FFFD); runs anywhere. */
export function utf8Bytes(text: string): number {
  let n = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    n += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return n;
}

/**
 * Document name: a file name ending in `.md` (case-insensitive), 1-120 chars after trimming. No path separators,
 * none of the characters Windows forbids in file names (`:*?"<>|`) and no control characters: the name is sent
 * back in a `Content-Disposition` header (`?raw=1`).
 */
export const DocumentName = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[^/\\:*?"<>|\x00-\x1f\x7f]+\.md$/i, 'name must be a file name ending in .md (no path, no control characters)');

/** One note written by add_note / a release_task note / `POST /api/tasks/:id/notes` (one row per call). */
export const NoteEntrySchema = z.object({
  id: Id,
  taskId: Id,
  /** null = a task-level entry. */
  subtaskId: Id.nullable(),
  /** Markdown. */
  body: z.string(),
  /** Author; null = the human (UI). */
  agentId: Id.nullable(),
  agentName: z.string().nullable(),
  createdAt: Timestamp,
});
export type NoteEntry = z.infer<typeof NoteEntrySchema>;

/** A document's metadata (lists, TaskDetail, attach results). Never carries the content. */
export const DocumentMetaSchema = z.object({
  id: Id,
  taskId: Id,
  /** null = attached to the task itself. */
  subtaskId: Id.nullable(),
  name: z.string(),
  /** UTF-8 bytes of the content. */
  size: z.number().int(),
  /** 1 for the first upload, +1 per re-upload with different content under the same name. */
  version: z.number().int(),
  /** Who wrote this version; null = the human (UI). */
  agentId: Id.nullable(),
  agentName: z.string().nullable(),
  createdAt: Timestamp,
  /** When this version was written. */
  updatedAt: Timestamp,
});
export type DocumentMeta = z.infer<typeof DocumentMetaSchema>;

/** `get_document` / `GET /api/documents/:id`: a version's metadata plus its Markdown. */
export const TaskDocumentSchema = DocumentMetaSchema.extend({ content: z.string() });
export type TaskDocument = z.infer<typeof TaskDocumentSchema>;

/** One entry of `GET /api/documents/:id/versions` (newest first, the current version included). */
export const DocumentVersionMetaSchema = z.object({
  version: z.number().int(),
  size: z.number().int(),
  agentId: Id.nullable(),
  agentName: z.string().nullable(),
  /** When this version was written. */
  createdAt: Timestamp,
});
export type DocumentVersionMeta = z.infer<typeof DocumentVersionMetaSchema>;

/** `POST /api/tasks/:id/documents`: the same `name` on the same task / subtask stores a new version. */
export const AttachDocumentInput = z.object({
  name: DocumentName,
  content: z
    .string()
    .min(1)
    .refine((s) => utf8Bytes(s) <= DOCUMENT_MAX_BYTES, `content must be at most ${DOCUMENT_MAX_BYTES} bytes (UTF-8)`),
  subtaskId: Id.optional(),
});
export type AttachDocumentInput = z.infer<typeof AttachDocumentInput>;

/** MCP `attach_document`: inline content is capped lower; files go through the plugin script. */
export const AttachDocumentMcpInput = AttachDocumentInput.extend({
  content: z
    .string()
    .min(1)
    .max(
      DOCUMENT_MCP_MAX_CHARS,
      `content over ${DOCUMENT_MCP_MAX_CHARS} chars: upload the file with the plugin script awm-doc.mjs instead`,
    ),
});

/** Result of an attach: the document's metadata; `unchanged: true` when the content equalled the current version. */
export const AttachDocumentResultSchema = DocumentMetaSchema.extend({ unchanged: z.boolean() });
export type AttachDocumentResult = z.infer<typeof AttachDocumentResultSchema>;
```

- [ ] **Step 5: Add the query schemas (block B)**

Directly after `export type ListNoteVersionsQuery = z.infer<typeof ListNoteVersionsQuery>;` add (they use `FilterDatetime` and `emptyAsAbsent`, which are defined earlier in the file, so they cannot move into block A):
```ts
/** `GET /api/tasks/:id/note-entries`: newest first; `before` (exclusive, ISO) pages back; `subtaskId` = one subtask. */
export const ListNoteEntriesQuery = z.object({
  subtaskId: Id.optional(),
  before: FilterDatetime.optional(),
  limit: z.coerce.number().int().min(1).max(NOTE_ENTRIES_PAGE_MAX).default(NOTE_ENTRIES_PAGE_DEFAULT),
});
export type ListNoteEntriesQuery = z.output<typeof ListNoteEntriesQuery>;

/** `GET /api/tasks/:id/note-entries` response; `total` counts every visible entry of the filter (ignores `before`). */
export const NoteEntriesPageSchema = z.object({ entries: z.array(NoteEntrySchema), total: z.number().int() });
export type NoteEntriesPage = z.infer<typeof NoteEntriesPageSchema>;

/** `GET /api/tasks/:id/documents?subtaskId=`; omitted = the task's and all its live subtasks' documents. */
export const ListDocumentsQuery = z.object({ subtaskId: Id.optional() });
export type ListDocumentsQuery = z.infer<typeof ListDocumentsQuery>;

/** `GET /api/documents/:id?version=&raw=`: a kept older version; `raw=1` answers the Markdown as a download. */
export const GetDocumentQuery = z.object({
  version: z.coerce.number().int().min(1).optional(),
  raw: z.preprocess(emptyAsAbsent, z.stringbool().optional()),
});
export type GetDocumentQuery = z.output<typeof GetDocumentQuery>;
```

- [ ] **Step 6: Add the migration**

Append to the `MIGRATIONS` array in `packages/server/src/db/migrations.ts` (after `0017_tasks_project_position_idx`):
```ts
  {
    // Note entries + task documents (CONTRACT "Note entries", "Documents"): one row per appended note instead of a
    // growing notes column, and named Markdown documents with kept previous versions. New tables only, no backfill
    // (old `[ts] text` paragraphs stay in tasks.notes / subtasks.notes). All cascade from their task / subtask, so
    // `awm purge` removes them; agent columns have no FK (like activity / note_versions).
    id: '0018_note_entries_documents',
    sql: `
CREATE TABLE IF NOT EXISTS note_entries (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  subtask_id TEXT REFERENCES subtasks(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  agent_id TEXT,
  agent_name TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS note_entries_target_idx ON note_entries(task_id, subtask_id, created_at);

CREATE TABLE IF NOT EXISTS task_documents (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  subtask_id TEXT REFERENCES subtasks(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  content TEXT NOT NULL,
  size INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  agent_id TEXT,
  agent_name TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS task_documents_target_name_uq ON task_documents(task_id, coalesce(subtask_id, ''), name);
CREATE INDEX IF NOT EXISTS task_documents_project_idx ON task_documents(project_id);

CREATE TABLE IF NOT EXISTS document_versions (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES task_documents(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  content TEXT NOT NULL,
  size INTEGER NOT NULL,
  agent_id TEXT,
  agent_name TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS document_versions_doc_version_uq ON document_versions(document_id, version);
`,
  },
```

- [ ] **Step 7: Mirror the tables in Drizzle**

In `packages/server/src/db/schema.ts`, insert after the `noteVersions` table:
```ts
/**
 * Appended notes (CONTRACT "Note entries"): one row per add_note / release_task note. `subtaskId` null = a
 * task-level entry. Hidden while the subtask is in the trash; removed with their task / subtask (CASCADE).
 * No FK on the agent (name denormalised, like activity).
 */
export const noteEntries = sqliteTable(
  'note_entries',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    subtaskId: text('subtask_id').references(() => subtasks.id, { onDelete: 'cascade' }),
    body: text('body').notNull(),
    agentId: text('agent_id'),
    agentName: text('agent_name'),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('note_entries_target_idx').on(t.taskId, t.subtaskId, t.createdAt)],
);

/**
 * Markdown documents of a task or subtask (CONTRACT "Documents"): name unique per (task, subtask); the current
 * content lives here, previous versions in `documentVersions`. `size` = UTF-8 bytes of `content`.
 */
export const taskDocuments = sqliteTable(
  'task_documents',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    subtaskId: text('subtask_id').references(() => subtasks.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    content: text('content').notNull(),
    size: integer('size').notNull(),
    version: integer('version').notNull().default(1),
    agentId: text('agent_id'),
    agentName: text('agent_name'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('task_documents_target_name_uq').on(t.taskId, sql`coalesce(${t.subtaskId}, '')`, t.name),
    index('task_documents_project_idx').on(t.projectId),
  ],
);

/** Previous versions of a document (at most DOCUMENT_VERSIONS_KEPT per document, pruned by the service). */
export const documentVersions = sqliteTable(
  'document_versions',
  {
    id: text('id').primaryKey(),
    documentId: text('document_id')
      .notNull()
      .references(() => taskDocuments.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    content: text('content').notNull(),
    size: integer('size').notNull(),
    agentId: text('agent_id'),
    agentName: text('agent_name'),
    /** When this version was written (the document's `updatedAt` at that time). */
    createdAt: text('created_at').notNull(),
  },
  (t) => [uniqueIndex('document_versions_doc_version_uq').on(t.documentId, t.version)],
);
```
(The DDL in `migrations.ts` is what runs; this mirror only types the queries. If `tsc` rejects the `sql` expression in `uniqueIndex(...).on(...)`, list the plain columns `t.taskId, t.subtaskId, t.name` and add the comment `// DDL uses coalesce(subtask_id, '')`.)

- [ ] **Step 8: Build shared and run the tests**

Run:
```bash
pnpm --filter @awm/shared build
pnpm --filter @awm/server exec vitest run src/documents-schemas.test.ts src/db/db.test.ts
pnpm --filter @awm/server typecheck
```
Expected: both test files PASS; typecheck exits 0.

- [ ] **Step 9: Commit**

```bash
git add packages/shared/src/index.ts packages/server/src/db/migrations.ts packages/server/src/db/schema.ts packages/server/src/db/db.test.ts packages/server/src/documents-schemas.test.ts
git commit -m "feat(db): note_entries, task_documents and document_versions (migration 0018)

Shared schemas and limits for note entries and task documents.

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01EWBmbtkV2GVQ8fjSx7WGbT"
```

---

### Task 2: Note entries service; add_note and release_task write entries

**Files:**
- Modify: `packages/shared/src/index.ts` (`TaskDetailSchema`, `ChangelogEntrySchema.summary` comment)
- Modify: `packages/server/src/services/task-queries.ts` (three helpers)
- Create: `packages/server/src/services/note-entries.ts`
- Modify: `packages/server/src/services/index.ts`, `services/tasks.ts`, `services/changelog.ts`
- Modify: `packages/server/src/mcp/results.ts`, `mcp/tools.ts` (descriptions of `get_task` and `add_note`)
- Modify: `packages/server/src/cli/format.ts`
- Create: `packages/server/src/services/note-entries.test.ts`
- Modify tests: `services/services.test.ts`, `services/changelog.test.ts`, `http/app.test.ts`, `mcp/mcp.test.ts`, `cli/task-cmd.test.ts`

**Interfaces:**
- Consumes (Task 1): `noteEntries` table; `NoteEntry`, `NoteEntrySchema`, `NoteEntriesPage`, `ListNoteEntriesQuery`, `NOTE_ENTRIES_IN_DETAIL`, `NOTE_ENTRIES_PAGE_DEFAULT`.
- Produces:
  - `task-queries.ts`: `mustGetLiveTaskRef(db: Db, taskId: string): { id: string; projectId: string }`; `assertLiveSubtaskOf(db: Db, taskId: string, subtaskId: string): void`; `authorOf(db: Db, actor: Actor): { agentId: string | null; agentName: string | null }`. All throw `NotFoundError` with the existing hints (`DELETED_TASK_HINT`, `DELETED_SUBTASK_HINT`).
  - `note-entries.ts`: `createNoteEntriesService(ctx: ServiceContext)`, type `NoteEntriesService` with `add(taskId: string, input: { text: string; subtaskId?: string }, actor?: Actor): NoteEntry`, `list(taskId: string, query?: Partial<ListNoteEntriesQuery>): NoteEntriesPage`, `forDetail(taskId: string): { noteEntries: NoteEntry[]; noteEntriesTotal: number }`.
  - `Services.noteEntries`; `TaskDetail.noteEntries` / `TaskDetail.noteEntriesTotal`.
  - `changelog.ts`: `noteSummary(lastEntryBody: string | null | undefined, notes: string | null | undefined): string | null`.
  - `mcp/results.ts`: `MCP_TASK_NOTE_ENTRIES_LIMIT = 20`.
  - `tasks.ts`: `appendNote` is removed (no other importer).

- [ ] **Step 1: Write the failing service test**

Create `packages/server/src/services/note-entries.test.ts`:
```ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NOTE_ENTRIES_IN_DETAIL, type ServerEvent } from '@awm/shared';
import { openDb } from '../db/index.js';
import { NotFoundError } from '../errors.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from './index.js';

let svc: Services;
let events: ServerEvent[];
let sqlite: ReturnType<typeof openDb>['sqlite'];

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  const bus = new EventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  svc = createServices(opened.db, bus);
});

afterEach(() => {
  vi.useRealTimers();
  sqlite.close();
});

const setup = () => {
  const { agent, project } = svc.agents.register({ name: 'alice', project: 'demo' });
  const task = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['a', 'b'] });
  return { agent, project, task, actor: { agentId: agent.id } };
};
const at = (iso: string) => vi.setSystemTime(new Date(iso));

describe('note entries service', () => {
  it('add writes a task-level or subtask entry with its author; no activity and no events of its own', () => {
    const { task, actor } = setup();
    events.length = 0;
    const own = svc.noteEntries.add(task.id, { text: 'task note' }, actor);
    const sub = svc.noteEntries.add(task.id, { text: 'step note', subtaskId: task.subtasks[0]!.id });
    expect(own).toMatchObject({ taskId: task.id, subtaskId: null, body: 'task note', agentName: 'alice' });
    expect(sub).toMatchObject({ subtaskId: task.subtasks[0]!.id, agentId: null, agentName: null });
    expect(events).toEqual([]);
    expect(svc.activity.listForTask(task.id, 50).map((a) => a.type)).not.toContain('note.added');
  });

  it('add rejects a subtask of another task, a trashed subtask and a deleted task with NotFoundError', () => {
    const { project, task } = setup();
    const other = svc.tasks.create({ projectId: project.id, title: 'O', subtasks: ['x'] });
    expect(() => svc.noteEntries.add(task.id, { text: 'x', subtaskId: other.subtasks[0]!.id })).toThrow(/^Subtask not found/);
    svc.subtasks.delete(task.subtasks[1]!.id);
    expect(() => svc.noteEntries.add(task.id, { text: 'x', subtaskId: task.subtasks[1]!.id })).toThrow(/restore_task with subtaskId/);
    svc.tasks.delete(other.id);
    expect(() => svc.noteEntries.add(other.id, { text: 'x' })).toThrow(/^Task not found: .* \(deleted; restore_task to undo\)$/);
    expect(() => svc.noteEntries.list('nope')).toThrow(NotFoundError);
  });

  it('list pages newest first by before / limit; total counts all; subtaskId filters', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { task } = setup();
    for (let i = 0; i < 4; i++) {
      at(`2026-10-08T10:0${i}:00.000Z`);
      svc.tasks.addNote(task.id, { text: `n${i}` });
    }
    at('2026-10-08T10:09:00.000Z');
    svc.tasks.addNote(task.id, { text: 'sub', subtaskId: task.subtasks[0]!.id });
    const first = svc.noteEntries.list(task.id, { limit: 2 });
    expect(first.entries.map((e) => e.body)).toEqual(['sub', 'n3']);
    expect(first.total).toBe(5);
    const next = svc.noteEntries.list(task.id, { limit: 2, before: first.entries.at(-1)!.createdAt });
    expect(next.entries.map((e) => e.body)).toEqual(['n2', 'n1']);
    expect(next.total).toBe(5);
    expect(svc.noteEntries.list(task.id, { subtaskId: task.subtasks[0]!.id })).toMatchObject({ total: 1, entries: [{ body: 'sub' }] });
  });

  it(`TaskDetail embeds the newest ${NOTE_ENTRIES_IN_DETAIL} entries oldest first, with the total`, () => {
    const { task } = setup();
    for (let i = 0; i < NOTE_ENTRIES_IN_DETAIL + 5; i++) svc.tasks.addNote(task.id, { text: `n${i}` });
    const d = svc.tasks.get(task.id)!;
    expect(d.noteEntries).toHaveLength(NOTE_ENTRIES_IN_DETAIL);
    expect(d.noteEntries[0]!.body).toBe('n5');
    expect(d.noteEntries.at(-1)!.body).toBe(`n${NOTE_ENTRIES_IN_DETAIL + 4}`);
    expect(d.noteEntriesTotal).toBe(NOTE_ENTRIES_IN_DETAIL + 5);
  });

  it('a trashed subtask hides its entries until restored; the trash view still shows them; purge deletes them', () => {
    const { task } = setup();
    const sub = task.subtasks[0]!;
    svc.tasks.addNote(task.id, { text: 'task' });
    svc.tasks.addNote(task.id, { text: 'step', subtaskId: sub.id });
    svc.subtasks.delete(sub.id);
    expect(svc.tasks.get(task.id)!.noteEntries.map((e) => e.body)).toEqual(['task']);
    expect(svc.noteEntries.list(task.id).total).toBe(1);
    svc.subtasks.restore(sub.id);
    expect(svc.tasks.get(task.id)!.noteEntriesTotal).toBe(2);
    svc.tasks.delete(task.id);
    expect(svc.tasks.get(task.id, { includeDeleted: true })!.noteEntriesTotal).toBe(2);
    svc.trash.purge({});
    expect(sqlite.prepare('SELECT COUNT(*) FROM note_entries').pluck().get()).toBe(0);
  });

  it('release with a note writes an entry and note.added {entryId}; notes stay untouched', () => {
    const { agent, task } = setup();
    svc.tasks.claim(task.id, agent.id);
    svc.tasks.release(task.id, agent.id, 'Left off at step 2.');
    const d = svc.tasks.get(task.id)!;
    expect(d.notes).toBeNull();
    expect(d.noteEntries).toEqual([expect.objectContaining({ body: 'Left off at step 2.', agentId: agent.id, subtaskId: null })]);
    expect(d.activity.find((a) => a.type === 'note.added')?.payload).toEqual({
      text: 'Left off at step 2.',
      subtaskId: null,
      entryId: d.noteEntries[0]!.id,
    });
  });
});
```

- [ ] **Step 2: Update the existing tests to the new semantics**

`packages/server/src/services/services.test.ts`:

Replace the whole test `it('addNote appends paragraphs with an ISO timestamp prefix (task and subtask)', ...)` with:
```ts
  it('addNote writes note entries (task and subtask) and leaves the notes scratchpad alone', () => {
    const { project, agent } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['s'] });
    svc.tasks.addNote(t.id, { text: 'first' });
    const d = svc.tasks.addNote(t.id, { text: 'second' }, { agentId: agent.id });
    expect(d.notes).toBeNull();
    expect(d.noteEntries.map((e) => [e.body, e.agentName, e.subtaskId])).toEqual([
      ['first', null, null],
      ['second', 'alice', null],
    ]);
    expect(d.noteEntriesTotal).toBe(2);
    expect(d.activity[0]).toMatchObject({
      type: 'note.added',
      payload: { text: 'second', subtaskId: null, entryId: d.noteEntries[1]!.id },
      agentName: 'alice',
    });

    events.length = 0;
    const sub = t.subtasks[0]!;
    const d2 = svc.tasks.addNote(t.id, { text: 'on sub', subtaskId: sub.id });
    expect(d2.subtasks[0]!.notes).toBeNull();
    expect(d2.noteEntries.at(-1)).toMatchObject({ body: 'on sub', subtaskId: sub.id, agentId: null });
    expect(d2.activity[0]).toMatchObject({ subtaskId: sub.id, payload: { text: 'on sub', subtaskId: sub.id } });
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(['task.changed', 'subtask.changed']));
  });
```

In `it('release unassigns, moves in_progress to todo, keeps blocked, appends the note', ...)` replace
```ts
    expect(d.notes).toMatch(/\] Stopped after step 2\.$/);
```
with
```ts
    expect(d.notes).toBeNull();
    expect(d.noteEntries).toEqual([expect.objectContaining({ body: 'Stopped after step 2.', agentId: a.id })]);
```

In `describe('note versions')`, replace the whole test `it('add_note appends do not create versions; a later replace keeps every appended paragraph', ...)` with:
```ts
  it('add_note entries never create versions and leave the notes text unchanged', () => {
    const { project, agent } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['a'] });
    svc.tasks.update(t.id, { notes: 'scratch' }, { agentId: agent.id });
    svc.tasks.addNote(t.id, { text: 'one' }, { agentId: agent.id });
    svc.tasks.addNote(t.id, { text: 'sub', subtaskId: t.subtasks[0]!.id }, { agentId: agent.id });
    expect(countVersions()).toBe(0);
    expect(svc.tasks.get(t.id)!.notes).toBe('scratch');
    expect(svc.tasks.get(t.id)!.noteEntriesTotal).toBe(2);
  });
```

`packages/server/src/services/changelog.test.ts`: change the import to `import { noteSummary, pickSummary } from './changelog.js';`, add after the `describe('pickSummary', ...)` block:
```ts
describe('noteSummary', () => {
  it('uses the newest entry body, else pickSummary of the legacy notes', () => {
    expect(noteSummary('  entry body ', '[2026-01-01T00:00:00Z] old')).toBe('entry body');
    expect(noteSummary(undefined, '[2026-01-01T00:00:00Z] old')).toBe('old');
    expect(noteSummary('   ', null)).toBeNull();
  });
});
```
and inside `describe('changelog service', ...)` add after `it('falls back to the last note when there is no handoff', ...)`:
```ts
  it('prefers the newest task-level note entry over subtask entries and the notes text', () => {
    const { agent, project } = setup();
    const t = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['s'] });
    svc.tasks.update(t.id, { notes: '[2026-01-01T00:00:00Z] legacy paragraph' });
    svc.tasks.addNote(t.id, { text: 'Final: entry' }, { agentId: agent.id });
    at('2026-03-01T11:00:00Z');
    svc.tasks.addNote(t.id, { text: 'subtask detail', subtaskId: t.subtasks[0]!.id }, { agentId: agent.id });
    svc.tasks.update(t.id, { status: 'done' }, { agentId: agent.id });
    expect(svc.changelog.build(project.id).entries[0]).toMatchObject({ summary: 'Final: entry', summarySource: 'notes' });
  });

  it('falls back to the notes text of boards from before note entries', () => {
    const { project } = setup();
    const t = svc.tasks.create({ projectId: project.id, title: 'T' });
    svc.tasks.update(t.id, { notes: '[2026-01-01T00:00:00Z] old\n\n[2026-01-02T00:00:00Z] legacy final' });
    svc.tasks.update(t.id, { status: 'done' });
    expect(svc.changelog.build(project.id).entries[0]).toMatchObject({ summary: 'legacy final', summarySource: 'notes' });
  });
```

`packages/server/src/http/app.test.ts`:
- In `task lifecycle: ...`, replace `expect(((await note.json()) as { notes: string }).notes).toContain('hello');` with
  ```ts
      expect(((await note.json()) as { noteEntries: Array<{ body: string }> }).noteEntries.map((e) => e.body)).toEqual(['hello']);
  ```
- In `release with note appends note.added`, replace the two lines
  ```ts
      const detail = (await res.json()) as Detail & { notes: string | null };
      expect(detail.notes).toContain('over to you');
  ```
  with
  ```ts
      const detail = (await res.json()) as Detail & { notes: string | null; noteEntries: Array<{ body: string }> };
      expect(detail.notes).toBeNull();
      expect(detail.noteEntries.map((e) => e.body)).toEqual(['over to you']);
  ```

`packages/server/src/mcp/mcp.test.ts`:
- Import `MCP_TASK_NOTE_ENTRIES_LIMIT` with `import { MCP_TASK_NOTE_ENTRIES_LIMIT } from './results.js';`.
- In `runs the full agent protocol`, replace `expect(noted.notes).toMatch(/\] Chose stateless mode\.$/);` with
  ```ts
      expect(noted.notes).toBeNull();
      expect(noted.noteEntries.at(-1)).toMatchObject({ body: 'Chose stateless mode.', agentName: 'claude-code' });
  ```
- In `release_task returns {taskId, status} ...`, replace `expect(claimed.notes).toMatch(/Left off after step 1\.$/);` with
  ```ts
      expect(claimed.noteEntries.map((e) => e.body)).toEqual(['Left off after step 1.']);
  ```
- In `describe('notes history')`, replace
  ```ts
      await call('add_note', { taskId: t.id, agentId, text: 'progress' });
  ```
  with
  ```ts
      await call('update_task', { taskId: t.id, agentId, notes: 'Draft.' });
      await call('add_note', { taskId: t.id, agentId, text: 'progress' });
  ```
  and `expect(v!.body).toMatch(/\] progress$/);` with `expect(v!.body).toBe('Draft.');`.
- Add a new describe inside `describe('MCP over Streamable HTTP (stateless)', ...)`, after `describe('notes history', ...)`:
  ```ts
    describe('note entries', () => {
      it('add_note adds one entry per call; task results embed the newest entries with the total', async () => {
        const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', { name: 'entries', project: 'entries-p' });
        const t = await call<TaskDetail>('create_task', { projectId, agentId, title: 'Entries' });
        const noted = await call<TaskDetail>('add_note', { taskId: t.id, agentId, text: 'first' });
        expect(noted.noteEntries).toEqual([expect.objectContaining({ body: 'first', agentName: 'entries', subtaskId: null })]);
        expect(noted.notes).toBeNull();
        for (let i = 0; i < 24; i++) services.tasks.addNote(t.id, { text: `n${i}` });
        const detail = await call<TaskDetail>('get_task', { taskId: t.id, agentId });
        expect(detail.noteEntries).toHaveLength(MCP_TASK_NOTE_ENTRIES_LIMIT);
        expect(detail.noteEntries.at(-1)!.body).toBe('n23');
        expect(detail.noteEntriesTotal).toBe(25);
        expect(services.tasks.get(t.id)!.noteEntries).toHaveLength(25);
      });
    });
  ```

`packages/server/src/cli/task-cmd.test.ts`:
- In `task show prints the detail; --json is the TaskDetail`, add `services.tasks.addNote(todo.id, { text: 'first line\nsecond line' });` right after `const { todo } = seed();` and, after the `Subtasks:` assertion, `expect(c.out()).toMatch(/Note entries:\n {2}\[\S+\] human: first line second line/);`.
- `expect(services.tasks.get(todo.id)!.notes).toContain('bye');` -> `expect(services.tasks.get(todo.id)!.noteEntries.map((e) => e.body)).toEqual(['bye']);`
- `expect(services.tasks.get(todo.id)!.notes).toContain('finished');` -> `expect(services.tasks.get(todo.id)!.noteEntries.map((e) => e.body)).toEqual(['finished']);`
- `expect(services.tasks.get(todo.id)!.notes).toContain('plain note');` -> `expect(services.tasks.get(todo.id)!.noteEntries.map((e) => e.body)).toEqual(['plain note']);`
- `expect(services.tasks.get(todo.id)!.subtasks[0]!.notes).toContain('multi\nline "quoted"');` -> `expect(services.tasks.get(todo.id)!.noteEntries.at(-1)).toMatchObject({ body: 'multi\nline "quoted"', subtaskId: sub.id });`

- [ ] **Step 3: Run the tests to verify they fail**

Run: `pnpm --filter @awm/server exec vitest run src/services/note-entries.test.ts src/services/services.test.ts src/services/changelog.test.ts`
Expected: FAIL; `note-entries.test.ts` with `Cannot read properties of undefined (reading 'add')` (no `svc.noteEntries`), the updated `services.test.ts` cases with `expected '[2026-…] first…' to be null`, `changelog.test.ts` with `noteSummary is not a function`.

- [ ] **Step 4: Extend `TaskDetailSchema`**

In `packages/shared/src/index.ts`, add to `TaskDetailSchema` after `questions`:
```ts
  /**
   * Newest NOTE_ENTRIES_IN_DETAIL note entries of the task and its live subtasks, oldest first (CONTRACT "Note
   * entries"). MCP task results keep only the newest 20.
   */
  noteEntries: z.array(NoteEntrySchema),
  /** Count of all visible note entries of the task. */
  noteEntriesTotal: z.number().int(),
```
and change the doc comment of `ChangelogEntrySchema.summary` to:
```ts
  /** Handoff `changed`, else the newest task-level note entry, else the last timestamped notes paragraph (older boards); capped. */
```
Run `pnpm --filter @awm/shared build`.

- [ ] **Step 5: Add the shared read helpers**

In `packages/server/src/services/task-queries.ts`, change the errors import to
```ts
import { ConflictError, DELETED_SUBTASK_HINT, DELETED_TASK_HINT, NotFoundError } from '../errors.js';
```
and add after `liveSubtask`:
```ts
/** The live task's id and project; NotFoundError (with the restore hint when it is in the trash) otherwise. */
export function mustGetLiveTaskRef(db: Db, taskId: string): { id: string; projectId: string } {
  const row = db
    .select({ id: tasks.id, projectId: tasks.projectId, deletedAt: tasks.deletedAt })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .get();
  if (!row) throw new NotFoundError('Task', taskId);
  if (row.deletedAt) throw new NotFoundError('Task', taskId, DELETED_TASK_HINT);
  return { id: row.id, projectId: row.projectId };
}

/** NotFoundError unless `subtaskId` is a live subtask of `taskId` (with the restore hint when it is in the trash). */
export function assertLiveSubtaskOf(db: Db, taskId: string, subtaskId: string): void {
  const sub = db
    .select({ taskId: subtasks.taskId, deletedAt: subtasks.deletedAt })
    .from(subtasks)
    .where(eq(subtasks.id, subtaskId))
    .get();
  if (!sub || sub.taskId !== taskId) throw new NotFoundError('Subtask', subtaskId);
  if (sub.deletedAt) throw new NotFoundError('Subtask', subtaskId, DELETED_SUBTASK_HINT);
}

/** Author columns of a row written by `actor` (name denormalised like activity; null = the human / UI). */
export function authorOf(db: Db, actor: Actor): { agentId: string | null; agentName: string | null } {
  const agentId = actor?.agentId ?? null;
  const agentName = agentId
    ? (db.select({ name: agents.name }).from(agents).where(eq(agents.id, agentId)).get()?.name ?? null)
    : null;
  return { agentId, agentName };
}
```

- [ ] **Step 6: Create the service**

Create `packages/server/src/services/note-entries.ts`:
```ts
import { and, count, desc, eq, getTableColumns, isNull, lt, sql, type SQL } from 'drizzle-orm';
import {
  NOTE_ENTRIES_IN_DETAIL,
  NOTE_ENTRIES_PAGE_DEFAULT,
  type ListNoteEntriesQuery,
  type NoteEntriesPage,
  type NoteEntry,
} from '@awm/shared';
import { noteEntries, subtasks } from '../db/schema.js';
import { newId, now } from '../util.js';
import type { Actor, ServiceContext } from './context.js';
import { assertLiveSubtaskOf, authorOf, mustGetLiveTaskRef } from './task-queries.js';

export type NoteEntriesService = ReturnType<typeof createNoteEntriesService>;

// rowid breaks ties between entries written in the same millisecond (qualified: the queries join subtasks).
const newestFirst = [desc(noteEntries.createdAt), desc(sql`${noteEntries}.rowid`)];

/**
 * Visible entries of a task (with a `LEFT JOIN subtasks`): the task's own and those of its live subtasks; a trashed
 * subtask hides its entries. `subtaskId` narrows to one subtask.
 */
const visible = (taskId: string, subtaskId?: string): SQL =>
  and(
    eq(noteEntries.taskId, taskId),
    subtaskId === undefined ? undefined : eq(noteEntries.subtaskId, subtaskId),
    isNull(subtasks.deletedAt),
  )!;

/**
 * Note entries (CONTRACT "Note entries"): one row per add_note / release_task note. Writes record no activity and
 * emit nothing themselves: `tasks.addNote` / `tasks.release` record `note.added` and emit `task.changed` in the
 * same `ctx.mutate`.
 */
export function createNoteEntriesService(ctx: ServiceContext) {
  const { db } = ctx;

  const page = (where: SQL, limit: number): NoteEntry[] =>
    db
      .select(getTableColumns(noteEntries))
      .from(noteEntries)
      .leftJoin(subtasks, eq(subtasks.id, noteEntries.subtaskId))
      .where(where)
      .orderBy(...newestFirst)
      .limit(limit)
      .all();

  const total = (where: SQL): number =>
    db
      .select({ n: count() })
      .from(noteEntries)
      .leftJoin(subtasks, eq(subtasks.id, noteEntries.subtaskId))
      .where(where)
      .get()?.n ?? 0;

  return {
    /**
     * Inserts one entry. The task must be live and `subtaskId` a live subtask of it (NotFoundError with the restore
     * hint otherwise). Call it inside the caller's `ctx.mutate`.
     */
    add(taskId: string, input: { text: string; subtaskId?: string }, actor?: Actor): NoteEntry {
      mustGetLiveTaskRef(db, taskId);
      if (input.subtaskId !== undefined) assertLiveSubtaskOf(db, taskId, input.subtaskId);
      return db
        .insert(noteEntries)
        .values({
          id: newId(),
          taskId,
          subtaskId: input.subtaskId ?? null,
          body: input.text,
          ...authorOf(db, actor),
          createdAt: now(),
        })
        .returning()
        .get();
    },

    /**
     * Entries of a live task, newest first; `before` (exclusive) pages back, `subtaskId` limits to one live subtask.
     * `total` counts every visible entry of the filter, ignoring `before`. Read-only.
     */
    list(taskId: string, query: Partial<ListNoteEntriesQuery> = {}): NoteEntriesPage {
      mustGetLiveTaskRef(db, taskId);
      if (query.subtaskId !== undefined) assertLiveSubtaskOf(db, taskId, query.subtaskId);
      const where = visible(taskId, query.subtaskId);
      const entries = page(
        and(where, query.before ? lt(noteEntries.createdAt, query.before) : undefined)!,
        query.limit ?? NOTE_ENTRIES_PAGE_DEFAULT,
      );
      return { entries, total: total(where) };
    },

    /**
     * TaskDetail fields: the newest NOTE_ENTRIES_IN_DETAIL visible entries (oldest first) and the count of all.
     * No liveness check: the trash view (`get(id, {includeDeleted})`) shows a deleted task's entries.
     */
    forDetail(taskId: string): { noteEntries: NoteEntry[]; noteEntriesTotal: number } {
      const where = visible(taskId);
      return { noteEntries: page(where, NOTE_ENTRIES_IN_DETAIL).reverse(), noteEntriesTotal: total(where) };
    },
  };
}
```

- [ ] **Step 7: Wire it and switch add_note / release**

`packages/server/src/services/index.ts`:
- import: `import { createNoteEntriesService } from './note-entries.js';`
- type export: `export type { NoteEntriesService } from './note-entries.js';`
- in `createServices`, replace the two lines creating `noteVersions` and `tasks` with:
  ```ts
  const noteVersions = createNoteVersionsService(ctx);
  const noteEntries = createNoteEntriesService(ctx);
  const tasks = createTasksService(ctx, { activity, agents, projects, questions, templates, milestones, noteVersions, noteEntries });
  ```
- add `noteEntries,` to the returned object (after `noteVersions,`).

`packages/server/src/services/tasks.ts`:
- Add `import type { NoteEntriesService } from './note-entries.js';` next to the `NoteVersionsService` import.
- Delete the exported `appendNote` function and its doc comment.
- Add `noteEntries: NoteEntriesService;` to the `deps` type of `createTasksService` (after `noteVersions`).
- In `get()`, add `...deps.noteEntries.forDetail(id),` after `questions: questionsOf(db, id),`.
- In `release()`, change the doc comment's second sentence to `With \`note\`, writes it as a note entry (\`note.added {entryId}\`).`, replace
  ```ts
        db.update(tasks)
          .set({
            assignedAgentId: null,
            status: to,
            ...(note ? { notes: appendNote(cur.notes, note) } : {}),
            updatedAt: now(),
          })
          .where(eq(tasks.id, id))
          .run();
  ```
  with
  ```ts
        db.update(tasks).set({ assignedAgentId: null, status: to, updatedAt: now() }).where(eq(tasks.id, id)).run();
  ```
  and replace
  ```ts
        if (note) deps.activity.record({ ...base, type: 'note.added', payload: { text: note, subtaskId: null } });
  ```
  with
  ```ts
        if (note) {
          const entry = deps.noteEntries.add(id, { text: note }, { agentId });
          deps.activity.record({ ...base, type: 'note.added', payload: { text: note, subtaskId: null, entryId: entry.id } });
        }
  ```
- Replace the whole `addNote` method (doc comment included) with:
  ```ts
    /**
     * Writes one note entry on the task, or on its subtask `subtaskId` (a live subtask of the task, else NotFoundError),
     * bumps `updatedAt` (and the subtask's), records `note.added {text, subtaskId, entryId}` and emits `task.changed`
     * (+ `subtask.changed`). The `notes` scratchpad is not touched (CONTRACT "Note entries").
     */
    addNote(id: string, input: AddNoteInput, actor?: Actor): TaskDetail {
      ctx.mutate(() => {
        const task = mustGetTask(id);
        const entry = deps.noteEntries.add(id, input, actor);
        db.update(tasks).set({ updatedAt: entry.createdAt }).where(eq(tasks.id, id)).run();
        if (entry.subtaskId) {
          db.update(subtasks).set({ updatedAt: entry.createdAt }).where(eq(subtasks.id, entry.subtaskId)).run();
          ctx.emit({ type: 'subtask.changed', projectId: task.projectId, taskId: id, subtaskId: entry.subtaskId });
        }
        deps.activity.record({
          projectId: task.projectId,
          taskId: id,
          subtaskId: entry.subtaskId,
          agentId: actor?.agentId,
          type: 'note.added',
          payload: { text: input.text, subtaskId: entry.subtaskId, entryId: entry.id },
        });
        ctx.emit({ type: 'task.changed', projectId: task.projectId, taskId: id });
      });
      touch(actor);
      return mustGetDetail(id);
    },
  ```

- [ ] **Step 8: Changelog fallback**

`packages/server/src/services/changelog.ts`:
- Import `noteEntries` too: `import { activity, noteEntries, subtasks, tasks } from '../db/schema.js';`
- Change the `NOTE_ENTRY_RE` comment to `/** Start of a paragraph appended to notes by add_note before protocol 14: \`[2026-10-07T20:15:00Z] \`. */`
- Add after `pickSummary`:
  ```ts
  /**
   * Summary when a task has no handoff: its newest task-level note entry, else (boards from before note entries) the
   * last timestamped paragraph of `notes` (`pickSummary`). Capped; null when there is neither.
   */
  export function noteSummary(lastEntryBody: string | null | undefined, notes: string | null | undefined): string | null {
    const body = lastEntryBody?.trim();
    return body ? truncateSummary(body) : pickSummary(notes);
  }
  ```
- Inside the read transaction in `build`, before `return { project, done, extras, rows, doneSubtasks };` add
  ```ts
      // Task-level entries of the done tasks, oldest first: the Map below keeps the newest per task.
      const lastEntries = db
        .select({ taskId: noteEntries.taskId, body: noteEntries.body })
        .from(noteEntries)
        .innerJoin(tasks, eq(tasks.id, noteEntries.taskId))
        .where(and(eq(tasks.projectId, projectId), eq(tasks.status, 'done'), isNull(noteEntries.subtaskId)))
        .orderBy(asc(noteEntries.createdAt), asc(sql`${noteEntries}.rowid`))
        .all();
  ```
  and return `{ project, done, extras, rows, doneSubtasks, lastEntries }`.
- After `const extras = new Map(...)` add `const lastEntry = new Map(data.lastEntries.map((e) => [e.taskId, e.body]));`
- Replace `summary = pickSummary(t.notes);` with `summary = noteSummary(lastEntry.get(t.id), t.notes);`

- [ ] **Step 9: MCP result trimming and descriptions**

`packages/server/src/mcp/results.ts`: add after `MCP_TASK_QUESTIONS_LIMIT`:
```ts
/** Task results (get_task, add_note, update_task, …) embed at most this many note entries, the newest; noteEntriesTotal counts all. */
export const MCP_TASK_NOTE_ENTRIES_LIMIT = 20;
```
and in `trim` add `noteEntries: detail.noteEntries.slice(-MCP_TASK_NOTE_ENTRIES_LIMIT),` after the `questions` line.

`packages/server/src/mcp/tools.ts`:
- import `MCP_TASK_NOTE_ENTRIES_LIMIT` from `./results.js` alongside the other limits.
- In the `get_task` description, change `` `Returns one task with its subtasks, notes, summary …` `` so the first string reads:
  ```ts
        `Returns one task with its subtasks, notes (the replaceable scratchpad), noteEntries (the newest ${MCP_TASK_NOTE_ENTRIES_LIMIT} add_note entries, oldest first; noteEntriesTotal counts all), summary (the latest handoff {changed, files, remaining}, or null), ` +
  ```
- Replace the `add_note` description with:
  ```ts
        'Adds one note entry (author + time) to a task, or to one of its subtasks when subtaskId is given. ' +
        'Use for blockers, decisions and progress worth recording; keep it short (long Markdown goes into attach_document). Returns the task.',
  ```

- [ ] **Step 10: `awm task show` lists entries**

In `packages/server/src/cli/format.ts`, add `const CLI_NOTE_ENTRIES = 5;` after `DEFAULT_COLUMNS`, and in `taskDetailText` after the `Notes:` line:
```ts
  // `?? []`: the CLI may talk to an older running server whose TaskDetail has no noteEntries.
  const shown = (task.noteEntries ?? []).slice(-CLI_NOTE_ENTRIES);
  if (shown.length) {
    lines.push(
      '',
      task.noteEntriesTotal > shown.length ? `Note entries (newest ${shown.length} of ${task.noteEntriesTotal}):` : 'Note entries:',
    );
    for (const e of shown) lines.push(`  [${e.createdAt}] ${e.agentName ?? 'human'}: ${oneLine(e.body)}`);
  }
```

- [ ] **Step 11: Run the tests**

Run:
```bash
pnpm --filter @awm/shared build
pnpm --filter @awm/server exec vitest run src/services src/http/app.test.ts src/mcp/mcp.test.ts src/cli/task-cmd.test.ts
pnpm --filter @awm/server typecheck
pnpm --filter @awm/web typecheck
```
Expected: all PASS (the web typecheck must stay green: `TaskDetail` gained fields but no web code builds one without a cast).

- [ ] **Step 12: Commit**

```bash
git add packages/shared/src/index.ts packages/server/src
git commit -m "feat(notes): add_note and release_task notes become note entries

note-entries service (add, list, forDetail); TaskDetail embeds the newest 100
(MCP results 20) with noteEntriesTotal; note.added carries entryId; notes stays
the replaceable scratchpad. Changelog summary prefers the newest entry and
falls back to legacy notes; awm task show lists entries.

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01EWBmbtkV2GVQ8fjSx7WGbT"
```

---

### Task 3: Documents service, TaskDetail.documents and search over entries and documents

**Files:**
- Modify: `packages/shared/src/index.ts` (`ACTIVITY_TYPES`, `TaskDetailSchema.documents`)
- Create: `packages/server/src/services/documents.ts`
- Modify: `packages/server/src/services/index.ts`, `services/tasks.ts`, `services/task-queries.ts` (`termMatch`)
- Modify: `packages/web/src/components/ActivityTimeline.tsx`, `packages/web/src/components/ActivityTimeline.test.ts`
- Create: `packages/server/src/services/documents.test.ts`

**Interfaces:**
- Consumes: Task 1 tables and schemas (`AttachDocumentInput`, `AttachDocumentResult`, `DocumentMeta`, `DocumentVersionMeta`, `TaskDocument`, `DOCUMENT_VERSIONS_KEPT`, `utf8Bytes`); Task 2 helpers `mustGetLiveTaskRef`, `assertLiveSubtaskOf`, `authorOf`.
- Produces: `createDocumentsService(ctx, deps: { activity: ActivityService; agents: AgentsService })`, type `DocumentsService` with
  - `attach(taskId: string, input: AttachDocumentInput, actor?: Actor): AttachDocumentResult`
  - `list(taskId: string, subtaskId?: string): DocumentMeta[]`
  - `forDetail(taskId: string): DocumentMeta[]`
  - `get(documentId: string, version?: number): TaskDocument`
  - `versions(documentId: string): DocumentVersionMeta[]`
  - `delete(documentId: string, actor?: Actor): void`
  - `Services.documents`; `TaskDetail.documents: DocumentMeta[]`; activity types `document.attached`, `document.deleted`.

- [ ] **Step 1: Write the failing tests**

Create `packages/server/src/services/documents.test.ts`:
```ts
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DOCUMENT_VERSIONS_KEPT, type ServerEvent } from '@awm/shared';
import { openDb } from '../db/index.js';
import { NotFoundError } from '../errors.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from './index.js';

let svc: Services;
let events: ServerEvent[];
let sqlite: ReturnType<typeof openDb>['sqlite'];

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  const bus = new EventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  svc = createServices(opened.db, bus);
});

afterEach(() => sqlite.close());

const setup = () => {
  const { agent, project } = svc.agents.register({ name: 'alice', project: 'demo' });
  const task = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['a', 'b'] });
  events.length = 0;
  return { agent, project, task, actor: { agentId: agent.id } };
};
const rows = (table: string) => sqlite.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get();

describe('documents service', () => {
  it('first attach writes version 1 (size in UTF-8 bytes), records document.attached and emits task.changed', () => {
    const { project, task, actor } = setup();
    const before = svc.tasks.get(task.id)!.updatedAt;
    const meta = svc.documents.attach(task.id, { name: 'spec.md', content: '# Spec ł' }, actor);
    expect(meta).toMatchObject({ taskId: task.id, subtaskId: null, name: 'spec.md', size: 9, version: 1, agentName: 'alice', unchanged: false });
    expect(meta).not.toHaveProperty('content');
    expect(svc.activity.listForTask(task.id, 1)[0]).toMatchObject({
      type: 'document.attached',
      agentName: 'alice',
      payload: { documentId: meta.id, name: 'spec.md', size: 9, version: 1, subtaskId: null },
    });
    expect(events).toContainEqual({ type: 'task.changed', projectId: project.id, taskId: task.id });
    const detail = svc.tasks.get(task.id)!;
    expect(detail.updatedAt >= before).toBe(true);
    expect(detail.documents).toEqual([expect.objectContaining({ id: meta.id, name: 'spec.md', version: 1 })]);
    expect(detail.documents[0]).not.toHaveProperty('content');
  });

  it('re-attaching changed content makes a new version; identical content is unchanged (no write, no activity, no event)', () => {
    const { task, actor } = setup();
    const v1 = svc.documents.attach(task.id, { name: 'spec.md', content: 'one' }, actor);
    const v2 = svc.documents.attach(task.id, { name: 'spec.md', content: 'two' });
    expect(v2).toMatchObject({ id: v1.id, version: 2, agentId: null, unchanged: false });
    const activityBefore = svc.activity.listForTask(task.id, 50).length;
    events.length = 0;
    expect(svc.documents.attach(task.id, { name: 'spec.md', content: 'two' })).toMatchObject({ id: v1.id, version: 2, unchanged: true });
    expect(svc.activity.listForTask(task.id, 50)).toHaveLength(activityBefore);
    expect(events).toEqual([]);
    expect(svc.documents.get(v1.id)).toMatchObject({ version: 2, content: 'two' });
    expect(svc.documents.get(v1.id, 1)).toMatchObject({ version: 1, content: 'one', agentName: 'alice' });
    expect(svc.documents.versions(v1.id).map((v) => [v.version, v.agentName])).toEqual([
      [2, null],
      [1, 'alice'],
    ]);
  });

  it(`keeps the newest ${DOCUMENT_VERSIONS_KEPT} previous versions`, () => {
    const { task } = setup();
    let id = '';
    for (let i = 1; i <= DOCUMENT_VERSIONS_KEPT + 3; i++) id = svc.documents.attach(task.id, { name: 'log.md', content: `v${i}` }).id;
    expect(rows('document_versions')).toBe(DOCUMENT_VERSIONS_KEPT);
    const versions = svc.documents.versions(id).map((v) => v.version);
    expect(versions).toHaveLength(DOCUMENT_VERSIONS_KEPT + 1);
    expect(versions[0]).toBe(DOCUMENT_VERSIONS_KEPT + 3);
    expect(versions.at(-1)).toBe(3);
    expect(() => svc.documents.get(id, 2)).toThrow(/^Document version not found/);
    expect(svc.documents.get(id, 3).content).toBe('v3');
  });

  it('the same name on the task and on a subtask are different documents; task-level ones list first', () => {
    const { task } = setup();
    const [a, b] = task.subtasks;
    svc.documents.attach(task.id, { name: 'z.md', content: 'sub b', subtaskId: b!.id });
    svc.documents.attach(task.id, { name: 'spec.md', content: 'task' });
    svc.documents.attach(task.id, { name: 'spec.md', content: 'sub a', subtaskId: a!.id });
    svc.documents.attach(task.id, { name: 'a.md', content: 'task a' });
    const all = svc.documents.list(task.id);
    expect(all.slice(0, 2).map((d) => [d.subtaskId, d.name])).toEqual([
      [null, 'a.md'],
      [null, 'spec.md'],
    ]);
    expect(all.slice(2).map((d) => d.subtaskId).sort()).toEqual([a!.id, b!.id].sort());
    expect(svc.documents.list(task.id, a!.id).map((d) => [d.name, d.version])).toEqual([['spec.md', 1]]);
  });

  it('NotFound for a foreign subtask and a deleted task; done and archived tasks accept documents', () => {
    const { project, task } = setup();
    const other = svc.tasks.create({ projectId: project.id, title: 'Other', subtasks: ['x'] });
    expect(() => svc.documents.attach(task.id, { name: 'a.md', content: 'x', subtaskId: other.subtasks[0]!.id })).toThrow(/^Subtask not found/);
    svc.tasks.update(task.id, { status: 'done', archived: true });
    expect(svc.documents.attach(task.id, { name: 'handoff.md', content: 'done' }).version).toBe(1);
    svc.tasks.delete(other.id);
    expect(() => svc.documents.attach(other.id, { name: 'a.md', content: 'x' })).toThrow(/^Task not found: .* \(deleted; restore_task to undo\)$/);
    expect(() => svc.documents.list(other.id)).toThrow(NotFoundError);
    expect(() => svc.documents.get('nope')).toThrow(/^Document not found: nope$/);
  });

  it('a trashed subtask or deleted task hides its documents; restore shows them again', () => {
    const { task } = setup();
    const sub = task.subtasks[0]!;
    const own = svc.documents.attach(task.id, { name: 'spec.md', content: 'x' });
    const step = svc.documents.attach(task.id, { name: 'step.md', content: 'y', subtaskId: sub.id });
    svc.subtasks.delete(sub.id);
    expect(svc.documents.list(task.id).map((d) => d.id)).toEqual([own.id]);
    expect(svc.tasks.get(task.id)!.documents.map((d) => d.id)).toEqual([own.id]);
    expect(() => svc.documents.get(step.id)).toThrow(NotFoundError);
    svc.subtasks.restore(sub.id);
    expect(svc.documents.list(task.id)).toHaveLength(2);
    svc.tasks.delete(task.id);
    expect(() => svc.documents.get(own.id)).toThrow(/^Document not found/);
    expect(svc.tasks.get(task.id, { includeDeleted: true })!.documents).toHaveLength(2);
    svc.tasks.restore(task.id);
    expect(svc.documents.get(own.id).content).toBe('x');
  });

  it('delete removes the document and its versions and records document.deleted', () => {
    const { project, task, actor } = setup();
    const d = svc.documents.attach(task.id, { name: 'spec.md', content: 'one' });
    svc.documents.attach(task.id, { name: 'spec.md', content: 'two' });
    events.length = 0;
    svc.documents.delete(d.id, actor);
    expect(rows('task_documents')).toBe(0);
    expect(rows('document_versions')).toBe(0);
    expect(svc.activity.listForTask(task.id, 1)[0]).toMatchObject({
      type: 'document.deleted',
      agentName: 'alice',
      payload: { documentId: d.id, name: 'spec.md', subtaskId: null },
    });
    expect(events).toContainEqual({ type: 'task.changed', projectId: project.id, taskId: task.id });
    expect(() => svc.documents.get(d.id)).toThrow(NotFoundError);
    expect(() => svc.documents.delete(d.id)).toThrow(NotFoundError);
  });

  it('awm purge removes the documents and versions of purged tasks', () => {
    const { task } = setup();
    svc.documents.attach(task.id, { name: 'spec.md', content: 'one' });
    svc.documents.attach(task.id, { name: 'spec.md', content: 'two' });
    svc.tasks.delete(task.id);
    svc.trash.purge({});
    expect(rows('task_documents')).toBe(0);
    expect(rows('document_versions')).toBe(0);
  });

  it('two connections attaching the same name serialize into versions (IMMEDIATE transaction)', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'awm-docs-'));
    try {
      const file = path.join(dir, 'awm.db');
      const a = openDb(file);
      const b = openDb(file);
      const sa = createServices(a.db, new EventBus());
      const sb = createServices(b.db, new EventBus());
      const { project } = sa.agents.register({ name: 'x', project: 'p' });
      const t = sa.tasks.create({ projectId: project.id, title: 'T' });
      const first = sa.documents.attach(t.id, { name: 'spec.md', content: 'from a' });
      const second = sb.documents.attach(t.id, { name: 'spec.md', content: 'from b' });
      expect([first.version, second.version]).toEqual([1, 2]);
      expect(second.id).toBe(first.id);
      expect(sa.documents.get(first.id, 1).content).toBe('from a');
      a.sqlite.close();
      b.sqlite.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('task list q over note entries and documents', () => {
  it('matches note entry bodies and document names / contents; entries of a trashed subtask do not match', () => {
    const { project, task } = setup();
    const other = svc.tasks.create({ projectId: project.id, title: 'Other', subtasks: ['s'] });
    svc.tasks.create({ projectId: project.id, title: 'Unrelated' });
    svc.tasks.addNote(task.id, { text: 'found the ZEBRA bug' });
    svc.documents.attach(other.id, { name: 'giraffe-plan.md', content: '# Plan\nuses okapi_v2' });
    const titles = (q: string) => svc.tasks.list(project.id, { q }).map((t) => t.title);
    expect(titles('zebra')).toEqual(['T']);
    expect(titles('GIRAFFE')).toEqual(['Other']);
    expect(titles('okapi_v2')).toEqual(['Other']);
    expect(titles('okapi%')).toEqual([]);
    svc.tasks.addNote(other.id, { text: 'hidden lemur', subtaskId: other.subtasks[0]!.id });
    expect(titles('lemur')).toEqual(['Other']);
    svc.subtasks.delete(other.subtasks[0]!.id);
    expect(titles('lemur')).toEqual([]);
  });
});
```

Append to `packages/web/src/components/ActivityTimeline.test.ts`:
```ts
describe('describeActivity (documents)', () => {
  it('names the attached / deleted document', () => {
    expect(describeActivity(row('document.attached', { name: 'spec.md', version: 1, subtaskId: null }))).toBe('attached document "spec.md"');
    expect(describeActivity(row('document.attached', { name: 'spec.md', version: 3, subtaskId: 's1' }))).toBe(
      'attached document "spec.md" (v3) to a subtask',
    );
    expect(describeActivity(row('document.deleted', { name: 'spec.md' }))).toBe('deleted document "spec.md"');
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm --filter @awm/server exec vitest run src/services/documents.test.ts`
Expected: FAIL with `Cannot read properties of undefined (reading 'attach')`.

- [ ] **Step 3: Shared: activity types and TaskDetail.documents**

In `packages/shared/src/index.ts`:
- append `'document.attached',` and `'document.deleted',` to `ACTIVITY_TYPES` (after `'trash.purged',`). They become webhook events automatically (`WEBHOOK_EVENT_TYPES`).
- add to `TaskDetailSchema` after `noteEntriesTotal`:
  ```ts
  /** Metadata of the task's and its live subtasks' documents (never the content; CONTRACT "Documents"). */
  documents: z.array(DocumentMetaSchema),
  ```
Run `pnpm --filter @awm/shared build`.

- [ ] **Step 4: Create the service**

Create `packages/server/src/services/documents.ts`:
```ts
import { and, asc, desc, eq, isNull, notInArray, type SQL } from 'drizzle-orm';
import {
  DOCUMENT_VERSIONS_KEPT,
  utf8Bytes,
  type AttachDocumentInput,
  type AttachDocumentResult,
  type DocumentMeta,
  type DocumentVersionMeta,
  type TaskDocument,
} from '@awm/shared';
import { documentVersions, subtasks, taskDocuments, tasks } from '../db/schema.js';
import { NotFoundError } from '../errors.js';
import { newId, now } from '../util.js';
import type { ActivityService } from './activity.js';
import type { AgentsService } from './agents.js';
import type { Actor, ServiceContext } from './context.js';
import { assertLiveSubtaskOf, authorOf, mustGetLiveTaskRef } from './task-queries.js';

export type DocumentsService = ReturnType<typeof createDocumentsService>;

type DocumentRow = typeof taskDocuments.$inferSelect;

/** Columns of a DocumentMeta (everything but `project_id` and `content`). */
const metaColumns = {
  id: taskDocuments.id,
  taskId: taskDocuments.taskId,
  subtaskId: taskDocuments.subtaskId,
  name: taskDocuments.name,
  size: taskDocuments.size,
  version: taskDocuments.version,
  agentId: taskDocuments.agentId,
  agentName: taskDocuments.agentName,
  createdAt: taskDocuments.createdAt,
  updatedAt: taskDocuments.updatedAt,
};

const toMeta = ({ projectId: _projectId, content: _content, ...meta }: DocumentRow): DocumentMeta => meta;

/** Visible documents of a task (with a `LEFT JOIN subtasks`): its own and its live subtasks'; `subtaskId` narrows. */
const visible = (taskId: string, subtaskId?: string): SQL =>
  and(
    eq(taskDocuments.taskId, taskId),
    subtaskId === undefined ? undefined : eq(taskDocuments.subtaskId, subtaskId),
    isNull(subtasks.deletedAt),
  )!;

/**
 * Task documents (CONTRACT "Documents"): named Markdown attached to a task or subtask, versioned by name. Writes
 * record `document.attached` / `document.deleted` and emit `task.changed`.
 */
export function createDocumentsService(ctx: ServiceContext, deps: { activity: ActivityService; agents: AgentsService }) {
  const { db } = ctx;

  const touch = (actor: Actor) => {
    if (actor?.agentId) deps.agents.touch(actor.agentId);
  };

  const metas = (where: SQL): DocumentMeta[] =>
    db
      .select(metaColumns)
      .from(taskDocuments)
      .leftJoin(subtasks, eq(subtasks.id, taskDocuments.subtaskId))
      .where(where)
      .orderBy(asc(taskDocuments.subtaskId), asc(taskDocuments.name))
      .all();

  /** The document while its task (and subtask) are live; `Document not found: <id>` otherwise. */
  const mustGetVisible = (documentId: string): DocumentRow => {
    const row = db.select().from(taskDocuments).where(eq(taskDocuments.id, documentId)).get();
    const task = row ? db.select({ deletedAt: tasks.deletedAt }).from(tasks).where(eq(tasks.id, row.taskId)).get() : undefined;
    const sub = row?.subtaskId
      ? db.select({ deletedAt: subtasks.deletedAt }).from(subtasks).where(eq(subtasks.id, row.subtaskId)).get()
      : undefined;
    if (!row || !task || task.deletedAt || sub?.deletedAt) throw new NotFoundError('Document', documentId);
    return row;
  };

  return {
    /**
     * Attaches `input.content` as document `input.name` of the task, or of its live subtask `subtaskId`. One IMMEDIATE
     * transaction, so concurrent uploads of one name become consecutive versions. New name: version 1. Existing name
     * with other content: the current content moves to `document_versions` (the newest DOCUMENT_VERSIONS_KEPT are
     * kept), version + 1. Identical content: nothing is written, `unchanged: true`. Done / archived tasks are fine;
     * a missing or deleted task / subtask is NotFoundError. The size cap is enforced at the boundary.
     */
    attach(taskId: string, input: AttachDocumentInput, actor?: Actor): AttachDocumentResult {
      const result = ctx.mutate((): AttachDocumentResult => {
        const task = mustGetLiveTaskRef(db, taskId);
        if (input.subtaskId !== undefined) assertLiveSubtaskOf(db, taskId, input.subtaskId);
        const subtaskId = input.subtaskId ?? null;
        const cur = db
          .select()
          .from(taskDocuments)
          .where(
            and(
              eq(taskDocuments.taskId, taskId),
              subtaskId === null ? isNull(taskDocuments.subtaskId) : eq(taskDocuments.subtaskId, subtaskId),
              eq(taskDocuments.name, input.name),
            ),
          )
          .get();
        if (cur && cur.content === input.content) return { ...toMeta(cur), unchanged: true };

        const ts = now();
        const author = authorOf(db, actor);
        const size = utf8Bytes(input.content);
        let row: DocumentRow;
        if (!cur) {
          row = db
            .insert(taskDocuments)
            .values({
              id: newId(),
              projectId: task.projectId,
              taskId,
              subtaskId,
              name: input.name,
              content: input.content,
              size,
              version: 1,
              ...author,
              createdAt: ts,
              updatedAt: ts,
            })
            .returning()
            .get();
        } else {
          db.insert(documentVersions)
            .values({
              id: newId(),
              documentId: cur.id,
              version: cur.version,
              content: cur.content,
              size: cur.size,
              agentId: cur.agentId,
              agentName: cur.agentName,
              createdAt: cur.updatedAt,
            })
            .run();
          row = db
            .update(taskDocuments)
            .set({ content: input.content, size, version: cur.version + 1, ...author, updatedAt: ts })
            .where(eq(taskDocuments.id, cur.id))
            .returning()
            .get();
          const keep = db
            .select({ id: documentVersions.id })
            .from(documentVersions)
            .where(eq(documentVersions.documentId, cur.id))
            .orderBy(desc(documentVersions.version))
            .limit(DOCUMENT_VERSIONS_KEPT);
          db.delete(documentVersions)
            .where(and(eq(documentVersions.documentId, cur.id), notInArray(documentVersions.id, keep)))
            .run();
        }
        db.update(tasks).set({ updatedAt: ts }).where(eq(tasks.id, taskId)).run();
        deps.activity.record({
          projectId: task.projectId,
          taskId,
          subtaskId,
          agentId: actor?.agentId,
          type: 'document.attached',
          payload: { documentId: row.id, name: row.name, size: row.size, version: row.version, subtaskId },
        });
        ctx.emit({ type: 'task.changed', projectId: task.projectId, taskId });
        return { ...toMeta(row), unchanged: false };
      });
      touch(actor);
      return result;
    },

    /** Metas of a live task's documents (all, or one live subtask's): task-level first, then by subtask id and name. */
    list(taskId: string, subtaskId?: string): DocumentMeta[] {
      mustGetLiveTaskRef(db, taskId);
      if (subtaskId !== undefined) assertLiveSubtaskOf(db, taskId, subtaskId);
      return metas(visible(taskId, subtaskId));
    },

    /** TaskDetail.documents. No liveness check: the trash view shows a deleted task's documents. */
    forDetail(taskId: string): DocumentMeta[] {
      return metas(visible(taskId));
    },

    /** The current version, or a kept older `version`; NotFoundError for a hidden document or a pruned / unknown version. */
    get(documentId: string, version?: number): TaskDocument {
      const doc = mustGetVisible(documentId);
      if (version === undefined || version === doc.version) return { ...toMeta(doc), content: doc.content };
      const old = db
        .select()
        .from(documentVersions)
        .where(and(eq(documentVersions.documentId, documentId), eq(documentVersions.version, version)))
        .get();
      if (!old) throw new NotFoundError('Document version', `${documentId} v${version}`);
      return {
        ...toMeta(doc),
        version: old.version,
        size: old.size,
        agentId: old.agentId,
        agentName: old.agentName,
        updatedAt: old.createdAt,
        content: old.content,
      };
    },

    /** Versions newest first, the current one included (at most DOCUMENT_VERSIONS_KEPT + 1). */
    versions(documentId: string): DocumentVersionMeta[] {
      const doc = mustGetVisible(documentId);
      const older = db
        .select({
          version: documentVersions.version,
          size: documentVersions.size,
          agentId: documentVersions.agentId,
          agentName: documentVersions.agentName,
          createdAt: documentVersions.createdAt,
        })
        .from(documentVersions)
        .where(eq(documentVersions.documentId, documentId))
        .orderBy(desc(documentVersions.version))
        .all();
      return [{ version: doc.version, size: doc.size, agentId: doc.agentId, agentName: doc.agentName, createdAt: doc.updatedAt }, ...older];
    },

    /** Hard delete (versions cascade); records `document.deleted`, bumps the task's `updatedAt`, emits `task.changed`. */
    delete(documentId: string, actor?: Actor): void {
      ctx.mutate(() => {
        const doc = mustGetVisible(documentId);
        db.delete(taskDocuments).where(eq(taskDocuments.id, documentId)).run();
        db.update(tasks).set({ updatedAt: now() }).where(eq(tasks.id, doc.taskId)).run();
        deps.activity.record({
          projectId: doc.projectId,
          taskId: doc.taskId,
          subtaskId: doc.subtaskId,
          agentId: actor?.agentId,
          type: 'document.deleted',
          payload: { documentId, name: doc.name, subtaskId: doc.subtaskId },
        });
        ctx.emit({ type: 'task.changed', projectId: doc.projectId, taskId: doc.taskId });
      });
      touch(actor);
    },
  };
}
```

- [ ] **Step 5: Wire it into the services and TaskDetail**

`packages/server/src/services/index.ts`:
- import `createDocumentsService` from `./documents.js`; export `type { DocumentsService } from './documents.js';`
- after `const noteEntries = …` add `const documents = createDocumentsService(ctx, { activity, agents });` and pass `documents` in the `createTasksService` deps object; return `documents,` (after `noteEntries,`).

`packages/server/src/services/tasks.ts`:
- `import type { DocumentsService } from './documents.js';`
- add `documents: DocumentsService;` to the deps type;
- in `get()`, add `documents: deps.documents.forDetail(id),` after the `...deps.noteEntries.forDetail(id),` line.

- [ ] **Step 6: Search over entries and documents**

In `packages/server/src/services/task-queries.ts`:
- import `noteEntries` and `taskDocuments` from `../db/schema.js` (extend the existing import list).
- add after `const matchSub = alias(subtasks, MATCH_SUB);`:
  ```ts
  const MATCH_ENTRY = 'match_entry';
  const matchEntry = alias(noteEntries, MATCH_ENTRY);
  const MATCH_DOC = 'match_doc';
  const matchDoc = alias(taskDocuments, MATCH_DOC);
  const TRASHED_SUB = 'trashed_sub';
  const trashedSub = alias(subtasks, TRASHED_SUB);

  /** An entry / document row whose subtask (if any) is not in the trash (a trashed subtask's rows never match). */
  const notOnTrashedSubtask = (subtaskId: SQLWrapper): SQL =>
    sql`(${subtaskId} IS NULL OR NOT EXISTS (SELECT 1 FROM ${subtasks} AS ${sql.identifier(TRASHED_SUB)} WHERE ${trashedSub.id} = ${subtaskId} AND ${trashedSub.deletedAt} IS NOT NULL))`;
  ```
- change `termMatch` to (doc comment included):
  ```ts
  /**
   * One search term: task title/description/notes, the title/notes of any of its subtasks, the body of any of its
   * note entries, or the name/content of any of its documents (rows of trashed subtasks excluded).
   */
  function termMatch(term: string): SQL {
    const p = likePattern(term);
    return or(
      likeEsc(tasks.title, p),
      likeEsc(tasks.description, p),
      likeEsc(tasks.notes, p),
      sql`EXISTS (SELECT 1 FROM ${subtasks} AS ${sql.identifier(MATCH_SUB)} WHERE ${matchSub.taskId} = ${tasks.id} AND ${matchSub.deletedAt} IS NULL AND (${likeEsc(matchSub.title, p)} OR ${likeEsc(matchSub.notes, p)}))`,
      sql`EXISTS (SELECT 1 FROM ${noteEntries} AS ${sql.identifier(MATCH_ENTRY)} WHERE ${matchEntry.taskId} = ${tasks.id} AND ${notOnTrashedSubtask(matchEntry.subtaskId)} AND ${likeEsc(matchEntry.body, p)})`,
      sql`EXISTS (SELECT 1 FROM ${taskDocuments} AS ${sql.identifier(MATCH_DOC)} WHERE ${matchDoc.taskId} = ${tasks.id} AND ${notOnTrashedSubtask(matchDoc.subtaskId)} AND (${likeEsc(matchDoc.name, p)} OR ${likeEsc(matchDoc.content, p)}))`,
    )!;
  }
  ```
- update the `q` comment of `TaskFilterBaseSchema` in shared to `/** Case-insensitive (ASCII) substring terms, ANDed, over task title/description/notes, subtask title/notes, note entries and document names/contents. */` and rebuild shared.

If the aliased columns render unqualified in the SQL (the test `okapi%` / `lemur` cases fail with an ambiguous-column error), write the column references as `sql.identifier(MATCH_ENTRY)` + `.task_id` the same way `matchSub` is used today; the existing `match_sub` subquery is the reference that already works.

- [ ] **Step 7: describeActivity cases (web typecheck)**

In `packages/web/src/components/ActivityTimeline.tsx`, inside `describeActivity`'s `switch`, add after `case 'links.changed': return describeLinks(p);`:
```ts
    case 'document.attached': {
      const v = Number(p.version) || 1;
      return `attached document "${str(p.name)}"${v > 1 ? ` (v${v})` : ''}${p.subtaskId ? ' to a subtask' : ''}`;
    }
    case 'document.deleted':
      return `deleted document "${str(p.name)}"`;
```
(The switch is exhaustive over `ActivityType` with no `default`; without these cases `pnpm --filter @awm/web typecheck` fails with TS2366.)

- [ ] **Step 8: Run the tests**

Run:
```bash
pnpm --filter @awm/shared build
pnpm --filter @awm/server exec vitest run src/services
pnpm --filter @awm/web exec vitest run src/components/ActivityTimeline.test.ts src/lib/webhooks.test.ts
pnpm --filter @awm/server typecheck
pnpm --filter @awm/web typecheck
```
Expected: all PASS (`webhooks.test.ts` checks the event picker still covers every `WEBHOOK_EVENT_TYPES`, now with `document.*` in the "Other" group).

- [ ] **Step 9: Commit**

```bash
git add packages/shared/src/index.ts packages/server/src packages/web/src/components/ActivityTimeline.tsx packages/web/src/components/ActivityTimeline.test.ts
git commit -m "feat(documents): versioned Markdown documents on tasks and subtasks

documents service (attach with versioning / unchanged, list, get, versions,
delete); TaskDetail.documents (metas only); document.attached / .deleted
activity; task search q covers note entries and documents.

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01EWBmbtkV2GVQ8fjSx7WGbT"
```

---

### Task 4: REST routes for note entries and documents

**Files:**
- Modify: `packages/server/src/http/routes/tasks.ts`
- Create: `packages/server/src/http/routes/documents.ts`
- Modify: `packages/server/src/app.ts`
- Create: `packages/server/src/http/documents.test.ts`

**Interfaces:**
- Consumes: `Services.noteEntries.list`, `Services.documents.*`; shared `ListNoteEntriesQuery`, `ListDocumentsQuery`, `AttachDocumentInput`, `GetDocumentQuery`.
- Produces: `GET /api/tasks/:id/note-entries`, `GET|POST /api/tasks/:id/documents`, `GET /api/documents/:id` (`?version=`, `?raw=1`), `GET /api/documents/:id/versions`, `DELETE /api/documents/:id`; `contentDisposition(name: string): string` exported from `http/routes/documents.ts`; `documentRoutes(s: Services)`.

- [ ] **Step 1: Write the failing tests**

Create `packages/server/src/http/documents.test.ts`:
```ts
import type { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DOCUMENT_MAX_BYTES,
  type AttachDocumentResult,
  type DocumentMeta,
  type DocumentVersionMeta,
  type NoteEntriesPage,
  type TaskDetail,
} from '@awm/shared';
import { createApp } from '../app.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createMcpHandler } from '../mcp/index.js';
import { createServices, type Services } from '../services/index.js';
import { DEFAULT_LIMITS, type LimitsConfig } from './limits.js';
import { contentDisposition } from './routes/documents.js';

let services: Services;
let closers: Array<() => void> = [];

/** createApp with the given limits; Host defaults to localhost:4000 (Hono's app.request sets none). */
function makeApp(limits: LimitsConfig = DEFAULT_LIMITS): Hono {
  const { sqlite, db } = openDb(':memory:');
  const bus = new EventBus();
  services = createServices(db, bus);
  const app = createApp({
    services,
    bus,
    mcp: createMcpHandler(services),
    port: 4000,
    staticDir: '/nonexistent-awm-static-dir',
    heartbeatMs: 30,
    limits,
  });
  const raw = app.request.bind(app) as (input: string, init?: RequestInit) => Response | Promise<Response>;
  app.request = ((input: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (!headers.has('host')) headers.set('host', 'localhost:4000');
    return raw(input, { ...init, headers });
  }) as typeof app.request;
  closers.push(() => sqlite.close());
  return app;
}

afterEach(() => {
  vi.useRealTimers();
  for (const close of closers) close();
  closers = [];
});

const json = (method: string, body?: unknown, agentId?: string): RequestInit => ({
  method,
  headers: { 'content-type': 'application/json', ...(agentId ? { 'x-awm-agent-id': agentId } : {}) },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

const seed = () => {
  const { agent, project } = services.agents.register({ name: 'doc-agent', project: 'demo' });
  const task = services.tasks.create({ projectId: project.id, title: 'T', subtasks: ['a'] });
  return { agent, project, task };
};

describe('contentDisposition', () => {
  it('sends an ASCII fallback and the RFC 5987 UTF-8 name', () => {
    expect(contentDisposition('spec.md')).toBe(`attachment; filename="spec.md"; filename*=UTF-8''spec.md`);
    expect(contentDisposition("plan ł (v2)'.md")).toBe(`attachment; filename="plan _ (v2)'.md"; filename*=UTF-8''plan%20%C5%82%20%28v2%29%27.md`);
  });
});

describe('documents over REST', () => {
  it('POST attaches (201); the same content again is 200 unchanged; attributed to the header agent', async () => {
    const app = makeApp();
    const { agent, task } = seed();
    const post = (body: unknown, agentId?: string) => app.request(`/api/tasks/${task.id}/documents`, json('POST', body, agentId));
    const res = await post({ name: 'spec.md', content: '# Spec' }, agent.id);
    expect(res.status).toBe(201);
    const meta = (await res.json()) as AttachDocumentResult;
    expect(meta).toMatchObject({ name: 'spec.md', version: 1, size: 6, agentName: 'doc-agent', unchanged: false });
    const again = await post({ name: 'spec.md', content: '# Spec' });
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ id: meta.id, version: 1, unchanged: true });
    const v2 = await post({ name: 'spec.md', content: '# Spec v2' });
    expect(v2.status).toBe(201);
    expect(await v2.json()).toMatchObject({ id: meta.id, version: 2, agentName: null });
  });

  it('400 for a bad name, empty content or content over DOCUMENT_MAX_BYTES; 404 for unknown / deleted tasks and foreign subtasks', async () => {
    const app = makeApp();
    const { project, task } = seed();
    const post = (id: string, body: unknown) => app.request(`/api/tasks/${id}/documents`, json('POST', body));
    expect((await post(task.id, { name: '../x.md', content: 'x' })).status).toBe(400);
    expect((await post(task.id, { name: 'a.txt', content: 'x' })).status).toBe(400);
    expect((await post(task.id, { name: 'a\r\nb.md', content: 'x' })).status).toBe(400);
    expect((await post(task.id, { name: 'a.md', content: '' })).status).toBe(400);
    expect((await post(task.id, { name: 'a.md', content: 'x'.repeat(DOCUMENT_MAX_BYTES + 1) })).status).toBe(400);
    expect((await post(task.id, { name: 'a.md', content: 'x'.repeat(DOCUMENT_MAX_BYTES) })).status).toBe(201);
    expect((await post('nope', { name: 'a.md', content: 'x' })).status).toBe(404);
    const other = services.tasks.create({ projectId: project.id, title: 'O', subtasks: ['x'] });
    expect((await post(task.id, { name: 'b.md', content: 'x', subtaskId: other.subtasks[0]!.id })).status).toBe(404);
    services.tasks.delete(other.id);
    const gone = await post(other.id, { name: 'a.md', content: 'x' });
    expect(gone.status).toBe(404);
    expect(((await gone.json()) as { error: string }).error).toMatch(/deleted; restore_task to undo/);
  });

  it('413 when the body exceeds the configured AWM_MAX_BODY_BYTES (before validation)', async () => {
    const small = makeApp({ ...DEFAULT_LIMITS, maxBodyBytes: 1000 });
    const { task } = seed();
    const res = await small.request(`/api/tasks/${task.id}/documents`, json('POST', { name: 'a.md', content: 'x'.repeat(2000) }));
    expect(res.status).toBe(413);
    expect(services.documents.list(task.id)).toEqual([]);
  });

  it('lists metas, reads versions, downloads raw Markdown with a safe header, lists versions and deletes', async () => {
    const app = makeApp();
    const { task } = seed();
    const sub = task.subtasks[0]!;
    const first = services.documents.attach(task.id, { name: 'plan ł.md', content: 'v1' });
    services.documents.attach(task.id, { name: 'plan ł.md', content: 'v2' });
    services.documents.attach(task.id, { name: 'step.md', content: 's', subtaskId: sub.id });

    const all = (await (await app.request(`/api/tasks/${task.id}/documents`)).json()) as DocumentMeta[];
    expect(all.map((d) => d.name)).toEqual(['plan ł.md', 'step.md']);
    expect(all[0]).not.toHaveProperty('content');
    const subOnly = (await (await app.request(`/api/tasks/${task.id}/documents?subtaskId=${sub.id}`)).json()) as DocumentMeta[];
    expect(subOnly.map((d) => d.name)).toEqual(['step.md']);
    expect((await app.request('/api/tasks/nope/documents')).status).toBe(404);

    expect(await (await app.request(`/api/documents/${first.id}`)).json()).toMatchObject({ version: 2, content: 'v2' });
    expect(await (await app.request(`/api/documents/${first.id}?version=1`)).json()).toMatchObject({ version: 1, content: 'v1' });
    expect((await app.request(`/api/documents/${first.id}?version=9`)).status).toBe(404);
    expect((await app.request(`/api/documents/${first.id}?version=0`)).status).toBe(400);

    const raw = await app.request(`/api/documents/${first.id}?raw=1`);
    expect(raw.status).toBe(200);
    expect(raw.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(raw.headers.get('content-disposition')).toBe(`attachment; filename="plan _.md"; filename*=UTF-8''plan%20%C5%82.md`);
    expect(await raw.text()).toBe('v2');

    const versions = (await (await app.request(`/api/documents/${first.id}/versions`)).json()) as DocumentVersionMeta[];
    expect(versions.map((v) => v.version)).toEqual([2, 1]);

    expect((await app.request(`/api/documents/${first.id}`, { method: 'DELETE' })).status).toBe(204);
    expect((await app.request(`/api/documents/${first.id}`)).status).toBe(404);
    expect((await app.request(`/api/documents/${first.id}`, { method: 'DELETE' })).status).toBe(404);
  });
});

describe('note entries over REST', () => {
  it('POST /notes adds entries; GET /note-entries pages newest first with total and the subtask filter', async () => {
    const app = makeApp();
    const { agent, task } = seed();
    vi.useFakeTimers({ toFake: ['Date'] });
    for (let i = 0; i < 3; i++) {
      vi.setSystemTime(new Date(`2026-10-08T10:0${i}:00.000Z`));
      const res = await app.request(`/api/tasks/${task.id}/notes`, json('POST', { text: `n${i}` }, agent.id));
      expect(res.status).toBe(200);
    }
    vi.setSystemTime(new Date('2026-10-08T10:05:00.000Z'));
    await app.request(`/api/tasks/${task.id}/notes`, json('POST', { text: 'sub', subtaskId: task.subtasks[0]!.id }));
    vi.useRealTimers();

    const page = async (q = '') => (await (await app.request(`/api/tasks/${task.id}/note-entries${q}`)).json()) as NoteEntriesPage;
    const all = await page();
    expect(all.total).toBe(4);
    expect(all.entries.map((e) => e.body)).toEqual(['sub', 'n2', 'n1', 'n0']);
    expect(all.entries[1]).toMatchObject({ agentName: 'doc-agent' });
    const older = await page('?limit=2&before=2026-10-08T10:02:00.000Z');
    expect(older.entries.map((e) => e.body)).toEqual(['n1', 'n0']);
    expect(older.total).toBe(4);
    expect((await page(`?subtaskId=${task.subtasks[0]!.id}`)).entries.map((e) => e.body)).toEqual(['sub']);
    expect((await app.request(`/api/tasks/${task.id}/note-entries?limit=0`)).status).toBe(400);
    expect((await app.request('/api/tasks/nope/note-entries')).status).toBe(404);

    const detail = (await (await app.request(`/api/tasks/${task.id}`)).json()) as TaskDetail;
    expect(detail.noteEntries.map((e) => e.body)).toEqual(['n0', 'n1', 'n2', 'sub']);
    expect(detail.noteEntriesTotal).toBe(4);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm --filter @awm/server exec vitest run src/http/documents.test.ts`
Expected: FAIL at import: `Failed to load url ./routes/documents.js` (the module does not exist yet).

- [ ] **Step 3: Task-scoped routes**

In `packages/server/src/http/routes/tasks.ts`, extend the shared import with `AttachDocumentInput`, `ListDocumentsQuery`, `ListNoteEntriesQuery`, and add after the `note-versions` route:
```ts
  /** Note entries of the task, newest first (`?subtaskId=&before=&limit=`); CONTRACT "Note entries". */
  app.get('/:id/note-entries', (c) => c.json(s.noteEntries.list(c.req.param('id'), parseQuery(c, ListNoteEntriesQuery))));

  /** Document metas of the task, or of one subtask with `?subtaskId=`; CONTRACT "Documents". */
  app.get('/:id/documents', (c) => {
    const { subtaskId } = parseQuery(c, ListDocumentsQuery);
    return c.json(s.documents.list(c.req.param('id'), subtaskId));
  });

  /** Attaches a Markdown document: 201 for a new document or version, 200 with `unchanged: true` for identical content. */
  app.post('/:id/documents', async (c) => {
    const input = await parseBody(c, AttachDocumentInput);
    const result = s.documents.attach(c.req.param('id'), input, actorFrom(c, s));
    return c.json(result, result.unchanged ? 200 : 201);
  });
```

- [ ] **Step 4: Document routes**

Create `packages/server/src/http/routes/documents.ts`:
```ts
import { Hono } from 'hono';
import { GetDocumentQuery } from '@awm/shared';
import type { Services } from '../../services/index.js';
import { actorFrom } from '../actor.js';
import { parseQuery } from '../validate.js';

/**
 * `Content-Disposition` of a document download: an ASCII-only `filename` (non-ASCII, `"` and `\` replaced by `_`;
 * header values must be Latin-1) plus the exact name as RFC 5987 `filename*`.
 */
export function contentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export function documentRoutes(s: Services) {
  const app = new Hono();

  /** The current version (or `?version=`); `?raw=1` answers the Markdown itself as a download. */
  app.get('/:id', (c) => {
    const { version, raw } = parseQuery(c, GetDocumentQuery);
    const doc = s.documents.get(c.req.param('id'), version);
    if (!raw) return c.json(doc);
    return c.body(doc.content, 200, {
      'content-type': 'text/markdown; charset=utf-8',
      'content-disposition': contentDisposition(doc.name),
    });
  });

  /** Versions newest first, the current one included. */
  app.get('/:id/versions', (c) => c.json(s.documents.versions(c.req.param('id'))));

  /** Hard delete with its versions; 404 when unknown or hidden (deleted task / trashed subtask). */
  app.delete('/:id', (c) => {
    s.documents.delete(c.req.param('id'), actorFrom(c, s));
    return c.body(null, 204);
  });

  return app;
}
```

In `packages/server/src/app.ts` add `import { documentRoutes } from './http/routes/documents.js';` and `api.route('/documents', documentRoutes(services));` after `api.route('/subtasks', subtaskRoutes(services));`.

- [ ] **Step 5: Run the tests**

Run:
```bash
pnpm --filter @awm/server exec vitest run src/http
pnpm --filter @awm/server typecheck
```
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/server/src/http packages/server/src/app.ts
git commit -m "feat(api): REST for note entries and task documents

GET /api/tasks/:id/note-entries, GET|POST /api/tasks/:id/documents,
GET /api/documents/:id (?version, ?raw=1 download with an RFC 5987 name),
GET /api/documents/:id/versions, DELETE /api/documents/:id.

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01EWBmbtkV2GVQ8fjSx7WGbT"
```

---

### Task 5: MCP tools attach_document, list_documents, get_document

**Files:**
- Modify: `packages/server/src/mcp/tools.ts`
- Modify: `packages/server/src/mcp/mcp.test.ts`

**Interfaces:**
- Consumes: `Services.documents`; shared `AttachDocumentMcpInput`, `DocumentName`, `DOCUMENT_MCP_MAX_CHARS`, `DOCUMENT_VERSIONS_KEPT`; `MARKDOWN_TEXT`, `run`, `actorOf`, `agentIdField` in `tools.ts`.
- Produces: MCP tools `attach_document {taskId, name, content, subtaskId?, agentId?}` -> `AttachDocumentResult`; `list_documents {taskId, subtaskId?, agentId?}` -> `{documents: DocumentMeta[]}`; `get_document {documentId, version?, agentId?}` -> `TaskDocument`.

- [ ] **Step 1: Write the failing tests**

In `packages/server/src/mcp/mcp.test.ts`:
- extend the shared import with `DOCUMENT_MCP_MAX_CHARS`, `type AttachDocumentResult`, `type DocumentMeta`, `type TaskDocument`;
- rename the test `'exposes the server instructions and 28 tools'` to `'exposes the server instructions and 31 tools'` and add `'attach_document'`, `'get_document'`, `'list_documents'` to the expected tool name list;
- add `['attach_document', 'content'],` to the `fields` list of `asks for Markdown in every free-text field the UI renders (protocol 13)`;
- add a describe after `describe('note entries', …)` (from Task 2):
```ts
  describe('documents', () => {
    const failText = async (name: string, args: Record<string, unknown>) => {
      const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
      expect(res.isError).toBe(true);
      return (res.content[0] as { text: string }).text;
    };

    it('attach_document / list_documents / get_document round trip; get_task lists metas only', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', { name: 'docs', project: 'docs-p' });
      const t = await call<TaskDetail>('create_task', { projectId, agentId, title: 'Docs', subtasks: ['a'] });
      const meta = await call<AttachDocumentResult>('attach_document', { taskId: t.id, agentId, name: 'spec.md', content: '# Spec' });
      expect(meta).toMatchObject({ name: 'spec.md', version: 1, agentName: 'docs', unchanged: false });
      const again = await call<AttachDocumentResult>('attach_document', { taskId: t.id, agentId, name: 'spec.md', content: '# Spec' });
      expect(again).toMatchObject({ id: meta.id, version: 1, unchanged: true });
      await call('attach_document', { taskId: t.id, agentId, name: 'spec.md', content: '# Spec v2' });
      await call('attach_document', { taskId: t.id, agentId, name: 'step.md', content: 'sub', subtaskId: t.subtasks[0]!.id });

      const listed = await call<{ documents: DocumentMeta[] }>('list_documents', { taskId: t.id, agentId });
      expect(listed.documents.map((d) => [d.name, d.version])).toEqual([
        ['spec.md', 2],
        ['step.md', 1],
      ]);
      const subOnly = await call<{ documents: DocumentMeta[] }>('list_documents', { taskId: t.id, subtaskId: t.subtasks[0]!.id });
      expect(subOnly.documents.map((d) => d.name)).toEqual(['step.md']);
      expect(await call<TaskDocument>('get_document', { documentId: meta.id, agentId })).toMatchObject({ version: 2, content: '# Spec v2' });
      expect(await call<TaskDocument>('get_document', { documentId: meta.id, version: 1 })).toMatchObject({ version: 1, content: '# Spec' });

      const detail = await call<TaskDetail>('get_task', { taskId: t.id, agentId });
      expect(detail.documents.map((d) => d.name)).toEqual(['spec.md', 'step.md']);
      expect(detail.documents[0]).not.toHaveProperty('content');
    });

    it('errors: inline content over the cap points to awm-doc.mjs; bad name; unknown task / document', async () => {
      const { agentId, projectId } = await call<RegisterAgentResult>('register_agent', { name: 'docs-err', project: 'docs-err-p' });
      const t = await call<TaskDetail>('create_task', { projectId, agentId, title: 'Docs' });
      const big = { taskId: t.id, agentId, name: 'big.md', content: 'x'.repeat(DOCUMENT_MCP_MAX_CHARS + 1) };
      expect(await failText('attach_document', big)).toMatch(/awm-doc\.mjs/);
      expect(await failText('attach_document', { taskId: t.id, agentId, name: '../x.md', content: 'x' })).toMatch(/Input validation|Invalid input/);
      expect(await failText('attach_document', { taskId: 'nope', agentId, name: 'a.md', content: 'x' })).toBe('Task not found: nope');
      expect(await failText('get_document', { documentId: 'nope', agentId })).toBe('Document not found: nope');
      expect(await failText('list_documents', { taskId: 'nope', agentId })).toBe('Task not found: nope');
    });
  });
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm --filter @awm/server exec vitest run src/mcp/mcp.test.ts`
Expected: FAIL: the tool list lacks the three tools, and `attach_document failed: … Tool attach_document not found`.

- [ ] **Step 3: Register the tools**

In `packages/server/src/mcp/tools.ts`:
- extend the shared import with `AttachDocumentMcpInput`, `DOCUMENT_MCP_MAX_CHARS`, `DOCUMENT_VERSIONS_KEPT`, `DocumentName`;
- add `documents` to the destructuring `const { agents, projects, tasks, subtasks, questions, messages, templates, milestones, documents } = services;`;
- in the `get_task` description, after the `noteEntries` part from Task 2, add `'documents (metadata of attached documents; read one with get_document), ' +`;
- register after `add_note`:
```ts
  server.registerTool(
    'attach_document',
    {
      title: 'Attach document',
      description:
        'Attaches long Markdown (a spec, plan, report or long note) to a task, or to one of its subtasks with subtaskId, as a named document. ' +
        `Inline content is limited to ${DOCUMENT_MCP_MAX_CHARS} chars; for an existing .md file or anything longer use the plugin script awm-doc.mjs. ` +
        'Attaching the same name again stores a new version (identical content returns unchanged: true). Mention the document in a short add_note. ' +
        'Returns { id, taskId, subtaskId, name, size, version, agentName, updatedAt, unchanged }.',
      inputSchema: {
        taskId: Id,
        name: DocumentName.describe('File name ending in .md, e.g. "spec.md" (no path). The same name stores a new version.'),
        content: z.string().min(1).describe(`The document, at most ${DOCUMENT_MCP_MAX_CHARS} chars. ${MARKDOWN_TEXT}`),
        subtaskId: Id.optional().describe('Attach to this subtask of the task instead of the task itself.'),
        ...agentIdField,
      },
    },
    ({ taskId, agentId, ...rest }) =>
      run(() => documents.attach(taskId, AttachDocumentMcpInput.parse(rest), actorOf(agentId))),
  );

  server.registerTool(
    'list_documents',
    {
      title: 'List documents',
      description:
        "Lists a task's documents (metadata only: name, version, size, author; task-level first), or one subtask's with subtaskId. " +
        'Returns { documents }; read one with get_document.',
      inputSchema: {
        taskId: Id,
        subtaskId: Id.optional().describe('Only the documents of this subtask.'),
        ...agentIdField,
      },
    },
    ({ taskId, subtaskId, agentId }) =>
      run(() => {
        touch(agentId);
        return { documents: documents.list(taskId, subtaskId) };
      }),
  );

  server.registerTool(
    'get_document',
    {
      title: 'Get document',
      description:
        'Returns one document with its Markdown content: the current version, or an older one with version ' +
        `(up to ${DOCUMENT_VERSIONS_KEPT} previous versions are kept).`,
      inputSchema: {
        documentId: Id,
        version: z.number().int().min(1).optional().describe('An older version number (default: the current one).'),
        ...agentIdField,
      },
    },
    ({ documentId, version, agentId }) =>
      run(() => {
        touch(agentId);
        return documents.get(documentId, version);
      }),
  );
```
(`content` is deliberately not capped in `inputSchema`: the SDK's own validation message would not mention the script; `AttachDocumentMcpInput.parse` inside `run` turns the cap into `Invalid input: … awm-doc.mjs …`.)

- [ ] **Step 4: Run the tests**

Run:
```bash
pnpm --filter @awm/server exec vitest run src/mcp
pnpm --filter @awm/server typecheck
```
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/mcp
git commit -m "feat(mcp): attach_document, list_documents and get_document tools

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01EWBmbtkV2GVQ8fjSx7WGbT"
```

---

### Task 6: Web: read-only note entries and the document count

**Files:**
- Create: `packages/web/src/components/task/NoteEntriesList.tsx`
- Create: `packages/web/src/components/task/NoteEntriesList.test.tsx`
- Modify: `packages/web/src/components/task/NotesSection.tsx`
- Modify: `packages/web/src/api/keys.ts`, `packages/web/src/api/invalidate.ts`, `packages/web/src/api/invalidate.test.ts`

**Interfaces:**
- Consumes: `TaskDetail.noteEntries`, `noteEntriesTotal`, `documents`, `subtasks`; `timeAgo` (`lib/format`), `card` (`lib/ui`), `MarkdownText`.
- Produces: `NoteEntriesList({ entries, total, documents, subtasks, now? })`, `olderEntriesLabel(total: number, shown: number): string`, `documentsLabel(count: number): string`; query keys `keys.noteEntries(taskId)` = `['note-entries', taskId]`, `keys.documents(taskId)` = `['documents', taskId]` (invalidated on `task.changed`; no query uses them yet, they are for the follow-up Documents UI).

- [ ] **Step 1: Write the failing tests**

Create `packages/web/src/components/task/NoteEntriesList.test.tsx`:
```tsx
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { DocumentMeta, NoteEntry, Subtask } from '@awm/shared';
import { NoteEntriesList, documentsLabel, olderEntriesLabel } from './NoteEntriesList';

const NOW = Date.parse('2026-10-08T12:00:00.000Z');

const entry = (over: Partial<NoteEntry> = {}): NoteEntry => ({
  id: 'e1',
  taskId: 't1',
  subtaskId: null,
  body: 'Found the bug in `lib.ts`',
  agentId: 'a1',
  agentName: 'claude-code-3f2a9c',
  createdAt: '2026-10-08T11:55:00.000Z',
  ...over,
});

const doc = (id: string): DocumentMeta => ({
  id,
  taskId: 't1',
  subtaskId: null,
  name: `${id}.md`,
  size: 10,
  version: 1,
  agentId: null,
  agentName: null,
  createdAt: '2026-10-08T11:00:00.000Z',
  updatedAt: '2026-10-08T11:00:00.000Z',
});

const sub = { id: 's1', title: 'Write tests' } as Subtask;

describe('NoteEntriesList', () => {
  it('labels older entries and documents', () => {
    expect(olderEntriesLabel(100, 100)).toBe('');
    expect(olderEntriesLabel(101, 100)).toBe('1 older entry');
    expect(olderEntriesLabel(250, 100)).toBe('150 older entries');
    expect(documentsLabel(0)).toBe('');
    expect(documentsLabel(1)).toBe('1 document');
    expect(documentsLabel(3)).toBe('3 documents');
  });

  it('renders author, relative time, body and the subtask of each entry', () => {
    const html = renderToStaticMarkup(
      <NoteEntriesList
        entries={[entry(), entry({ id: 'e2', agentName: null, agentId: null, subtaskId: 's1', body: 'from the UI' })]}
        total={2}
        documents={[]}
        subtasks={[sub]}
        now={NOW}
      />,
    );
    expect(html).toContain('claude-code-3f2a9c');
    expect(html).toContain('5m ago');
    expect(html).toContain('Found the bug');
    expect(html).toContain('from the UI');
    expect(html).toContain('You');
    expect(html).toContain('Write tests');
    expect(html).not.toContain('older entr');
  });

  it('shows the older-entries hint and the document count', () => {
    const html = renderToStaticMarkup(
      <NoteEntriesList entries={[entry()]} total={3} documents={[doc('a'), doc('b')]} subtasks={[]} now={NOW} />,
    );
    expect(html).toContain('2 older entries');
    expect(html).toContain('2 documents');
  });

  it('renders nothing without entries and documents', () => {
    expect(renderToStaticMarkup(<NoteEntriesList entries={[]} total={0} documents={[]} subtasks={[]} now={NOW} />)).toBe('');
  });
});
```

Append to `packages/web/src/api/invalidate.test.ts`:
```ts
describe('invalidateForEvent: note entries and documents', () => {
  it("task.changed refreshes the task's note-entries and documents queries", () => {
    const invalidated = invalidatedBy({ type: 'task.changed', projectId: 'p', taskId: 't' });
    expect(invalidated).toContainEqual(['note-entries', 't']);
    expect(invalidated).toContainEqual(['documents', 't']);
    expect(keys.noteEntries('t')).toEqual(['note-entries', 't']);
    expect(keys.documents('t')).toEqual(['documents', 't']);
    expect(invalidatedBy({ type: 'task.changed', projectId: 'p' })).not.toContainEqual(expect.arrayContaining(['note-entries']));
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm --filter @awm/web exec vitest run src/components/task/NoteEntriesList.test.tsx src/api/invalidate.test.ts`
Expected: FAIL: `Failed to resolve import "./NoteEntriesList"` and `keys.noteEntries is not a function`.

- [ ] **Step 3: Create the component**

Create `packages/web/src/components/task/NoteEntriesList.tsx`:
```tsx
import type { DocumentMeta, NoteEntry, Subtask } from '@awm/shared';
import { timeAgo } from '../../lib/format';
import { card } from '../../lib/ui';
import { MarkdownText } from '../MarkdownText';

/** "1 older entry" / "N older entries" when TaskDetail embeds only the newest entries; '' when all are shown. */
export function olderEntriesLabel(total: number, shown: number): string {
  const n = total - shown;
  return n > 0 ? `${n} older entr${n === 1 ? 'y' : 'ies'}` : '';
}

/** "1 document" / "N documents"; '' when there are none. */
export function documentsLabel(count: number): string {
  return count > 0 ? `${count} document${count === 1 ? '' : 's'}` : '';
}

/**
 * Read-only note entries of a task (oldest first, as TaskDetail embeds them) and the number of attached documents.
 * The full Documents card and entry paging come with the follow-up UI task.
 */
export function NoteEntriesList({
  entries,
  total,
  documents,
  subtasks,
  now = Date.now(),
}: {
  entries: NoteEntry[];
  total: number;
  documents: DocumentMeta[];
  subtasks: Pick<Subtask, 'id' | 'title'>[];
  now?: number;
}) {
  const older = olderEntriesLabel(total, entries.length);
  const docs = documentsLabel(documents.length);
  if (entries.length === 0 && !docs) return null;
  const subtaskTitle = (id: string | null) => (id ? subtasks.find((s) => s.id === id)?.title : undefined);
  return (
    <div className="flex flex-col gap-2">
      {older && <p className="text-xs text-muted">{older} not shown</p>}
      {entries.length > 0 && (
        <ol aria-label="Note entries" className="flex flex-col gap-2">
          {entries.map((e) => {
            const on = subtaskTitle(e.subtaskId);
            return (
              <li key={e.id} className={`${card} px-4 py-3 text-sm text-fg-body`}>
                <p className="mb-1 text-xs text-muted">
                  {e.agentName ?? 'You'} · <time dateTime={e.createdAt}>{timeAgo(e.createdAt, now)}</time>
                  {on ? ` · on "${on}"` : ''}
                </p>
                <MarkdownText source={e.body} />
              </li>
            );
          })}
        </ol>
      )}
      {docs && <p className="text-xs text-muted">{docs}</p>}
    </div>
  );
}
```

- [ ] **Step 4: Render it in NotesSection (minimal edit)**

In `packages/web/src/components/task/NotesSection.tsx`:
- add `import { NoteEntriesList } from './NoteEntriesList';` after the `NotesEditor` import;
- change the `AppendNoteRow` doc comment to `/** "Append a note for the agent" input + Add note (POST add-note; writes one note entry). */`;
- replace
  ```tsx
      ) : (
        <p className="text-sm text-muted">No notes yet.</p>
      )}
  ```
  with
  ```tsx
      ) : task.noteEntries.length === 0 ? (
        <p className="text-sm text-muted">No notes yet.</p>
      ) : null}
  ```
- add right before `{!readOnly && <AppendNoteRow task={task} />}`:
  ```tsx
      <NoteEntriesList entries={task.noteEntries} total={task.noteEntriesTotal} documents={task.documents} subtasks={task.subtasks} />
  ```

- [ ] **Step 5: Keys and invalidation**

`packages/web/src/api/keys.ts`, add after `noteVersions`:
```ts
  /** Note entries of a task (`GET /api/tasks/:id/note-entries`; for the Documents / entries UI). */
  noteEntries: (taskId: string) => ['note-entries', taskId] as const,
  /** Document metas of a task (`GET /api/tasks/:id/documents`; for the Documents UI). */
  documents: (taskId: string) => ['documents', taskId] as const,
```
`packages/web/src/api/invalidate.ts`, in `case 'task.changed':` after the `noteVersionsOf` line:
```ts
      // Note entries and documents are written with task.changed (add_note, attach / delete document).
      if (ev.taskId) {
        inv(keys.noteEntries(ev.taskId));
        inv(keys.documents(ev.taskId));
      }
```

- [ ] **Step 6: Run the tests**

Run:
```bash
pnpm --filter @awm/web exec vitest run
pnpm --filter @awm/web typecheck
```
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add packages/web/src
git commit -m "feat(web): read-only note entries and document count under task notes

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01EWBmbtkV2GVQ8fjSx7WGbT"
```

---

### Task 7: Plugin upload script awm-doc.mjs

**Files:**
- Modify: `plugin/hooks/scripts/lib.mjs` (`api()` gets `timeoutMs`)
- Create: `plugin/scripts/awm-doc.mjs`
- Create: `plugin/test/awm-doc.test.mjs`
- Modify: `plugin/hooks/scripts/capture-state.mjs` (comment only)
- Modify: `plugin/README.md` (new section)

**Interfaces:**
- Consumes: REST `POST /api/tasks/:id/documents` (Task 4), `POST /api/tasks/:id/notes` (returns `TaskDetail` with `noteEntries`, Task 2); `lib.mjs` `api`, `agentHeaders`, `baseUrl`.
- Produces: `api(path, init)` accepts `init.timeoutMs` (default 3000); CLI `node plugin/scripts/awm-doc.mjs --agent <agentId> --task <taskId> [--subtask <id>] --file <path.md> [--name <name.md>] [--as note] [--awm-url <url>]`, stdout `{"documentId","name","version","unchanged"}` or `{"entryId"}`.

- [ ] **Step 1: Write the failing tests**

Create `plugin/test/awm-doc.test.mjs`:
```js
// Runs plugin/scripts/awm-doc.mjs as a child process against an in-process fake AWM server.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { api } from '../hooks/scripts/lib.mjs';

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(PLUGIN, 'scripts', 'awm-doc.mjs');

let server;
let fakeUrl;
let routes; // { 'POST /api/tasks/t1/documents': (body) => [status, json] | 'hang' }
let requests;

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      const handler = routes[`${req.method} ${req.url}`];
      if (handler === 'hang') return; // never answers (timeout test)
      const [status, json] = handler ? handler(body) : [404, { error: 'Task not found: nope' }];
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(json === undefined ? '' : JSON.stringify(json));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  fakeUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(
  () =>
    new Promise((r) => {
      server.closeAllConnections();
      server.close(r);
    }),
);

let dir;
beforeEach(() => {
  routes = {};
  requests = [];
  dir = mkdtempSync(join(tmpdir(), 'awm-doc-test-'));
  return () => rmSync(dir, { recursive: true, force: true });
});

function runDoc(args, { url = fakeUrl, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      env: { ...process.env, AWM_URL: url, AWM_HOME: dir, AWM_TOKEN: '', AWM_AGENT_ID: '', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

const file = (name, content) => {
  const p = join(dir, name);
  writeFileSync(p, content);
  return p;
};

const meta = (over = {}) => ({
  id: 'd1',
  taskId: 't1',
  subtaskId: null,
  name: 'spec.md',
  size: 6,
  version: 1,
  agentId: 'a1',
  agentName: 'x',
  createdAt: '2026-10-08T10:00:00.000Z',
  updatedAt: '2026-10-08T10:00:00.000Z',
  unchanged: false,
  ...over,
});

describe('awm-doc.mjs', () => {
  it('uploads a file as a document named after it, with the agent header, and prints one JSON line', async () => {
    routes['POST /api/tasks/t1/documents'] = (body) => [201, meta({ name: body.name })];
    const p = file('spec.md', '# Spec ł\n');
    const r = await runDoc(['--agent', 'a1', '--task', 't1', '--file', p]);
    expect(r.code).toBe(0);
    expect(r.stdout.trim().split('\n')).toHaveLength(1);
    expect(JSON.parse(r.stdout)).toEqual({ documentId: 'd1', name: 'spec.md', version: 1, unchanged: false });
    expect(requests).toHaveLength(1);
    expect(requests[0].headers['x-awm-agent-id']).toBe('a1');
    expect(requests[0].body).toEqual({ name: 'spec.md', content: '# Spec ł\n' });
  });

  it('--name, --subtask, the --flag=value form, the AWM_AGENT_ID fallback and a dropped UTF-8 BOM', async () => {
    routes['POST /api/tasks/t1/documents'] = () => [200, meta({ name: 'plan.md', version: 2, unchanged: true })];
    const p = file('draft.md', '\uFEFF# Plan');
    const r = await runDoc(['--task=t1', '--file', p, '--name', 'plan.md', '--subtask', 's1'], { env: { AWM_AGENT_ID: 'a9' } });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ documentId: 'd1', name: 'plan.md', version: 2, unchanged: true });
    expect(requests[0].body).toEqual({ name: 'plan.md', content: '# Plan', subtaskId: 's1' });
    expect(requests[0].headers['x-awm-agent-id']).toBe('a9');
  });

  it('--as note posts the file to /notes and prints the entry id', async () => {
    routes['POST /api/tasks/t1/notes'] = (body) => [200, { id: 't1', noteEntries: [{ id: 'e0', body: 'older' }, { id: 'e1', body: body.text }] }];
    const p = file('note.md', 'Progress: done step 2');
    const r = await runDoc(['--agent', 'a1', '--task', 't1', '--file', p, '--as', 'note']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ entryId: 'e1' });
    expect(requests[0]).toMatchObject({ method: 'POST', url: '/api/tasks/t1/notes', body: { text: 'Progress: done step 2' } });
  });

  it('exit 1 without any request: no agent / task, missing, binary, empty or oversized file, bad --as, unknown flag', async () => {
    const ok = file('ok.md', 'x');
    const cases = [
      [['--task', 't1', '--file', ok], /--agent \(or AWM_AGENT_ID\) is required/],
      [['--agent', 'a1', '--file', ok], /--task is required/],
      [['--agent', 'a1', '--task', 't1'], /--file is required/],
      [['--agent', 'a1', '--task', 't1', '--file', join(dir, 'missing.md')], /cannot read/],
      [['--agent', 'a1', '--task', 't1', '--file', file('bin.md', Buffer.from([0x23, 0x00, 0x41]))], /NUL byte/],
      [['--agent', 'a1', '--task', 't1', '--file', file('empty.md', ' \n')], /is empty/],
      [['--agent', 'a1', '--task', 't1', '--file', file('big.md', 'x'.repeat(262_145))], /at most 262144/],
      [['--agent', 'a1', '--task', 't1', '--file', file('long.md', 'x'.repeat(20_001)), '--as', 'note'], /at most 20000/],
      [['--agent', 'a1', '--task', 't1', '--file', ok, '--as', 'doc'], /--as accepts only "note"/],
      [['--agent', 'a1', '--task', 't1', '--file', ok, '--force'], /unknown argument --force/],
    ];
    for (const [args, message] of cases) {
      const r = await runDoc(args);
      expect(r.code, args.join(' ')).toBe(1);
      expect(r.stderr).toMatch(message);
      expect(r.stderr).toContain('usage: node awm-doc.mjs');
      expect(r.stdout).toBe('');
    }
    expect(requests).toEqual([]);
  });

  it('exit 2 with the server error on HTTP errors and when the server is unreachable', async () => {
    const p = file('spec.md', 'x');
    const r = await runDoc(['--agent', 'a1', '--task', 'nope', '--file', p]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('HTTP 404: Task not found: nope');
    const down = await runDoc(['--agent', 'a1', '--task', 't1', '--file', p], { url: 'http://127.0.0.1:1' });
    expect(down.code).toBe(2);
    expect(down.stderr).toContain('AWM at http://127.0.0.1:1');
  });

  it('--awm-url wins over AWM_URL (a trailing /mcp is stripped); the API token is sent as Bearer', async () => {
    routes['POST /api/tasks/t1/documents'] = () => [201, meta()];
    const p = file('spec.md', 'x');
    const r = await runDoc(['--agent', 'a1', '--task', 't1', '--file', p, '--awm-url', `${fakeUrl}/mcp`], {
      url: 'http://127.0.0.1:1',
      env: { AWM_TOKEN: 'doc-token-0123456789' },
    });
    expect(r.code).toBe(0);
    expect(requests[0].headers.authorization).toBe('Bearer doc-token-0123456789');
  });

  it('is not a hook: hooks.json never references the plugin scripts/ directory', () => {
    const hooks = readFileSync(join(PLUGIN, 'hooks', 'hooks.json'), 'utf8');
    expect(hooks).not.toContain('awm-doc');
    expect(hooks).not.toMatch(/\}\/scripts\//);
  });
});

describe('api timeoutMs', () => {
  it('aborts after timeoutMs (hooks keep the 3 s default)', async () => {
    routes['GET /api/slow'] = 'hang';
    const prev = process.env.AWM_URL;
    process.env.AWM_URL = fakeUrl;
    try {
      const started = Date.now();
      await expect(api('/api/slow', { timeoutMs: 100 })).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      if (prev === undefined) delete process.env.AWM_URL;
      else process.env.AWM_URL = prev;
    }
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm --filter @awm/plugin exec vitest run test/awm-doc.test.mjs`
Expected: FAIL: every `awm-doc.mjs` case exits 1 with `Cannot find module …/scripts/awm-doc.mjs`, and the timeout test takes about 3 s (the `timeoutMs` option is ignored), failing `toBeLessThan(2000)`.

- [ ] **Step 3: `api()` timeout option**

In `plugin/hooks/scripts/lib.mjs`, replace the `api` function (doc comment included) with:
```js
/**
 * fetch() against the AWM REST API with a timeout (`init.timeoutMs`, default 3 s for hooks) and the API token
 * (`authToken()`) when one is set. Returns parsed JSON (null for 204). Throws on network errors / timeouts, and
 * ApiError (with the server's `error` text in the message) on HTTP errors.
 */
export async function api(path, init = {}) {
  const { timeoutMs = API_TIMEOUT_MS, ...opts } = init;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const headers = { accept: 'application/json', ...(opts.headers || {}) };
    const token = authToken();
    if (token) headers.authorization = `Bearer ${token}`;
    let body = opts.body;
    if (body !== undefined && typeof body !== 'string') {
      body = JSON.stringify(body);
      headers['content-type'] = 'application/json';
    }
    const res = await fetch(baseUrl() + path, { ...opts, body, headers, signal: ctrl.signal });
    if (!res.ok) {
      const detail = await errorText(res);
      throw new ApiError(res.status, `${opts.method || 'GET'} ${path} -> HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
    }
    if (res.status === 204) return null;
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  } finally {
    clearTimeout(timer);
  }
}
```

- [ ] **Step 4: Create the script**

Create `plugin/scripts/awm-doc.mjs`:
```js
#!/usr/bin/env node
// Uploads a local Markdown file to an AWM task: as a document (default; the same name stores a new version) or,
// with `--as note`, as one note entry. Not a hook: no stdin, not fail-open, not listed in hooks.json.
// Exit 0 = done (one JSON line on stdout), 1 = bad usage or file (nothing sent), 2 = server or network error.
// Dependency-free Node >= 20 ESM; shares the REST helpers (base URL, token, agent header) with the hooks.
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { agentHeaders, api, baseUrl } from '../hooks/scripts/lib.mjs';

/** Copy of DOCUMENT_MAX_BYTES in @awm/shared (keep in sync). */
const DOCUMENT_MAX_BYTES = 262_144;
/** Copy of the AddNoteInput.text max in @awm/shared (keep in sync). */
const NOTE_MAX_CHARS = 20_000;
const TIMEOUT_MS = 10_000;
const FLAGS = new Set(['agent', 'task', 'subtask', 'file', 'name', 'as', 'awm-url']);
const USAGE =
  'usage: node awm-doc.mjs --agent <agentId> --task <taskId> [--subtask <id>] --file <path.md> [--name <name.md>] [--as note] [--awm-url <url>]';

class UsageError extends Error {}

/** `--flag value` and `--flag=value` pairs of FLAGS; anything else is a usage error. */
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const m = /^--([a-z-]+)(?:=([\s\S]*))?$/.exec(argv[i]);
    if (!m || !FLAGS.has(m[1])) throw new UsageError(`unknown argument ${argv[i]}`);
    const value = m[2] ?? argv[++i];
    if (value === undefined || value === '') throw new UsageError(`--${m[1]} needs a value`);
    out[m[1]] = value;
  }
  return out;
}

/** The file as UTF-8 text without a leading BOM; UsageError for a missing, binary (NUL byte) or empty file. */
function readText(file) {
  let buf;
  try {
    buf = readFileSync(file);
  } catch (err) {
    throw new UsageError(`cannot read ${file}: ${err && err.code ? err.code : String(err)}`);
  }
  if (buf.includes(0)) throw new UsageError(`${file} is not a text file (NUL byte)`);
  const text = buf.toString('utf8').replace(/^\uFEFF/, '');
  if (text.trim() === '') throw new UsageError(`${file} is empty`);
  return text;
}

async function run(argv) {
  const args = parseArgs(argv);
  const agentId = args.agent || process.env.AWM_AGENT_ID || '';
  if (!agentId) throw new UsageError('--agent (or AWM_AGENT_ID) is required: your agentId from register_agent');
  if (!args.task) throw new UsageError('--task is required');
  if (!args.file) throw new UsageError('--file is required');
  if (args.as !== undefined && args.as !== 'note') throw new UsageError('--as accepts only "note"');
  if (args['awm-url']) process.env.AWM_URL = args['awm-url'];
  const text = readText(args.file);
  const task = encodeURIComponent(args.task);
  const headers = agentHeaders(agentId);
  const subtask = args.subtask ? { subtaskId: args.subtask } : {};

  if (args.as === 'note') {
    if (text.length > NOTE_MAX_CHARS) {
      throw new UsageError(`${args.file} has ${text.length} chars; a note takes at most ${NOTE_MAX_CHARS} (attach it as a document instead)`);
    }
    const detail = await api(`/api/tasks/${task}/notes`, { method: 'POST', headers, body: { text, ...subtask }, timeoutMs: TIMEOUT_MS });
    const entries = detail && Array.isArray(detail.noteEntries) ? detail.noteEntries : [];
    const entry = [...entries].reverse().find((e) => e && e.body === text);
    return { entryId: entry ? entry.id : null };
  }

  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > DOCUMENT_MAX_BYTES) throw new UsageError(`${args.file} is ${bytes} bytes; a document takes at most ${DOCUMENT_MAX_BYTES}`);
  const name = args.name || basename(args.file);
  const meta = await api(`/api/tasks/${task}/documents`, {
    method: 'POST',
    headers,
    body: { name, content: text, ...subtask },
    timeoutMs: TIMEOUT_MS,
  });
  return { documentId: meta.id, name: meta.name, version: meta.version, unchanged: meta.unchanged === true };
}

try {
  const result = await run(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (err) {
  const msg = err && err.message ? err.message : String(err);
  if (err instanceof UsageError) {
    process.stderr.write(`awm-doc: ${msg}\n${USAGE}\n`);
    process.exitCode = 1;
  } else {
    process.stderr.write(`awm-doc: ${msg} (AWM at ${baseUrl()})\n`);
    process.exitCode = 2;
  }
}
```

- [ ] **Step 5: capture-state comment and plugin README**

In `plugin/hooks/scripts/capture-state.mjs`, extend the "Deliberately ignored" comment with `attach_document, list_documents, get_document` (their results are document metas: they must not change the current task).

In `plugin/README.md`, add after the `## Skills` section:
```markdown
## Document upload script

`scripts/awm-doc.mjs` uploads a local Markdown file to a task, so long specs, plans and reports never go through MCP tool arguments (`attach_document` takes at most 20,000 chars inline). It is not a hook (not in `hooks.json`); agents run it with Bash / PowerShell. The SessionStart protocol reminder (step 13) prints the exact command with this plugin's absolute path:

```bash
node "<plugin>/scripts/awm-doc.mjs" --agent <agentId> --task <taskId> [--subtask <id>] --file <path.md> [--name <name.md>] [--as note] [--awm-url <url>]
```

- Default: `POST /api/tasks/:id/documents` with `name` = `--name` or the file's basename (must end in `.md`) and the file content (UTF-8, a leading BOM is dropped, at most 262,144 bytes). The same name on the same task / subtask stores a new version; identical content is reported as `unchanged`. Prints `{"documentId", "name", "version", "unchanged"}`.
- `--as note`: `POST /api/tasks/:id/notes` with the content as one note entry (at most 20,000 chars). Prints `{"entryId"}`.
- `--agent` falls back to `AWM_AGENT_ID` and is required (it attributes the upload). `--awm-url` (or `AWM_URL`, default `http://localhost:4000`) and `AWM_TOKEN` / `~/.awm/token` work as for the hooks; the timeout is 10 s.
- Exit codes: 0 success; 1 usage or file error (missing file, NUL byte, empty, too large), nothing sent; 2 server or network error (the server's message on stderr).
```

- [ ] **Step 6: Run the tests**

Run: `pnpm --filter @awm/plugin exec vitest run`
Expected: PASS (both `awm-doc.test.mjs` and the existing `hooks.test.mjs`).

- [ ] **Step 7: Commit**

```bash
git add plugin/hooks/scripts/lib.mjs plugin/hooks/scripts/capture-state.mjs plugin/scripts/awm-doc.mjs plugin/test/awm-doc.test.mjs plugin/README.md
git commit -m "feat(plugin): awm-doc.mjs uploads Markdown files as task documents or notes

Dependency-free script over REST (10 s timeout; api() gains timeoutMs, hooks
keep 3 s). Not a hook: exits 1 on usage/file errors, 2 on server errors.

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01EWBmbtkV2GVQ8fjSx7WGbT"
```

---

### Task 8: Protocol v14 and plugin 0.19.0

Agent behaviour changes (long Markdown goes into documents, `add_note` = one entry), so this is a bump per `docs/CONTRACT.md` "Protocol versioning".

**Files:**
- Modify: `packages/shared/src/index.ts` (`AWM_PROTOCOL_VERSION = 14`)
- Modify: `packages/server/src/mcp/server.ts`, `packages/server/src/cli/claude-md-block.ts`, `packages/server/src/protocol.test.ts`, `packages/server/src/mcp/mcp.test.ts`
- Modify: `plugin/hooks/scripts/lib.mjs`, `plugin/hooks/scripts/session-start.mjs`, `plugin/test/hooks.test.mjs`
- Modify: `plugin/skills/awm-start/SKILL.md`, `plugin/skills/awm-plan/SKILL.md`
- Modify: `plugin/.claude-plugin/plugin.json`, `plugin/package.json`, `.claude-plugin/marketplace.json`
- Modify: `README.md`, `docs/CONTRACT.md` ("Protocol versioning"), `plugin/README.md` (SessionStart row, Versions)

**Interfaces:**
- Consumes: Tasks 5 and 7 (tool and script names).
- Produces: `AWM_PROTOCOL_VERSION = 14`; `lib.mjs`: `PROTOCOL_VERSION = 14`, `DOC_SCRIPT_TEMPLATE = '${CLAUDE_PLUGIN_ROOT}/scripts/awm-doc.mjs'` (machine-independent default, used by the fingerprint), `DOC_SCRIPT_PATH` (absolute path of `plugin/scripts/awm-doc.mjs` with `/` separators), `protocolLines(name: string, docScript: string = DOC_SCRIPT_TEMPLATE): string[]` (13 steps).

- [ ] **Step 1: Write the failing tests**

`packages/server/src/mcp/mcp.test.ts`, in `exposes the server instructions and 31 tools` add:
```ts
    expect(client.getInstructions()).toContain('attach it to the task as a document (attach_document');
```
`plugin/test/hooks.test.mjs`:
- add `DOC_SCRIPT_PATH` to the import list from `../hooks/scripts/lib.mjs`;
- in `protocol reminder passes protocolVersion`, change the last assertion to
  ```js
      expect(ctx.endsWith(protocolLines('claude-code-s1', DOC_SCRIPT_PATH).join('\n'))).toBe(true);
  ```
- add in `describe('session-start', …)`:
  ```js
    it('protocol step 13 sends long Markdown to documents with the absolute awm-doc.mjs path', async () => {
      routes['GET /api/projects'] = () => [200, []];
      const { json } = await runHook('session-start.mjs', { session_id: 's1', cwd });
      const ctx = json.hookSpecificOutput.additionalContext;
      expect(ctx).toContain('13. Long Markdown');
      expect(ctx).toContain(`node "${DOC_SCRIPT_PATH}" --agent <agentId> --task <taskId>`);
      expect(existsSync(DOC_SCRIPT_PATH)).toBe(true);
      expect(DOC_SCRIPT_PATH).not.toContain('\\');
      expect(protocolLines('x').join('\n')).toContain('node "${CLAUDE_PLUGIN_ROOT}/scripts/awm-doc.mjs"');
    });
  ```

Run: `pnpm --filter @awm/server exec vitest run src/mcp/mcp.test.ts` and `pnpm --filter @awm/plugin exec vitest run test/hooks.test.mjs`
Expected: FAIL (`expected '…' to contain 'attach it to the task as a document (attach_document'`; `DOC_SCRIPT_PATH` is undefined).

- [ ] **Step 2: Bump the versions**

- `packages/shared/src/index.ts`: `export const AWM_PROTOCOL_VERSION = 14 as const;` then `pnpm --filter @awm/shared build`.
- `plugin/hooks/scripts/lib.mjs`: `export const PROTOCOL_VERSION = 14;`
- `"version": "0.18.0"` -> `"version": "0.19.0"` in `plugin/.claude-plugin/plugin.json`, `plugin/package.json` and `.claude-plugin/marketplace.json`. In `plugin.json`'s `description`, append `, plus the awm-doc.mjs script that uploads Markdown files as task documents` before the final period.

- [ ] **Step 3: Protocol texts**

`packages/server/src/mcp/server.ts`: insert after the `11. Formatting: …` line of `MCP_INSTRUCTIONS`:
```
12. Documents: long Markdown (over ~2000 characters, or an existing .md file such as a spec, plan or report) does not go into tool arguments: attach it to the task as a document (attach_document, or the plugin script awm-doc.mjs for files) and mention the document in a short note. add_note is for short progress notes; each call is one entry.
```

`packages/server/src/cli/claude-md-block.ts`: insert after step 13 (before `${CLAUDE_MD_END}`):
```
14. Long Markdown (over ~2000 characters, or an existing \`.md\` file such as a spec, plan or report) does not go into tool arguments: attach it to the task as a document (\`attach_document\`, or the plugin script \`awm-doc.mjs\` for files) and mention the document in a short note. \`add_note\` is for short progress notes; each call is one entry.
```

`plugin/hooks/scripts/lib.mjs`:
- add `import { fileURLToPath } from 'node:url';` to the imports;
- add after `PROTOCOL_VERSION`:
  ```js
  /** Script path in protocolLines' default (machine-independent; the protocol fingerprint is taken with it). */
  export const DOC_SCRIPT_TEMPLATE = '${CLAUDE_PLUGIN_ROOT}/scripts/awm-doc.mjs';
  /** Absolute path of this plugin's awm-doc.mjs with `/` separators (works in bash and PowerShell); shown at session start. */
  export const DOC_SCRIPT_PATH = fileURLToPath(new URL('../../scripts/awm-doc.mjs', import.meta.url)).replace(/\\/g, '/');
  ```
- change `export function protocolLines(name) {` to `export function protocolLines(name, docScript = DOC_SCRIPT_TEMPLATE) {`, update its doc comment to `/** Agent protocol reminder injected at session start; \`name\` is this session's agent name (see agentName), \`docScript\` the awm-doc.mjs path to show. */`, and append after step 12:
  ```js
      `13. Long Markdown (over ~2000 chars, or an existing .md file: spec, plan, report) never goes into tool args: attach it to the task as a document (attach_document, inline up to 20000 chars; for a file: node "${docScript}" --agent <agentId> --task <taskId> [--subtask <id>] --file <path.md>) and mention it in a short add_note; add_note = one short progress entry per call.`,
  ```

`plugin/hooks/scripts/session-start.mjs`: import `DOC_SCRIPT_PATH` from `./lib.mjs` and change the protocol push to
```js
  lines.push(...protocolLines(agentName(input.session_id), DOC_SCRIPT_PATH));
```

Skills:
- `plugin/skills/awm-start/SKILL.md`: `` `protocolVersion`: `13` `` -> `` `protocolVersion`: `14` ``; in "## While working", after the `- Formatting: …` bullet add:
  ```markdown
  - Long Markdown (over ~2000 characters, or an existing `.md` file such as a spec, plan or report): do not paste it into tool arguments. Attach it as a document with `attach_document` (`taskId`, `name` ending in `.md`, `content` up to 20000 characters, `subtaskId?`) or, for a file, run the plugin script `awm-doc.mjs` (exact command line in the AWM session-start context, protocol step 13), then mention the document in a short `add_note`. `list_documents` / `get_document` read documents back. `add_note` is for short progress notes; each call is one entry.
  ```
- `plugin/skills/awm-plan/SKILL.md`: `` `protocolVersion` = `13` `` -> `` `protocolVersion` = `14` ``; in "## Executing the plan", after the `- Formatting: …` bullet add the same bullet, and in step 4 ("Create the task") add the sentence: ``When the user's spec or plan is a file (or longer than ~2000 characters), keep the task `description` short and attach the full text with `attach_document` / `awm-doc.mjs` right after `create_task`.``

- [ ] **Step 4: Record the v14 fingerprints**

Run: `pnpm --filter @awm/server exec vitest run src/protocol.test.ts`
Expected: FAIL in `protocol texts match recorded fingerprints for AWM_PROTOCOL_VERSION` with a diff like
```
- Expected: undefined
+ Received: {
+   "claudeMdBlock": "<64 hex chars>",
+   "mcpInstructions": "<64 hex chars>",
+   "pluginProtocolLines": "<64 hex chars>",
+ }
```
(the hashes are `sha256` of each text with CRLF normalised to LF; `pluginProtocolLines` = `protocolLines('claude-code').join('\n')`, i.e. with `DOC_SCRIPT_TEMPLATE`, so the values do not depend on the machine). Copy the three received values into a new entry after `13:` in `FINGERPRINTS`:
```ts
  14: {
    claudeMdBlock: '<received claudeMdBlock>',
    mcpInstructions: '<received mcpInstructions>',
    pluginProtocolLines: '<received pluginProtocolLines>',
  },
```
Never edit entries 1–13.

- [ ] **Step 5: Version docs**

- `README.md`: in "### Agent protocol", `` `protocolVersion` = `13` `` -> `14` and add item `14. Long Markdown (over ~2000 characters, or an existing \`.md\` file such as a spec, plan or report) does not go into tool arguments: attach it to the task as a document (\`attach_document\`, or the plugin script \`awm-doc.mjs\` for files) and mention the document in a short note. \`add_note\` is for short progress notes; each call is one entry.` (plain backticks in the README); in "### Protocol versions", `v13` -> `v14` and `protocol=13` -> `protocol=14`; in the CLI table, `0.1.0 (protocol 13)` -> `0.1.0 (protocol 14)`.
- `docs/CONTRACT.md` "Protocol versioning": `currently **13**` -> `**14**`, `(0.1.0 (protocol 13))` -> 14, `AWM agent protocol v13.` -> `v14.`, `"protocolVersion": 13` -> `14`, and add the table row:
  ```markdown
  | 14 | Documents and note entries: agents attach long Markdown (over ~2000 chars, or an existing `.md` file) to a task as a document (`attach_document`, `list_documents`, `get_document`; the plugin script `awm-doc.mjs` uploads files up to 256 KiB) instead of pasting it into tool arguments, and mention it in a short note; `add_note` (and a `release_task` note) writes one note entry per call (`TaskDetail.noteEntries`) instead of appending to `notes`. MCP instructions step 12, CLAUDE.md step 14, plugin protocol step 13 (with the script's absolute path). Plugin 0.19.0. |
  ```
- `plugin/README.md`: in the `SessionStart` row, `an 11-step protocol reminder tagged \`Protocol v11\`` -> `a 13-step protocol reminder tagged \`Protocol v14\``, `passes \`protocolVersion 11\`` -> `passes \`protocolVersion 14\``, and after the step 11 description add `; step 12: descriptions, notes and handoffs are Markdown; step 13: long Markdown goes into task documents (\`attach_document\`, or \`node "<absolute plugin path>/scripts/awm-doc.mjs" …\` for files, see [Document upload script](#document-upload-script)) and \`add_note\` is one short entry per call`; in "## Versions", `0.18.0` -> `0.19.0` and `` AWM protocol (`13`) `` -> `` (`14`) ``.

- [ ] **Step 6: Run the tests**

Run:
```bash
pnpm --filter @awm/shared build
pnpm --filter @awm/server exec vitest run src/protocol.test.ts src/mcp src/cli
pnpm --filter @awm/plugin exec vitest run
pnpm --filter @awm/server typecheck
```
Expected: PASS (`every protocol text names protocolVersion and the current version` covers both skills).

- [ ] **Step 7: Commit**

```bash
git add packages/shared/src/index.ts packages/server/src plugin .claude-plugin/marketplace.json README.md docs/CONTRACT.md
git commit -m "feat(protocol): long Markdown goes into task documents (v14)

MCP instructions step 12, CLAUDE.md step 14, plugin protocol step 13 with the
absolute awm-doc.mjs path, skills; AWM_PROTOCOL_VERSION 13 -> 14, plugin
0.18.0 -> 0.19.0, fingerprints.

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01EWBmbtkV2GVQ8fjSx7WGbT"
```

---

### Task 9: Contract and README docs; full verification

**Files:**
- Modify: `docs/CONTRACT.md`, `README.md`, `docs/plans/README.md`

**Interfaces:** none (documentation of Tasks 1–8).

- [ ] **Step 1: `docs/CONTRACT.md`**

- REST table: replace the `POST /api/tasks/:id/notes` row and add rows after `GET /api/tasks/:id/note-versions`:
  ```markdown
  | POST | `/api/tasks/:id/notes` | `AddNoteInput` `{text (1..20000), subtaskId?}` | `TaskDetail`; writes one note entry (see "Note entries"); 404 unknown / deleted task or a subtask that is not a live subtask of the task |
  | GET | `/api/tasks/:id/note-entries` | query `subtaskId?`, `before?` (ISO, exclusive), `limit?` (1..200, default 50) (`ListNoteEntriesQuery`) | `NoteEntriesPage` `{entries: NoteEntry[], total}`, newest first; `total` ignores `before`. 400 invalid query, 404 unknown / deleted task or subtask |
  | GET | `/api/tasks/:id/documents` | query `subtaskId?` (`ListDocumentsQuery`; omit for all) | `DocumentMeta[]` (task-level first, then by subtask id and name); see "Documents". 404 unknown / deleted task or subtask |
  | POST | `/api/tasks/:id/documents` | `AttachDocumentInput` `{name, content, subtaskId?}` | `AttachDocumentResult` (meta + `unchanged`): 201 new document or version, 200 `unchanged: true` for identical content. 400 bad name or content over 262144 UTF-8 bytes, 404 unknown / deleted task or subtask, 413 over `AWM_MAX_BODY_BYTES` |
  | GET | `/api/documents/:id` | query `version?`, `raw?` (`GetDocumentQuery`) | `TaskDocument` (meta + `content`); with `raw=1` the Markdown itself (`text/markdown; charset=utf-8`, `Content-Disposition: attachment`). 404 unknown / hidden document or a pruned version |
  | GET | `/api/documents/:id/versions` | — | `DocumentVersionMeta[]` `{version, size, agentId, agentName, createdAt}`, newest first, the current version included |
  | DELETE | `/api/documents/:id` | — | 204; hard delete with its versions (`document.deleted`); 404 unknown / hidden |
  ```
  and in the `GET /api/tasks/:id` / `TaskDetail` description (wherever the detail fields are listed) add `noteEntries` (newest 100, oldest first), `noteEntriesTotal`, `documents` (metas).
- SSE invalidation map, `task.changed` line: add `` `['note-entries', taskId]`, `['documents', taskId]` (reserved for the Documents UI; no query uses them yet) ``.
- "Notes semantics": replace the first paragraph's first sentence with: `` `add_note` / `POST /api/tasks/:id/notes` writes one note entry (see "Note entries") and records `note.added {text, subtaskId, entryId}`; it never touches `notes`. Before protocol 14 it appended `[<ISO>Z] text` paragraphs to `notes`, which stay as they are on older boards (no backfill). `` Keep the rest (Markdown rendering). In the paragraph about `notes` replacing, change "no longer loses the earlier `add_note` paragraphs" to "keeps the previous text as a version (`add_note` entries are separate rows and never affected)".
- "Notes history", "Not versioned" bullet: `` `add_note` / `POST /api/tasks/:id/notes` (each call writes a note entry, never `notes`), `release_task` notes (also entries), `sync_subtasks` (never writes notes), descriptions, titles. ``
- Add two sections after "Notes history":
  ```markdown
  ### Note entries

  - **Write.** `add_note` / `POST /api/tasks/:id/notes` (`AddNoteInput`) and a `release_task` / `POST /api/tasks/:id/release` `note` each insert one `NoteEntry` `{id, taskId, subtaskId (null = task-level), body, agentId, agentName, createdAt}` (table `note_entries`, migration `0018_note_entries_documents`) in the same IMMEDIATE transaction as `note.added {text, subtaskId, entryId}`; the task's (and subtask's) `updatedAt` is bumped, `task.changed` (+ `subtask.changed`) emitted. `notes` is not touched. A subtask that is missing, belongs to another task or is in the trash -> 404 `Subtask not found: <id>` (with the restore hint for the trash); a deleted task -> 404 with the restore hint.
  - **Read.** `TaskDetail.noteEntries` = the newest `NOTE_ENTRIES_IN_DETAIL` = 100 visible entries (the task's and its live subtasks'), oldest first; `noteEntriesTotal` counts all. MCP task results (`get_task`, `add_note`, `update_task`, …, the `awm://task/{taskId}` resource) keep only the newest 20 (`MCP_TASK_NOTE_ENTRIES_LIMIT`). `GET /api/tasks/:id/note-entries` pages newest first (`createdAt` desc, insertion order for ties) with `before` (exclusive) and `limit`.
  - **Visibility.** Entries of a trashed subtask are hidden (detail, lists, search) until it is restored; a deleted task's entries show only with `GET /api/tasks/:id?includeDeleted=true`. `awm purge` deletes them with their task / subtask (FK cascade).
  - **Scratchpad.** `notes` stays a replaceable, versioned text (`update_task` / `update_subtask` `notes`, see "Notes history").

  ### Documents

  - **Model** (tables `task_documents` + `document_versions`): a named Markdown file attached to a task or to one of its subtasks. `DocumentMeta {id, taskId, subtaskId, name, size (UTF-8 bytes), version, agentId, agentName, createdAt, updatedAt}`; `TaskDocument` = meta + `content`. `name` (`DocumentName`): a file name ending in `.md` (case-insensitive), 1..120 chars after trimming, without `/ \ : * ? " < > |` or control characters; unique per task + subtask (the task and each subtask have their own names).
  - **Attach** (`attach_document` with content <= `DOCUMENT_MCP_MAX_CHARS` = 20000 chars; `POST /api/tasks/:id/documents` with `AttachDocumentInput` content <= `DOCUMENT_MAX_BYTES` = 262144 UTF-8 bytes; the plugin script `awm-doc.mjs`): one IMMEDIATE transaction (concurrent uploads of one name become consecutive versions). New name: version 1. Existing name with other content: the previous content moves to `document_versions` (the newest `DOCUMENT_VERSIONS_KEPT` = 20 are kept, older ones pruned), `version + 1`, author and `updatedAt` replaced. Identical content: nothing written, no activity, no event, `unchanged: true`. Writes record `document.attached`, bump the task's `updatedAt` and emit `task.changed`. Allowed on done and archived tasks.
  - **Read.** `TaskDetail.documents` (metas only, never content), `list_documents` / `GET /api/tasks/:id/documents`, `get_document {documentId, version?}` / `GET /api/documents/:id?version=` (a kept older version, else 404 `Document version not found`), `?raw=1` (download: `Content-Disposition: attachment; filename="<ASCII fallback>"; filename*=UTF-8''<percent-encoded name>`), `GET /api/documents/:id/versions`.
  - **Delete** (REST / UI only, `DELETE /api/documents/:id`): hard delete with its versions, `document.deleted`, `task.changed`.
  - **Visibility.** Hidden while the task is deleted (404 `Document not found: <id>`) or the subtask is in the trash; `awm purge` removes them (cascade).
  ```
- "Activity payloads": `` `note.added` `{text, subtaskId, entryId}` (`entryId` absent on rows from before protocol 14) `` and add `` `document.attached` `{documentId, name, size, version, subtaskId}` / `document.deleted` `{documentId, name, subtaskId}` (`subtaskId` also on the row) ``.
- "Task list filters", `q`: "… in the task `title`, `description` or `notes`, in the `title` / `notes` of one of its subtasks, in the body of one of its note entries, or in the name / content of one of its documents (entries and documents of a trashed subtask never match) …".
- "Changelog export", `summary`: "the handoff's `changed` (`'handoff'`), else the newest task-level note entry, else (boards from before protocol 14) the last timestamped note paragraph … (`'notes'` for both)".
- "Soft delete": in the "Delete" bullet's kept list add "note entries, documents"; in "Purge" add "note entries, documents and their versions" to the cascaded list.
- "Limits": add the bullet `- Documents: the body limit applies to `POST /api/tasks/:id/documents` too; the default 1 MiB leaves room for a 256 KiB document after JSON escaping; a lower `AWM_MAX_BODY_BYTES` answers 413 before the 400 of the size check.`

- [ ] **Step 2: `README.md`**

- MCP tools table: change the `add_note` row to `| \`add_note\` | Add one note entry (author + time) to a task (or to a subtask); short progress notes only. | \`taskId\`, \`text\`, \`subtaskId?\` |` and add after it:
  ```markdown
  | `attach_document` | Attach long Markdown (spec, plan, report) to a task or subtask as a named document (<= 20000 chars inline; larger files with the plugin script `awm-doc.mjs`). The same name stores a new version; identical content returns `unchanged: true`. | `taskId`, `name` (`*.md`), `content`, `subtaskId?` |
  | `list_documents` | Document metadata of a task (or one subtask). Returns `{ documents }`. | `taskId`, `subtaskId?` |
  | `get_document` | One document with its content (current, or a kept older `version`; 20 previous versions are kept). | `documentId`, `version?` |
  ```
  and in the `get_task` row add "`noteEntries` (the newest 20, `noteEntriesTotal`) and `documents` (metadata)".
- "## Data model": under the task branch add
  ```
     |             +-- * note entry (one per add_note / release note; task-level or per subtask)
     |             +-- * document (named .md, per task or subtask; 20 previous versions kept)
  ```
  and a bullet after **Notes history**: `- **Note entries and documents**: every \`add_note\` (and \`release_task\` note) is its own entry with author and time, listed read-only under the task notes (\`notes\` itself is the replaceable scratchpad). Long Markdown (specs, plans, reports) is attached as a versioned document (\`attach_document\`, \`POST /api/tasks/:id/documents\`, or the plugin script \`awm-doc.mjs\`); the task page shows how many documents a task has. See [docs/CONTRACT.md](docs/CONTRACT.md#documents).`
- "## REST & SSE API": in the filters paragraph, "text (task and subtask titles, descriptions and notes)" -> "text (task and subtask titles, descriptions and notes, note entries and documents)".

- [ ] **Step 3: `docs/plans/README.md`**

Append ` Implemented (see its Status).` to the `task-documents` index row and add a status line in the same style as the others (fill the commit list from `git log --oneline main..HEAD`):
```markdown
- task-documents: implemented 2026-10-08, commits <git log --oneline main..HEAD, short SHAs> (+ this status commit); next migration id 0019_, next protocol 15 / plugin 0.20.0. Migration `0018_note_entries_documents` (`note_entries`, `task_documents` with unique `(task_id, coalesce(subtask_id, ''), name)`, `document_versions`). Shared: `DOCUMENT_MAX_BYTES` 262144, `DOCUMENT_MCP_MAX_CHARS` 20000, `DOCUMENT_VERSIONS_KEPT` 20, `NOTE_ENTRIES_IN_DETAIL` 100, `DocumentName` (tightened: no `:*?"<>|` or control chars), `TaskDocument` (not `Document`, DOM clash), `TaskDetail.noteEntries / noteEntriesTotal / documents`. Server: `services/note-entries.ts`, `services/documents.ts`, `appendNote` removed, MCP results keep 20 entries, `awm task show` lists 5. Plugin: `scripts/awm-doc.mjs`, `api({timeoutMs})`, `DOC_SCRIPT_PATH` in the protocol line. Web: read-only `NoteEntriesList` + document count; keys `note-entries` / `documents` invalidated on `task.changed`. Follow-up UI task (Documents card, entry paging, subtask entries) is blocked by the web-components refactor.
```

- [ ] **Step 4: Full verification**

Run:
```bash
pnpm build
pnpm test
pnpm typecheck
```
Expected: build succeeds; every package's tests PASS; typecheck exits 0 for shared, server and web.

- [ ] **Step 5: Commit**

```bash
git add docs/CONTRACT.md README.md docs/plans/README.md
git commit -m "docs: contract and README for note entries and task documents

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01EWBmbtkV2GVQ8fjSx7WGbT"
```

---

## After merge (not part of this plan's code)

1. **Rebuild the board** (spec §11 step 7): `docker compose up -d --build` from the repo root, then `curl -s http://localhost:4000/api/health` until it answers. Migration 0018 runs on start (additive; data on the `awm-data` volume is kept).
2. **Update the plugin**: `/plugin` -> awm -> update, then `/reload-plugins` (or a new session). Sessions on plugin 0.18.0 get the usual `protocolNotice` (13 < 14) and keep working: `add_note` takes the same arguments.
3. **Refresh `awm init` repos**: `awm init --check <repo>` reports `outdated (v13 → v14)`; `awm init <repo>` rewrites the block.
4. **Manual check** (spec §10): upload a ~100 KB spec with `node "<plugin>/scripts/awm-doc.mjs" --agent <id> --task <id> --file spec.md`, see it in `get_task` `documents`, in the task page's "N documents" line, and find the task with a word from the spec in the board search.
5. **Follow-up UI task** (spec §11 step 8), `blockedBy` the refactor task `#NBTnV952C2xO`: Documents card (list, preview, raw download via `?raw=1`, versions, delete), entry paging via `GET /api/tasks/:id/note-entries` using `keys.noteEntries`, subtask entries in `SubtaskRow`.
