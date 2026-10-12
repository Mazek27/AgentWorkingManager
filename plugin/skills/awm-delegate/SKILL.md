---
name: awm-delegate
description: This skill should be used when the user says "awm delegate", "delegate this to a subagent", "hand this off to a subagent", "spawn an implementer", "have a reviewer check this" or when Claude, as an orchestrator, wants a subagent to do a piece of work tracked on the AWM (AgentWorkingManager) task board. Creates an AWM task (or a subtask of the current task) for the subagent, launches it with the taskId, a role and a concise brief, then reads its handoff and summarises it.
---

# AWM delegate: give a subagent its own piece of the board

Delegate one piece of work to a subagent so that it is tracked on the AWM board: the subagent gets an AWM task (or a subtask of your current task), a role and a short brief, reports through AWM while it works, and you read its handoff when it is done. Use the AWM MCP tools (server `awm`) by their bare names and pass your `agentId` to every call. Reuse the `agentId` and `projectId` of this session (AWM session-start context, "AWM: you are agent ..." prompt line, or `register_agent` earlier in the conversation); if there is none, run `/awm:awm-start` first.

Arguments: `[--role planner|implementer|reviewer|other] [--subtask] [description of the work]`. Without a description, delegate what the user just asked for.

## Roles

| Role | For | `subagent_type` | Model |
| --- | --- | --- | --- |
| `planner` | breaking a feature down into tasks and steps, research before code | `general-purpose` | `opus` |
| `implementer` | writing the code of a well-defined task (the default) | `awm:implementer` (carries the AWM protocol) | `sonnet` (the agent's default); pass `model: "opus"` for risky or cross-cutting changes |
| `reviewer` | reviewing a diff or a design and reporting findings | `general-purpose` | `sonnet`; `/awm:awm-review` is the specialised review flow |
| `other` | anything else (docs, data fixes, investigations) | `general-purpose` | `sonnet`, `haiku` for mechanical work |

Fallback: if the plugin is older or `awm:implementer` is not among the available agent types (or the launch fails with an unknown agent type), use `general-purpose` and the full header (`brief ... --full`, step 3).

The role is stored on the subagent's AWM agent (`register_agent` `role`) and shows on the Agents page and as the List / Board role filter.

## Steps

1. **Scope.** Decide what the subagent does and pick:
   - **own task** (the default): independent work with its own handoff. The subagent claims the task, works through its subtasks and finishes it.
   - **subtask** (`--subtask`, or a step of the plan of your current task): the subagent works on one step of your current task (the `Current task #T` part of the "AWM: you are agent ..." line). You keep the task; the subagent never changes its status.
   - **role**: `--role`, else from the work (see Roles).

   If the work is unclear, ask the user before delegating. Split work for parallel subagents so they touch different files.

2. **Create the board entry.**
   - Own task: `create_task` with `projectId`, a short `title`, a `description` (what and why) and `subtasks` (3-8 step titles), **without** `agentId`, so it stays unassigned for the subagent to claim. Add `blockedBy` when it must wait for another task. Note the task id.
   - Subtask: `add_subtasks` on your current task with one title, or reuse an open `todo` subtask of its plan. Note the task and subtask ids.

3. **Header.** Run the script with Bash or PowerShell:

   ```
   node "<dir>/awm-delegate.mjs" brief --task <taskId> [--subtask <subtaskId>] --role <role>
   ```

   **Script location rule:** `<dir>` is the directory of the `awm-doc.mjs` path printed in the AWM session-start context (protocol step 13: `node "<dir>/awm-doc.mjs" ...`). If the context has no such path, write the header yourself: first line `AWM-Delegate: task=<taskId> subtask=<subtaskId> role=<role>` (leave out `subtask=` for an own task), then the reporting rules below. The script only reads AWM. Exit 1 means bad input (unknown role, a subtask of another task): fix the arguments; exit 2 means AWM could not be read: tell the user.

   It prints the header: the `AWM-Delegate:` marker line (the plugin's SubagentStart hook reads it, registers the subagent with that role, binds it to that task or subtask and creates no extra subtask) and who the subagent is. For `--role implementer` that is all (two lines): the reporting rules (claim, subtask statuses, notes, `ask_human`, the finish with `update_task` done + `summary` or `update_subtask` done) are in the `awm:implementer` agent. For the other roles, or with `--full` (the fallback for `general-purpose`), the header also carries those rules.

4. **Brief.** The subagent has none of your context. Write the prompt as the header, unchanged and first (the marker must stay in the first lines), followed by a concise brief:
   - **Goal**: what to build or find out, and why, in 2-4 sentences.
   - **Files**: the files and folders to read and change, and what to leave alone.
   - **Contract**: interfaces, schemas, conventions and decisions that bind it (link docs instead of pasting them), plus how to verify (tests to run, expected result).
   - **Workspace**: when subagents run in parallel and change code, launch each with `isolation: "worktree"` and tell it which branch to create, and whether it commits, pushes or opens a PR.
   - **Report**: end with what changed, the files, and what is left.

   Keep it under about 40 lines. Never paste secrets or long files.

5. **Launch.** Start the subagent with the Agent (Task) tool: `description` = a 3-5 word summary, `prompt` = header + brief, `subagent_type` per the Roles table (`awm:implementer` for an implementer; a read-only type such as `Explore` only for a planner or reviewer that writes nothing but AWM), `model` per the Roles table (omit it for `awm:implementer` unless you want opus). Independent subagents go out in one message so they run in parallel. Do not do the delegated work yourself meanwhile.

6. **Handoff.** When the subagent finishes, read the result from the board, not only its final message:
   - Own task: `get_task <taskId>`: `status`, `summary` (`changed`, `files`, `remaining`), the subtasks, `commits` / `prs`, `openQuestions`.
   - Subtask: `get_task <taskId>`: that subtask's `status`, `files`, `commits` and its newest note entries (`noteEntries` with its `subtaskId`; the plugin adds the subagent's final report there).

   Summarise it for the user (or for your own next step) in a few lines: done or not, what changed, files, commits / PR, what is left, open questions. If the task is not `done` (`in_progress`, `blocked`, released) or the subtask is not `done`, say why from its notes and decide: delegate again with a sharper brief, finish it yourself (`claim_task` the task), or ask the user. Follow-ups listed in `remaining` of an own task become board tasks as usual.

## Notes

- One task per subagent: a subagent never claims your task, and you do not change the status of a delegated own task while it runs.
- With `hooks.subagents: false` in `.claude/awm.json` the hook ignores the marker: the subagent then registers itself (the header tells it how, with the role) and sets its subtask `done` itself.
- A subagent started without the header still gets a subtask of your current task from the plugin, but no role and no task of its own.
- Notes, descriptions and summaries are Markdown (GFM).
