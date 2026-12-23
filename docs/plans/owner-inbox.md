# Owner inbox ("Waiting for you")

AWM-674. One list of what waits for the human: open questions + tasks marked as owner actions, across projects or filtered to one. Status: design. Out of scope: push / Telegram, marking old tasks by their "Owner:" title.

## Decision 1: marker = boolean `Task.ownerAction`

Column `tasks.owner_action INTEGER NOT NULL DEFAULT 0`, set with `ownerAction` on create and update (REST and MCP).

| Option | Verdict |
|---|---|
| Label | No migration or new parameter, but labels are per project, renameable and deletable, and an unknown name fails `create_task`. The server would need a reserved label in every project. Rejected. |
| **Boolean column** | One `ADD COLUMN` (expand-only: the old server names its columns on INSERT / UPDATE, so it keeps the default), one meaning on every board, countable in SQL. **Chosen.** |

`ownerAction` does not change status, assignment or readiness. REST always sends it; MCP results omit it while false. Setting it is a normal `task.updated {changed: ['ownerAction']}`. No backfill.

## Decision 2: one endpoint, `GET /api/waiting`

No parameters. Returns `WaitingItem[]` for every project the caller sees. The Inbox filters by project in the client, as it already does (`/inbox?project=<id>`), so there is no per-project route. Answers go through the existing `POST /api/questions/:id/answer`. `GET /api/questions` stays as it is (Answered tab, Overview, Agents).

```ts
WaitingItem = {
  kind: 'question' | 'task',
  id: string,                // question id | task id
  projectId: string, projectName: string,
  taskId: string, taskKey: string | null, taskTitle: string,
  since: string,             // createdAt of the question | of the task; the row's age
  blocks: TaskRef[],         // live, not done tasks that depend on taskId (board order); [] = none
  question: QuestionWithProject | null,  // set iff kind = 'question'
}
```

- **Sort**: `since` ascending (oldest first), then `id`. No limit: `GET /api/questions` cuts the oldest rows, which are the ones that matter here, so the query must not reuse its limit.
- **Who is blocked**: a question blocks its asker (`question.askedByName`) and `blocks`; a task blocks `blocks`.
- **Questions that count**: `status = 'open'`, task not deleted (today's `openQuestions` rule).
- **Tasks that count**: `owner_action = 1`, `status <> 'done'` (todo, in_progress, blocked, in_review), not archived, not deleted.
- An owner-action task with an open question gives two rows: two different things to do.
- `since` is the task's creation, not the moment it was marked. If late marking turns out common, add a timestamp then.

**Count**: `ProjectWithCounts.waitingCount` (int, optional in the schema for old payloads, always sent) = number of `WaitingItem`s of the project. `openQuestions` is unchanged. Reviews and proposed decisions keep their own Inbox tabs and are in neither the list nor the count.

## Web: extend the Inbox, no new page

The Inbox already is the decision inbox (`components/inbox/*`, rows with inline answers), so its **Open** tab becomes the list: `GET /api/waiting`, oldest first (today newest first). Question rows stay `QuestionListRow`, plus the "blocks AWM-12, ..." text. Task rows are a new `OwnerTaskRow` linking to the task page. "For me" filters questions only. `quickAnswers` shows the first two options; it must show all (max 6), so every option is one click.

## Source 3: handoff owner actions (AWM-684)

Third `kind: 'handoff'` in the same service function: one row per `summary.ownerActions[]` of a done, live task, plus a `text` field, and in the same count. No migration and no close mechanism of its own: the row goes when the task is archived or its summary is replaced without that action (CONTRACT "Owner inbox").

## AWM-675 (recommended option)

Its new question fields arrive inside `question` with no change here. It owns the order / highlight of the recommended option and whether a provisional question still counts as open. Both tickets touch `quickAnswers.ts`: whoever merges second rebases.

## MCP

`"ownerAction":{"type":"boolean"}` on `create_task`, `create_tasks` items and `update_task`; the `create_task` one adds "Only the human can do it (owner inbox)." Cost 155 chars, paid by 172 saved (measured: `{"tools": [...]}` 54977 -> 54960):

- `fields` on `create_task` and `create_tasks`: description becomes `{field name: value}.` (nothing to clear or keep on create);
- `labelIds` on `update_task`: description becomes `UI use; prefer name.`

Guide: one sentence (mark work only the human can do with `ownerAction: true`; do not claim such tasks). Optional parameter, so no protocol bump; refresh the current version's `mcpGuide` fingerprint. No enforcement: agents still see these tasks in `claimableTasks`.

## Files

- **Server**: `packages/shared/src/index.ts` (`TaskSchema`, create / update inputs, `WaitingItemSchema`, `waitingCount`) + `scripts/export-contract.mjs`; `crates/awm-shared/src/model_{a,b,c}.rs`; migration `<n>_owner_action.sql` (`reserve_number`), `migrations/list.rs`, `rows.rs`, schema snapshot; `awm-db/src/repo/` `tasks.rs`, `tasks/update.rs`, `questions.rs` (owner tasks, dependents of many ids), `projects.rs` (count); `awm-core/src/services/` `tasks/create.rs`, `tasks/update.rs` (`PATCHABLE`, `cur_values`, `set_column`), `task_queries/list.rs`, `questions.rs` (`waiting`), `projects.rs`; `awm-http/src/routes/questions.rs`, `project_access.rs` (add `GET /api/waiting` to the global routes); tests; parity golden files; `docs/CONTRACT.md`.
- **Web**: `api/keys.ts`, `api/invalidate.ts` (`['waiting']` on `question.changed` and `task.changed`), `api/queries/questions.ts` and `invalidation.ts`; `pages/InboxPage`, `inbox/QuestionList`, `inbox/QuestionListRow`, new `inbox/OwnerTaskRow`, `lib/inbox/quickAnswers.ts`; `lib/nav/nav.ts` (`inboxCount` sums `waitingCount`), labels in `Sidebar` and `lib/projects/projects.ts` ("question" -> "waiting"); `projects/ProjectCard`; the switch in `task/PropertyCard` + `TaskDetail`.
- **MCP**: `crates/awm-http/contract/mcp-tools.json`, `mcp/results.rs` (brief field, omit while false), `mcp/tools/` tests; `awm-core/protocol/mcp-guide.txt`, `scripts/protocol-fingerprints.mjs`; parity golden files.
