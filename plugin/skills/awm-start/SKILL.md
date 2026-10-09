---
name: awm-start
description: This skill should be used when the user says "start working", "what should I do", "what's next", "awm start", "pick a task", "show the task board" or "resume work" in a project tracked on the AWM (AgentWorkingManager) task board. Registers the agent, shows open tasks and starts the chosen one.
---

# AWM start: register and pick a task

Connect this session to the AWM task board, show what is open, and start working on the task the user picks. Use the AWM MCP tools (server `awm`); their exact prefix depends on how AWM is installed, so match on the bare tool name (`register_agent`, `get_task`, ...).

## Steps

1. **Register.** The AWM plugin's hooks usually registered this session already: the session-start context says "You are registered on the AWM board as agent "<name>" (agentId ..., projectId ...)". Call `register_agent` anyway to get the task list (it is idempotent: the same `name` + `project` returns the same `agentId`), with:
   - `name`: that agent name (the per-session name from the session-start context, `claude-code-<first 6 chars of the session id>`); if there is none, `"claude-code"`. Parallel sessions must not share a name: the server merges same-name agents in a project into one `agentId`.
   - `project`: the repository name: the folder name of the main checkout (also inside a git worktree such as `<repo>/.claude/worktrees/<name>`, use `<repo>`'s name); the `project "..."` of the session-start context when it names one; when the repository has .claude/awm.json with a "project" value, use that name
   - `rootPath`: the main checkout's absolute path
   - `protocolVersion`: `19` (the AWM protocol version these instructions implement)

   Keep the returned `agentId` and `projectId` (they match the plugin's when you used its name and project). If the result has `protocolNotice`, tell the user in one line, then continue.

   Read `projectNotes` (the project's durable conventions; call `get_project_notes` with your `projectId` if `truncated` is true) and `decisions` (the project's accepted decisions, one `ADR-<n> <title>: <decision>` line each, newest first; call `list_decisions` if `truncated` is true) and follow them while working. Keep `definitionOfDone` (`[{id, text}]`, the project's completion criteria; `[]` = none): you confirm the items you verified when finishing.

   If `unreadMessages` > 0, call `read_messages` (with your `agentId`) and show the messages first, one line each: sender (`fromName`, or "human" when it is null), "to you" for direct ones, and the text. Instructions from the human (`fromName: null`) take precedence; follow them. `liveAgents` lists the other agents working in this project right now.

2. **Show claimable tasks.** Present `claimableTasks` from the result (ready tasks you can take: unassigned, already yours, or held by an agent that went silent), grouped by status: `in_progress` first, then `todo`. One line per task: title, subtask progress (`done/total`) and `#id`; mark the ones already assigned to you, the ones with `orphaned: true` as "(orphaned: previous agent stopped responding)", and the ones with `openQuestions` > 0 as "(needs input: N questions)". If `otherOpenCount` > 0, add one line: "N more open tasks are held by other agents, blocked or waiting on dependencies" (`list_tasks` shows them; a task with `isReady: false` is "waiting on #id" for each id in its `blockedBy`). If there are none, say so. If `projectNotes` is present, start with one line summarising them (e.g. "Project notes v3: use pnpm, no default exports, ..."); if `decisions` is present, add one line with their count and newest titles (e.g. "Decisions (4): ADR-4 Use Hono, ADR-3 SQLite in WAL mode, ..."). If `recentHandoffs` has entries with a non-empty `remaining`, list them after the tasks as "Open follow-ups" (task title, `#taskId`, `remaining`): what previous agents left open. If `templates` is non-empty, add one line naming them (e.g. "Templates: feature, bugfix"); `awm-plan` passes one as `create_task` `template` for new work.

3. **Ask.** Ask the user to pick a task (by number or title) or to describe new work. Keep the question short; do not start work before the answer.

4. **Start the chosen work.**
   - **Existing task** (unassigned, yours or orphaned): call `claim_task` with its `taskId` and your `agentId` (it assigns the task to you and sets `in_progress`, taking over an orphaned one; never set `assignedAgentId` with `update_task`). Before continuing an orphaned task, read its notes with `get_task` to see where the previous agent left off. If the result has a `summary` (a previous handoff: `changed`, `files`, `remaining`), read it first; `dependencyHandoffs` in the `claim_task` result are the handoffs of the tasks it waited on (what they changed and left open). If it fails because another live agent holds the task, tell the user who holds it and offer another task. On success, find the first subtask that is not `done` (prefer an existing `in_progress` one), set it to `in_progress` with `update_subtask`, summarize the plan in two or three lines, and begin. If the task has no subtasks, add a plan with `add_subtasks` first.
   - **New work:** hand off to the `awm-plan` skill (`/awm:awm-plan`) with the user's description.
   - **Waiting task** (`isReady: false`, from `list_tasks`): do not start it. Call `get_task` and show its `blockedByTasks` (title, status, `#id`), then ask the user whether to pick another task or work on one of the blockers first. `claim_task` rejects it until every `blockedBy` task is `done`.
   - **Task with questions** (`openQuestions` > 0, or answered questions in `get_task`): after claiming, read `questions` from `get_task`; act on the answered ones and continue; show the still-open ones to the user (they can answer in the AWM UI or tell you directly; then `cancel_question` the open one).
   - **Blocked task** (from `list_tasks`; blocked tasks are not claimable): read its notes with `get_task`, tell the user what blocked it, and ask whether the blocker is resolved. If so, set it to `todo` with `update_task` `status`, then `claim_task` it.

## While working

- `update_subtask` → `in_progress` right before each step, → `done` right after it. One step at a time.
- After each commit: `add_links` with the commit SHA and the key files you changed (repo-relative paths) on the task, or on the step with `subtaskId`. Links append and are de-duplicated.
- Blocked by something external: set the subtask (or task) to `blocked` and `add_note` with the reason and what is needed.
- Need a human decision: `ask_human` with the `taskId` (one clear question; `options` for a short choice), then `wait_for_answer` (repeat while it returns `timedOut: true`) or continue with other steps and read the answer later from `get_task` `questions`. `cancel_question` when no longer needed. Do not use `blocked` for questions.
- Finished: `update_task` with `status: "done"` and `summary: {changed, files, remaining}` (`changed`: what you did in 1-3 sentences; `files`: paths you created or edited, repo-relative, also linked to the task; `remaining`: follow-ups or known issues, `""` if none). It is the handoff the next agent reads; if the result has a `hint`, you forgot it. Pass the same `summary` when handing off unfinished work. If the project has a Definition of Done (`definitionOfDone` from `register_agent` / `get_task`), check each item and pass `dodConfirmed` = the ids of the items you actually verified (never an unchecked one); a `dodWarning` in the result lists the unconfirmed ones: verify them and call `update_task` again with all verified ids, or explain in `add_note` why they do not apply.
- Project-wide decision (architecture, technology, a convention chosen over alternatives): `propose_decision` with your `projectId`, `title`, `context`, `decision`, `consequences` and the `taskId` (`supersedes` = the number of the accepted decision it replaces). The human accepts or rejects it on the board; do not wait for the verdict, and never contradict an accepted decision (propose one that supersedes it instead).
- Smaller convention that future sessions need: `set_project_notes` with your `projectId`, `mode: "append"` and one or two sentences (task progress belongs in task notes and the `summary`). Use `mode: "replace"` with `baseVersion` from `get_project_notes` only to condense or correct them.
- Stopping early (unfinished): `release_task` with a `note` on where you left off, so another agent can claim the task.
- Formatting: task `description`s, notes (`update_task`, `update_subtask`, `add_note`), the handoff `summary` (`changed`, `remaining`) and `release_task` notes are Markdown (GFM), rendered on the board. Use short paragraphs, `-` lists for enumerations (not inline "(1) ... (2) ..."), backticks for paths, commands, ids and SHAs, and fenced code blocks for multi-line code or output. Titles stay plain text.
- Long Markdown (over ~2000 characters, or an existing `.md` file such as a spec, plan or report): do not paste it into tool arguments. Attach it as a document with `attach_document` (`taskId`, `name` ending in `.md`, `content` up to 20000 characters, `subtaskId?`) or, for a file, run the plugin script `awm-doc.mjs` (exact command line in the AWM session-start context, protocol step 13), then mention the document in a short `add_note`. `list_documents` / `get_document` read documents back. `add_note` is for short progress notes; each call is one entry.
- Coordination: when your change may affect other agents (shared files, schema, a finished prerequisite), `post_message` with your `projectId` and `agentId` in one or two sentences (omit `toAgentId` to reach everyone; use an id from `liveAgents` / `read_messages` for one agent). Call `read_messages` before picking a new task and whenever AWM says you have unread messages.

## IDs

Pass `agentId` to EVERY AWM call: it is your heartbeat. About 15 min without an AWM call marks you stale, and your open tasks then show `orphaned: true` so other agents may claim them; your next call clears it. After a long pause, check with `get_task` that your task is still assigned to you before continuing. All IDs (`agentId`, `projectId`, `taskId`, `subtaskId`) come from tool results; never invent or guess them. Re-read state with `get_task` / `list_tasks` when unsure.

- If a task answers "not found (deleted)", it was moved to the trash: stop working on it and tell the user; `restore_task` brings it back if they ask (`list_tasks` with `deleted: true` shows the trash).
