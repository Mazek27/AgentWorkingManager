# AWM feature plans

One plan per roadmap feature, produced from the Master prompt in `../FEATURE_PLANNING_PROMPT.md`
(12 sections each). Nothing here is implemented yet. Tags: `[MCP]` changes MCP tools and the plugin,
`[MCP-cfg]` changes transport/config only, `-` is server/UI/CLI only.

## Index

| Slug | Group | Tag | Summary (from Problem) |
|---|---|---|---|
| [claim-task](claim-task.md) | Multi-agent | [MCP] | `update_task` assignment is unchecked, so two agents can take the same task. |
| [task-dependencies](task-dependencies.md) | Multi-agent | [MCP] | "B only after A" cannot be expressed; agents start tasks with open prerequisites. |
| [heartbeat-auto-release](heartbeat-auto-release.md) | Multi-agent | [MCP] | Dead sessions keep tasks `in_progress` and assigned forever; `lastSeenAt` goes unused. |
| [needs-input](needs-input.md) | Multi-agent | [MCP] | Agents needing a human decision can only set `blocked` plus a free-text note. |
| [agent-messages](agent-messages.md) | Multi-agent | [MCP] | Agents cannot talk to each other or the human; only task-bound notes exist. |
| [handoff-summary](handoff-summary.md) | Agent context | [MCP] | Final summary is unstructured free text in notes, easily overwritten. |
| [linked-files-commits](linked-files-commits.md) | Agent context | [MCP] | Touched files and commits are buried in notes, not structured or clickable. |
| [project-memory](project-memory.md) | Agent context | [MCP] | Durable project conventions and decisions have nowhere to live; sessions start blind. |
| [task-templates](task-templates.md) | Agent context | [MCP] | Every `create_task` spells out its plan from scratch; plans are inconsistent. |
| [definition-of-done](definition-of-done.md) | Agent context | [MCP] | No place for completion criteria; `done` records nothing about checks passed. |
| [kanban-view](kanban-view.md) | UI | - | Tasks show only as a status-tab list; no board, no atomic status-plus-position move. |
| [global-overview](global-overview.md) | UI | - | UI is per-project; no cross-project view of live agents and stuck tasks. |
| [filters-search](filters-search.md) | UI | - | No text/agent/date filtering; status tab is client-side and lost on reload. |
| [ui-editing](ui-editing.md) | UI | - | UI covers only part of task/subtask CRUD; no reordering or insert-between. |
| [markdown-notes](markdown-notes.md) | UI | - | Notes and descriptions are Markdown but render as plain pre-wrapped text. |
| [desktop-notifications](desktop-notifications.md) | UI | - | Users in another window never learn an agent got blocked or finished. |
| [notes-history](notes-history.md) | UI | - | Updating `notes` overwrites in place; earlier progress notes are destroyed. |
| [ui-polish](ui-polish.md) | UI | - | No manual dark mode override and no keyboard navigation. |
| [metrics](metrics.md) | Metrics & history | - | Time-in-status and per-agent throughput exist only as raw activity rows. |
| [session-timeline](session-timeline.md) | Metrics & history | - | Only a flat 50-row feed; cannot see when each agent worked. |
| [archiving](archiving.md) | Metrics & history | [MCP] | Done tasks pile up forever; only destructive delete shrinks the board. |
| [export-changelog](export-changelog.md) | Metrics & history | - | No way to hand a human release notes for finished work. |
| [cli-task-commands](cli-task-commands.md) | Integrations | - | CLI cannot list, take, finish or annotate tasks; needs browser or MCP. |
| [claude-code-hooks](claude-code-hooks.md) | Integrations | - | `awm init` installs no hooks, so protocol discipline depends on agent memory. |
| [outgoing-webhooks](outgoing-webhooks.md) | Integrations | - | Changes reach humans only via the open browser tab. |
| [github-issues](github-issues.md) | Integrations | - | GitHub issues are retyped by hand; tasks cannot be pushed back as issues. |
| [mcp-resources](mcp-resources.md) | Integrations | [MCP-cfg] | Board state is readable only via tools; no `@`-mentionable MCP resources. |
| [auth-token](auth-token.md) | Infrastructure | [MCP-cfg] | With `--host`, the whole board and `/mcp` are open to anyone reaching the port. |
| [db-backup-vacuum](db-backup-vacuum.md) | Infrastructure | - | No supported backup or restore; copying a live WAL database is unsafe. |
| [protocol-versioning](protocol-versioning.md) | Infrastructure | [MCP] | Five hand-synced protocol copies are unversioned; installed CLAUDE.md blocks go stale silently. |
| [soft-delete](soft-delete.md) | Infrastructure | [MCP] | Deleting a task or pruning subtasks permanently loses notes and subtasks. |
| [rate-and-payload-limits](rate-and-payload-limits.md) | Infrastructure | [MCP-cfg] | Nothing bounds request body size or rate on `/api` and `/mcp`. |

## Cross-cutting notes

Checked against the plan files; resolve these before implementation starts.

1. **Shared agent identity. (Resolved by 0.1 per-session-agent-identity.)** The plugin registers every session as agent `"claude-code"` and
   `register` dedupes by `(projectId, name)`, so parallel sessions in one project share one `agentId`.
   - claim-task: all plugin sessions register as `"claude-code"`, giving **one** agent row, so
     "parallel sessions can't be told apart"; it proposes plugin name `claude-code-<sid6>` (its Q2).
   - heartbeat-auto-release: "Per-session agent identity (all sessions named `claude-code` in a project
     share one agent row)" is out of scope; a `SessionEnd` hook is deferred because shared rows make
     "this session ended" differ from "agent gone".
   - agent-messages: two sessions with the same name "share one agent row -> one inbox and one cursor";
     per-session identity is a non-goal ("No, out of scope; document it").
   - The plans disagree (claim-task fixes it, the other two defer it). Decide one per-session identity
     scheme before landing any of the three.
   - **Resolved by 0.1 per-session-agent-identity:** the plugin registers each session as
     `claude-code-<first 6 chars of session_id>` (fallback `claude-code`, `agentName()` in
     `plugin/hooks/scripts/lib.mjs`); the CLAUDE.md block (step 7) and `MCP_INSTRUCTIONS` ask for a
     unique name per concurrent session. The server still dedupes by `(projectId, name)`. Plugin is at
     `0.2.0`; claim-task, heartbeat-auto-release and agent-messages should drop their own name/version
     changes for this and bump from `0.2.0`.
2. **Migration numbering.** Most plans name their migration `0001_*` (agent-messages, archiving,
   definition-of-done, github-issues, handoff-summary, heartbeat-auto-release, linked-files-commits,
   needs-input, notes-history, outgoing-webhooks, project-memory, session-timeline, soft-delete,
   task-dependencies, task-templates). github-issues and outgoing-webhooks already say to take the next
   free `000N_` id. Assign real numbers in landing order; ids only need to sort after `0000_init`.
3. **`POST /api/tasks/:id/move`. (Resolved by 0.2 unify-move-endpoint.)** kanban-view proposed
   `{status, beforeTaskId?}` and ui-editing `{beforeId}` (plus `POST /api/subtasks/:id/move`), with
   differing stale-id behaviour (append vs 409).
   - **Resolved by 0.2 unify-move-endpoint:** one shared schema `MoveTaskInput = { status?, beforeId?: id|null }`
     for `POST /api/tasks/:id/move` (status omitted = reorder; `beforeId` null/omitted = append at end) and
     `MoveSubtaskInput = { beforeId?: id|null }` for `POST /api/subtasks/:id/move`. A stale `beforeId`
     (unknown, self, foreign) appends at end, never 409. Project-wide `position` is renumbered 1..N in one
     IMMEDIATE transaction; a cross-status move logs one `task.status_changed` with position folded in,
     a same-status move logs `task.updated {changed:['position'],from,to}`.
   - Whichever of kanban-view / ui-editing lands first implements the task endpoint (spec in kanban-view
     section 4); the other skips those steps and reuses it. `subtasks.move` belongs to ui-editing.
4. **Plugin version bumps.** Most plans propose `0.1.0 -> 0.2.0`; archiving and mcp-resources propose
   `0.1.1`. protocol-versioning, linked-files-commits and claude-code-hooks also bump
   `plugin/package.json`; the others touch only `plugin.json` and `marketplace.json`. Settle at merge
   time (mcp-resources and soft-delete already say "next free version") and keep all files equal.
5. **Suggested landing order.**
   - protocol-versioning first: its Q10 says "land this first and have each later plan bump the
     protocol" for the [MCP] plans that edit the CLAUDE.md block (project-memory, claim-task, ...).
   - claim-task before cli-task-commands (hard dependency: needs `tasks.claim/release` and
     `agents.isStale`; claim-task defers the REST claim/release endpoints to it).
   - filters-search before archiving (archiving: "Merge into `TaskFilterSchema` if `filters-search`
     lands first"; filters-search defines `TaskFilterSchema`).
   - handoff-summary before export-changelog (soft dependency: export-changelog's `pickSummary` uses
     the last note until the handoff `summary` field exists).
6. **`needs_input` status does not exist.** global-overview ("Ship overview without it"; extend
   `OVERVIEW_STATUSES` later) and desktop-notifications ("Ship now without it") reference it
   conditionally. Note that the needs-input plan itself rejects a new status in favour of a `questions`
   table plus a derived flag, so those hooks should become "react to the derived flag / question
   events" once needs-input lands.

## Status

- protocol-versioning: implemented 2026-10-07, commits 1a5fe5d 23dae60 b8ac1ef fea20a1 867ef38 2d40946 fa00ed2 (+ this status commit); protocol v1, plugin 0.3.0.
- claim-task: implemented 2026-10-08, commits 1647cc5 31b7d74 6d76b23 (+ this status commit); protocol v2, plugin 0.4.0. Shared helpers for later plans: `AGENT_STALE_AFTER_MS` (15 min), `isAgentStale`, `isTaskClaimableBy`, `CLAIMABLE_STATUSES` in `@awm/shared`; plugin `isStale` in lib.mjs.
- task-dependencies: implemented 2026-10-08, commits f9c8c0a 207e9a6 9a9aa52 (+ this status commit); protocol v3, plugin 0.5.0, migration `0001_task_dependencies`. `isTaskClaimableBy` now also requires `isReady` (claimableTasks = ready tasks only); readiness helpers `assertReady` / `unmetDependencies` / `dependentIds` / `dependencyRefs` in `services/task-queries.ts`; `MAX_DEPENDENCIES`, `TaskRefSchema` in `@awm/shared`. Next free migration id: `0002_`.
- heartbeat-auto-release: implemented 2026-10-08, commits d59327d fd687fe 2598441 (+ this status commit); protocol v4, plugin 0.6.0, migration `0002_agent_stale_at`. Flag-don't-unassign (`Agent.staleAt`, derived `TaskWithCounts.orphaned`), 60 s sweeper in `awm serve` (`--stale-after` / `AWM_STALE_AFTER_MIN`, default `AGENT_STALE_AFTER_MS`, 0 disables) whose threshold also drives the claim rule (`isAgentStale` / `isTaskClaimableBy` take `staleAfterMs` and honour `staleAt`; services get it via `createServices(db, bus, { staleAfterMs })`, `agents.isStale`); takeover of orphaned tasks is `claim_task` (not `update_task assignedAgentId` as the plan predates claim-task); web `StaleChip` replaced by the `orphaned` pill. Next migration id `0003_`, next protocol 5 / plugin 0.7.0.
- needs-input: implemented 2026-10-08, commits 9da29f5 bf2589a db572a7 (+ this status commit); protocol v5, plugin 0.7.0, migration `0003_questions`. Separate `questions` table (`open | answered | cancelled`) with derived `TaskWithCounts.openQuestions` and `TaskDetail.questions`; MCP `ask_human` / `wait_for_answer` (EventBus long-poll, no transaction held, <= 120 s, aborted on client disconnect via `request.signal` -> `server.close()` in `mcp/index.ts`) / `cancel_question`; REST `GET /api/projects/:id/questions`, `POST /api/questions/:id/answer|cancel`; SSE `question.changed` (`ServerEvent.questionId`; ctx event dedupe key includes it); `done` cancels open questions (`reason: 'task_done'`); services get `questions` (created before `tasks`, which depends on it; `ctx.subscribe`). Plugin: `question.answered` added to stop-reminder `SERVER_ROWS`, reminder skipped while `openQuestions > 0`. For global-overview / desktop-notifications: react to `openQuestions` / `question.changed` (cross-cutting note 6). Next migration id `0004_`, next protocol 6 / plugin 0.8.0.
- agent-messages: implemented 2026-10-08, commits 2873fde 956beb9 b13d3d3 (+ this status commit); protocol v6, plugin 0.8.0, migration `0004_messages`. `messages` (internal `seq` AUTOINCREMENT cursor target) + `message_cursors`; services `messages` (post / read / inbox / unreadCount / listForProject / pruneRetention, created after `subtasks`) and read helpers in `services/message-queries.ts` (`visibleTo`, `unreadCountFor`, `latestUnreadFor`, `liveAgentsOf`, used by `agents.register` for `unreadMessages` + `liveAgents`); MCP `post_message` (agentId required) / `read_messages`; REST `POST /api/messages`, `GET /api/projects/:id/messages`, `GET /api/agents/:id/inbox`; SSE `message.changed`; activity `message.posted` (taskId null, so it never reaches task activity / `SERVER_ROWS`). Plugin: lib `inbox` / `isUnknownAgent` / `messagePreview`, state `inboxNotifiedId`; Stop hook combines task + inbox reasons in one block. Shared-inbox caveat dropped (per-session agents since 0.1). Web: project aside tabs Activity / Messages (`MessagesPanel`). Next migration id `0005_`, next protocol 7 / plugin 0.9.0.
- handoff-summary: implemented 2026-10-08, commits 24f9f5d 6c8d160 848d040 (+ this status commit); protocol v7, plugin 0.9.0, migration `0005_task_summary`. `tasks.summary` is plain TEXT holding JSON `TaskSummary` (not Drizzle `mode: 'json'`, so a corrupt value reads as null via `parseSummary` instead of throwing); `queryTasks` selects `getTableColumns(tasks)` minus `summary`, so lists never carry it. Helpers in `services/task-queries.ts`: `parseSummary`, `summaryOf`, `rawSummaryOf`, `recentHandoffs(db, projectId, limit)`, `dependencyHandoffs(db, taskId, limit)`; `normaliseSummary` in `services/tasks.ts`. Shared: `SummaryInput`, `TaskSummarySchema`, `HandoffBriefSchema`, `ListHandoffsQuery`, `HANDOFF_BRIEF_TEXT_MAX` (300), `REGISTER_HANDOFF_LIMIT` (3), `CLAIM_DEPENDENCY_HANDOFF_LIMIT` (5), `SUMMARY_*` limits. Beyond the plan (task-dependencies exists now): `claim_task` returns `dependencyHandoffs` (handoffs of the claimed task's `blockedBy` tasks; MCP result only, not on `TaskDetail`). MCP `update_task` adds `hint` (`HANDOFF_HINT`) when done without any summary. CLAUDE.md block steps 2/6 changed in place (no renumbering). Plugin: SessionStart reads `GET /api/projects/:id/handoffs?limit=3` (404 ignored) and lists "Open follow-ups from recent handoffs"; no new Stop reason. For export-changelog: use `TaskDetail.summary` / `task.handoff` instead of the last note. For linked-files-commits: `summary.files` already holds repo-relative paths touched per task. Next migration id `0006_`, next protocol 8 / plugin 0.10.0.
- linked-files-commits: implemented 2026-10-08, commits 9933c8a 413055e 825665e (+ this status commit); protocol v8, plugin 0.10.0, migration `0006_links`. Phase 1 only: JSON `files`/`commits` columns on tasks and subtasks (Drizzle `mode: 'json'`), `projects.repo_url`, MCP `add_links` (append; result `LinksResult`), `files`/`commits` replace on `update_task`/`update_subtask` and the PATCH routes, `POST /api/tasks/:id/links` (returns `TaskDetail`), activity `links.changed {subtaskId, added, removed}`, caps `LINK_LIMITS` (409 over 200 files / 100 commits per entity). Pure helpers in `services/links.ts` (`normalizeFile`, `normalizeCommit`, `mergeFiles`, `mergeCommits` with the SHA prefix rule, `diffLinks`, `rootPathOf`, `normalizeRepoUrl`); `taskLinksOf` in `task-queries.ts`; `queryTasks` strips `files`/`commits` like `summary`. One source of truth for files touched: a new handoff's `summary.files` are merged into the task's `files` (normalised, `links.changed` recorded before `task.handoff`, overflow beyond the cap dropped instead of failing the handoff); the handoff keeps its own snapshot. Web: `LinkList` (task page "Files & commits", subtask row "Details" with notes + links), `RepoUrlEditor` on the project page, `useAddLinks` / `useUpdateProject`. Phase 2 (git hook / `awm link-commit` / `[awm:<taskId>]` markers) deferred to claude-code-hooks/cli-task-commands. Next migration id `0007_`, next protocol 9 / plugin 0.11.0.
- project-memory: implemented 2026-10-08, commits 5cb816a 1f8e5bc 82e3b2c (+ this status commit); protocol v9, plugin 0.11.0, migration `0007_project_notes`. Separate `project_notes` table (1:1, `version` counter, `''` = cleared, author name denormalised, no FK on the agent); `projects` service `getNotes` / `getNotesShort` / `setNotes` (no new service wiring); shared `PROJECT_NOTES_MAX` (10000), `PROJECT_NOTES_SHORT_MAX` (1500), `ProjectNotesSchema`, `ProjectNotesShortSchema`, `SetProjectNotesInput`, `shortenProjectNotes` (plugin copy `shortenNotes` / `NOTES_SHORT_MAX` in lib.mjs). MCP `get_project_notes` / `set_project_notes` (20 tools now), `register_agent` `projectNotes` after `recentHandoffs`; REST `GET/PUT /api/projects/:id/notes`; activity `project.notes_updated` (taskId null; no new SSE type, `project.changed` refetches web key `['project', id, 'notes']`). Protocol text changes appended, no renumbering: CLAUDE.md block step 1 (read projectNotes) + new step 12, MCP_INSTRUCTIONS step 1 + new step 10, plugin protocol line 11. SessionStart prints `Project notes (v<n>):` + short form right after the header (before tasks). Web `ProjectNotesPanel` sits above the Activity/Messages tabs (not a tab). For task-templates / definition-of-done: per-project defaults (templates, DoD criteria) could live as separate tables like this one; do not overload notes text. Next migration id `0008_`, next protocol 10 / plugin 0.12.0.
- task-templates: implemented 2026-10-08, commits 53a080f 581cb00 26909b1 (+ this status commit); protocol v10, plugin 0.12.0, migration `0008_task_templates`. Separate `task_templates` table (`name` COLLATE NOCASE + unique `(project_id, name)`, `subtasks` JSON `string[]`, FK cascade); `templates` service (created before `tasks`, which depends on it; `mustGetByName` NotFound message lists the available names) and read helper `templateNamesOf` in `services/task-queries.ts` (used by `agents.register`). Shared: `TemplateName`, `TemplateSteps`, `TEMPLATE_STEPS_MAX` (50), `TEMPLATE_NAMES_SHOWN_MAX` (10; plugin copy `TEMPLATE_NAMES_MAX` + `templatesLine` in lib.mjs), `TaskTemplateSchema`, `Create/Update/SetTemplateInput`, `CreateTaskInput.template`. `create_task` / `POST /api/tasks` `template` appends steps after explicit subtasks (snapshot; `task.created` payload `template`); MCP `list_templates` / `set_template` (upsert by name, stored name keeps its case) / `delete_template` (23 tools); `register_agent` `templates` after `projectNotes`; REST `GET/POST /api/projects/:id/templates`, `PATCH/DELETE /api/templates/:id`; activity `template.created/updated/deleted` (taskId null); SSE `template.changed` -> web key `['templates', projectId]`. Protocol text extended in place (no renumbering): CLAUDE.md block / MCP_INSTRUCTIONS / README step 2, plugin protocol line 2; SessionStart adds `Templates: ...` right before the protocol reminder (after inbox/mismatch). Web: `TemplatesModal` ("Templates" button next to "New task"), Template select + step preview in `NewTaskForm`. For definition-of-done: per-project DoD criteria could follow the same pattern (own table + `register_agent` field + SessionStart line); templates carry only step titles, so a DoD checklist should not be modelled as template steps. For filters-search: templates are not linked to tasks (only the `task.created` payload has the name), so "filter by template" would need a `tasks.template_name` column. Next migration id `0009_`, next protocol 11 / plugin 0.13.0.
- definition-of-done: implemented 2026-10-08, commits b148e2b e6e0a1c 576c13b (+ this status commit); protocol v11, plugin 0.13.0, migration `0009_definition_of_done`. `projects.definition_of_done` (JSON `DodItem[]`, Drizzle `mode: 'json'`) and `tasks.dod_check` (JSON `DodCheck` snapshot; on `TaskWithCounts` lists too, unlike summary/links). Shared: `MAX_DOD_ITEMS` (20), `DOD_ITEM_TEXT_MAX` (200), `DodItemSchema`, `DodCheckSchema`, `DodTextsInput` (unique case-insensitive refine), `dodSummary`, `UpdateProjectInput.definitionOfDone`, `UpdateTaskInput.dodConfirmed`, `RegisterAgentResult.definitionOfDone` (after `templates`). Server: `buildDefinitionOfDone` (id reuse by identical text) in `services/projects.ts`; `assertKnownDodIds` / `dodCheckOf` in `services/tasks.ts` (DoD branch inside the existing `tasks.update` transaction; `create` with `status: done` also snapshots, beyond the plan); MCP `dodWarning(check)` in `mcp/tools.ts`, `get_task` adds `definitionOfDone`; no new tools (still 23), no new activity/SSE types. Protocol text extended in place (step 7 of CLAUDE.md block / MCP_INSTRUCTIONS / README, plugin protocol line 7). Plugin: `dodLines` in lib.mjs, SessionStart prints the DoD lines right after the Templates line (from the `/api/projects` row, no extra request). Web: `DefinitionOfDoneCard` (project page, under the header), `DodChip`, `DodSection` on TaskPage, timeline suffix. For filters-search: "done with unconfirmed DoD" is derivable from `TaskWithCounts.dodCheck` via `dodSummary` (no column); `project.updated` now lists changed fields in the UI. For archiving: archived tasks keep `dod_check`; nothing in DoD depends on visibility. Next migration id `0010_`, next protocol 12 / plugin 0.14.0.
