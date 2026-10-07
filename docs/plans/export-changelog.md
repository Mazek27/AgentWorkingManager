# Plan: export-changelog

Feature (verbatim from `docs/FEATURE_PLANNING_PROMPT.md`):

> **export-changelog** — `awm export` CLI and `GET /api/projects/:id/export?format=json|md`:
> completed tasks with summaries as a Markdown changelog / release notes.

## 1. Problem

Finished work is only visible as a task list filtered to `done` (`GET /api/projects/:id/tasks?status=done`, `ProjectPage` filter tab) plus a 50-row activity feed. There is no way to hand a human release notes: the "final summary" the agent protocol asks for (`claude-md-block.ts` step 5, `update_task` notes) lives as the last timestamped paragraph in `tasks.notes` (`appendNote`, `services/tasks.ts:23`), and the completion time exists only as a `task.status_changed {to:'done'}` activity row (`tasks.ts` `update`). Nothing joins these, so a changelog has to be copy-pasted task by task.

## 2. Scope

| In | Out (non-goals) |
|---|---|
| `GET /api/projects/:id/export?format=json\|md&since&until&includeSubtasks` | New MCP tool or any protocol / CLAUDE.md block change (human-facing) |
| `awm export [project]` CLI (stdout or `--out`), reads the DB directly | New tables, columns, migration, `completedAt` column, backfill |
| Pure `buildChangelog` service + pure Markdown renderer | A dedicated `summary` field (that is `handoff-summary`; `pickSummary` is the single swap-in point) |
| Project page "Export" modal: date range, preview, copy, download | Version / release grouping, tags, git integration, merging into an existing `CHANGELOG.md` |
| Optional done-subtask list per entry | Cross-project export, scheduled export, HTML/PDF, per-category sections |
| Contract + README docs | Pagination / `limit` (Q6), exporting non-`done` tasks, deleted tasks |

## 3. Data model

Decision: **derive on read; no schema change.** Completion time and actor come from the append-only `activity` table (survives task edits), the summary from `tasks.notes`.

| Item | Change |
|---|---|
| Drizzle / migration | none. Existing DBs work unchanged; `activity_project_idx` already covers the scan |
| Backfill | none. The derivation rules below handle legacy rows |
| `shared`: consts | `EXPORT_SUMMARY_MAX_CHARS = 2000` |
| `shared`: `ExportQuery` | `{ format: 'json'\|'md' = 'json', since?: DateOrTimestamp, until?: DateOrTimestamp, includeSubtasks?: boolean }`. `DateOrTimestamp` = `YYYY-MM-DD` or full ISO-8601 that parses with `Date.parse`. `includeSubtasks` accepts `true\|false\|1\|0` (not `z.coerce.boolean`: it turns `"false"` into `true`). Refine: reject `since > until` (400) |
| `shared`: `ChangelogEntrySchema` | `{ taskId, title, completedAt: Timestamp, completedBy: string\|null, summary: string\|null, openSubtasks: int, subtasks?: {title, status}[] }` |
| `shared`: `ProjectChangelogSchema` | `{ project: {id, name}, since: Timestamp\|null, until: Timestamp\|null, generatedAt: Timestamp, total: int, entries: ChangelogEntry[] }` |

Derivation rules (the invariants `buildChangelog` implements):

| Field | Rule |
|---|---|
| Included tasks | `tasks.status = 'done'` now. Reopened tasks drop out; deleted tasks are gone |
| `completedAt` | `createdAt` of the newest `task.status_changed` row of the task with `payload.to = 'done'` (ties by `rowid`, like `activity.ts`). Fallback when no such row (task created directly as `done`, legacy data): `tasks.createdAt`. `tasks.updatedAt` is deliberately not used: it moves on every note/edit |
| `completedBy` | `agentName` (denormalized) on that same row; `null` = UI or no row |
| Range filter | `since <= completedAt <= until`; date-only `since` = `T00:00:00.000Z`, date-only `until` = `T23:59:59.999Z` (inclusive day, UTC). Applied in JS after the single activity scan |
| `summary` | `pickSummary(task.notes)`: split on `\n\n` before `[<ISO>Z] `; take the **last** entry and strip its `[ts] ` prefix; if no timestamped entry exists (notes replaced via `update_task`), use the whole trimmed notes; `null` when notes are empty. Truncate to `EXPORT_SUMMARY_MAX_CHARS` with `…` |
| `openSubtasks` | `subtaskCounts.total - subtaskCounts.done` (done-with-open-subtasks is allowed, CONTRACT "Status rules") |
| Order | `completedAt` desc, then task `id` |

## 4. Services

New file `packages/server/src/services/changelog.ts`; wired in `services/index.ts` as `changelog` (deps: `projects`).

| Function | Signature | Notes |
|---|---|---|
| `buildChangelog` | `(projectId: string, q: { since?: string; until?: string; includeSubtasks?: boolean }) => ProjectChangelog` | `NotFoundError` via `projects.mustGet`. Range validity is checked at the boundary (400), not here |
| `renderChangelogMarkdown` | `(c: ProjectChangelog) => string` | Pure, in `services/changelog-markdown.ts`. Deterministic (no `generatedAt`), `\n` line endings, trailing newline |
| `pickSummary` | `(notes: string\|null) => string\|null` | Pure, exported for tests |
| `resolveRange` | `(since?: string, until?: string) => { since: string\|null; until: string\|null }` | Pure; date-only handling above |

Implementation notes:

- Reuses `tasksInProject(db, projectId, ['done'])` (`task-queries.ts`: subtask counts + assigned agent in 2 queries) and one activity query: `type = 'task.status_changed' AND project_id = ? AND json_extract(payload,'$.to') = 'done'` ordered by `created_at, rowid`, folded into `Map<taskId, row>` keeping the last. With `includeSubtasks`, `subtasksOf` per task; only `done` subtasks are emitted as `{title, status:'done'}` (token/noise-cheap).
- **Read-only**: no `ctx.mutate`, no activity row, no bus event (the "every state change" rule is not triggered; an export changes nothing). All reads run inside one deferred `db.$client.transaction(...)()` so entries, summaries and counts come from a single WAL snapshot while agents keep writing. No locking concerns beyond that.
- Activity types / payloads: none added. `ACTIVITY_TYPES` unchanged. Bus events: none.
- Markdown format:

```
# Changelog: <project name>

_Completed 2026-09-01 to 2026-10-07 · 12 tasks_

## 2026-10-07

- **Add dark mode** (claude-3)
  Switched Tailwind to class strategy; toggle in header.
  - [x] Wire toggle
- **Fix SSE reconnect**
  _(2 subtasks not done)_
```

Rules: header line variants `Completed <since> to <until>` / `Completed since <since>` / `Completed through <until>` / `Completed (all time)`; groups by UTC date desc; `(agent)` omitted when `completedBy` is null; summary lines indented 2 spaces with consecutive blank lines collapsed; `_(n subtasks not done)_` only when `openSubtasks > 0`; no summary -> title only; empty result -> `_No completed tasks in this range._`.

## 5. MCP tools

**No MCP changes.** No tool, arg, result shape or CLAUDE.md block text changes; `awm init` has nothing to re-apply (Q5 covers an optional `export_changelog` tool).

| Tool | Change |
|---|---|
| all existing | none |

Agent-facing consequence only: the protocol already asks for "a final summary in the notes" on `done`; export quality depends on it. No wording change proposed (the "last note" rule works with the current text).

## 6. REST & SSE

| Method | Path | Query | Returns |
|---|---|---|---|
| GET | `/api/projects/:id/export` | `format=json\|md` (default `json`), `since`, `until`, `includeSubtasks` | `json`: `ProjectChangelog`; `md`: `200 text/markdown; charset=utf-8`, body = rendered Markdown |

- Errors: 404 unknown project (JSON `{error}` even for `format=md`); 400 bad `format` / date / `since > until` (`{error:'Validation failed', details}` via `parseQuery`). Success responses send `Cache-Control: no-store`.
- Implemented in `http/routes/projects.ts` (`parseQuery(c, ExportQuery)`, `c.text(md, 200, {...})`), thin over `s.changelog`.
- `docs/CONTRACT.md`: add the REST row and a new "Export" section (derivation table from section 3, markdown format, UTC grouping, determinism, read-only).
- **SSE: no new `ServerEvent` types** (read-only). Query-invalidation mapping addition: `task.changed` and `subtask.changed` also invalidate `['changelog', projectId]` (an open preview refreshes when an agent completes work). Edit `web/src/api/invalidate.ts` + `keys.ts`; update the mapping list in CONTRACT.

## 7. Claude Code plugin

no plugin impact. No MCP tool, protocol line, hook or skill changes (`capture-state.mjs` `TASK_TOOLS`, `session-start.mjs`, `awm-start`/`awm-plan`, `plugin/README.md`, `plugin/test/hooks.test.mjs` untouched; no hook reads this endpoint). No version bump in `plugin/.claude-plugin/plugin.json` / `.claude-plugin/marketplace.json`. Rollout: `pnpm build`, restart `pnpm serve`; no `/mcp` reconnect, no `/reload-plugins`.

## 8. Web UI

| Piece | Detail |
|---|---|
| `ProjectPage` header | "Export" button (`btn`) next to "New task"; disabled when the project has 0 `done` tasks (from the existing `counts.done`) |
| `ExportModal` (new, `components/ExportModal.tsx`, built on `Modal`) | Fields: Since / Until (`<input type="date">`, both optional), "Include done subtasks" checkbox. Body: read-only monospace `<pre>` preview of the Markdown (max-height, scroll). Actions: **Copy** (`navigator.clipboard.writeText`; if it fails, the preview stays selectable and a one-line hint shows, e.g. non-secure LAN origin), **Download .md** (`<a download="<project-slug>-changelog.md" href=blobUrl>` from the fetched text), Close |
| Data | `useChangelogMarkdown(projectId, {since, until, includeSubtasks}, enabled)` in `queries.ts`: `useQuery` keyed `['changelog', projectId, params]`, enabled only while the modal is open. New `apiFetchText` in `api/client.ts` (same error mapping as `apiFetch`, returns `res.text()`). UI only requests `format=md`; JSON is for scripts |
| State | Modal-local `useState` for the three inputs; no URL state, no localStorage |
| UX | Empty range shows the server's "No completed tasks" line as-is; loading uses `Loading`; errors use the existing red-text pattern; Esc closes (Modal already does) |

## 9. Status rules / edge cases

| Case | Behaviour |
|---|---|
| Only `done` tasks | `todo` / `in_progress` / `blocked` are never listed |
| Done -> reopened -> done again | Newest `to=done` row wins; listed once at the latest date |
| Done -> reopened and still open | Excluded |
| Task done with open subtasks | Included; shown as `_(n subtasks not done)_` and `openSubtasks` in JSON |
| Created directly as `done` / legacy rows without a status row | `completedAt = tasks.createdAt`, `completedBy = null` |
| Completed from the UI (`agentId = null`) | `completedBy = null`, no agent suffix |
| Completing agent gone | `agentName` is denormalized on the activity row, still shown |
| Task deleted | Row gone -> not exported (its `task.deleted` activity is ignored) |
| Notes replaced via `update_task notes` | Whole text becomes the summary (no timestamp split) |
| `add_note` after completion | Last note wins even if written after `done`; documented limitation |
| Very long summary | Truncated to 2000 chars with `…` |
| `until` date-only | Inclusive of that UTC day; all times UTC (server-TZ independent) |
| Concurrent agent writes during export | Single read transaction -> consistent snapshot |
| Project not found / no done tasks | 404 / valid empty changelog (`total: 0`, `entries: []`) |

## 10. Tests

Vitest, server package (`pnpm test`):

| File | Cases |
|---|---|
| `services/changelog.test.ts` | `pickSummary returns last timestamped note`; `pickSummary falls back to whole untimestamped notes`; `pickSummary null for empty notes`; `pickSummary truncates at cap`; `resolveRange date-only bounds are inclusive UTC`; `buildChangelog lists only done tasks`; `buildChangelog uses latest done transition after reopen`; `buildChangelog created-as-done falls back to createdAt`; `buildChangelog completedBy from agentName, null for UI`; `buildChangelog filters by since/until`; `buildChangelog orders completedAt desc`; `buildChangelog counts openSubtasks`; `buildChangelog includeSubtasks lists only done subtasks`; `buildChangelog unknown project throws NotFoundError`; `buildChangelog writes no activity and emits no bus event` |
| `services/changelog-markdown.test.ts` | `groups by UTC date desc`; `omits agent suffix when null`; `indents multi-line summary`; `renders open-subtask marker`; `renders empty-range line`; `header variants (since/until/all time)`; `output is deterministic and ends with newline` |
| `http/app.test.ts` | `GET export returns json changelog`; `format=md returns text/markdown`; `default format is json`; `404 for unknown project (JSON error)`; `400 invalid format`; `400 invalid date`; `400 since after until`; `includeSubtasks=false parses as false` |
| `cli/export.test.ts` | `runExport resolves project by name (case-insensitive) and by id`; `omitted project works with exactly one project`; `omitted project with several lists names in the error`; `missing DB file errors without creating it`; `--format json output parses`; `--out writes the file` |
| `mcp/mcp.test.ts` | existing tool-list assertion still passes (guards against accidental MCP surface change) |

Manual UI checklist:

- [ ] Export button disabled on a project with no done tasks
- [ ] Modal preview matches `awm export` output for the same range
- [ ] Changing Since / Until / subtasks checkbox refreshes the preview
- [ ] Complete a task via an agent while the modal is open: preview updates (SSE)
- [ ] Copy puts the Markdown on the clipboard; Download saves `<slug>-changelog.md`
- [ ] Dark mode renders the preview legibly; Esc closes the modal

## 11. Implementation steps

| # | Step (one commit each) | Size |
|---|---|---|
| 1 | shared: `ExportQuery`, `ChangelogEntry` / `ProjectChangelog` schemas, `EXPORT_SUMMARY_MAX_CHARS` | S |
| 2 | server: `pickSummary`, `resolveRange` + unit tests | S |
| 3 | server: `changelog` service (`buildChangelog`, read transaction), wire into `createServices`, tests | M |
| 4 | server: `renderChangelogMarkdown` + tests | S |
| 5 | http: `GET /api/projects/:id/export` + `app.test.ts` cases | S |
| 6 | cli: `src/cli/export.ts` (`runExport`) + `awm export` command + `export.test.ts` | M |
| 7 | web: `apiFetchText`, `useChangelogMarkdown`, keys + invalidation mapping | S |
| 8 | web: `ExportModal` + `ProjectPage` button | M |
| 9 | docs: `CONTRACT.md` (REST row, Export section, invalidation list), `README.md` (CLI reference table + usage, REST pointer) | S |
| 10 | `pnpm test`, `pnpm typecheck`, `pnpm build`, manual checklist | S |

CLI spec for step 6: `awm export [project] [--format <md|json>] [--since <date>] [--until <date>] [--subtasks] [-o, --out <file>] [--db <path>]`. `project` = name (NOCASE) or id; optional when exactly one project exists. Default format `md`, output to stdout; `--out` writes the file and prints one line to stderr. Opens the DB directly (no running server needed; `existsSync` guard so a mistyped `--db` does not create an empty DB), builds services with a throwaway `EventBus`, closes the DB in `finally`. Errors go through the existing `parseAsync` catch (exit code 1). No plugin/MCP wiring.

## 12. Open questions

| # | Question | Proposed default |
|---|---|---|
| 1 | Completion time: activity-derived (`status_changed` to `done`, fallback `createdAt`) vs. a new `completedAt` column? | Activity-derived, no migration; revisit only if `metrics` / `handoff-summary` add a materialised column. |
| 2 | What is "the summary" without a structured field: last note, or all `notes`? | Last timestamped note (whole notes if none), capped at 2000 chars; switch to the `handoff-summary` field when it exists. |
| 3 | REST default `format`: `json` (matches catalog wording) or `md`? | REST `json`, CLI `md`. |
| 4 | CLI reads the DB directly or calls the running server over REST? | Direct DB (works with the server stopped, like `migrate`); revisit with `cli-task-commands` if a shared REST client appears. |
| 5 | Add an MCP `export_changelog` tool so agents can draft release notes? | No: keeps plugin/protocol untouched; agents can already use `list_tasks` / `get_task`. |
| 6 | Add `limit` / pagination for very large projects? | No; add only if it proves necessary. |
| 7 | Group by completion day (UTC), or flat list / by week? | By day, UTC, newest first. |
| 8 | Show the completing agent name in Markdown? | Yes, `(agent)` suffix; add a `--no-agents` flag later if release notes go public. |
| 9 | Show `_(n subtasks not done)_` markers? | Yes, so incomplete "done" tasks are visible instead of silent. |
| 10 | Tasks with no notes: list title only, or skip? | List, title only. |
