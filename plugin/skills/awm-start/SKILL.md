---
name: awm-start
description: This skill should be used when the user says "start working", "what should I do", "what's next", "awm start", "pick a task", "show the task board" or "resume work" in a project tracked on the AWM (AgentWorkingManager) task board. Registers the agent, shows open tasks and starts the chosen one.
---

# AWM start: register and pick a task

Connect this session to the AWM task board, show what is open, and start working on the task the user picks. Use the AWM MCP tools (server `awm`); their exact prefix depends on how AWM is installed, so match on the bare tool name (`register_agent`, `get_task`, ...).

## Steps

1. **Register.** Call `register_agent` with:
   - `name`: the per-session agent name given in the AWM session-start context (`claude-code-<first 6 chars of the session id>`); if there is none, `"claude-code"`. Parallel sessions must not share a name: the server merges same-name agents in a project into one `agentId`.
   - `project`: the folder name (basename) of the current working directory
   - `rootPath`: the current working directory (absolute path)
   - `protocolVersion`: `1` (the AWM protocol version these instructions implement)

   Keep the returned `agentId` and `projectId`. If the result has `protocolNotice`, tell the user in one line, then continue. If this session already registered (an `agentId` appears earlier in the conversation or in the session-start context), reuse that `agentId` instead of registering again.

2. **Show open tasks.** Present `openTasks` from the result grouped by status, in this order: `in_progress`, `blocked`, `todo`. One line per task: title, subtask progress (`done/total`) and `#id`. Mark tasks assigned to another agent. If there are none, say so.

3. **Ask.** Ask the user to pick a task (by number or title) or to describe new work. Keep the question short; do not start work before the answer.

4. **Start the chosen work.**
   - **Existing task:** call `get_task` with its `taskId`. If it is unassigned, call `update_task` with `assignedAgentId` = your `agentId`. Find the first subtask that is not `done` (prefer an existing `in_progress` one), set it to `in_progress` with `update_subtask`, summarize the plan in two or three lines, and begin. If the task has no subtasks, add a plan with `add_subtasks` first.
   - **New work:** hand off to the `awm-plan` skill (`/awm:awm-plan`) with the user's description.
   - **Blocked task:** read its notes, tell the user what blocked it, and ask whether the blocker is resolved before switching it back to `in_progress`.

## While working

- `update_subtask` → `in_progress` right before each step, → `done` right after it. One step at a time.
- Blocked: set the subtask (or task) to `blocked` and `add_note` with the reason and what is needed.
- Finished: `update_task` with `status: "done"` and `notes` summarizing what was done, what remains and how to verify.

## IDs

Pass `agentId` to EVERY AWM call. All IDs (`agentId`, `projectId`, `taskId`, `subtaskId`) come from tool results; never invent or guess them. Re-read state with `get_task` / `list_tasks` when unsure.
