---
name: awm-cleanup
description: This skill should be used when the user says "awm cleanup", "clean up the board", "clear stale tasks", "close outdated tasks", "remove obsolete tasks", "tidy the backlog" or asks to get old, finished-in-effect, duplicate or abandoned tasks off a project's AWM (AgentWorkingManager) task board. Finds the candidates, checks each against the code and git, asks once for approval, then closes, merges or frees them.
---

# AWM cleanup: clear stale and obsolete tasks off a board

Every open task gets one verdict backed by evidence, the user approves the list once, and only then the board changes. Reuse this session's `agentId` (none: run `/awm:awm-start`).

Arguments: `[<project>] [--dry-run]`. `<project>` is a project name, looked up with `list_projects` (default: this session's project; no match: show the names and stop). `--dry-run`: stop after step 3.

The `awm:board-review` agent only comments on tasks; this skill is the one that closes them. Agents cannot delete tasks: "off the board" means `done` with a reason, which the user can reopen.

## Steps

1. **Collect.** `get_board_review { projectId }` and `list_tasks { projectId, limit: 200, compact: false }` (follow `nextCursor` until it is gone; a large result lands in a file, read it with `jq`). Keep the total: the list in step 3 accounts for all of it.

   Set aside every task a live agent holds: `assignedAgentId` is set, `status` is `in_progress` or `in_review`, and `orphaned` is false. Also set aside this session's own current task. They get the verdict `keep` whatever their age.

2. **Verify.** Read the rest by title and description, and pick the candidates: flagged by the review as stale, orphaned or duplicate; naming files, features or tools that may be gone; follow-ups older than a later rewrite; two tasks with the same goal. For each candidate `get_task` (notes, open steps, answered questions, `blocks`), then look in the project's repo (its `rootPath`), on the default branch as fetched (`git fetch`, then `git grep` / `git log` on `origin/<default>`; the checkout may be on another branch): does the file or symbol still exist, does `git log --grep=<key>` show the fix, is the linked PR merged. More than about 15 candidates: split the checks over read-only subagents, which return evidence and write nothing.

   | Verdict | Evidence it needs | Change in step 4 |
   |---|---|---|
   | `done` | commit, PR or code that delivers what the task asks, and no open step or criterion with real work left | close |
   | `obsolete` | the code, feature or plan it is about is gone, or an accepted decision or the user dropped it | close |
   | `duplicate` | both tasks read; same goal | link to the one that stays and close |
   | `free` | work still needed, and `orphaned` is true (`todo` too) or it is `in_progress` with nobody assigned | unassigned, `todo` |
   | `ask` | looks dead, but only the user can tell (priority, plans, another machine) | none until the user decides |
   | `keep` | everything else | none |

   Age, a thin description and a stale holder are reasons to look, never evidence for closing. An orchestration task and its epic are not duplicates. An orchestration task whose remaining work all has its own open tasks is `done`, even with unticked steps; name those tasks in the evidence. An epic with open children (open tasks whose `parentId` is its id) is `keep`. No local checkout of the project: `done` and `obsolete` need evidence on the board itself (merged PR, handoff, decision), else `ask`.

3. **Show the list and ask once.** One table with every task that is not `keep`, grouped by verdict:

   ```
   | Key | Title | Age | Verdict | Evidence |
   | AWM-12 | Fix the Node search test | 40 d | obsolete | packages/server removed in PR #550 |
   ```

   Below it: the counts per verdict, which add up to the total of step 1 (`keep`: the number, and how many of those were kept without `get_task` or a code check), what closing unblocks (`blocks`), and work that would be lost by closing (put it on the task that stays, or offer a new task). Then ask: apply all, some (by key), or none; put the `ask` rows as short questions. End the turn and wait. Without the user's answer in this chat nothing changes: a routine, a `/loop` or a subagent ends here with the list as its result.

4. **Apply the approved rows only.** Another project than this session's: the server refuses this session's `agentId` there; `register_agent` with that `project` first and use the `agentId` it returns for these calls. For each, `get_task` again first; skip it when it changed since step 1 (new holder, newer activity) and say so.
   - `done` / `obsolete`: `update_task { taskId, agentId, status: "done", summary: { changed: "Closed by cleanup (<verdict>): <evidence>", files: [], remaining: "" } }`. No `dodConfirmed` and no ticked criteria: this session did not do the work. Open questions on it: `cancel_question` with the same reason.
   - `duplicate`: `add_note` on the task that stays with anything only the duplicate says, then `link_tasks { taskId: <duplicate>, agentId, kind: "duplicates", targets: [<stays>], close: true }`.
   - `free`: `update_task { taskId, agentId, status: "todo", unassign: true }` and `add_note` with where the work stands (branch, open step).

   A refused write (review gate, required criteria, new holder): leave the task as it is and report the reason. Never tick criteria or change project settings to get a task closed.

5. **Report.** In chat: closed, merged, freed and skipped (key and reason each), and the open count before and after. One `post_message { projectId, agentId }` with the same counts and the closed keys. Undo for one task: `update_task` `status: "todo"`.
