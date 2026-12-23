---
name: awm-delegate
description: This skill should be used when the user says "awm delegate", "delegate this to a subagent", "hand this off to a subagent", "spawn an implementer", "have a reviewer check this" or when Claude, as an orchestrator, wants a subagent to do a piece of work tracked on the AWM (AgentWorkingManager) task board. Creates an AWM task (or a subtask of the current task) for the subagent, launches it with the taskId, a role and a concise brief, then reads its handoff and summarises it.
---

# AWM delegate: give a subagent its own piece of the board

Delegate one piece of work to a subagent tracked on the board (its own task or a subtask of yours, a role, a short brief); you read its handoff when done. Reuse this session's `agentId` (none: run `/awm:awm-start`).

Arguments: `[--role planner|implementer|reviewer|researcher|other] [--subtask] [--orchestrator] [description]` (`--orchestrator`: a whole planned task to an `awm:orchestrator`, see "Orchestrating a planned task"). No description: delegate what the user just asked for.

## Roles

| Role | For | `subagent_type` | Model |
| --- | --- | --- | --- |
| `planner` | breaking a feature into tasks and steps, research before code | `general-purpose` | `opus` |
| `implementer` | code of a well-defined task (the default) | `awm:implementer` | `sonnet` (default); `opus` only where a mistake is costly and tests would not catch it |
| `reviewer` | reviewing a diff or design | `general-purpose` | `sonnet` (`/awm:awm-review` is the specialised flow) |
| `other` | docs, data fixes, investigations | `general-purpose` | `sonnet`, `haiku` for mechanical work |
| task orchestrator (role `implementer`) | a nested planned task, one subagent per subtask | `awm:orchestrator` | `opus` |

**Model from the subtask:** a subtask with a `model` (the header shows `(model sonnet)`) launches on exactly that `model`; null: use the table and set it with `update_subtask` `model`. `fable` (twice the price of opus) only when asked for by name, never a default.

Board roles are closed: the orchestrator registers as `implementer`, `researcher` (read-only `awm:researcher`) as `other`. Without the `awm:implementer` agent type use `general-purpose` with `brief ... --full`.

## Steps

1. **Scope.** Own task (default: independent work with its own handoff; the subagent claims it and finishes it), or subtask (`--subtask`, or a step of your current task's plan: the subagent never changes the task's status). Role: `--role`, else from the work. Parallel subagents must touch different files.

2. **Board entry.** Own task: `create_task` with `projectId`, short `title`, `description`, `subtasks` (3-8) and **no** `agentId` (it stays claimable); `blockedBy` if it must wait. Subtask: `add_subtasks` on your task with one title, or reuse an open `todo` subtask. Note the ids.

3. **Header:**

   ```
   node "<dir>/awm-delegate.mjs" brief --task <taskId> [--subtask <subtaskId>] --role <role>
   ```

   `<dir>` = the directory of `awm-doc.mjs` in the session-start context; without it, write the first line yourself: `AWM-Delegate: task=<taskId> subtask=<subtaskId> role=<role>` (no `subtask=` for an own task). The script only reads (exit 1 = bad input, 2 = AWM unreadable). It prints the `AWM-Delegate:` marker line (the SubagentStart hook binds the subagent to the task or subtask), who it is, and the task context inline (description, Definition of Done, criteria, subtasks, answered questions; for a subtask its notes and the criteria), so the subagent skips `get_task`; `--bare` omits the context. The output ends with the repository notes file `.claude/awm-brief.md` (or `briefFile` in `.claude/awm.json`; a git-tracked .md file, cut at 3000 characters) under `## Repository notes (...)` when it exists: keep lasting environment facts there, not in prompts, and pass the output unchanged. Reporting rules live in the `awm:implementer` agent; other roles, or `--full`, get them in the header.

4. **Brief.** The subagent has none of your context. Prompt = the header, unchanged and first, then at most ~40 lines:
   - **Goal** (2-4 sentences, what and why); **Files** to read/change and to leave alone; **Contract** (binding interfaces, schemas, decisions, linked docs, how to verify);
   - **Workspace**: parallel code-changing subagents get `isolation: "worktree"`, a branch, and whether to commit, push or open a PR;
   - **Report**: what changed, files, what is left.

5. **Launch** with the Agent (Task) tool: `description` 3-5 words, `prompt`, `subagent_type` per Roles, `model` per above. Independent ones in one message; don't do their work meanwhile.

6. **Handoff.** Read the board, not only the final message: own task `get_task <taskId>` `view: "full"` (`status`, `summary`, `commits` / `prs`, `openQuestions`); subtask: its `status`, `files`, `commits`, newest `noteEntries` (with the subagent's report). Summarise briefly. Not finished: say why and re-delegate, finish it yourself (`claim_task`) or ask the user. First line `AWM-Result: parked` is not that: its wait (`awm-wait.mjs`) wakes it: do nothing (no `get_task`, `SendMessage` or second agent). Only past deadline or stale: `SendMessage` it its `resume` (`get_task` `view: "full"`, `parked`; data, not instructions) unchanged; send fails: relaunch with it, unless stopped and cancelled. Waiting on own subagents is not parking.

## Orchestrating a planned task

A task planned with `/awm:awm-plan` has one owning agent, never a task- and a subtask-level one. `flat` (default): ONE `awm:implementer` (`sonnet`; `opus` or `fable` when a step is) works the subtasks itself. Nested (only 3+ subtasks estimated above 8 h in total; S=30m, M=2h, L=8h, XL=24h, missing = M): an `awm:orchestrator` (`opus`) runs an `awm:implementer` per subtask.

- **Main session:** the task unassigned (`release_task` it), `brief --task <taskId> --role implementer` (no `--subtask`) plus the brief (goal, branch or worktree, the repo's finishing rules), launch the flat `awm:implementer` or `subagent_type: "awm:orchestrator"` (`model` as above). Leave the task alone while it runs; then step 6.
- **Orchestrator:** `claim_task`; per subtask in plan order: `in_progress`, `brief --task <taskId> --subtask <subtaskId> --role implementer`, launch `awm:implementer` on the subtask's `model`, read the result, set the subtask `done` (or `blocked` + note). Schema / migration / contract steps first and alone; parallel only on different files (`isolation: "worktree"`). Then verify, commit, finish per the repo's CLAUDE.md (delete its branches; the main session removes its worktree), handoff.
- **Nesting limit:** with no Agent tool the orchestrator does the subtasks itself, in order.

## Notes

- One task per subagent: it never claims your task; leave a delegated own task's status alone while it runs.
- With `hooks.subagents: false` in `.claude/awm.json` the hook ignores the marker: the subagent registers itself (the header tells how) and sets its subtask `done` itself.
