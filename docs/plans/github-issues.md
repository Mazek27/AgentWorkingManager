# Plan: github-issues

Feature (verbatim from `docs/FEATURE_PLANNING_PROMPT.md`):

> **github-issues** — Import GitHub issues as tasks and export a task as an issue (`gh` CLI or
> REST with a token). Keep the mapping (`externalRef`) on the task.

## 1. Problem

Work tracked in GitHub issues has to be retyped into AWM by hand (`POST /api/tasks` / `create_task` → `tasks.create` in `services/tasks.ts`), and tasks an agent discovers cannot be pushed back as issues. Nothing links a task to its issue: `TaskSchema` (`packages/shared/src/index.ts`) has no external id and `ProjectSchema` only has `rootPath`, so re-importing duplicates work and the UI cannot link out. The server has no outbound HTTP or credential handling at all today.

## 2. Scope

**In**
- `projects.githubRepo` (`owner/repo`), set via existing `PATCH /api/projects/:id` and the UI.
- `tasks.externalRef` (`github:owner/repo#123`), unique per project; shown in UI, returned (read-only) in task payloads.
- List issues of the project's repo (picker), import selected / filtered issues as tasks (idempotent), export one task as a new issue, unlink.
- GitHub access via REST (`fetch`) with a token resolved from env or `gh auth token` (decision below).
- UI: import modal on the project page, export/unlink + link on the task page, `#123` chip on task cards.

**Out (non-goals)**
- Two-way / ongoing sync (title, body, state, comments) in either direction; closing issues when tasks are done.
- Webhooks from GitHub, polling.
- MCP tools for import/export (catalog: server/UI only); no agent-protocol change.
- `awm` CLI subcommands (see `cli-task-commands`).
- GitHub Enterprise hosts, GitHub Projects, PRs (filtered out), milestones, assignees, label export.
- Issue task-list checkboxes → subtasks.
- Auto-detecting `githubRepo` from the git remote of `rootPath`.
- Storing a token in SQLite or configuring it from the UI.

### Decision: gh CLI vs REST token, and where the token lives

| Option | Pros | Cons |
|---|---|---|
| `gh api` subprocess per call | No token handling in AWM | Requires `gh`; spawn per request; Windows arg quoting; hard to unit test; error parsing from stderr |
| REST + token stored in SQLite / set from UI | UI-configurable | Secret at rest in an unencrypted file (README "Security notes"); risk of leaking via API/activity |
| **REST (`fetch`) + token from env, fallback `gh auth token` (chosen)** | One code path (Node 20 `fetch`), fake-`fetch` tests; zero config for `gh` users; token only in process memory | Changing an env token needs a server restart |

Token resolution (lazy on first GitHub call, cached in memory): `AWM_GITHUB_TOKEN` → `GH_TOKEN` → `GITHUB_TOKEN` → `execFile('gh', ['auth','token','--hostname','github.com'], {timeout: 5000, windowsHide: true})` (no shell). On a 401 the cache is dropped and resolved once more. The token is never written to the DB, logs, activity, error messages or any response. Required scopes: fine-grained PAT "Issues: read & write" on the repo, or classic `repo` / `public_repo`.

Exposure guard: GitHub routes are **disabled when the server binds to a non-loopback host** (`--host`), unless `AWM_GITHUB_REMOTE=1`, because `/api` has no auth and anyone on the LAN could read private issues / create issues with your token.

## 3. Data model

**Migration** `0001_github_issues` (use the next free `000N_` id at implementation time; other plans also claim `0001_`). Append to `MIGRATIONS` in `db/migrations.ts`, mirror in `db/schema.ts`:

```sql
ALTER TABLE projects ADD COLUMN github_repo TEXT;
ALTER TABLE tasks ADD COLUMN external_ref TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS tasks_project_external_ref_uq
  ON tasks(project_id, external_ref) WHERE external_ref IS NOT NULL;
```

| Table.column | Drizzle | Notes |
|---|---|---|
| `projects.github_repo` | `githubRepo: text('github_repo')` | `owner/repo`, nullable |
| `tasks.external_ref` | `externalRef: text('external_ref')` + `uniqueIndex(...).on(t.projectId, t.externalRef).where(isNotNull(...))` | nullable; partial unique index |

Additive only; existing rows get `NULL`; no backfill. `activity.type` has no CHECK → new activity types need no DDL.

**`@awm/shared` changes**

| Name | Change |
|---|---|
| `GithubRepoSchema` | new: `z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/)` |
| `ProjectSchema` | + `githubRepo: z.string().nullable()` |
| `CreateProjectInput` / `UpdateProjectInput` | + `githubRepo: GithubRepoSchema.optional()` / `.nullable().optional()` |
| `TaskSchema` | + `externalRef: z.string().nullable()` (flows into `TaskWithCounts`, `TaskDetail`) |
| `UpdateTaskInput`, `CreateTaskInput` | **unchanged** (externalRef is not client-settable) |
| `formatGithubRef(repo, n)` / `parseExternalRef(ref)` | pure fns: `github:owner/repo#123` ↔ `{ provider: 'github', repo, number, url: 'https://github.com/owner/repo/issues/123' }` (null on unknown format) |
| `GithubIssueSummarySchema` | `{ number, title, state: 'open'\|'closed', labels: string[], url, updatedAt, taskId: Id \| null }` |
| `ListGithubIssuesQuery` | `{ state?: 'open'\|'closed'\|'all' (default open), labels?: string (comma list), limit?: 1..100 (default 50) }` |
| `ImportGithubIssuesInput` | `{ numbers?: int[] (1..50) , state?, labels?: string[] (≤10), limit?: 1..100 }`; `numbers` wins over filters |
| `ImportGithubIssuesResult` | `{ created: {number, taskId}[], skipped: {number, taskId}[], errors: {number, error}[] }` |
| `GithubStatusSchema` | `{ enabled: boolean, configured: boolean, tokenSource: 'env' \| 'gh' \| null, reason: string \| null }` |
| `ACTIVITY_TYPES` | + `'task.linked'`, `'task.unlinked'` |
| `ServerEventSchema` | unchanged |

## 4. Services

**New module** `packages/server/src/github/client.ts` (no DB access):

| Function | Signature | Notes |
|---|---|---|
| `createGitHubClient` | `(opts?: { fetch?: typeof fetch; env?: NodeJS.ProcessEnv; ghToken?: () => Promise<string \| null>; enabled?: boolean }) => GitHubClient` | `api.github.com`, headers `Authorization: Bearer`, `Accept: application/vnd.github+json`, `X-GitHub-Api-Version: 2022-11-28`, `User-Agent: awm`; `AbortSignal.timeout(10_000)` |
| `status` | `() => Promise<GithubStatus>` | resolves token source, no GitHub request |
| `listIssues` | `(repo, {state, labels, limit}) => Promise<GhIssue[]>` | `GET /repos/{repo}/issues?per_page=limit`; drops items with `pull_request` |
| `getIssue` | `(repo, number) => Promise<GhIssue>` | PR → `UpstreamError(404-ish message)` |
| `createIssue` | `(repo, {title, body}) => Promise<GhIssue>` | `POST /repos/{repo}/issues` |

Errors → new `UpstreamError` in `errors.ts` (`status: 502`, or `503` for "not enabled/configured"). Messages: 401 "GitHub token rejected", 403/429 with `x-ratelimit-remaining: 0` "GitHub rate limit, resets at <ISO>", 404 "Repository or issue not found (or token lacks access): owner/repo", network/timeout "GitHub unreachable". Never include the token.

**New service** `services/github.ts` — `createGithubService(ctx, { activity, agents, projects, tasks }, client)`; wired in `createServices(db, bus, opts?: { github?: GitHubClient })` (default `createGitHubClient()`; `startServer` passes `enabled` from the bind host + `AWM_GITHUB_REMOTE`).

Pattern for every write: **network first, outside any transaction** (better-sqlite3 transactions are synchronous), then one `ctx.mutate`.

| Function | Signature | Behaviour / invariants |
|---|---|---|
| `status` | `() => Promise<GithubStatus>` | delegates |
| `listIssues` | `(projectId, q: ListGithubIssuesQuery) => Promise<GithubIssueSummary[]>` | `repoOf(projectId)` (NotFound; `ConflictError('Project has no githubRepo')`); fetch; annotate `taskId` by looking up `externalRef` in the project |
| `importIssues` | `(projectId, input, actor?) => Promise<ImportGithubIssuesResult>` | 1) `repoOf`; 2) fetch: `numbers` → sequential `getIssue` (per-number failures go to `errors`), else `listIssues`; 3) one `ctx.mutate`: per issue, if a task with that `externalRef` exists → `skipped`, else `tasks.create(...)` with `title` (≤300, cut + `…`), `description` = body (≤10000, cut + `\n\n[truncated, see <url>]`, empty → null), `status` open→`todo` / closed→`done`, unassigned, internal opt `{ externalRef }`. IMMEDIATE txn + partial unique index make concurrent imports safe; all-or-nothing on DB error |
| `exportTask` | `(taskId, actor?) => Promise<TaskDetail>` | 1) read task; `ConflictError` if `externalRef` set, project has no `githubRepo`, or an export for this task is in flight (in-memory `Set<taskId>`, released in `finally`); 2) `createIssue({ title, body })`, body = description + `\n\n` + subtasks as `- [ ]`/`- [x]` checklist + `\n\n<!-- awm:task:<taskId> -->`; 3) `ctx.mutate`: re-read, if `externalRef` was set meanwhile keep it and throw `ConflictError` naming the orphan issue URL (rare), else set `externalRef`, `updatedAt`, record `task.linked`, emit `task.changed` |
| `unlink` | `(taskId, actor?) => TaskDetail` | sync; no-op (no activity/event) if null; else clear, record `task.unlinked`, emit `task.changed` |

`tasks.create(input, actor?, opts?: { externalRef?: string })` — third param is internal only (REST/MCP never pass it); `task.created` payload gains `externalRef` when set.

`projects.update` handles `githubRepo` like other fields (`project.updated {changed: ['githubRepo']}`, `project.changed`).

**Activity**

| Type | When | Payload |
|---|---|---|
| `task.created` (extended) | import | `{title, subtaskCount: 0, externalRef}` |
| `task.linked` | export | `{externalRef, url, via: 'export'}` |
| `task.unlinked` | unlink | `{externalRef}` |
| `project.updated` | repo set/cleared | `{changed: ['githubRepo']}` |

**Bus**: existing `task.changed` per created/linked task, `activity.added`, `project.changed`. No new `ServerEvent` types. Actor `lastSeenAt` touched as elsewhere.

## 5. MCP tools

No new tools, no argument changes, `MCP_INSTRUCTIONS` and the CLAUDE.md block in `cli/claude-md-block.ts` are **unchanged** (no protocol change; `awm init` re-run not needed).

| Tool | Status | Change |
|---|---|---|
| `register_agent`, `list_tasks`, `get_task`, `create_task`, `update_task`, `add_note`, `sync_subtasks` | result shape changed (additive) | every task object gains `externalRef: string \| null` (≈20 tokens per task when null) |
| `list_projects` | result shape changed (additive) | each project gains `githubRepo: string \| null` |
| `update_task` | unchanged | `externalRef` is not in `UpdateTaskInput`; an unknown key is stripped by zod |

Error cases: unchanged.

## 6. REST & SSE

New router `http/routes/github.ts` mounted on `api`; all routes return 503 when disabled (non-loopback bind) or no token.

| Method | Path | Body / query | Returns | Errors |
|---|---|---|---|---|
| GET | `/api/github/status` | — | `GithubStatus` (never the token) | — |
| GET | `/api/projects/:id/github/issues` | `ListGithubIssuesQuery` | `GithubIssueSummary[]` | 400, 404, 409 (no repo), 502, 503 |
| POST | `/api/projects/:id/github/import` | `ImportGithubIssuesInput` | `ImportGithubIssuesResult` (200) | 400, 404, 409, 502, 503 |
| POST | `/api/tasks/:id/github/export` | — | `TaskDetail` (201) | 404, 409 (already linked / no repo / in flight), 502, 503 |
| DELETE | `/api/tasks/:id/external-ref` | — | `TaskDetail` | 404 |
| PATCH | `/api/projects/:id` | `UpdateProjectInput` + `githubRepo` | `Project` | existing |

- `x-awm-agent-id` honoured as for other mutations; origin/host guards apply unchanged (POST/DELETE).
- `onError` (`http/errors.ts`): `UpstreamError` → `{ error }` with its 502/503.
- SSE: no new event types.

**Web query keys / invalidation**

| Key | Source | Invalidated by |
|---|---|---|
| `['github', 'status']` | `GET /api/github/status` | none (`staleTime: Infinity`, refetch on modal open) |
| `['github-issues', projectId, query]` | issues list | import `onSettled` + manual "Refresh"; **not** by SSE (would spend GitHub rate limit on every task change); `staleTime: 60s` |
| task/project keys | existing | existing `task.changed` / `project.changed` mapping covers import, export, unlink, repo change |

CONTRACT.md: add the endpoints, `githubRepo`/`externalRef` fields, `externalRef` format, new activity payloads, 502/503 to the error list, a "GitHub integration" section (token resolution, exposure guard, import mapping, export body).

## 7. Claude Code plugin

**No plugin impact.** `capture-state.mjs` reads only `id`/`title` (and `agentId`) from tool results, so the additive `externalRef` field is ignored; `TASK_TOOLS` unchanged; `session-start.mjs` protocol lines unchanged; skills, `hooks.json`, `.mcp.json`, tests and README unchanged; no version bump. (Showing `#123` in the SessionStart task list is deliberately left out.)

## 8. Web UI

| Item | Change |
|---|---|
| `api/keys.ts` | + `githubStatus()`, `githubIssues(projectId, query)` |
| `api/queries.ts` | + `useGithubStatus`, `useGithubIssues`, `useImportGithubIssues(projectId)`, `useExportTaskToGithub`, `useUnlinkExternalRef`, `useUpdateProject` (PATCH; none exists today) |
| `lib/format.ts` | + `externalRefLabel(ref)` → `owner/repo#123` (via `parseExternalRef`) |
| `pages/ProjectPage.tsx` | Header: repo link (`github.com/owner/repo`) when set; "Import from GitHub" button next to "New task" (hidden when `status.enabled === false`) |
| `components/GithubImportModal.tsx` (new) | If no `githubRepo`: `owner/repo` input + Save (`useUpdateProject`, client-side regex). Else: filters (state open/closed/all, labels text), Refresh, list with checkboxes (`#n title`, labels, state); rows with `taskId` disabled and linked "→ task"; "Select all", "Import selected (n)"; result line "Imported 3, skipped 1, 1 error" with error details; 503 → "GitHub not configured: set AWM_GITHUB_TOKEN or run `gh auth login`, then restart" |
| `components/TaskCard.tsx` | `#123` chip (plain `<span>`; the card is already a `<Link>`, no nested anchor) |
| `pages/TaskPage.tsx` | Next to the status row: linked → `<a target="_blank" rel="noopener noreferrer">owner/repo#123</a>` + "Unlink" (confirm); unlinked → "Create GitHub issue" (disabled with title tooltip when no repo / not configured; confirm "Create an issue in owner/repo?"); show mutation error inline |
| `components/ActivityTimeline.tsx` | exhaustive switch: `task.linked` → `created GitHub issue <ref>`; `task.unlinked` → `unlinked <ref>`; `task.created` with `externalRef` → `imported task "<title>" from <ref>` |

Keyboard: modal uses existing `Modal` (Esc closes); Enter on the repo input saves.

## 9. Status rules / edge cases

| Case | Behaviour |
|---|---|
| Import status mapping | open → `todo`, closed → `done` (no subtasks, so no "done with open subtasks" badge) |
| Re-import of a linked issue | skipped (`skipped[]`); task title/status/description not refreshed |
| Task `done` / `blocked` | no effect on the issue (no outbound sync) |
| Issue closed/edited on GitHub later | no effect on the task |
| Task deleted | mapping deleted with the row; issue untouched; re-import creates a new task; `task.deleted` activity unchanged |
| Issue deleted / transferred on GitHub | link becomes stale; user can Unlink then export again |
| `githubRepo` changed | existing refs keep the old repo (ref is fully qualified); picker shows them as not imported for the new repo |
| Export race (double click / two tabs) | in-memory in-flight lock → 409; DB re-check inside txn |
| Export: GitHub OK but DB write fails | orphan issue; error returned; the issue body carries `<!-- awm:task:<id> -->` for manual recovery |
| PR numbers in `numbers` | reported in `errors[]` ("is a pull request") |
| Agent disappears | irrelevant; imported tasks are unassigned; `assigned_agent_id ON DELETE SET NULL` unchanged |
| UI-originated changes | actor null, `agentName` null ("you (UI)"); header `x-awm-agent-id` attributes as usual |
| Server bound to non-loopback host | GitHub routes 503 unless `AWM_GITHUB_REMOTE=1`; `status.reason` explains |
| Token revoked / gh logged out | 401 → cache dropped, re-resolved once → still failing → 502 "GitHub token rejected" |

## 10. Tests

**shared** (new `packages/shared` test or server-side): `formatGithubRef/parseExternalRef round-trip`, `parseExternalRef returns null for unknown format`, `GithubRepoSchema accepts owner/repo and rejects urls/extra slashes`.

**db** (`db.test.ts`): `migration 0001_github_issues applies on a 0000-only DB`, `external_ref unique per project, NULLs allowed`, `same externalRef allowed in two projects`.

**github client** (`github/client.test.ts`, fake `fetch`): `sends bearer + api-version headers`, `listIssues drops pull requests`, `token resolution order AWM_GITHUB_TOKEN > GH_TOKEN > GITHUB_TOKEN > gh`, `gh failure yields configured:false`, `re-resolves token once after 401`, `maps 404/401/rate-limit/timeout to UpstreamError without leaking token`, `disabled client returns 503 without calling fetch`.

**services** (`services/github.test.ts`, fake client): `importIssues creates todo/done tasks with externalRef and task.created payload`, `importIssues skips already linked issues`, `importIssues truncates long title and body`, `importIssues reports PR and 404 numbers in errors`, `importIssues requires githubRepo`, `importIssues rolls back all rows on db error`, `importIssues emits task.changed per created task`, `exportTask builds checklist body with marker and links task`, `exportTask rejects linked task without calling GitHub`, `exportTask rejects concurrent export of the same task`, `exportTask upstream failure leaves task unchanged and records nothing`, `unlink clears ref and records task.unlinked`, `unlink is a no-op when not linked`, `listIssues annotates taskId`, `projects.update sets githubRepo and records changed`.

**http** (`app.test.ts`): `GET /api/github/status never contains the token`, `github routes 503 when disabled`, `import 409 without githubRepo`, `export 201 then 409`, `DELETE external-ref 200`, `PATCH project rejects invalid githubRepo (400)`, `POST import blocked by foreign Origin (403)`.

**MCP** (`mcp.test.ts`): `get_task and list_tasks include externalRef`, `update_task ignores externalRef`, `list_projects includes githubRepo`.

**Manual UI checklist**
- [ ] No token: Import button opens modal with the configuration hint.
- [ ] Set repo in modal, list loads, PRs absent, closed filter works, label filter works.
- [ ] Import 3 issues: tasks appear live (SSE), chips show `#n`, rows now disabled with "→ task".
- [ ] Re-import same selection: "skipped 3".
- [ ] Task page: link opens GitHub in a new tab; Unlink → button "Create GitHub issue" appears.
- [ ] Export: issue created with checklist; link shown; activity shows "created GitHub issue".
- [ ] Double-click export: only one issue.
- [ ] `awm serve --host 0.0.0.0`: GitHub button hidden / 503.

## 11. Implementation steps

| # | Step | Size |
|---|---|---|
| 1 | shared: `GithubRepoSchema`, `githubRepo`/`externalRef` fields, ref helpers, GitHub I/O schemas, activity types | S |
| 2 | db: migration `000N_github_issues`, Drizzle columns + partial unique index, db tests | S |
| 3 | errors: `UpstreamError` + `onError` mapping; `projects.update/create` handle `githubRepo` + tests | S |
| 4 | `github/client.ts` (token resolution, fetch wrapper, error mapping) + client tests | M |
| 5 | `tasks.create` internal `externalRef` opt; `services/github.ts` (list/import/export/unlink) + wiring in `createServices`/`startServer` (enabled flag) + service tests | M |
| 6 | http: `routes/github.ts`, mount in `app.ts`, app tests; MCP result tests | S |
| 7 | plugin: none | — |
| 8 | web: keys/queries/format helpers, `useUpdateProject` | S |
| 9 | web: `GithubImportModal` + ProjectPage header | M |
| 10 | web: TaskPage link/export/unlink, TaskCard chip, ActivityTimeline cases | S |
| 11 | docs: CONTRACT.md (endpoints, fields, activity, errors, GitHub section), README (token setup, env vars `AWM_GITHUB_TOKEN`/`AWM_GITHUB_REMOTE`, security note) | S |

## 12. Open questions

| # | Question | Proposed default |
|---|---|---|
| 1 | Token source: env → `gh auth token` fallback over REST, vs `gh api` only, vs token stored in DB/UI? | env → `gh auth token`, REST via `fetch`; never persisted |
| 2 | Enable GitHub routes when bound to a non-loopback host? | Disabled unless `AWM_GITHUB_REMOTE=1` (revisit with `auth-token`) |
| 3 | Support GitHub Enterprise (`AWM_GITHUB_API_URL` + web host in refs)? | No in v1; github.com only |
| 4 | Auto-detect `githubRepo` from `rootPath`'s `origin` remote? | No; manual `owner/repo` in the import modal |
| 5 | Import issue checklists (`- [ ]`) as subtasks? | No |
| 6 | Any outbound sync (close issue / comment summary when task `done`)? | No; manual |
| 7 | MCP tools for agents (`import_github_issues`, `export_task_to_github`)? | No; agents only see `externalRef` |
| 8 | Labels on export; label filter on import? | Import filter yes, export without labels |
| 9 | Re-import refreshes title/description of linked tasks? | No; skip |
| 10 | New `UpstreamError` (502/503) beside `NotFoundError`/`ConflictError`? | Yes; CLAUDE.md "Domain errors" line updated |
| 11 | `externalRef` as one string (`github:owner/repo#N`) vs structured columns? | One string, parsed by a shared helper (provider-agnostic for later Jira/Linear) |
