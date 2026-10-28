---
name: awm-delegate
description: This skill should be used when the user says "awm delegate", "delegate this to a subagent", "hand this off to a subagent", "spawn an implementer", "have a reviewer check this" or when Claude, as an orchestrator, wants a subagent to do a piece of work tracked on the AWM (AgentWorkingManager) task board. Creates an AWM task (or a subtask of the current task) for the subagent, launches it with the taskId, a role and a concise brief, then reads its handoff and summarises it.
---

# AWM delegate: give a subagent its own piece of the board

Delegate one piece of work to a subagent tracked on the board (its own task or a subtask of yours, a role, a short brief); you read its handoff when done. Reuse this session's `agentId` (none: run `/awm:awm-start`).

Arguments: `[--role planner|implementer|reviewer|other] [--subtask] [--orchestrator] [description]` (`--orchestrator`: a whole planned task to an `awm:orchestrator`, see "Orchestrating a planned task"). No description: delegate what the user just asked for.

## Roles

| Role | For | `subagent_type` | Model |
| --- | --- | --- | --- |
| `planner` | breaking a feature into tasks and steps, research before code | `general-purpose` | `opus` |
| `implementer` | code of a well-defined task (the default) | `awm:implementer` | `sonnet` (default); `opus` for risky or cross-cutting changes |
| `reviewer` | reviewing a diff or design | `general-purpose` | `sonnet` (`/awm:awm-review` is the specialised flow) |
| `other` | docs, data fixes, investigations | `general-purpose` | `sonnet`, `haiku` for mechanical work |
| task orchestrator (role `implementer`) | a whole planned task, one subagent per subtask | `awm:orchestrator` | `opus` (default); `sonnet` for routine plans |

**Model from the subtask.** When the work is a subtask with a `model` (`get_task` `subtasks[].model`; the brief header shows `(model sonnet)`), launch with exactly that `model`, also for `awm:implementer`. If it is null use the table and set it with `update_subtask` `model`.

Board roles are closed (`planner | implementer | reviewer | other`): the orchestrator registers as `implementer`. If `awm:implementer` is not an available agent type, use `general-purpose` with the full header (`brief ... --full`).

## Steps

1. **Scope.** Own task (default: independent work with its own handoff; the subagent claims it and finishes it), or subtask (`--subtask`, or a step of your current task's plan: the subagent never changes the task's status). Role: `--role`, else from the work. Parallel subagents must touch different files.

2. **Board entry.** Own task: `create_task` with `projectId`, short `title`, `description`, `subtasks` (3-8) and **no** `agentId` (it stays claimable); `blockedBy` if it must wait. Subtask: `add_subtasks` on your task with one title, or reuse an open `todo` subtask. Note the ids.

3. **Header:**

   ```
   node "<dir>/awm-delegate.mjs" brief --task <taskId> [--subtask <subtaskId>] --role <role>
   ```

   `<dir>` is the directory of the `awm-doc.mjs` path in the session-start context. The brief ends with an inline context block (task: description, Definition of Done, criteria, subtasks with notes, answered questions; subtask: the step's notes and the task's criteria), so the subagent need not call `get_task`; `--bare` omits it. Without it, write the first line yourself: `AWM-Delegate: task=<taskId> subtask=<subtaskId> role=<role>` (no `subtask=` for an own task). The script only reads; exit 1 = bad input, exit 2 = AWM unreadable. It prints the `AWM-Delegate:` marker line (the SubagentStart hook registers the subagent and binds it to the task or subtask) and who it is. For `--role implementer` that is the marker, the scope line and the context: the reporting rules live in the `awm:implementer` agent. Other roles, or `--full`, get the rules in the header too.

4. **Brief.** The subagent has none of your context. Prompt = the header, unchanged and first, then at most ~40 lines:
   - **Goal** (2-4 sentences, what and why); **Files** to read/change and to leave alone; **Contract** (binding interfaces, schemas, decisions, linked docs, how to verify);
   - **Workspace**: parallel code-changing subagents get `isolation: "worktree"`, a branch, and whether to commit, push or open a PR;
   - **Report**: what changed, files, what is left.

5. **Launch** with the Agent (Task) tool: `description` 3-5 words, `prompt`, `subagent_type` per Roles, `model` per above. Independent subagents go out in one message; do not do their work meanwhile.

6. **Handoff.** Read the board, not only the final message. Own task: `get_task <taskId>` with `view: "full"` (`status`, `summary`, subtasks, `commits` / `prs`, `openQuestions`). Subtask: `get_task <taskId>`: that subtask's `status`, `files`, `commits`, newest `noteEntries` (the plugin adds the subagent's final report). Summarise in a few lines. Not finished: say why from the notes and decide: re-delegate, finish it yourself (`claim_task`), or ask the user.

## Orchestrating a planned task

For a task planned with `/awm:awm-plan` (a `model` per step) the owner is one agent per task, never one per task and one per subtask. **Flat rule:** 0-2 subtasks, or only S steps and none on opus: ONE `awm:implementer` (`sonnet`) with the task-level brief owns the whole task and works the subtasks itself. **Nested:** 3+ subtasks not all S, or an opus step: one `awm:orchestrator` runs an `awm:implementer` per subtask.

- **Main session (nested):** create the task unassigned (no `agentId`, or `release_task` it), run `brief --task <taskId> --role implementer` (no `--subtask`), add the brief (goal, repo and branch or worktree, the repo's finishing rules: commit / PR / merge / deploy per its CLAUDE.md) and launch `subagent_type: "awm:orchestrator"` (`model` omitted = opus, or `"sonnet"`). Do not touch the task while it runs; then step 6.
- **Orchestrator:** `claim_task`; per subtask in plan order: `in_progress`, `brief --task <taskId> --subtask <subtaskId> --role implementer`, launch `awm:implementer` with the subtask's `model`, read the result (`get_task`), set the subtask `done` (or `blocked` with a note) itself. Schema, migration and shared-contract steps go first and alone; parallel only for different files (one message, `isolation: "worktree"` for code). Then verify, commit / link, finish per the repo's CLAUDE.md (delete its branches after the merge; the main session removes its worktree) and write the handoff.
- **Nesting limit:** with no Agent tool the orchestrator does the subtasks itself, in order.

## Notes

- One task per subagent: it never claims your task; leave a delegated own task's status alone while it runs.
- With `hooks.subagents: false` in `.claude/awm.json` the hook ignores the marker: the subagent registers itself (the header tells how) and sets its subtask `done` itself.
