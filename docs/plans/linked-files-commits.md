# Plan: linked-files-commits [MCP]

> **linked-files-commits** [MCP] — `files: string[]` and `commits: string[]` on tasks/subtasks, settable
> via MCP and UI. Optional: `awm` CLI hook that reads `[awm:<taskId>]` from commit messages and
> links the commit automatically. UI renders paths and short SHAs as links when `rootPath` /
> a repo URL is known.

## 1. Problem

The only place an agent can record *what* it touched is free text: `tasks.addNote` / `appendNote`
(`packages/server/src/services/tasks.ts`) and `update_task.notes`. Files and SHAs end up buried in
timestamped paragraphs, are not de-duplicated, cannot be clicked in the UI (`TaskPage.tsx` renders notes
as `whitespace-pre-wrap` text) and cannot be read back structurally by the next agent via `get_task`.
Commits made for a task are not connected to it at all.

## 2. Scope

**In**
- `files: string[]`, `commits: string[]` on tasks and subtasks (stored, normalised, de-duplicated, capped).
- New MCP tool `add_links` (append); `update_task` / `update_subtask` accept `files` / `commits` (replace).
- REST: `POST /api/tasks/:id/links` (append), `files`/`commits` on the existing PATCH routes.
- `projects.repoUrl` (nullable) so the UI can build file/commit links; edited in the UI.
- Activity type `links.changed`; no new SSE event types.
- UI: "Files & commits" section on the task page, links in the subtask row details, repo URL edit on the project page.
- Protocol line in the CLAUDE.md block, `MCP_INSTRUCTIONS`, plugin protocol/skills.
- Phase 2 (separate commits, can ship later): `awm link-commit` + `awm init --git-hook` (post-commit hook reading `[awm:<taskId>]`).

**Out (deliberate non-goals)**
- Reverse lookup ("which tasks touched `src/x.ts`?") — would need a `links` table; JSON columns can be migrated later.
- Line ranges (`file.ts:42`), file contents, diffs, branch/PR links.
- Auto-detecting `repoUrl` from `git remote` (server or plugin) — see Open questions.
- A plugin `PostToolUse(Bash)` hook that auto-links `git commit` — see Open questions.
- Links in list results (`list_tasks`, `register_agent.openTasks`, `GET /api/projects/:id/tasks`) — token cost.
- Links on `create_task` input, `sync_subtasks` items, and aggregation of subtask links onto the task.
- Verifying that paths/SHAs exist.

## 3. Data model

**Migration `0001_links`** (append to `MIGRATIONS` in `packages/server/src/db/migrations.ts`; runs in one IMMEDIATE txn via `runMigrations`):

```sql
ALTER TABLE projects ADD COLUMN repo_url TEXT;
ALTER TABLE tasks    ADD COLUMN files   TEXT NOT NULL DEFAULT '[]';
ALTER TABLE tasks    ADD COLUMN commits TEXT NOT NULL DEFAULT '[]';
ALTER TABLE subtasks ADD COLUMN files   TEXT NOT NULL DEFAULT '[]';
ALTER TABLE subtasks ADD COLUMN commits TEXT NOT NULL DEFAULT '[]';
```

Backfill: none needed; the defaults fill existing rows (`[]`, `repo_url NULL`). `activity.type` has no CHECK, so the new activity type needs no DDL.

**Drizzle (`db/schema.ts`)**

| Table | Column | Drizzle |
|---|---|---|
| projects | `repoUrl` | `text('repo_url')` |
| tasks, subtasks | `files` | `text('files', { mode: 'json' }).$type<string[]>().notNull().$defaultFn(() => [])` |
| tasks, subtasks | `commits` | same, `'commits'` |

**zod (`packages/shared/src/index.ts`)**

| Item | Change |
|---|---|
| `LINK_LIMITS` (new const) | `{ pathMax: 500, filesPerCall: 100, commitsPerCall: 50, filesPerEntity: 200, commitsPerEntity: 100 }` |
| `FilePathSchema` (new) | `z.string().trim().min(1).max(500)` (no transforms; normalisation is server-side) |
| `CommitShaSchema` (new) | `z.string().trim().regex(/^[0-9a-fA-F]{7,40}$/, 'commit must be a 7-40 char hex SHA')` |
| `LinksSchema` (new) | `{ files: FilePath[], commits: CommitSha[] }` |
| `ProjectSchema` | `+ repoUrl: z.string().nullable()` |
| `CreateProjectInput` / `UpdateProjectInput` | `+ repoUrl: z.url({ protocol: /^https?$/ }).max(500)` (`.optional()` / `.nullable().optional()`) — http(s) only, so it is safe as an `href` |
| `SubtaskSchema` | `+ files`, `+ commits` (arrays) |
| `TaskSchema`, `TaskWithCountsSchema` | **unchanged** (lists stay small) |
| `TaskDetailSchema` | `+ files`, `+ commits` (the task's own; subtasks carry theirs) |
| `UpdateTaskInput` / `UpdateSubtaskInput` | `+ files: FilePath[].max(200).optional()`, `+ commits: CommitSha[].max(100).optional()` (REPLACE; `[]` clears) |
| `AddLinksInput` (new) | `{ subtaskId?: Id, files?: FilePath[].max(100), commits?: CommitSha[].max(50) }` + refine "provide files or commits" |
| `LinksResultSchema` (new) | `{ taskId, subtaskId: Id \| null, files, commits, added: { files, commits } }` |
| `ACTIVITY_TYPES` | `+ 'links.changed'` |

No zod `.transform()` in input schemas: MCP tool `inputSchema` is built from `.shape` and converted to JSON Schema by the SDK.

## 4. Services

Pure helpers in new `packages/server/src/services/links.ts`:

| Function | Behaviour |
|---|---|
| `normalizeFile(p, rootPath: string \| null): string` | trim; `\` → `/`; collapse `//`; strip leading `./`; if `rootPath` set and `p` is under it (case-insensitive when `rootPath` looks like a Windows path `^[A-Za-z]:`), make it relative; strip trailing `/`. Otherwise keep as-is (absolute stays absolute). |
| `normalizeCommit(sha): string` | trim + lowercase. |
| `mergeFiles(existing, incoming)` → `{ next, added }` | normalise, de-dup (exact, case-sensitive), keep insertion order, append new ones. |
| `mergeCommits(existing, incoming)` → `{ next, added }` | de-dup with prefix rule: incoming that is a prefix of an existing SHA is skipped; an existing SHA that is a prefix of the incoming one is replaced in place by the longer one (reported in `added`). |
| `diffLinks(prev: Links, next: Links)` → `{ added: Links, removed: Links }` | set difference, for replace semantics. |

Tasks service (`services/tasks.ts`, mirrors `addNote`):

```ts
addLinks(taskId: string, input: AddLinksInput, actor?: Actor): LinksResult
```
- Inside `ctx.mutate`: `mustGetTask`; if `subtaskId`, load it and require `sub.taskId === taskId` else `NotFoundError('Subtask', id)`; load project `rootPath`.
- Merge into the target row; if `next` exceeds `filesPerEntity` / `commitsPerEntity` → `ConflictError('Too many files linked (max 200)')`.
- Nothing added → return current lists, **no activity, no events** (like a no-op sync).
- Else write the row (`updatedAt`), bump `tasks.updatedAt` for a subtask target, record `links.changed`, emit `task.changed` (+ `subtask.changed` for a subtask). `touch(actor)` after commit.

Changed:

| Function | Change |
|---|---|
| `tasks.update` | accepts `files`/`commits`: normalise (+ de-dup) → replace; diff → `links.changed` (not listed in `task.updated.changed`). Unchanged lists → no-op. |
| `subtasks.update` | same for the subtask; emits `subtask.changed` + `task.changed` (bump task `updatedAt`). No parent promotion (links are not a status change). |
| `tasks.get` | adds `files`, `commits` to `TaskDetail`; subtasks come with theirs via `subtasksOf`. |
| `task-queries.queryTasks` | strips `files`/`commits` from list rows (explicit destructure; the DB row now carries them). |
| `projects.create/update` | `repoUrl`: strip trailing `/` and `.git`; `project.updated {changed:['repoUrl']}` as today. |

Concurrency: append is read-modify-write inside the IMMEDIATE transaction of `ctx.mutate` → serialised (also across processes via `busy_timeout`). Replace (PATCH / `update_*`) is last-write-wins; a UI removal racing an agent append can drop the append — accepted.

Activity payload (new type):

| Type | Payload | Row ids |
|---|---|---|
| `links.changed` | `{ subtaskId: string \| null, added: { files, commits }, removed: { files, commits } }` | `taskId` always, `subtaskId` when the target is a subtask |

Bus events: existing `task.changed`, `subtask.changed`, `activity.added`, `project.changed` only.

## 5. MCP tools

| Tool | Purpose | Args | Result | Errors |
|---|---|---|---|---|
| `add_links` **(new)** | Link files and/or commits to a task, or to one of its subtasks. Appends, de-duplicated. | `taskId`, `subtaskId?`, `files?` (repo-relative paths, ≤100), `commits?` (SHAs, ≤50), `agentId?` | `{ taskId, subtaskId, files, commits, added: {files, commits} }` (lists = target's full current lists) | unknown task / subtask not in task → `isError` not found; bad SHA, empty input, path >500 → `isError` invalid input; cap exceeded → `isError` conflict |
| `update_task` **(changed)** | + `files?`, `commits?` — REPLACE the task's lists (`[]` clears). Description adds: "files/commits REPLACE; use add_links to append". | as today + `files?`, `commits?` | `TaskDetail` (now with `files`, `commits`; subtasks with theirs) | as today + invalid SHA |
| `update_subtask` **(changed)** | + `files?`, `commits?` — REPLACE the subtask's lists. | as today + `files?`, `commits?` | `Subtask` (now with `files`, `commits`) | as today + invalid SHA |
| `get_task`, `create_task`, `add_note`, `sync_subtasks` **(result change only)** | `TaskDetail` gains `files`, `commits` | — | — | — |
| `register_agent`, `list_tasks`, `list_projects` | unchanged (`list_projects` rows gain `repoUrl`) | — | — | — |

`add_links` description (one line): *"Link files you changed (repo-relative paths) and commits you made (SHAs) to a task, or to a subtask with subtaskId. Appends, de-duplicated. Returns the current lists."*

**CLAUDE.md block** (`packages/server/src/cli/claude-md-block.ts`): insert a new item 6, renumber the old 6 to 7:

```
6. After each commit, call `add_links` with the commit SHA (and the main files you changed, as repo-relative paths) on the task, or on the subtask via `subtaskId`.
7. Always pass `agentId`. Keep notes short and factual (what changed, what is left).
```

`MCP_INSTRUCTIONS` (`mcp/server.ts`): insert before the "When finished" step:
`After each commit, call add_links with the SHA (and the key files changed, repo-relative) on the task or subtask.`
`awm init <repo>` already replaces the block between the markers (`upsertBlock`); users re-run it.

## 6. REST & SSE

| Method | Path | Body | Returns | Notes |
|---|---|---|---|---|
| POST | `/api/tasks/:id/links` **(new)** | `AddLinksInput` | `TaskDetail` (200) | append; 400 invalid, 404 task/subtask, 409 cap; honours `x-awm-agent-id` |
| PATCH | `/api/tasks/:id` | `UpdateTaskInput` + `files?`, `commits?` | `TaskDetail` | replace |
| PATCH | `/api/subtasks/:id` | `UpdateSubtaskInput` + `files?`, `commits?` | `Subtask` | replace |
| GET | `/api/tasks/:id` | — | `TaskDetail` + `files`, `commits` | |
| POST/PATCH/GET | `/api/projects[/:id]` | `+ repoUrl` | `Project` + `repoUrl` | |

409 is already produced by `ConflictError`; add it to the CONTRACT error line (currently lists 400/404/500).

SSE: **no new `ServerEvent` types**. Invalidation mapping unchanged (`task.changed` → `['task', id]`, `['tasks', projectId]`, `['projects']`; `subtask.changed`; `activity.added`; `project.changed` → `['project', id]`).

`docs/CONTRACT.md` changes: REST rows above; new section **"Links"** (normalisation, de-dup + SHA prefix rule, caps, append vs replace, lists omit links); activity payload `links.changed`; status rules note "links never change status"; 409 in the error line; Phase 2: section **"Commit markers"**.

## 7. Claude Code plugin

| File | Change |
|---|---|
| `hooks/scripts/capture-state.mjs` | `add_links` joins the `update_subtask`/`add_subtasks` branch: current task = `result.taskId \|\| args.taskId` (title unknown → `null`). `TASK_TOOLS` unchanged (result is not a task). Tool-name regex unchanged. |
| `hooks/scripts/session-start.mjs` | `PROTOCOL` gains line `5. After each commit: add_links (commit SHA + key files, repo-relative) on the task/subtask.`; "Finished" becomes line 6. |
| `skills/awm-start/SKILL.md` | "While working": bullet "After each commit: `add_links` with the SHA and key files (`subtaskId` for the step)". |
| `skills/awm-plan/SKILL.md` | "Executing the plan": same bullet. |
| `plugin/README.md` | capture-state row: add `add_links` to the tool list; SessionStart row: "6-line protocol reminder". |
| `test/hooks.test.mjs` | new cases (see Tests). |
| `hooks/hooks.json`, `.mcp.json` | **no change**. Hook scripts apply immediately; skills need `/reload-plugins` or a new session. |
| `plugin/.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json` | version `0.1.0` → `0.2.0` (also `plugin/package.json` for consistency). |

Rollout: `pnpm build`, restart server, `/mcp` reconnect (new tool), `/reload-plugins` (skills), `awm init <repo>` for init-managed projects.

## 8. Web UI

| Where | Change |
|---|---|
| `lib/links.ts` (new) | `shortSha(sha)` (7 chars); `commitHref(sha, repoUrl)` → `${repoUrl}/commit/${sha}`; `fileHref(path, project)` → `${repoUrl}/blob/HEAD/${encodedPath}` if `repoUrl` and path is relative, else `vscode://file/${rootPath}/${path}` if `rootPath` (or path is absolute), else `null`. Path segments `encodeURIComponent`-ed. |
| `components/LinkList.tsx` (new) | Props `{ files, commits, project, onRemove?, onAdd? }`. Files as mono chips (link if `fileHref`, else text with `title`), commits as short-SHA chips (`title` = full SHA; link if `repoUrl`). `x` per chip → `onRemove`. Collapsed "Add links" form: two textareas (files / commits, one per line, `splitLines`), client-side SHA regex check before submit. |
| `pages/TaskPage.tsx` | New section "Files & commits" between Subtasks and Notes, using `LinkList` (add → `useAddLinks`, remove → `useUpdateTask` with the filtered list). Empty: "No linked files or commits." Needs the project (`useProject(task.projectId)`) for `rootPath`/`repoUrl`. |
| `components/SubtaskRow.tsx` | Small "N files · M commits" badge; the expand toggle becomes "Details" when notes or links exist, showing notes + `LinkList` (add via `useAddLinks` with `subtaskId`, remove via `useUpdateSubtask`). |
| `pages/ProjectPage.tsx` | Under `rootPath`: "Repo URL" inline edit (same click-to-edit pattern as `EditableTitle`), shows the URL as a link; saves via new `useUpdateProject`. Server 400 shown inline. |
| `components/ActivityTimeline.tsx` | `describeActivity` case `links.changed` → "linked 2 files, 1 commit" / "unlinked 1 file" (subtask prefix like notes). The exhaustive switch forces this. |
| `api/queries.ts` | `useAddLinks()` (POST, `setQueryData(task)`, invalidate task/subtask/activity like `useAddNote`); `useUpdateProject()`; `useUpdateSubtask` optimistic merge also copies `files`/`commits`. |

No new routes, no keyboard shortcuts. TaskCard unchanged (lists carry no links).

## 9. Status rules / edge cases

| Case | Behaviour |
|---|---|
| Status interaction | Linking never changes task/subtask status and never promotes a `todo` parent. Allowed in every status, incl. `done` (commits often land after done). |
| No-op add (all duplicates) | No activity, no events; result `added` empty. |
| Agent disappears | Links stay; attribution only in activity (`agentId`/`agentName`). |
| UI-originated change | `agentId = null` ("you (UI)") as for every REST change. |
| Task delete | Subtasks cascade, links go with the rows; activity rows keep the payloads. |
| Subtask delete / `sync_subtasks` prune | Subtask links are lost (only `subtask.deleted {title}` is logged). Documented. |
| `rootPath` null at link time | Absolute paths stored absolute; not re-relativised later. |
| `rootPath` changes later | Stored relative paths stay valid; old absolute paths unaffected. |
| Path outside `rootPath` | Kept absolute; UI gives an editor link only (no repo link). |
| Windows paths | `\` → `/`; prefix match case-insensitive for drive-letter roots; de-dup is case-sensitive after normalisation. |
| Amend / rebase | Old SHA stays linked (no verification); remove it in the UI or replace via `update_task`. |
| Short vs full SHA | Prefix rule keeps one entry (the longer one). |
| Caps | >200 files / >100 commits per task or subtask → 409 / `isError`; per-call limits via zod (400). |
| Concurrent replace + append | Last write wins (see Services). |
| `repoUrl` not GitHub/GitLab style | Links may 404; UI still shows the text (full value in `title`). |
| Phase 2 hook: unknown task id in `[awm:...]`, server down | Ignored silently; the commit never fails (hook exits 0). |

## 10. Tests

**Services (`services.test.ts`, `describe('links')`)**
- `add appends de-duplicated files and commits to a task and records links.changed`
- `add on a subtask updates the subtask, bumps the task and emits subtask.changed + task.changed`
- `normalises paths: backslashes, ./ prefix, absolute paths under rootPath become relative (case-insensitive drive)`
- `keeps absolute paths outside rootPath and when rootPath is null`
- `lowercases commits and keeps the longer of prefix-matching SHAs`
- `a no-op add (all duplicates) records no activity and emits no events`
- `throws NotFoundError for an unknown task and for a subtask of another task`
- `throws ConflictError when the per-entity cap is exceeded, without writing`
- `tasks.update with files/commits replaces the lists and records links.changed added/removed (not task.updated)`
- `subtasks.update with commits replaces the lists and does not promote a todo parent`
- `list results (tasks.list, register openTasks) omit files and commits`
- `projects.update normalises repoUrl (trailing slash, .git)`

**DB (`db.test.ts`)**
- `migrates a 0000 database to 0001_links: existing rows get [] and repo_url null`

**MCP (`mcp.test.ts`)**
- update `exposes the server instructions and 10 tools` → 11 tools, instructions mention `add_links`
- `add_links links files and commits to a task and a subtask and returns a small result`
- `add_links returns isError for an invalid SHA, empty input and an unknown subtask`
- `get_task returns files/commits on the task and its subtasks`

**HTTP (`app.test.ts`)**
- `POST /api/tasks/:id/links appends and returns TaskDetail; 400 invalid SHA; 404 unknown task`
- `PATCH /api/tasks/:id and /api/subtasks/:id replace files/commits`
- `links via x-awm-agent-id are attributed to the agent`
- `PATCH /api/projects/:id rejects a non-http(s) repoUrl with 400`

**CLI (`init.test.ts`)**
- `the CLAUDE.md block mentions add_links` (the existing replace test still passes)
- Phase 2: `parseAwmMarkers extracts task ids from a commit message (multiple, dedup, ignores malformed)`; `installs and merges a post-commit hook idempotently, preserving existing content`; `link-commit posts the HEAD SHA for each marker and exits 0 when the server is down`

**Plugin (`hooks.test.mjs`)**
- `capture-state: add_links makes its task current`
- `session-start: protocol mentions add_links`

**Manual UI checklist**
- [ ] Agent `add_links` → task page section updates live (SSE) without reload; activity shows "linked ...".
- [ ] Add files/commits from the task page; an invalid SHA shows an inline error.
- [ ] Remove a chip → gone; activity shows "unlinked ...".
- [ ] Subtask row: badge counts, "Details" shows notes + links, add/remove works.
- [ ] Repo URL set → file chips link to `/blob/HEAD/...`, commit chips to `/commit/<sha>`; unset + rootPath → `vscode://file/...`; neither → plain text.
- [ ] `javascript:` / `ftp:` repo URL rejected.
- [ ] Task list / project page otherwise unchanged; dark mode readable; long paths wrap with full value in `title`.

## 11. Implementation steps

| # | Step | Size |
|---|---|---|
| 1 | shared: `LINK_LIMITS`, `FilePathSchema`, `CommitShaSchema`, `LinksSchema`, `AddLinksInput`, `LinksResultSchema`; extend `ProjectSchema`, project inputs, `SubtaskSchema`, `TaskDetailSchema`, `UpdateTaskInput`, `UpdateSubtaskInput`; `ACTIVITY_TYPES += 'links.changed'` | S |
| 2 | db: migration `0001_links`, Drizzle columns, migration test | S |
| 3 | services: `services/links.ts` helpers; `tasks.addLinks`; replace in `tasks.update` / `subtasks.update`; `queryTasks` strips links; `tasks.get` adds them; `projects` `repoUrl`; service tests | M |
| 4 | mcp: `add_links` tool, `update_task`/`update_subtask` descriptions, `MCP_INSTRUCTIONS`; MCP tests | S |
| 5 | http: `POST /api/tasks/:id/links`; HTTP tests; `docs/CONTRACT.md` (Links section, activity, REST rows, 409) | S |
| 6 | cli: CLAUDE.md block item 6 + test | S |
| 7 | plugin: capture-state, session-start, both skills, README, tests, version bump 0.2.0 | S |
| 8 | web: `lib/links.ts`, `LinkList`, queries (`useAddLinks`, `useUpdateProject`, optimistic merge) | M |
| 9 | web: TaskPage section, SubtaskRow details, ProjectPage repo URL edit, ActivityTimeline text | M |
| 10 | docs: README (MCP tools table, agent protocol, data model) | S |
| 11 | Phase 2 cli: `parseAwmMarkers` + `awm link-commit [--rev HEAD] [--cwd .] [--url]` (`git log -1 --format=%H%x00%B`, POST per marker, 2 s timeout, always exit 0) + tests | S |
| 12 | Phase 2 cli: `awm init --git-hook` (hooks dir from `git rev-parse --git-path hooks`, marker-delimited block in `post-commit`, `#!/bin/sh`, absolute `node <cli.js>` path, chmod 755, idempotent) + tests; README CLI reference + CONTRACT "Commit markers" | M |

Run `pnpm test` and `pnpm typecheck` before each commit.

## 12. Open questions

| # | Question | Proposed default |
|---|---|---|
| 1 | Storage: JSON columns on tasks/subtasks vs a `links` table (enables reverse lookup by file/SHA)? | JSON columns; migrate later if reverse lookup is wanted. |
| 2 | Should list results (`list_tasks`, `register_agent.openTasks`, TaskCard) carry links or link counts? | No; only `get_task` / `TaskDetail` and subtasks. |
| 3 | Removal: replace via `update_task`/`update_subtask` only, or a dedicated `remove_links` tool? | Replace only (UI uses PATCH); no extra tool. |
| 4 | File link target priority and editor scheme (`vscode://` vs JetBrains vs a configurable template)? | `repoUrl` blob link > `vscode://file` (when `rootPath` known) > plain text; no setting. |
| 5 | Blob ref for file links: `HEAD`, default branch, or the task's last linked commit? | `HEAD`. |
| 6 | How is `repoUrl` set: UI only, a `register_agent` arg (fill-if-empty like `rootPath`), or auto-detect from `git remote get-url origin` (server or plugin SessionStart)? | UI only. |
| 7 | Ship Phase 2 (git hook) with this feature or later? Marker `[awm:<taskId>]` only, or also `[awm:<taskId>/<subtaskId>]`? | Separate later commits; task-level marker only. |
| 8 | Git-hook links are attributed to "you (UI)". Accept, or send `x-awm-agent-id` from an env var / add `source` to the payload? | Accept for now. |
| 9 | Plugin `PostToolUse(Bash)` hook that links HEAD to the current task after `git commit` (needs a `hooks.json` change and a node spawn per Bash call)? | Out of scope; revisit after Phase 2. |
| 10 | Caps: 200 files / 100 commits per entity, 100 / 50 per call, 500-char paths? | As proposed. |
| 11 | Should the task page also show the union of subtask links? | No; per-subtask in the row details. |
