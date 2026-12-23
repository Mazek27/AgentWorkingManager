# Plan: owner-away (AWM-675)

Status: spec. While the owner is away, `ask_human` does not stall an agent: it answers at once with the option the agent recommended, and the owner confirms or overturns that provisional decision later.

## Decisions

1. Owner: a question without `recommended` in away mode stays a normal open question; the result carries a `hint`.
2. Owner: `kind: approval` and `kind: blocker` are never auto-proceeded.
3. Not ruled yet (asked on the board): a question with no `kind`. Until then the cautious behaviour: **only an explicit `kind: decision` or `kind: info` proceeds**.

## 1. Data (one expand-only migration, number from `reserve_number`)

```sql
ALTER TABLE questions ADD COLUMN recommended TEXT;
ALTER TABLE questions ADD COLUMN if_no_answer TEXT;
ALTER TABLE questions ADD COLUMN provisional TEXT;  -- NULL | pending | confirmed | overturned
ALTER TABLE projects ADD COLUMN owner_away TEXT;    -- NULL = present, else JSON {"until": ISO | null}
```

**A provisional question is `status = 'answered'`, `answer = recommended`, `provisional = 'pending'`, `answered_at = NULL`.** No new status: the column has a CHECK (changing it means a table rebuild) and old clients reject unknown values. What follows without code:

- It is not `open`: not in `openQuestions`, "Needs input", the 5-open limit, the desktop toast or the review / digest lists, and `done` does not cancel it.
- `wait_for_answer` returns at once with `status: "answered"`, `answer`, `timedOut: false`.
- An old server or browser shows an answered question and answers 409 to a second answer.

`Question` gets `recommended: string | null`, `ifNoAnswer: string | null`, `provisional: 'pending' | 'confirmed' | 'overturned' | null` (schema default null, always sent). `Project` gets `ownerAway?: {until: string | null}`, **omitted while present**, so the ~90 parity goldens holding a project do not change.

## 2. Away setting

- `PATCH /api/projects/:id` `ownerAway: {until: ISO | null} | null` (replaces, not merged; `null` = back). Invalid date 400. Agent request (`actor.is_agent() || opts.agent_request`) 403 `Only a human can change ownerAway`; no MCP tool.
- Recorded as `project.updated {changed: ['ownerAway']}` + `project.changed`, like `toolTrace`.
- **Active** = set and (`until` null or `until > now`), computed on read: `owner_away_active(&Project, now)` in `projects.rs`, `ownerAwayActive(project, now)` in web `lib/projects/`. No job, no event at expiry; an expired value stays stored and means nothing. A past `until` is accepted and inactive.
- Turning it off or expiry changes no question: pending ones wait for the owner, open ones stay open.

## 3. Asking

`AskHumanInput` adds `recommended?` (1..80 chars, must equal one of `options`, else 400 / `isError` `recommended must be one of options`) and `ifNoAnswer?` (trimmed, 1..500). Checked in the zod schema (`superRefine`) and in `validate_ask_human_input`.

`QuestionsService::ask_in`, after the task / subtask / done checks: `proceed = owner_away_active && recommended.is_some() && the input's `kind` is explicitly `decision` or `info`` (test the input, before any default). With `proceed` skip the 5-open check and insert the row as in section 1. The project flag is the only input: agent, role and parent are not looked at, so subagents behave the same and no brief mentions it.

MCP result (`question_result` plus):

| Case | Result |
|---|---|
| owner present | `{questionId, taskId, status: "open"}` (unchanged) |
| away, proceeds | `{questionId, taskId, status: "answered", away: true, proceedWith: <recommended>}` |
| away, does not proceed | `{questionId, taskId, status: "open", away: true, hint: "The owner is away: no answer soon. Go on with work that does not depend on it."}` |

`ask` returns `AskResult {question, away}` so the tool does not re-read the project. `wait_for_answer` adds `provisional` when it is not null.

Activity `question.asked` payload adds `recommended`, `ifNoAnswer` (when given) and `provisional: true` (when it proceeds). **No push for a provisional question**: `ActivityHint.provisional?: boolean`, and the `question.asked` rule gets `when: !provisional` in `packages/shared/src/notify.ts` and `helpers/notify.rs` (hint built in `services/activity.rs` and in the row-to-draft function of `notify.rs`). Webhooks still fire.

## 4. Confirm / overturn

No new endpoint: `POST /api/questions/:id/answer {answer}` also accepts a `pending` question. `answer` equal to `recommended`, or starting with `<recommended>\n\n` (the Inbox form "option + note", `composeAnswer`), -> `confirmed`, anything else -> `overturned` with the new `answer`. Both store the full `answer` and set `answered_at` and `answered_by_*`. A second answer is 409 as today; `cancel` of a pending question is 409 `Question already answered`.

- Activity `question.answered` payload adds `provisional: 'confirmed' | 'overturned'` and `recommended`. Events: `question.changed` + `task.changed`, as today.
- **An overturn, in the same transaction, on the task:** (a) a `done` task goes back to `todo` through `apply_update` (existing reopen rules: unarchive, assignee restored, claimable again); (b) one `todo` subtask is appended, title `Owner overturned: do "<answer>" instead of "<recommended>"` (each clipped to 100 chars), notes = question id, question and full answer, with `subtask.created` + `subtask.changed`. Other statuses keep their status.
- Where: `TasksService::answer_question(id, input, actor)` in `tasks/update.rs`, called by the REST route. It runs `QuestionsService::answer_in(tx)` (split out of `answer`, returns whether it overturned), then (a) and (b). It must live there: `TasksService` already holds `QuestionsService`, the reverse is a container cycle that deadlocks. Insert with `repo::insert_subtask`, not `SubtasksService` (same cycle).
- The asking agent hears of it through the existing answers hook (`answered_at` is set now). `list_answered_by` must add `answered_at IS NOT NULL`, else pending rows show up when `since` is absent. `undeliveredAnswers` in `lib.mjs` appends `(overturns your provisional "<recommended>")` for `overturned`.
- Timeline: the query in `repo/timeline.rs` adds `AND q.provisional IS NULL`; the agent never waited, and `answered_at` days later would draw a false waiting span.

`GET /api/questions?status=provisional` = `provisional = 'pending'` (new value in `AllQuestionsQuery` / `AllQuestionsStatus`, `provisional` on the repo `Filter`). `status=answered` still includes pending rows.

## 5. Web

- `OwnerAwayControl` in `ProjectHeader` (Board and List, next to "New task"): button "Owner away" -> `Popover` with a `Switch` and an optional `datetime-local` end; PATCHes `ownerAway` (`until` as UTC ISO).
- `OwnerAwayBanner` in `ProjectLayout` under the tabs, so on every project page. Active: "Owner away until <time>" (or "Owner away") + "Turn off". Pending decisions, away or not: "N provisional decisions to review" -> `/inbox?tab=provisional&project=<id>`. Nothing otherwise. `useTick` for the expiry.
- Inbox: tab "Provisional · N" (`useQuestionsAcross('provisional')`); the Answered tab leaves pending rows out.
- `QuestionDetail` (Inbox) and `QuestionCard` (task page) treat `pending` as answerable: amber chip "provisional decision", the `ifNoAnswer` line, the recommended option preselected. The button reads "Confirm" while the recommended option is picked (with or without a note), else "Overturn". No "Cancel the question".
- An open question shows "recommended" on that option and the `ifNoAnswer` line. `QuestionHistory` adds "confirmed" / "overturned (was: ...)" and leaves pending rows out; `TaskQuestions` includes them.
- `activity.ts`: "decided provisionally", "confirmed", "overturned" texts.

## 6. MCP schema and texts

`tools/list` has a 55000 character cap and is at ~54990. In `crates/awm-http/contract/mcp-tools.json` add to `ask_human`:

- `recommended`: `{"description":"The option you advise.","type":"string"}`
- `ifNoAnswer`: `{"description":"What you do meanwhile.","type":"string","maxLength":500}`
- description: `Asks the human a question about a task. Returns {questionId}; then wait_for_answer, or keep working. If it returns proceedWith (owner away), do that now, do not wait. Fails on a done task or with 5 open questions.`

and pay for it (result: 54889 characters by the same count that gives 54964 today):

- `ask_human`: drop the `question` description (repeats `maxLength`); `options`: `Up to 6 short choices to pick with one click.`
- `wait_for_answer`: `Waits up to timeoutSec for the answer. Returns { status: open (timedOut) | answered (answer) | cancelled }; call again to keep waiting.`; `timeoutSec`: `0-50, default 45; larger is clamped.`
- `cancel_question`: `Withdraws an open question. reason = the decision or why it is moot, who decided and where.` (the example stays in the skill)

**Protocol bump 52 -> 53, plugin minor (0.108.0)**, both from `reserve_number`: agents must act on a new result field and always give `recommended`. Rule text everywhere: "with `options` always give `recommended` and `ifNoAnswer`; set `kind: decision` or `info` (only these proceed), `approval` for sign-offs; if the result has `proceedWith`, go on with it, do not wait and do not ask again". Places: `mcp-instructions.txt` rule 5, `mcp-guide.txt` step 5 and the `ask_human` / `wait_for_answer` reference, `claude-md-block.txt` step 5, `protocolLines()` line 5, `awm-ask` (step 2; on `proceedWith` skip toast and wait, say what you go on with; `--recommended`), `agents/implementer.md`, `agents/orchestrator.md`, README "Agent protocol", the three version constants + `PROTOCOL_VERSION`, `scripts/protocol-fingerprints.mjs`, plugin version files. `docs/CONTRACT.md`: Questions, project PATCH row, `GET /api/questions`, hints, protocol table row 53.

## 7. Steps, files and tests

1. **Server**: migration + `list.rs`, `rows.rs`, `sqlite_master.json`; `repo/{questions,projects,timeline}.rs`; `services/{questions,projects,activity,task_queries}.rs` (`questions_of` in `task_queries.rs` is a second row-to-`Question` mapping), `services/tasks/update.rs`; `awm-shared` `model_{a,b,c,d}.rs`, `helpers/notify.rs`; `packages/shared/src/{index,notify}.ts`, then `export-contract.mjs`; `mcp/tools/questions.rs`, `routes/questions.rs`, `mcp-tools.json`; CONTRACT. Tests: proceed / not (present, expired, no `recommended`, `approval`, no `kind`, 5 open); confirm; overturn on `in_progress` and on an archived `done` task; pending survives `done`; no push; agent PATCH 403; **MCP: a parent and a subagent (own `register_agent`, `subtaskId`) get the same result apart from ids**. Re-record the question, `tools/list` and protocol goldens.
2. **Web**: section 5 + `api/queries/questions.ts`, `api/keys.ts`. Tests for the banner, the control, Confirm / Overturn and the Inbox tab.
3. **Texts and plugin**: section 6 + `lib.mjs` `undeliveredAnswers`; plugin tests that pin protocol lines and answers.

Out: per-user away, a schedule, away at board level, away in `register_agent`, provisional decisions in the digest.
