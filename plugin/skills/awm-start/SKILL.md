---
name: awm-start
description: This skill should be used when the user says "start working", "what should I do", "what's next", "awm start", "pick a task", "show the task board" or "resume work" in a project tracked on the AWM (AgentWorkingManager) task board. Registers the agent, shows open tasks and starts the chosen one.
---

# AWM start: register and pick a task

Connect this session to the AWM board, show what is open and start the task the user picks. The protocol basics are in the MCP instructions; the full text is `awm://guide`.

## Steps

1. **Register.** The plugin hooks usually registered this session already ("You are registered on the AWM board as agent ..." in the session-start context). Call `register_agent` anyway to get the task list (idempotent) with:
   - `name`: the per-session name from the session-start context (`claude-code-<first 6 chars of the session id>`, else `"claude-code"`); parallel sessions must not share a name
   - `project`: the main checkout's folder name (also inside a git worktree), or the project named by the session-start context or `.claude/awm.json`
   - `rootPath`: the main checkout's absolute path; `repoUrl`: `git remote get-url origin` (omit when none)
   - `protocolVersion`: `60`

   Keep `agentId` and `projectId`. Show `protocolNotice` in one line. Follow `projectNotes` (`get_project_notes` if `truncated`) and `decisions` (`list_decisions` if `truncated`); call `recall` on topics you lack context on. Keep `definitionOfDone` and `reviewRequired` for the handoff.

   If `unreadMessages` > 0: `read_messages` with `kind: "direct"` (follow `nextCursor`; broadcasts need no read) and show them first, one line each (sender `fromName` or "human" for `fromAgentId: null`, text). A human's instructions take precedence. `liveAgents` are the other agents working now.

2. **Show claimable tasks** (`claimableTasks`: ready tasks that are unassigned, yours or orphaned), grouped `in_progress` then `todo`, keeping the result's order. One line each: title, `done/total` subtasks, `#id`; mark `[p0]` / `[p1]`, "yours", "(orphaned: previous agent stopped responding)", "(needs input: N questions)". Items carry `hasNotes`, not the notes; read them with `get_task`. If `otherOpenCount` > 0, add "N more open tasks are held by other agents, blocked or waiting on dependencies" (`list_tasks` shows them; MCP `list_tasks` returns at most 25 compact items per page: `limit`, `cursor` = `nextCursor`, `compact: false` for fuller items; `isReady: false` = "waiting on #id" per `blockedBy`).
   Then, when present, one line each: project notes summary, decisions (count and newest titles), "Open follow-ups" from `recentHandoffs` with non-empty `remaining` (title, `#taskId`, `remaining`), `templates`, `labels`, `fields` (type, "required").
   On a big board, don't put the whole list in context to count or filter: `<awm> awm-tasks` (`<awm>` = the AWM command line in the session context, else `sh "${CLAUDE_PLUGIN_ROOT}/client/awm.sh"`) prints counts (no flags), or a few rows with `--status`, `--priority`, `--milestone`, `--assignee`, `--q`, `--list`, `--limit`.

3. **Ask** the user to pick a task or describe new work; suggest the highest-priority ready one. Do not start before the answer.

4. **Start the chosen work.**
   - **Existing task:** `claim_task` (takes over an orphaned one). For an orphaned task read its notes with `get_task` first; read the `summary` and `dependencyHandoffs` of the result. Held by a live agent: say who and offer another. `wipWarning`: finish or release one first. On success set the first non-done subtask (prefer an `in_progress` one) `in_progress`, summarise the plan in two or three lines and begin; no subtasks: `add_subtasks` first. Then `reserve_paths` the files/globs you expect to touch (a warning is advisory: coordinate via `post_message` / `add_note`), and heed the "Reserved paths of other open tasks" line of the session-start context.
   - **New work:** hand off to `/awm:awm-plan` with the description.
   - **Waiting task** (`isReady: false`): do not start it. `get_task`, show `blockedByTasks` (title, status, `#id`) and ask whether to pick another or work on a blocker.
   - **Task with questions:** after claiming, read `questions` from `get_task`; act on answered ones, show open ones to the user (`cancel_question` once they answer directly).
   - **Blocked task:** read its notes (`get_task` `view: "full"`), tell the user what blocked it and ask if it is resolved; if so `update_task` `status: "todo"`, then `claim_task`.
   - "Not found (deleted)" = trash: stop, tell the user; `restore_task` only if asked.

## While working

Follow the protocol rules from the MCP instructions (statuses per step, `add_links` after commits, `ask_human` + `wait_for_answer`, handoff, `release_task`, messages). Skill-specific points:

- A PR opened or merged another way than `gh` (e.g. the GitHub MCP): `add_links` with `prs: [url]` on the task only, never with `subtaskId`.
- Handing work to a subagent: `/awm:awm-delegate`. A prompt with an `AWM-Delegate: task=<id> [subtask=<id>] role=<role>` line means you were delegated: work only on that task or subtask.
- Handoff gates: `dodWarning` / `criteriaWarning` list unconfirmed items (verify them or explain in `add_note`); `requireCriteria: true` rejects `done` / `in_review` until criteria are ticked; with `reviewRequired` finish with `in_review` (a human approves or sends it back with a note and a message; tasks in review are not claimable).
- Project-wide decision: `propose_decision` (do not wait for the verdict, never contradict an accepted one: supersede it). Small convention: `set_project_notes` `mode: "append"`.
- Text over ~2000 chars or an `.md` file: `attach_document` or `<awm> awm-doc`, then a short `add_note`.
