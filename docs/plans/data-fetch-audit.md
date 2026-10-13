# Audit: data fetched vs. data used, per screen

Date: 2026-10-13. Task: AWM-304. Read-only audit of `packages/web/src`; nothing was changed in the code.

Summary. Every screen of the web UI was audited for the REST/WS data it loads on mount and for the fields its components actually read. Real payload sizes were measured against the local board (project AgentWorkingManager, 269 tasks). By field count, **51-79 % of the leaf fields** are unused on most screens (Metrics 15 %, Notes 23 %, Sprints 27 %). By bytes, the waste is higher, because the heaviest fields are unused: `description` on task rows (25-61 % of a task page, 48 % of the full list) is never rendered, and `assignedAgent` (15-23 %) is a full 14-field Agent of which 3 fields are read. Typical mounts: **Board ~54 % of bytes unused (up to 69 %), List ~63 %, Overview ~63 %, TaskPage ~91 %**. The TaskPage figure comes from one call: `useTasks` downloads the full 583 KB project task list to fill pickers that need id, title, status and parentId. Weighted by bytes over a typical visit (shell, Board, List, TaskPage, Overview: ~1.31 MB on mount), **about 74 % of the downloaded bytes are not used (honest range 60-78 %)**. Refetch amplification makes it worse: one `task.changed` re-downloads ~250 KB on an open Board, and one subtask click re-downloads ~600 KB per open task tab. The biggest saving with no contract change: switch the five `useTasks` callers to the existing task index (-512 KB per TaskPage mount and per event). The biggest one that does need a contract change: a slim list DTO (-40 to -58 % of every task list).

## 1. Method

**Field verdicts.** Five read-only audits (inventory, shell + global pages, Board/List, project tabs, TaskPage) took each query hook mounted by a screen and followed the response into the consuming components and `lib/*` helpers by grep: props, render, sort/filter/group, DnD, a11y labels, links, cache joins. A field is **used** (U) if a component on that screen reads it, and **W** if only a mutation body built from the cached item reads it (counted as used). Everything else is **unused** (N). Counting is per item at leaf level: `assignedAgent` counts as 14 leaves, not 1. One exception: the project-tabs audit counted top-level keys for flat lists (`TaskWithCounts` = 37 keys) and leaves only for aggregates.

**Field %** for a screen = unused leaves / all leaves, summed over the hooks that screen mounts, each hook counted once per item shape. It ignores how many items there are and how large they are.

**Bytes.** A fieldbytes script fetched each endpoint from `http://localhost:4000` and attributed the serialised bytes of every item field (key plus value) to that field, both top-level and for selected nested lists. Dataset: 4 projects, 269 live tasks, 36 agents (34 in this project), 15 milestones, 0 sprints, views, webhooks or relations, and 0 open questions. `GET /tasks/:id` was measured with and without the web's `?includeDeleted=true&activityLimit=0`; the web numbers below use the variant the web actually sends. KB = 1,000 bytes throughout.

**Byte %** = (bytes of unused fields + the unused share of partly used objects) / total response bytes. Approximations:

- `assignedAgent` is weighted by its measured nested-field bytes (list page, 49 agents), not by field count. Card/row usage (name, lastSeenAt, staleAt) leaves **70.7 %** of its bytes unused (field count would give 11/14 = 78.6 %, used for the upper bound). For a name-only reader (Graph) it is 92.2 %. The same shares are applied to other endpoints that embed the same Agent.
- Small objects such as `subtaskCounts`, `taskCounts` and throughput, when partly used, are split by leaf count.
- `dodCheck` / `gateCheck` are mostly `null` here (~16 B per row), so their unused sub-fields are ignored (counted as used).
- JSON punctuation and envelopes are attributed to no field, so they count as used. This understates the waste slightly.
- Endpoints without a measurement (labels, fields, me, notification feed, project, push, forecasts, decisions, notes, settings sections) are left out of both the numerator and the denominator. For them only the field % is given.
- The Board fetches 20 rows per column (`BOARD_COLUMN_PAGE`, `lib/tasks/taskPages.ts:7`), but the columns were measured with `limit=50`. Todo (33 rows) and done (50 rows) are scaled linearly to 20 rows. In-progress (14 rows) is taken as measured. The blocked and in_review columns were not measured. The List's activity panel uses `limit=5` but was measured at 50 rows, so it is scaled to ~2.7 KB.

**Caveats.**

- The same hook gets a different percentage on each screen. `GET /api/projects` is 44 % unused on Projects and 93 % on Overview, and `useOverview` is 59 % / 89 % / 82 % unused on Overview / Inbox / Agents.
- Counts are approximate for nested lists (gate results, review findings, decision bodies).
- Leaf counts for `TaskWithCounts` differ between audits: 72 leaves (Board/List, which counts dodCheck/gateCheck/labels sub-fields), 54 leaves (shell), 37 keys (tabs). Each screen quotes its own audit. Where two audits disagree on a verdict, the more conservative one is used.
- With `features.wsReads`, plain GETs travel over the WebSocket RPC (`api/client.ts:68`, `lib/live/rpc.ts:74`) with the same JSON body as REST, so the REST measurements apply to WS reads too.
- Sizes are for this board. They grow linearly with tasks, agents and projects.

## 2. Per-screen summary

"Bytes on mount" counts only measured endpoints ("n/m" = not measured). Shell and ProjectLayout requests are shared and are not repeated in the rows below them.

| Screen | Requests on mount | Heaviest query | Bytes on mount (measured, approx) | % fields unused | % bytes unused |
|---|---|---|---|---|---|
| Shell (always) | 7 (projects, agents, me, unread feed, push, raw meta, raw notifier) + views on project routes | `GET /api/agents` 12.3 KB | 16.7 KB (+ me, feed, push n/m) | 72 % | 83 % |
| ProjectLayout (every project tab) | 3 (project, project agents, views) | `GET /projects/:id/agents` 11.6 KB | 11.6 KB (+ project n/m) | 68 % | 63 % |
| Projects | 0 new (projects, agents shared with shell) | `GET /api/agents` 12.3 KB | 16.6 KB | 54 % | 62 % |
| Overview | 1 + N questions + N review-settings (here 1 + 0 + 4) | `GET /api/overview` 188 KB | 193 KB | 71 % | 63 % |
| Inbox | 1 + N questions (answered tab: every project) | `GET /api/overview` 188 KB | 205 KB | 78 % | 72 % |
| Agents | 3 + N questions | `GET /api/overview` 188 KB | 205 KB | 68 % | 63 % |
| Users | 4 (+2 polled every 10 s for admins) | `GET /api/projects` 4.3 KB | 4.6 KB (+ invites, mail n/m) | 55 % | 92 % (tiny) |
| NotificationSettings | 2 (+ shared me, projects, push) | `GET /api/projects` 4.3 KB | 4.4 KB (+ settings n/m) | 79 % | 95 % (tiny) |
| Board | 12 (13 with in_review) + 3 layout | `GET /tasks/index` 71.5 KB (columns ~108 KB together) | 249 KB (+ labels, fields n/m) | 64 % (51 % without trash) | 54 % (69 % default view mode) |
| List | 9 + 3 layout | `GET /tasks/page?limit=50` 79.1 KB | 223 KB | 65 % (51 % without trash) | 63 % (65 % upper) |
| Graph | 3 + 3 layout | `GET /tasks` (full) 583 KB | 592 KB | 69 % (top-level keys) | 88 % |
| Milestones | 1 + up to 10 forecasts + 3 layout | forecasts (n/m), page ~5.4 KB | ~5.4 KB (+ forecasts n/m) | 47 % | >= 20 % (forecasts n/m) |
| Sprints | 1 + 3 layout | `GET /sprints` (empty here) | ~0 KB | 27 % | n/a (no sprints) |
| Timeline | 2 + 3 layout, polled 60 s | `GET /tasks?includeArchived=true` >= 583 KB | >= 771 KB | 64 % | 73 % |
| Metrics | 1 + 3 layout, polled 60 s | `GET /metrics` 244 KB | 244 KB | 15 % | >= 5 % |
| Notes | 3 + 3 layout | `GET /messages` 24 KB | 24 KB (+ notes, decisions n/m) | 23 % | 9 % (messages only) |
| Settings | ~16 + 3 layout | `GET /trash` 61 KB | 66 KB (+ 9 sections n/m) | 54 % (40 % without trash) | 99 % of measured |
| TaskPage | 12 always + up to 3 conditional | `GET /tasks` (full) 583 KB | 607 KB | 38 % (23 % without `useTasks`) | 91 % |

## 3. Per-screen notes

Paths are relative to `packages/web/src`. Line numbers come from the audits.

### Shell (always mounted)

- Mount: `useProjects`, `useAgents`, `useMe`, `useNotificationFeed({unread:true})`, `usePushConfig`, `useViews` on project routes (`AppShell.tsx:27-51`). There are also two raw fetches: `GET /api/meta` (`useLiveUpdates.ts:38-45`) and the notifier's `GET /api/me/notifications?unread=1&limit=20` (`useNotifications.ts:98-135`). Lazy: the palette's `useSearch` and its task-actions step, which loads `useTask`, `useProject`, `useMilestones` and `useLabels` for 3 of 78 detail fields (`TaskActionsView.tsx:86-89`).
- By bytes: `/api/agents` is 80 % unused. It is all agents of all projects, used only for "N live" (lastSeenAt, staleAt, `AppShell.tsx:30,47`). `/api/projects` is 92 % unused (sidebar name, lock badge, question dot). The `gates` field alone is 38 % of that payload.
- Anti-patterns: the unread feed downloads 50 rows of 15 fields to read `unreadCount` (`AppShell.tsx:45`, `FEED_PAGE = 50`). One `notification.changed` refetches that feed and the uncached notifier list (`useNotifications.ts:133-135`). `['projects']` is invalidated by every task/question/project event (`invalidate.ts:13-14,25-26,53-54`), so every claim anywhere refetches it in every tab.

### ProjectLayout (every project tab)

- Mount: `useProject`, `useProjectAgents`, `useViews` (`ProjectLayout.tsx:27-34`). Lazy: the New task dialog. It calls `useTasks(projectId)`, the full list (94 % unused: id, title, status for "Blocked by", `NewTaskForm.tsx:51,118`), plus templates, milestones, labels and fields.
- Project agents are 63 % unused by bytes. The presence pill renders only on Board and List (`ACTION_TABS`, `ProjectLayout.tsx:21`), but the request runs on all 9 tabs. It is also a second copy of what the shell's `useAgents` already holds.

### Projects

- No new requests. `useProjects` uses 15 of 27 fields here (the cards show counts and roots), `useAgents` 4 of 14. 62 % of the bytes are unused, mostly `gates` and the agent bookkeeping fields. `lastActiveAt` is assembled client-side from `updatedAt` and agent `lastSeenAt` (`agents.ts:115-119`).

### Overview

- Mount: `useOverview` (`OverviewPage.tsx:25`), `useQuestionsAcross('open')` (fan-out, `questions.ts:55-76`), `useProjects` (ids/names, 96 % unused by bytes), and `useReviewSettings` once per project (`ReviewCard.tsx:18`, 91 % of fields unused).
- By bytes: `overview.tasks[]` is 97 % of the 188 KB, and 38 of its 54 leaves are unused: createdAt/updatedAt, criteriaCounts, childCounts, milestoneId, actualMinutes, externalRef, and 11 of 14 agent fields. That puts **118 KB (63 %) unused** on this screen.
- Anti-patterns: N+1 review-settings requests feed a card that renders nothing for projects without findings (`ReviewCard.tsx:20`). `['overview']` is invalidated by six event types (`invalidate.ts:16,47,58,64,86,146`). `overview.agents` is a third copy of agent data.

### Inbox

- Mount: `useQuestionsAcross(tab)` (17 of 18 fields used: the one efficient query), `useOverview`, `useProjects`, `useAgents`, the unread feed, `useMe` (`InboxPage.tsx:30-43`). Lazy: `QuestionDetail` and `ReviewDetail` call `useTask`, the full TaskDetail, for 5-8 of 78 fields (`QuestionDetail.tsx:49`, `ReviewDetail.tsx:15`).
- By bytes: the overview is fetched for an id-to-title map and the in-review list, with 9 of 82 fields used. That is 136 KB of 188 KB unused (72 %).
- Anti-patterns: the answered tab fans out to every project, unpaged (`questions.ts:58`). Those lists live under `['questions', pid]`, so unrelated `task.changed` events refetch them (`invalidate.ts:46`). On the review tab the question fan-out still runs (`InboxPage.tsx:39`).

### Agents

- Mount: `useAgents({includeRemoved})` (0 % unused), `useProjects` (names only, while `overview.agents` already has `projectName`), `useOverview` (current task per agent plus the orphan list; 66 % of bytes unused), `useQuestionsAcross('open')`, and `useWorkers({includeStopped:true})` (45 % unused; it requests even when the list renders nothing, `WorkersSection.tsx:45`).
- Anti-pattern: four overlapping sources for one table. One agent event refetches the global list, the removed-included list, workers and overview, because they all sit under the `['agents']` prefix (`api/keys.ts:36,55-61`).

### Users

- Mount: `useUsers`, `useMemberships`, `useMe`, and `InvitesSection` (`useInvites`, `useProjects` for an admin-only dropdown that is mounted for everyone, `useEmailFeature` → `/api/meta`). For admins, `MailPanel` also polls `/api/mail` and `/api/mail/deliveries` every 10 s (`mail.ts:8,16`). It fetches `nextBefore` and then drops it.
- The bytes are tiny (4.6 KB). The waste % is dominated by `/api/projects` for 2 of 27 fields.

### NotificationSettings

- Mount: `useMe` (1 of 11 fields), `useNotificationSettings` (17 % unused), `useProjects` for the names of overridden projects (2 of 27), `useServerFeatures` twice (deduped), `usePushConfig`. Again tiny in bytes, with `/api/projects` dominating. This is the second `/api/meta` path.

### Board

- Mount (`hooks/useProjectTasks.ts:61-111`, `BoardPage.tsx:83-86`): `useFields`, `useTaskIndex`, 4 column `useTaskPages`, plus a 5th (in_review) that waits on the index's `counts.in_review` (a waterfall, `useProjectTasks.ts:92-97`). Also `useMilestones`, `useLabels`, `useTrash`, `useSprints`, `useProjectQuestions(open)` and `useWorkers({projectId})`.
- Cards (72 leaves, 48 used): `description` is never rendered (`ChipTask = Omit<TaskWithCounts,'description'|'notes'>`, `TaskChips.tsx:30`). It is 51 % / 61 % / 25 % of the todo / in-progress / done column bytes. `assignedAgent` uses 3 of 14 fields. Also unused: number, position, createdAt, deletedAt, sprintId. In total **~61 % of the column bytes are unused**.
- The trash is fetched in full (61 KB) only for a badge count (`useProjectTasks.ts:111`, `lib/tasks/trash.ts`), so 100 % of it is waste.
- The index has 10 entry fields + 9 counts and is all used in some mode. In the default view (no swimlanes, WIP limit off) only id, title, status and parentId are read, which leaves 51 % of its 71 KB unused. That gives the 54 % → 69 % range.
- Side lists: milestones are 84 % unused by bytes (id, name and 2 counts read). Sprints, labels and fields are 35-62 % unused by field count. Workers are 86 % unused (a full Agent per worker for a phase chip).
- Anti-patterns: one `task.changed` refetches the 4-5 columns, the index, milestones, sprints, labels, questions and trash. That is **~11 requests, ~250 KB here** (`invalidate.ts:23-52`), and infinite queries refetch every loaded page in sequence. `agent.changed` fires on agent heartbeats (throttled per agent, `services/agents.ts:155`) and invalidates `tasks(pid)`, so each one re-downloads the columns and the index (~180 KB) to move a dot's `lastSeenAt`.

### List

- Mount: the same `useProjectTasks` set with one `useTaskPages` (50 rows), plus `useSprints`, `useProjectQuestions(open)` and `useProjectActivity` (aside, `ProjectActivityPanel.tsx:21`). The field usage of the activity panel was not audited, so it is counted as used.
- Rows (72 leaves, 47 used): description (25.4 % of bytes) and 70.7 % of `assignedAgent` (16.4 %) are unused, along with number, position, createdAt, deletedAt, sprintId and assignedAgentId. **50 % of the page bytes are unused.** Done rows never draw the agent dot, so even lastSeenAt/staleAt go unused there (not counted).
- The index is 45 % unused by bytes. The List reads id, title, status, parentId and the counts. `sprintId` is in the measured payload but in no audit's field list, so it is counted as used: 51 % if it is counted as unused.
- Pickers are mostly unused: milestones 85 % (89 % of bytes), sprints 85 % and labels 71 % by field count. They are all refetched on every task event.

### Graph

- Mount: `useTasks(project.id, milestone?)` (`GraphPage.tsx:43`), the full unpaged list. Also `useMilestones` (a dropdown of id and name) and `useTaskRelations`.
- 10 of 37 keys are used (id, projectId, title, status, key, openQuestions, orphaned, `assignedAgent.name`, blockedBy, position). **88 % of the 583 KB is unused**: description 48 %, and 92 % of `assignedAgent`. Done tasks are fetched although hidden by default. Relations are fetched for the whole project even when a milestone filter is on (`graphLayout.ts:107`).
- Anti-pattern: list and relations both sit under `['tasks', pid]`, so every subtask tick refetches both (`invalidate.ts:59-67`).

### Milestones

- Mount: `useMilestonesPage` (10 per page) plus one `useMilestoneForecast` per due-dated milestone with open work, up to 10 (`MilestoneRiskChip.tsx:12`). Lazy: `useMilestoneTasks` (84 % unused) and the burn-down, which shares the forecast key.
- The page itself is lean: 19.5 % of bytes unused (projectId, createdAt, updatedAt). The forecast chip uses 5 of 11 fields, and the two unused arrays (`points`, `ideal`) are the bulk of the payload, but forecasts were not measured. `task.changed` invalidates the `['milestones', pid]` prefix, which recomputes the page and every forecast (`keys.ts:79-81`).

### Sprints

- Mount: `useSprints`, 27 % unused (startedAt, createdAt, updatedAt, four `completedStats` fields). Planning mode loads the whole open, unsprinted backlog plus the selected sprint as full `TaskWithCounts` for 9 row fields (76 % unused, `SprintPlanning.tsx:48-49`). The project has no sprints, so there are no bytes to measure.

### Timeline

- Mount: `useTimeline` (polled 60 s, `timeline.ts:15`; only `projectId` and `lanes[].live` unused, 2.8 % of 187 KB) and `useTasks(pid,{includeArchived:true})` (`TimelinePage.tsx:30`), which only builds `Map(id → title)` (`:35`). By bytes that list is 95.5 % unused. It was measured without archived tasks, so 583 KB is a lower bound.
- The timeline is also invalidated by every `activity.added` and `agent.changed` (`invalidate.ts:72-73,148-149`). The time-travel preview lives under `['tasks', pid]` (`keys.ts:21`).

### Metrics

- Mount: `useProjectMetrics` (polled 60 s, `metrics.ts:26`), 85 leaves with 72 used. The measured unused bytes are tasks[].status, tasks[].lastActivityAt, projectId, from and to: 12 KB = 5 %. That is a lower bound, because the estimate-group fields were not itemised.
- Anti-patterns: expanding one row fires a second full `?includeSubtasks=true` aggregate, 90 % unused (`TimeInStatusCard.tsx:20`). `tasks[]` is unbounded while 5 rows render until "Show all". The 244 KB aggregate is re-downloaded on every `activity.added`, at up to ~1/s during agent work, on top of the 60 s poll.

### Notes

- Mount: `useProjectNotes` (20 % unused), `useDecisions` (24 %, one request shared by two panels), `useProjectMessages` (22 %; 9.4 % of 24 KB). Lazy: `DecisionForm` loads `useTasks(projectId)` for a linked-task select of id and title (95 % unused, `DecisionForm.tsx:50`).
- Invalidation here is already well targeted. The only issue is decision `context` / `consequences` shipped for rows that are collapsed.

### Settings

- All 19 sections mount at once (`SettingsPage.tsx`), so ~16 requests fire although a visit usually touches one section.
- By bytes: `useTrash` (61 KB) and `useProjects` (all projects) are fetched for two numbers, `.length` and `archivedCount` (`DataSection.tsx:29-36`). `useFreshGithubStatus` forces two refetches of a `staleTime: Infinity` query (`useFreshGithubStatus.ts:12-14`). `RecentDeliveries` fetches 50 rows to show 3 (`RecentDeliveries.tsx:16,21`).
- The per-section DTOs are mostly lean (17-43 % unused), and they are small.

### TaskPage

- Mount: `useTask` (`?includeDeleted=true&activityLimit=0`; 13.3 KB for a 13-subtask task, ~2.7 KB derived for a small one). `TaskDetail` adds project, milestones, sprints, labels, fields and **`useTasks(task.projectId)`, the full list**. Children add watchers, activity (5 per page), worker runs, decisions, note versions (eager, only for a "N versions" label, `NotesSection.tsx:28`), GitHub status and mentionables.
- TaskDetail is lean: 51 of 61 top-level fields used. 12 % of its bytes are unused (subtask timestamps and position, number, prCount/prState/prChecks, effort, hasNotes). `activity` is always `[]` because the web sends `activityLimit=0`. The full list is the problem: 4 of 37 keys are used, so **94 % of 583 KB is unused**, and it accounts for 96 % of the page's bytes.
- Anti-patterns: one subtask status change refetches the detail, watchers, activity pages, worker runs, note versions and the full list. That is **7 requests (~600 KB) per open task tab, 13-15 when the parent task is promoted**. `['task', id]` is a prefix of watchers, activity, comments and worker runs (B2 in the TaskPage audit).

## 4. Cross-cutting findings

1. **Unpaged `useTasks` full list** (`api/queries/tasks.ts:39`; 583 KB, 269 tasks). Its callers are TaskDetail (pickers: id, title, status, parentId), NewTaskForm (id, title, status), GraphPage (10 keys), TimelinePage (id, title) and DecisionForm (id, title). Four of the five need only fields that `GET /tasks/index` (71 KB) already returns. The list is invalidated by task, subtask, question, agent, sprint and project events.
2. **`assignedAgent` is a full Agent on every row**: 15 % of the full list, 23 % of a list page, 5 % of overview tasks. Cards read name, lastSeenAt and staleAt, which leaves 70.7 % of its bytes unused. The same agent is repeated in every row it owns.
3. **`description` on list rows is never rendered** on Board, List, Graph, Timeline, Trash or the pickers. It is 47.8 % of the full list, 25.4-61.1 % of a task page, and unbounded in size. Only MCP truncates it (300 chars). `OverviewTask` already omits it, which shows the pattern works.
4. **List endpoints fetched for a count:** trash (61 KB for `.length`, on Board, List and Settings), `/api/projects` for `archivedCount` (Settings), the notification feed (50 rows for `unreadCount`, shell), `/api/agents` (all agents for "N live", shell).
5. **Per-project fan-outs:** `useQuestionsAcross` (Overview, Inbox, Agents; the answered tab requests every project), ReviewCard `review-settings` (one per project), milestone forecasts (up to 10 per Milestones page).
6. **Key-prefix collisions drive refetch amplification** (`api/invalidate.ts`, `api/keys.ts`):
   - `['tasks', pid]` covers the full list, filtered lists, column/list pages, index, relations, time-travel, sprint-plan and milestone task lists.
   - `['agents']` covers agentsFor, with-removed and workers.
   - `['milestones', pid]` covers the page and every forecast.
   - `['task']` (on `label.changed`) covers every open task page, and `['task', id]` covers watchers, activity, comments and worker runs.
   - The batcher only dedupes and flushes after 150 ms of quiet or at most 1 s, so under steady agent work this is ~1 refetch wave per second.
   - Measured cost per wave: ~11 requests / ~250 KB per `task.changed` on Board, ~7 requests / ~600 KB per subtask change per task tab, ~180 KB per heartbeat-driven `agent.changed` on Board.
7. **The 5 s `staleTime` and default `refetchOnMount` re-run everything on each tab switch** (`App.tsx:46-47`, `refetchOnWindowFocus: true`), although the WebSocket already invalidates on change and `onResync` refetches everything after a reconnect. A Board ↔ List switch re-downloads ~220-250 KB.
8. **Polling on top of WS:** Metrics 60 s (244 KB/min), Timeline 60 s (187 KB/min), admin mail 10 s. Metrics and Timeline are also invalidated by every `activity.added`.
9. **`/api/meta` is fetched by three paths:** raw in `useLiveUpdates.ts:38-45`, plus `useServerFeatures` (`meta.ts:13`) and `useEmailFeature` (`invites.ts:54`). The last two share `keys.meta()` but use different parsers and staleTimes. Small in bytes, but inconsistent.
10. **Dead code and dead fields:** `useReviewReport` (`api/queries/review.ts:10`) has no caller. `TaskDetail.activity` is always `[]` for the web (`activityLimit=0`, while ActivityCard pages activity on its own), yet it is in the type. It is still meaningful for REST/MCP callers that use the default limit of 50.

## 5. Recommendations

Ordered by estimated bytes saved per effort. **Web-only** = no API or contract change. **Server+contract** = shared zod schema + server + `docs/CONTRACT.md`. None needs a DB migration. The expand/contract rule still applies to the API during a blue/green switch, because a page loaded from the old colour can call the new one. New params and fields must therefore be optional and additive, and old response shapes must stay valid until a later contract step.

| # | Change | Kind | Affected files | Expected saving (this board) | Risk |
|---|---|---|---|---|---|
| 1 | Replace `useTasks` with `useTaskIndex` in TaskDetail pickers, NewTaskForm, DecisionForm and TimelinePage (`includeArchived` variant) | web-only, S | `components/task/TaskDetail/TaskDetail.tsx`, `NewTaskForm.tsx`, `DecisionForm.tsx`, `TimelinePage.tsx`, picker helpers | -512 KB per TaskPage mount and per event wave (607 → ~95 KB, -84 %); Timeline >= -512 KB. The index key is shared with Board/List, so often 0 requests | Low. Check that pickers want the index's archived/deleted semantics (the index excludes archived by default, like `/tasks`) |
| 2 | Targeted invalidation: split key roots (`taskIndex`, `taskPages`, `taskList`, `relations`, `timeTravel` no longer under `['tasks', pid]`; separate `agents` / `workers` / `milestoneForecast`); `subtask.changed` must not touch the index or relations; `label.changed` only the affected open task; `agent.changed` patches `lastSeenAt`/`staleAt` in cached rows (`setQueriesData`) instead of invalidating `tasks(pid)` | web-only, M (server additive if the `agent.changed` payload lacks the timestamps) | `api/keys.ts`, `api/invalidate.ts`, `api/queries/invalidation.ts`, `api/queries/agents.ts:107,157` | Board: ~180 KB per heartbeat → 0; `task.changed` ~250 KB → only the affected column + index. TaskPage: per subtask change, 600 KB → detail only (~13 KB) once #1 lands | Medium: stale data if a key is missed. Keep `onResync` invalidate-all, and add tests on `keysForEvent` |
| 3 | Slim list DTO: `view=card` on `/tasks`, `/tasks/page` and `/trash`. Drop `description`; replace `assignedAgent` with `{id, name, lastSeenAt, staleAt}`. Alternative: drop it and join with the agents cache (ProjectLayout already loads project agents, but removed agents of done rows would be missing) | server+contract, M | `packages/shared/src/index.ts` (new `TaskListItemSchema`), `packages/server/src/services/task-queries.ts:1030-1072`, `http/tasks.ts`, `api/queries/tasks.ts`, `docs/CONTRACT.md` | List page -32 KB (-40.5 %), Board columns -60 KB (-55.3 %), full list -336 KB (-57.6 %), trash rows similar | Medium. Expand: an optional param, default unchanged. Contract (making slim the default) only after checking CLI, MCP and external REST users. Typed via a separate schema, not `Partial<>` |
| 4 | Trash and archived counts without lists: add `counts.trashed` to `TaskIndex.counts` (additive); `useTrash` enabled only while the trash view is open; Settings DataSection reads index `counts.archived` / `trashed` instead of `useProjects` + `useTrash` | server additive + web, S | `useProjectTasks.ts:111`, `lib/tasks/trash.ts`, `DataSection.tsx:29-36`, shared `TaskIndex`, `docs/CONTRACT.md` | -61 KB per Board/List/Settings mount and per task/subtask event; -4.3 KB and one invalidation target on Settings | Low (additive field) |
| 5 | Longer `staleTime` for WS-covered queries while the socket is up (e.g. 5 min, or Infinity with `onResync`); `refetchOnWindowFocus` only after a disconnect | web-only, S | `App.tsx:46-47`, `hooks/useLiveUpdates.ts` | A whole screen mount per tab switch: ~220-250 KB for Board/List, ~190 KB Overview | Medium: depends on WS delivery. Keep the polled and un-evented keys (mail, github, users) as they are |
| 6 | Graph view: `view=graph` (id, key, title, status, position, blockedBy, openQuestions, orphaned, assigneeName, projectId), or the card view of #3 | server+contract, S after #3 | `GraphPage.tsx:43`, server task queries, shared schema | -516 KB (-88 %) of the Graph mount and of every refetch; about -180 KB more than #3 alone | Low (additive param) |
| 7 | Slim overview: `OverviewTask` reduced to the union used by Overview, Inbox and Agents (id, projectId, projectName, title, status, assignedAgentId, openQuestions, orphaned, updatedAt, subtaskCounts, agent name/lastSeenAt/staleAt). A per-agent `currentTaskId` on agents and a cross-project id → title index for the Inbox | server+contract, M | shared `Overview`, server overview service, `OverviewPage`, `InboxPage`, `AgentsPage` | ~-110 KB (-58 %) per Overview/Inbox/Agents mount and per overview refetch (six event types) | Medium: the shape change needs expand (`view=`) first |
| 8 | Lazy Settings sections: mount a section's queries when it scrolls into view or is anchor-targeted | web-only, S | `pages/project/SettingsPage/SettingsPage.tsx`, `components/settings/*` | ~16 → 2-4 requests per visit; ~66 KB measured (mostly the trash; overlaps #4) | Low |
| 9 | Metrics and Timeline: drop the 60 s poll while WS is connected, and throttle their `activity.added` invalidation (e.g. at most once per 30 s); per-task subtask metrics endpoint instead of the second full aggregate | web-only (poll/throttle) + server (subtask endpoint) | `api/queries/metrics.ts:26`, `timeline.ts:15`, `api/invalidate.ts:72-73`, `TimeInStatusCard.tsx:20` | 244 KB/min (Metrics) and 187 KB/min (Timeline) of polling, plus up to ~1 refetch/s during agent work; ~90 % of the detail query | Low. The timeline "now" line can move client-side |
| 10 | Fold the forecast summary into `milestones/page` items (`forecast: {etaDate, risk, uncertain}`; `MilestoneForecastSummary` already exists server-side for MCP and overview) | server additive, S | shared `MilestonesPage`, server milestones service, `MilestoneRiskChip.tsx:12` | -up to 10 requests per Milestones mount and per `task.changed` (bytes n/m; the `points`/`ideal` series are the bulk) | Low |
| 11 | Replace fan-outs: `GET /api/questions?status=` (cross-project, paged) and an `overview.reviewFindings` summary | server additive, M | `api/queries/questions.ts:55-76`, `ReviewCard.tsx:18`, server routes, `docs/CONTRACT.md` | N requests → 1 on Overview, Inbox and Agents (bytes small here; scales with projects) | Low |
| 12 | Count-only reads in the shell: unread count via `limit=1` (if `unreadCount` does not depend on `limit`) or a count endpoint; a "live agents" count instead of all agents | web-only (limit) / server additive (counts) | `AppShell.tsx:30,45-47`, `api/queries/notifications.ts:14` | Feed: 50 rows → 1 per notification event (n/m); agents: -10 KB per agent event | Low |
| 13 | Housekeeping: one `meta` query with one parser for all three paths; delete `useReviewReport`; lazy note-versions count (or `noteVersionsTotal` in TaskDetail); one `useFreshGithubStatus` refetch per Settings visit; document `TaskDetail.activity` as empty for `activityLimit=0` | web-only (+ docs) | `useLiveUpdates.ts:38`, `meta.ts:13`, `invites.ts:54`, `review.ts:10`, `NotesSection.tsx:28`, `useFreshGithubStatus.ts:12` | Small in bytes, 1-3 requests per screen | Very low |

On `?fields=` vs. named views: a free-form `?fields=` projection is flexible, but every combination needs runtime validation against a zod schema, the TS result type is no longer static, and React Query keys fragment by field list. A small set of named views (`card`, `graph`, plus the existing `index`) has its own shared schemas, keeps one contract entry per view in `docs/CONTRACT.md`, and covers every consumer found in this audit. Recommendation: named views.

Combined effect (rough, not additive with full precision): #1 + #3 + #4 cut a typical Board + List + TaskPage + Overview visit from ~1.31 MB to ~0.58 MB on mount (-512 KB task list, -92 KB slim rows, -122 KB trash twice). #2 + #5 remove most of the repeat traffic, which over a working session is larger than the mount traffic.

## 6. Overall estimate

Typical visit = shell once, ProjectLayout for Board and List, then Board, List, TaskPage (13-subtask task) and Overview, each mounted once (with the 5 s staleTime, each mount refetches anyway). Only measured endpoints are counted.

| Scope | Bytes on mount | Unused (conservative) | Unused (upper) |
|---|---|---|---|
| Board | 249 KB | 134 KB = 53.8 % | 171 KB = 68.7 % (index default mode, agent by field count) |
| List | 223 KB | 140 KB = 62.9 % | 146 KB = 65.4 % (+ `sprintId`, agent by field count) |
| TaskPage | 607 KB | 550 KB = 90.6 % | 90.6 % |
| Overview | 193 KB | 122 KB = 63.4 % | 63.8 % |
| Shell + 2 × ProjectLayout | 40 KB | 28 KB = 71 % | 71 % |
| **Visit total** | **1,311 KB** | **975 KB = 74.3 %** | **1,018 KB = 77.7 %** |
| Visit without TaskPage | 704 KB | 425 KB = 60.3 % | 468 KB = 66.5 % |

Honest range: **60-78 % of downloaded bytes are not used**. The low end applies if a visit skips the task page, or once the full-list call there is fixed. The high end counts the board's default view mode and weights the agent object by field count. Excluded: the unmeasured endpoints (labels, fields, me, feed, forecasts, decisions) and the refetch traffic. Refetch waves repeat the same waste on every event, so over a session the share of wasted bytes is about the same, while the absolute amount is many times the mount figure.

## Appendix: per-field bytes, top 6 endpoints

Measured on 2026-10-13 against `localhost:4000`, project AgentWorkingManager. Top ~12 fields per endpoint. The raw audits (inventory, shell, Board/List, tabs, TaskPage) and the full measurement dump are attached to AWM task AWM-304 on the board.

**`GET /projects/:id/tasks` (full list)**: 583,486 B, 269 items

| field | bytes | % | field | bytes | % |
|---|---|---|---|---|---|
| description | 278,959 | 47.8 | updatedAt | 10,491 | 1.8 |
| assignedAgent | 87,744 | 15.0 | criteriaCounts | 10,222 | 1.8 |
| title | 20,514 | 3.5 | childCounts | 9,415 | 1.6 |
| subtaskCounts | 19,916 | 3.4 | assignedAgentId | 8,457 | 1.4 |
| createdAt | 10,491 | 1.8 | milestoneId | 7,281 | 1.2 |
| projectId | 7,263 | 1.2 | id | 5,380 | 0.9 |

**`GET /metrics`**: 243,782 B (top level)

| field | bytes | % |
|---|---|---|
| agents (500 rows) | 104,848 | 43.0 |
| tasks (200 rows) | 56,137 | 23.0 |
| effort | 55,908 | 22.9 |
| byAgent | 14,268 | 5.9 |
| estimates | 11,658 | 4.8 |
| throughput | 595 | 0.2 |
| totals | 233 | 0.1 |

**`GET /overview`**: 188,244 B; `tasks` 182,141 (96.8 %), `agents` 5,504 (2.9 %), throughput 576. `tasks[]` (206 rows):

| field | bytes | % | field | bytes | % |
|---|---|---|---|---|---|
| title | 15,571 | 8.3 | criteriaCounts | 7,828 | 4.2 |
| subtaskCounts | 15,246 | 8.1 | projectName | 7,416 | 3.9 |
| assignedAgent | 9,018 | 4.8 | childCounts | 7,210 | 3.8 |
| createdAt | 8,034 | 4.3 | milestoneId | 5,954 | 3.2 |
| updatedAt | 8,034 | 4.3 | projectId | 5,562 | 3.0 |
| assignedAgentId | 4,878 | 2.6 | actualMinutes | 4,298 | 2.3 |

**`GET /timeline`**: 187,146 B; `lanes` 99.9 %. `lanes[]` (408 lanes, 717 sessions, 184 markers):

| field | bytes | % |
|---|---|---|
| sessions | 95,590 | 51.1 |
| markers | 21,721 | 11.6 |
| lastSeenAt | 16,298 | 8.7 |
| name | 16,074 | 8.6 |
| staleAt | 14,678 | 7.8 |
| agentId | 10,190 | 5.4 |
| eventCount | 6,311 | 3.4 |
| live | 5,297 | 2.8 |

**`GET /tasks/page?limit=50`** (List; identical to the done column at limit 50): 79,111 B, 50 items

| field | bytes | % | field | bytes | % |
|---|---|---|---|---|---|
| description | 20,116 | 25.4 | updatedAt | 1,950 | 2.5 |
| assignedAgent | 18,380 | 23.2 | criteriaCounts | 1,900 | 2.4 |
| title | 3,804 | 4.8 | childCounts | 1,750 | 2.2 |
| subtaskCounts | 3,706 | 4.7 | assignedAgentId | 1,640 | 2.1 |
| createdAt | 1,950 | 2.5 | milestoneId | 1,450 | 1.8 |
| projectId | 1,350 | 1.7 | blockedBy | 1,110 | 1.4 |

`assignedAgent` nested (49 agents, 17,477 B): registeredAt 2,058 · lastSeenAt 1,960 · removedAt 1,911 · staleAt 1,813 · name 1,356 · projectId 1,323 · stopRequestedAt 1,127 · id 980 · sessionLabel 980 · pauseReason 931 · stopReason 882 · pausedAt 784 · pausedBy 784 · role 588. Board columns at limit 50: todo 56,619 B / 33 items (description 51.5 %), in_progress 42,335 B / 14 items (description 61.1 %, assignedAgent 11.8 %).

**`GET /tasks/index`**: 71,457 B, 269 entries

| field | bytes | % | field | bytes | % |
|---|---|---|---|---|---|
| title | 20,514 | 28.7 | priority | 4,304 | 6.0 |
| assignedAgentId | 8,457 | 11.8 | parentId | 4,304 | 6.0 |
| milestoneId | 7,281 | 10.2 | sprintId | 4,304 | 6.0 |
| id | 5,380 | 7.5 | labelIds | 3,766 | 5.3 |
| archivedAt | 4,842 | 6.8 | fields | 3,228 | 4.5 |
| status | 4,402 | 6.2 | | | |

Other measured sizes: trash 61,188 B (tasks 60.1 %, subtasks 39.9 %). Task detail as the web fetches it (13 subtasks): 13,287 B (subtasks 53 %, summary 13.8 %, notes 9.3 %). The same detail without `activityLimit=0` is 32,560 B (activity 59.2 %). Project activity at 50 rows: 27,273 B. Messages: 23,988 B. `/api/agents`: 12,312 B. Project agents: 11,638 B. Milestones: 8,057 B (description 50.9 %). `/api/projects`: 4,285 B (gates 38 %). Review settings: 340 B. Users: 186 B. Meta: 111 B. The notification feed returned 409 without a signed-in user and could not be measured.
