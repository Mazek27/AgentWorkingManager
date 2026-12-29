# Feature planning prompt for AWM

Usage: paste the **Master prompt** into Claude Code (run from the AWM root), replacing
`<FEATURE>` with one entry from the **Feature catalog** below. One run = one plan file in
`docs/plans/<slug>.md`. Do not implement anything in the planning run.

---

## Master prompt

You are planning a new feature for AgentWorkingManager (AWM). Read `CLAUDE.md`, `README.md`
and `docs/CONTRACT.md` first, then inspect the code that the feature touches
(`packages/shared/src`, the Rust server in `crates/awm-{db,core,http,cli,integrations,jobs,shared}`,
`packages/web/src`).
Do NOT write implementation code. Produce a single Markdown plan at `docs/plans/<slug>.md`.

Feature to plan:

<FEATURE>

Constraints you must respect:
- `packages/shared` zod schemas are the single source of truth; every new field/input/event
  starts there. JSON camelCase, ISO-8601 timestamps, nanoid ids.
- Every state change goes through a service that writes the activity log and emits a bus event.
  REST and MCP stay thin. Domain errors: `NotFoundError`/`ConflictError`.
- PostgreSQL via sqlx (`crates/awm-db`): new tables/columns need a migration (`src/migrations.rs` +
  `migrations-pg/<id>.sql`, row type in `src/rows.rs`); existing DBs must migrate cleanly.
- `docs/CONTRACT.md` must be updated with any REST/SSE/activity/status-rule change.
- If the agent protocol changes, the CLAUDE.md block in
  `crates/awm-core/protocol/claude-md-block.txt` changes too and `awm init` must re-apply it.
- Keep the feature usable by an LLM agent: tool names, args and result shapes must be obvious
  from a one-line description, and results should be small (token-cheap).
- The Claude Code plugin in `plugin/` must stay in sync: `crates/awm-client/src/commands/capture_state.rs`
  (`TASK_TOOLS`, tool-name parsing), `crates/awm-client/src/text.rs` (protocol lines),
  `skills/awm-start`, `skills/awm-plan`, `plugin/README.md`, `plugin/test/hooks.test.mjs`
  and, when the feature needs it, `hooks/hooks.json` or `plugin/.mcp.json`. Bump the version
  in `plugin/.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json`.
- Prefer the smallest design that fully solves the problem; list what is deliberately left out.

The plan must contain these sections, in this order:

1. **Problem** – 2–4 sentences: what goes wrong today without this feature (cite current code
   paths).
2. **Scope** – in / out, as bullet lists. Explicit non-goals.
3. **Data model** – new/changed tables and columns (migration SQL, row types), zod schema changes in `shared`,
   migration notes, backfill for existing rows.
4. **Services** – new/changed functions with signatures, invariants, concurrency concerns
   (database transactions), activity types + payloads, bus events.
5. **MCP tools** – table: tool, purpose, args, result shape, error cases. Mark changes to
   existing tools. Include the exact text to add/change in the CLAUDE.md agent-protocol block.
6. **REST & SSE** – endpoints, bodies, responses, new `ServerEvent` types, query-invalidation
   mapping for the web.
7. **Claude Code plugin** – which hook scripts, skills, tests and README lines change; whether
   `hooks.json` / `.mcp.json` change (those need `/reload-plugins` or a new session, hook
   scripts do not). Write "no plugin impact" explicitly if that is the case.
8. **Web UI** – screens/components touched, new components, state, keyboard/UX notes. Keep it
   to what the feature needs.
9. **Status rules / edge cases** – interactions with `todo | in_progress | done | blocked`,
   agents disappearing, UI-originated changes (`agentId = null`), deletes.
10. **Tests** – Rust tests for services and MCP (`node scripts/cargo.mjs test -p <crate>`, name them), parity
    scenarios (`pnpm parity`) for a changed API, plus a manual UI checklist.
11. **Implementation steps** – ordered checklist, each step small enough for one commit, in
    build order (shared → db → services → mcp/http → plugin → web → docs). Estimate size (S/M/L).
12. **Open questions** – decisions that need the maintainer; propose a default for each.

Write tersely. Tables over prose where possible. Finish by printing the plan's path and the
list of open questions.

---

## Feature catalog

Copy one block verbatim as `<FEATURE>`. Tag: **[MCP]** = changes MCP tools/results and
therefore the plugin; **[MCP-cfg]** = changes transport/config only; no tag = server/UI/CLI only.

## Rolling out MCP / plugin changes

1. `pnpm build` (UI), restart `pnpm serve` (it rebuilds the server).
2. Open sessions: `/mcp` → reconnect the `plugin:awm:awm` server (tool list is fetched on
   connect). New sessions pick it up automatically.
3. Hook logic (`crates/awm-client`) takes effect only with a new client release;
   `hooks.json`, skills and `plugin/.mcp.json` need `/reload-plugins` or a new session.
4. Projects set up with `awm init`: run `awm init <repo>` again to replace the CLAUDE.md block (and
   refresh hooks installed with `--hooks`; new hook events in `hooks.json` need `awm init <repo> --hooks <sets>`).

### 1. Multi-agent coordination

**claim-task** [MCP] — Atomic task claiming. Add `claim_task(taskId, agentId)` that succeeds only if
the task is unassigned (or assigned to a stale agent) and sets `in_progress`; otherwise
`ConflictError`. `register_agent` should return only claimable tasks. Add `release_task`.

**task-dependencies** [MCP] — Task dependencies. `blockedBy: taskId[]` on tasks; a task is not
claimable until all dependencies are `done`. Cycle detection. Show dependency chips in the UI;
`register_agent`/`list_tasks` expose `isReady`.

**heartbeat-auto-release** [MCP] — Stale-agent handling. Define agent staleness (reuse
`AGENT_LIVE_WINDOW_MS` or a separate threshold); a background sweep marks the agent `stale`,
unassigns (or flags as orphaned) its `in_progress` tasks and logs an activity. UI shows
orphaned work. Decide: sweep on a timer vs on read.

**needs-input** [MCP] — Human-in-the-loop questions. New status `needs_input` (or a separate
`questions` table). `ask_human(taskId, question)` from the agent; the UI shows a prompt with an
answer box; the answer is stored and returned by `get_task` / a `wait_for_answer` tool. Decide
whether this is a status or an orthogonal flag.

**agent-messages** [MCP] — Lightweight inter-agent inbox per project. `post_message(projectId, text,
toAgentId?)`, `read_messages(agentId, since?)`. Messages are shown in the UI timeline.
Retention policy.

### 2. Agent context

**handoff-summary** [MCP] — Structured handoff on completion. `update_task(status: "done")` requires
(or strongly encourages via the protocol) a `summary` with `changed`, `files`, `remaining`.
Stored as structured fields, rendered in the UI, and returned to the next agent that claims a
dependent/related task.

**linked-files-commits** [MCP] — `files: string[]` and `commits: string[]` on tasks/subtasks, settable
via MCP and UI. Optional: `awm` CLI hook that reads `[awm:<taskId>]` from commit messages and
links the commit automatically. UI renders paths and short SHAs as links when `rootPath` /
a repo URL is known.

**project-memory** [MCP] — Per-project notes (decisions, conventions) editable in the UI and via
`set_project_notes` / returned by `register_agent`. Size cap and a short-form variant for the
register result.

**task-templates** [MCP] — Named subtask templates per project (e.g. `feature` → implement, tests,
docs, typecheck). `create_task(template?: string)` expands it; templates manageable in the UI
and via MCP.

**definition-of-done** [MCP] — Per-project DoD checklist. Marking a task `done` records which DoD
items the agent confirmed; UI shows a warning when items are unconfirmed. Must not hard-block
agents by default.

### 3. UI

**kanban-view** — Kanban board per project (columns by status, drag & drop changes status and
position) as an alternative to the list. Persist the chosen view per project.

**global-overview** — Cross-project dashboard: live agents, `in_progress` / `blocked` /
`needs_input` tasks across all projects, one click to the task.

**filters-search** — Filters by status, agent, text, date range on the task list; state kept in
the URL; server-side `?q=` parameter on `GET /api/projects/:id/tasks`.

**ui-editing** — Full CRUD from the UI: create/edit task and subtasks, inline rename, reorder
by drag & drop (position normalisation), delete with confirm. All via existing REST routes
where possible.

**markdown-notes** — Render task/subtask notes and descriptions as Markdown (code blocks,
lists, links) with a safe renderer; raw/edit toggle.

**desktop-notifications** — Browser notifications (Notification API) for `blocked`,
`needs_input`, `done` and agent registered; per-event toggles stored in localStorage; optional
sound.

**notes-history** — Keep previous versions of notes (activity payload carries a diff or full
previous text, or a `note_versions` table). UI shows history per task/subtask.

**ui-polish** — Dark mode (system + manual), keyboard shortcuts (j/k navigation, `n` new task,
`/` search), PWA manifest for viewing from a phone on the LAN. Can be split into three plans.

### 4. Metrics & history

**metrics** — Time-in-status per task/subtask, agent session duration, tasks completed per
agent name. Computed from the activity log (no new writes) or from materialised columns —
decide. Expose `GET /api/projects/:id/metrics` and a small UI panel.

**session-timeline** — Gantt-style timeline of agent activity per project (one row per agent,
bars from activity timestamps). Read-only view built on the activity log.

**archiving** [MCP] — Archive `done` tasks older than N days (flag, not delete). Hidden by default
in lists and in `register_agent` results; `includeArchived` filter.

**export-changelog** — `awm export` CLI and `GET /api/projects/:id/export?format=json|md`:
completed tasks with summaries as a Markdown changelog / release notes.

### 5. Integrations

**cli-task-commands** — `awm task list|claim|done|note <id>`, `awm status` (one-line summary
for a shell prompt). Talks to the running server over REST.

**claude-code-hooks** — Extend `awm init` to install Claude Code hooks (`Stop`, optionally
`PreToolUse`) that remind the agent to update subtask status / write a handoff. Hook scripts
should be idempotent and removable (`awm init --remove`).

**outgoing-webhooks** — Per-project webhooks: POST JSON on selected event types
(`task.status_changed`, `note.added`, ...). Retry policy, secret header, UI to manage them.
Example targets: Slack, Discord, ntfy.

**github-issues** — Import GitHub issues as tasks and export a task as an issue (`gh` CLI or
REST with a token). Keep the mapping (`externalRef`) on the task.

**mcp-resources** [MCP-cfg] — Expose `awm://project/{id}/tasks` and `awm://task/{id}` as MCP resources
so agents can read without tool calls; keep tools for writes. Check the MCP SDK version in use.

### 6. Infrastructure & hygiene

**auth-token** [MCP-cfg] — Optional bearer token (`AWM_TOKEN` / `--token`) required for `/api` and `/mcp`
when binding to a non-loopback host; `awm init` writes it into `.mcp.json` headers. Keep
loopback usage token-free by default.

**db-backup-vacuum** — `awm backup [--out]`, scheduled `VACUUM`/`wal_checkpoint`, `awm import`
from a backup. Document in README.

**protocol-versioning** [MCP] — `protocolVersion` in `register_agent` result and in the CLAUDE.md
block marker; `awm init --check` reports an outdated block and `awm init` upgrades it in place.

**soft-delete** [MCP] — Tasks/subtasks get `deletedAt`; lists exclude them; activity rows keep
pointing at a real row; `restore` endpoint/tool; hard purge via `awm` CLI.

**rate-and-payload-limits** [MCP-cfg] — Body size limit and simple per-IP rate limit on `/mcp` and
`/api`; clear 413/429 errors; configurable via env.
