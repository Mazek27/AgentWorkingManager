# Plan: needs-input (human-in-the-loop questions)

> **needs-input** [MCP] — Human-in-the-loop questions. New status `needs_input` (or a separate
> `questions` table). `ask_human(taskId, question)` from the agent; the UI shows a prompt with an
> answer box; the answer is stored and returned by `get_task` / a `wait_for_answer` tool. Decide
> whether this is a status or an orthogonal flag.

**Decision: orthogonal.** A separate `questions` table; the task keeps its status. "Needs input" is
derived (`openQuestions > 0`). Reasons:

| Option | Cost | Verdict |
|---|---|---|
| New status `needs_input` | `STATUSES` change ripples into `CHECK` constraints on `tasks` **and** `subtasks` (SQLite cannot alter a CHECK: full table rebuild of both), `SubtaskCounts`/`emptyCounts`/`taskCounts`, every filter/label/colour map in web, plugin `OPEN_STATUSES` + `STATUS_ORDER`, status rules (promotion). Loses the "real" status (`in_progress` vs `blocked`) while waiting. Only one question per task. | Rejected |
| `questions` table + derived flag | One new table, additive columns in result shapes, no status-rule changes. Multiple questions per task, history kept. | **Chosen** |

## 1. Problem

An agent that needs a human decision today can only set the task/subtask to `blocked` and `add_note`
(`tasks.addNote` in `packages/server/src/services/tasks.ts`); the note is free text appended to
`task.notes`, there is no answer field, and the agent has no way to learn that a human replied except
re-reading notes with `get_task` and diffing them. The UI (`TaskPage.tsx` `AddNoteForm`) has no notion of
"a question waiting for you", so nothing on `ProjectsPage`/`ProjectPage`/`TaskCard` tells the human
that an agent is waiting. `blocked` also conflates "external blocker" with "needs a human answer".

## 2. Scope

**In**
- `questions` table (per task, optional subtask), statuses `open | answered | cancelled`.
- MCP: new `ask_human`, `wait_for_answer` (bounded long-poll), `cancel_question`; `get_task` returns
  the task's questions; `TaskWithCounts.openQuestions` everywhere tasks are listed.
- REST: list project questions, answer, cancel; `TaskDetail.questions`; `openQuestions` on project list.
- SSE: new `question.changed` event; activity types `question.asked|answered|cancelled`.
- UI: question prompt with answer box (+ one-click option buttons), "needs input" badges on
  task cards and project cards, open-questions banner on the project page.
- Plugin: capture-state, session-start protocol + marker, stop-reminder suppression, skills, README, tests.
- Protocol text in `claude-md-block.ts` and `MCP_INSTRUCTIONS`.

**Out (non-goals)**
- A `needs_input` task status (see decision above).
- Agents answering questions (`answer_question` MCP tool) — that is the **agent-messages** feature.
- Asking via REST (`POST /api/tasks/:id/questions`) — no current caller (hooks/UI do not ask).
- Pushing answers into an idle Claude session (no wake-up mechanism exists; a `UserPromptSubmit`
  hook is an open question, default out).
- Browser/desktop notifications (**desktop-notifications** feature), cross-project inbox
  (**global-overview**), editing/deleting questions, threaded follow-ups, attachments.
- Auto-changing task status on ask/answer.

## 3. Data model

### Drizzle (`packages/server/src/db/schema.ts`)

| Column | Type | Notes |
|---|---|---|
| `id` | text PK | nanoid |
| `project_id` | text NOT NULL → `projects.id` | denormalised for project listing |
| `task_id` | text NOT NULL → `tasks.id` ON DELETE CASCADE | |
| `subtask_id` | text NULL → `subtasks.id` ON DELETE SET NULL | optional context |
| `asked_by_agent_id` | text NULL → `agents.id` ON DELETE SET NULL | null if asked by unknown actor |
| `question` | text NOT NULL | 1..2000 chars |
| `options` | text (json) NULL | `string[]`, ≤ 6 items, each ≤ 80 chars |
| `status` | text NOT NULL DEFAULT 'open' CHECK IN ('open','answered','cancelled') | |
| `answer` | text NULL | set when `answered` |
| `answered_by_agent_id` | text NULL → `agents.id` ON DELETE SET NULL | null = human (UI) |
| `answered_at` | text NULL | ISO; also set on cancel (= resolvedAt) |
| `created_at`, `updated_at` | text NOT NULL | ISO |

Indexes: `questions_task_idx(task_id)`, `questions_project_status_idx(project_id, status)`.

### Migration (`packages/server/src/db/migrations.ts`)
- Append `0001_questions`: `CREATE TABLE IF NOT EXISTS questions (...)` + the two indexes. Purely additive;
  existing DBs migrate in one transaction (`runMigrations`). **No backfill** (no existing rows).
- Keep `schema.ts` and DDL in sync (comment already requires it).

### Zod (`packages/shared/src/index.ts`)

| Name | Shape |
|---|---|
| `QUESTION_STATUSES`, `QuestionStatusSchema` | `['open','answered','cancelled']` |
| `QuestionSchema` | `{id, projectId, taskId, subtaskId: Id\|null, askedByAgentId: Id\|null, askedByName: string\|null, question, options: string[]\|null, status, answer: string\|null, answeredByAgentId: Id\|null, answeredAt: Timestamp\|null, createdAt, updatedAt}` (`askedByName` joined from agents, for UI/no extra fetch) |
| `AskHumanInput` | `{question: string(1..2000), subtaskId?: Id, options?: string(1..80)[] (1..6)}` |
| `AnswerQuestionInput` | `{answer: string(1..10000)}` |
| `WaitForAnswerInput` | `{questionId: Id, timeoutSec?: int 0..120 (default 60)}` |
| `ListQuestionsQuery` | `{status?: QuestionStatus}` |
| `TaskWithCountsSchema` | **+ `openQuestions: int`** |
| `TaskDetailSchema` | **+ `questions: Question[]`** (newest first) |
| `ACTIVITY_TYPES` | **+ `question.asked`, `question.answered`, `question.cancelled`** |
| `ServerEventSchema.type` | **+ `question.changed`**; **+ `questionId?: Id`** |
| `MAX_OPEN_QUESTIONS_PER_TASK` | `5` (exported constant) |
| `WAIT_FOR_ANSWER_MAX_SEC` | `120` |

`ProjectWithTaskCounts` (server) / `ProjectWithCounts` (web) gain `openQuestions: number`.

## 4. Services

New `packages/server/src/services/questions.ts`, wired in `services/index.ts` after `tasks`
(`createQuestionsService(ctx, { activity, agents })`). Read helpers (`openQuestionCounts`, `questionsOf`) go in
`task-queries.ts` so `queryTasks` / `tasks.get` / `projects.list` can use them without a cycle.

| Function | Behaviour / invariants |
|---|---|
| `ask(taskId, input: AskHumanInput, actor?): Question` | In `ctx.mutate`: task must exist (`NotFoundError`); `subtaskId` must belong to task (`NotFoundError('Subtask')`); task `done` → `ConflictError('Task is done')`; open count ≥ `MAX_OPEN_QUESTIONS_PER_TASK` → `ConflictError`. Insert `open`; bump `tasks.updated_at`. Activity `question.asked`. Emit `question.changed`, `task.changed`. `touch(actor)` after. |
| `answer(id, input: AnswerQuestionInput, actor?): Question` | In `ctx.mutate`: `NotFoundError('Question')`; status ≠ `open` → `ConflictError('Question already answered\|cancelled')`. Set `answer`, `answeredAt`, `answeredByAgentId = actor?.agentId ?? null`. Activity `question.answered`. Emit `question.changed`, `task.changed`. |
| `cancel(id, actor?, reason: 'cancelled'\|'task_done' = 'cancelled'): Question` | Same guards as `answer`; status → `cancelled`, `answeredAt` = now. Activity `question.cancelled`. Emits as above. |
| `get(id): Question \| null`, `mustGet(id)` | joined with agent name. |
| `listForTask(taskId): Question[]` | newest first. |
| `listForProject(projectId, status?): Question[]` | `projects.mustGet` first; newest first; limit 100. |
| `waitForAnswer(id, timeoutMs, signal?): Promise<{question: Question, timedOut: boolean}>` | **Not** in a transaction. Synchronously: read row (`NotFoundError`), if not `open` return immediately; else `ctx.subscribe` to the bus, resolve on `question.changed` with this `questionId` (re-read row; row gone → `NotFoundError`), on timeout, or on `signal` abort; always unsubscribe + clear timer. Read and subscribe happen in the same tick, so no event can be missed. |

Changes to existing code:

| Where | Change |
|---|---|
| `services/context.ts` | `ServiceContext` gains `subscribe(listener): () => void` (delegates to `EventBus.subscribe`). |
| `services/tasks.ts` `update` | When status changes **to `done`**, cancel all open questions of the task inside the same transaction (`question.cancelled {reason:'task_done'}`). |
| `services/tasks.ts` `delete` | Before deleting, emit `question.changed` for each open question (wakes waiters; rows go via CASCADE; no extra activity). |
| `services/tasks.ts` `get` | `TaskDetail.questions = questionsOf(db, id)`. |
| `task-queries.ts` `queryTasks` | add `openQuestions` (one grouped `COUNT … WHERE status='open' GROUP BY task_id`). |
| `services/projects.ts` `list` | add `openQuestions` per project (grouped count). |

Activity payloads (`taskId`, `subtaskId` columns set as usual):

| Type | Payload |
|---|---|
| `question.asked` | `{questionId, question, options: string[]\|null}` |
| `question.answered` | `{questionId, answer}` |
| `question.cancelled` | `{questionId, reason: 'cancelled'\|'task_done'}` |

Bus events: `question.changed {projectId, taskId, questionId}` (+ `task.changed` for the count), plus
`activity.added` from `activity.record`. Concurrency: all writes are IMMEDIATE transactions; two
simultaneous answers → the second sees `status ≠ open` → 409. Events publish only after commit
(`ctx.mutate`), so a waiter never observes an uncommitted answer.

## 5. MCP tools

| Tool | Change | Purpose | Args | Result | Errors (`isError`) |
|---|---|---|---|---|---|
| `ask_human` | **new** | Ask the human a question about a task; does not change task status. | `taskId`, `question`, `subtaskId?`, `options?` (≤6 short choices), `agentId?` | `{questionId, taskId, status: "open"}` | task/subtask not found; task is done; too many open questions (5) |
| `wait_for_answer` | **new** | Block until the question is answered/cancelled or `timeoutSec` passes. Refreshes `last_seen` at start and end. | `questionId`, `timeoutSec?` (0–120, default 60; 0 = just check), `agentId?` | `{questionId, taskId, status, answer: string\|null, timedOut: boolean}` | question not found (incl. task deleted while waiting) |
| `cancel_question` | **new** | Withdraw an open question (no longer needed). | `questionId`, `agentId?` | `{questionId, taskId, status: "cancelled"}` | not found; not open |
| `get_task` | changed | + `questions` (MCP trims to the 10 newest; cancelled ones omitted) and `openQuestions`. | — | `TaskDetail` | — |
| `register_agent`, `list_tasks`, `create_task`, `update_task`, `sync_subtasks`, `add_note` | changed (shape) | Task objects gain `openQuestions: number`. `update_task` → `done` auto-cancels open questions. | — | — | — |

Implementation notes: `wait_for_answer` is the first async tool (`async (args, extra) => …`), passes
`extra.signal` to `waitForAnswer`; the `run()` helper needs an async twin (`runAsync`). Stateless JSON
transport already awaits the handler, so a ≤120 s long-poll is fine (Node `requestTimeout` covers request
receipt only). Tool descriptions (one line each):
- `ask_human`: "Ask the human watching the board a question about a task (shown in the UI). Returns questionId; then call wait_for_answer, or keep working on other steps and check get_task later."
- `wait_for_answer`: "Waits up to timeoutSec (default 60, max 120) for an answer. Returns status open (timedOut) | answered (with answer) | cancelled. Call again to keep waiting."
- `cancel_question`: "Withdraws an open question you no longer need answered."

**CLAUDE.md block** (`packages/server/src/cli/claude-md-block.ts`) — insert as new step 5, renumber 5→6, 6→7:

```
5. If you need a decision or information only a human can give, call `ask_human` with the `taskId` (one clear question; add `options` for a short choice). Then call `wait_for_answer` (repeat while it times out) or continue with other steps and read the answer later with `get_task`. Call `cancel_question` if you no longer need it. Do not use `blocked` for questions.
```

**`MCP_INSTRUCTIONS`** (`mcp/server.ts`) — same rule inserted after step 4 as step 5 (plain text), and the
`Statuses:` line gets: "Open questions are separate from status: a task with openQuestions > 0 needs human input."

## 6. REST & SSE

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/projects/:id/questions?status=` | — (`ListQuestionsQuery`) | `Question[]` newest first (max 100); 404 unknown project; 400 bad status |
| POST | `/api/questions/:id/answer` | `AnswerQuestionInput` | `Question`; 404; 409 not open |
| POST | `/api/questions/:id/cancel` | — (empty JSON `{}`) | `Question`; 404; 409 not open |
| GET | `/api/tasks/:id` | — | `TaskDetail` **+ `questions`, `openQuestions`** |
| GET | `/api/projects`, `/api/projects/:id/tasks` | — | **+ `openQuestions`** per project / task |

New router `http/routes/questions.ts`, mounted at `api.route('/questions', …)`; project route added to
`routes/projects.ts`. `x-awm-agent-id` attribution applies (answer by a known agent sets `answeredByAgentId`).

SSE: `event: change` with `{"type":"question.changed","projectId","taskId","questionId"}`.

Web invalidation (`api/invalidate.ts`, `api/keys.ts` + `keys.questions(projectId)`):

| Event | Invalidate |
|---|---|
| `question.changed` | `['projects']`, `['tasks', projectId]`, `['task', taskId]`, `['questions', projectId]` |
| `task.changed` | unchanged (+ `['questions', projectId]` so task delete/done clears the banner) |

`docs/CONTRACT.md`: add endpoints, `Question` shape, `openQuestions` fields, event type, mapping, activity
payloads, and a "Questions" status-rule section (§9).

## 7. Claude Code plugin

| File | Change |
|---|---|
| `hooks/scripts/capture-state.mjs` | Add `QUESTION_TOOLS = new Set(['ask_human','wait_for_answer','cancel_question'])`; result carries `taskId` → make it the current task (same branch logic as `update_subtask`: set `taskId`, clear `taskTitle`/`lastRemindedAt` when it changes). `TASK_TOOLS` unchanged (`get_task` still returns `{id,title,…}`). Tool-name regex unchanged. |
| `hooks/scripts/session-start.mjs` | `PROTOCOL` gains line `5. Need a human decision: ask_human (taskId, question, options?), then wait_for_answer (repeat on timeout) or keep working; read answers via get_task.` (old 5 → 6). `taskLine` appends ` [needs input: N]` when `t.openQuestions > 0`. |
| `hooks/scripts/stop-reminder.mjs` | Skip the reminder when `task.openQuestions > 0` (agent is legitimately waiting on a human). |
| `skills/awm-start/SKILL.md` | Step 2: mark tasks with open questions. Step 4 "Blocked task" → also "Task with questions: show answered questions from `get_task` and continue; show still-open ones to the user". "While working": add the `ask_human` / `wait_for_answer` / `cancel_question` bullet. |
| `skills/awm-plan/SKILL.md` | "Executing the plan": same bullet; "Blocked" bullet clarifies `blocked` is for external blockers, questions go through `ask_human`. |
| `plugin/README.md` | capture-state row lists the three new tools; session-start row mentions `[needs input: N]` and 6-line protocol; stop-reminder row mentions the open-question skip; skills section mentions questions. |
| `plugin/test/hooks.test.mjs` | Cases in §10. Fake server fixtures gain `openQuestions`. |
| `hooks/hooks.json`, `.mcp.json` | **No change** (PostToolUse matcher `^mcp__(plugin_awm_)?awm__` already covers the new tools). Hook scripts take effect immediately; skills need `/reload-plugins`; MCP tool list needs `/mcp` reconnect. |
| `plugin/.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json` | Version `0.1.0` → `0.2.0`. |

## 8. Web UI

| Component | Change |
|---|---|
| `components/QuestionPrompt.tsx` (new) | Open question: text (pre-wrap), asker `AgentChip` + `LiveDot` + time ago, subtask title if any; option buttons (click = answer with that text); textarea + **Answer** (Ctrl/Cmd+Enter submits, Enter = newline); **Dismiss** (cancel, `window.confirm`). Shows mutation error inline (409 → "already answered", then refetch). Offline asker → hint "agent offline; it will see the answer on its next get_task". |
| `components/QuestionHistory.tsx` (new, small) | Answered/cancelled list: Q, A, who/when; collapsed by default (`<details>`). |
| `pages/TaskPage.tsx` | New "Questions" section **above** Subtasks when `openQuestions > 0` (prompts, violet ring); history below Notes when any resolved. |
| `components/TaskCard.tsx` | Violet `needs input` badge (`openQuestions > 0`), next to `StatusBadge`. |
| `pages/ProjectPage.tsx` | Banner at top: "N question(s) waiting" + list of `QuestionPrompt` (compact, with task title link) from `useProjectQuestions(projectId, 'open')`. Hidden when 0. |
| `pages/ProjectsPage.tsx` | Violet count chip `N waiting` per project from `openQuestions`. |
| `components/ActivityTimeline.tsx` | `describeActivity`: `asked: "…"` / `answered: "…"` / `cancelled a question` (`task_done` → "question closed (task done)"); truncated like notes. |
| `api/queries.ts` | `useProjectQuestions`, `useAnswerQuestion`, `useCancelQuestion` (onSuccess: `setQueryData` not needed; invalidate via `question.changed` mapping). |
| `api/keys.ts`, `api/invalidate.ts` | `keys.questions`, mapping per §6. |

No new global state; focus moves to the first open question's textarea on TaskPage load only when the
user navigated from a "needs input" badge (`?focus=question`), otherwise no autofocus.

## 9. Status rules / edge cases

| Case | Rule |
|---|---|
| Ask on task `todo` / `in_progress` / `blocked` | Allowed; **status unchanged** (no promotion). |
| Ask on task `done` | `ConflictError`. |
| Task set to `done` (agent or UI) with open questions | Open questions auto-`cancelled` (`reason: 'task_done'`) in the same transaction; waiters wake with `status: cancelled`. |
| Task re-opened from `done` | Cancelled questions stay cancelled. |
| Task deleted | Questions removed by CASCADE; open waiters wake → `NotFoundError` ("Question not found"). Activity rows remain. |
| Subtask deleted | `subtask_id` set NULL; question stays. |
| Asking agent row deleted (no such path today) | `asked_by_agent_id` SET NULL. |
| Agent disappears (not live) | Question stays `open`; UI shows asker as offline; the answer is delivered to whoever next calls `get_task` / `wait_for_answer` (incl. a new session on resume: session-start marker + protocol). No timeout/expiry. |
| UI-originated actions | `answer`/`cancel` from REST without header → `answeredByAgentId = null`, activity `agentId = null` ("you (UI)"). |
| Double answer (two tabs) | second → 409; UI refetches. |
| `wait_for_answer` timeout | returns `{status:'open', timedOut:true}`; not an error. `timeoutSec: 0` = poll. |
| Client disconnect mid-wait | `extra.signal` abort (if the transport propagates it) or the ≤120 s timer cleans up the subscription. |
| Writes from another process (shared DB file) | Bus is in-process; such writes would not wake a waiter early — the final re-read at timeout still returns the right status. Acceptable (all writes go through the server today). |
| `blocked` vs question | Both may coexist; protocol tells agents to use questions for human decisions and `blocked` for external blockers. |

## 10. Tests

**Services (`services/services.test.ts`, `describe('questions')`)**
- `ask creates an open question, records question.asked, emits question.changed + task.changed`
- `ask validates task, subtask ownership, done task (409) and the 5-open-questions cap`
- `answer stores answer/answeredAt/answeredBy (null for UI) and rejects a second answer with ConflictError`
- `cancel marks cancelled; cancel after answer -> ConflictError`
- `openQuestions appears in tasks.list, tasks.get, projects.list and register openTasks`
- `setting the task to done cancels open questions with reason task_done in one transaction`
- `deleting the task cascades questions and emits question.changed for open ones`
- `waitForAnswer resolves immediately for answered/cancelled questions`
- `waitForAnswer resolves on answer, times out with timedOut=true, unsubscribes (bus.listenerCount back to baseline)`
- `waitForAnswer rejects with NotFoundError when the task is deleted while waiting`
- `migration 0001_questions applies on a DB created with only 0000_init` (db.test.ts)

**MCP (`mcp/mcp.test.ts`)**
- update `exposes the server instructions and 13 tools` (+ `ask_human`, `wait_for_answer`, `cancel_question`; instructions contain `ask_human`)
- `ask_human -> wait_for_answer returns the answer given via services.questions.answer during the wait`
- `wait_for_answer with timeoutSec 0 returns open + timedOut`
- `ask_human on a done task / unknown subtask returns isError`
- `get_task includes questions (no cancelled, max 10) and openQuestions`

**REST (`http/app.test.ts`)**
- `GET /api/projects/:id/questions filters by status; 404 unknown project; 400 bad status`
- `POST /api/questions/:id/answer -> 200 then 409; attributed via x-awm-agent-id`
- `POST /api/questions/:id/cancel -> 200; 404 unknown`
- `SSE forwards question.changed`

**CLI (`cli/init.test.ts`)**: block contains `ask_human`; re-running `init` replaces the old block.

**Plugin (`plugin/test/hooks.test.mjs`)**
- `capture-state: ask_human / wait_for_answer result taskId becomes the current task`
- `session-start: shows [needs input: N] and the ask_human protocol line`
- `stop-reminder: no reminder when the current task has open questions`

**Manual UI checklist**
- [ ] Agent calls `ask_human` → TaskCard badge, project banner and ProjectsPage chip appear live (no reload).
- [ ] Answer via textarea (Ctrl+Enter) and via an option button → agent's pending `wait_for_answer` returns.
- [ ] Dismiss → agent gets `cancelled`; badge disappears.
- [ ] Two tabs answering the same question → second shows "already answered".
- [ ] Mark task done with an open question → question shows as closed; timeline line correct.
- [ ] Asker offline → hint shown; answer still stored and visible in `get_task`.
- [ ] Dark mode + narrow (phone) width render.

## 11. Implementation steps

| # | Step | Size |
|---|---|---|
| 1 | shared: `Question*` schemas, inputs, constants, `openQuestions`/`questions` on task schemas, activity types, `question.changed` + `questionId` on `ServerEvent` | S |
| 2 | db: `questions` table in `schema.ts` + migration `0001_questions`; migration test | S |
| 3 | services: `ctx.subscribe`; `questions.ts` (`ask`/`answer`/`cancel`/list/get); `openQuestions` in `queryTasks`/`projects.list`; `questions` in `tasks.get`; tests | M |
| 4 | services: `waitForAnswer` + task done/delete interactions; tests | M |
| 5 | mcp: `ask_human`, `wait_for_answer` (async `runAsync`), `cancel_question`, `get_task` trim; `MCP_INSTRUCTIONS`; tests | M |
| 6 | http: questions router + project questions route; tests | S |
| 7 | cli: `claude-md-block.ts` step 5; init test | S |
| 8 | plugin: capture-state, session-start, stop-reminder, skills, README, tests, version bump 0.2.0 (both manifests) | M |
| 9 | web: keys/invalidate/queries; `ActivityTimeline` cases | S |
| 10 | web: `QuestionPrompt`, `QuestionHistory`, TaskPage section, TaskCard/ProjectsPage badges, ProjectPage banner | M |
| 11 | docs: `CONTRACT.md` (endpoints, shapes, event, mapping, activity, status rules), README (MCP tools table, protocol, data model) | S |
| 12 | `pnpm typecheck && pnpm test`; manual checklist; rollout per "Rolling out MCP / plugin changes" | S |

## 12. Open questions

| # | Question | Proposed default |
|---|---|---|
| 1 | Status `needs_input` vs orthogonal questions table? | Orthogonal table, derived `openQuestions` (see top). |
| 2 | Should `ask_human` auto-set the task (or subtask) to `blocked`? | No; status untouched. Agent decides. |
| 3 | `wait_for_answer` max timeout. | 120 s, default 60 s; agent loops. |
| 4 | Include `options` (multiple-choice buttons)? | Yes, optional, ≤ 6 × 80 chars. |
| 5 | Include `cancel_question` MCP tool? | Yes (avoids stale prompts for the human). |
| 6 | Open questions when the task becomes `done`. | Auto-cancel with `reason: 'task_done'`. |
| 7 | Cap on open questions per task. | 5 → `ConflictError`. |
| 8 | Can agents answer questions (REST with header / MCP tool)? | REST with header allowed (attributed); no MCP tool — deferred to **agent-messages**. |
| 9 | Add a `UserPromptSubmit` hook that injects newly answered questions into an idle session? | Out for v1 (needs `hooks.json` change + `/reload-plugins`); revisit after use. |
| 10 | Should session-start fetch the resumed task and print answered-but-unread answers? | No (no "read" state in v1); protocol tells the agent to `get_task` on resume. |
| 11 | Question expiry for long-dead agents. | None; questions stay open until answered, cancelled or task done. |
