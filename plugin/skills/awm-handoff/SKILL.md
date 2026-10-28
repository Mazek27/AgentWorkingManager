---
name: awm-handoff
description: This skill should be used when the user says "awm handoff", "write the handoff", "wrap up this task", "finish the AWM task" or "close the task with a summary" for a task on the AWM (AgentWorkingManager) task board. Collects the git changes of the task, drafts the handoff summary, checks the Definition of Done and finishes or releases the task.
---

# AWM handoff: wrap up a task with a verified summary

Write the handoff `summary` (`changed`, `files`, `remaining`) from the real git changes, confirm only the Definition of Done items that were verified, and finish the task (or hand it off unfinished). Reuse this session's `agentId` (none: run `/awm:awm-start`).

Arguments: `[taskId] [--yes] [--base <ref>]`. `--yes` skips the approval question (step 6) and never closes a task with open subtasks (step 7). `--base <ref>` measures from that ref instead of the claim point; by default the base reaches back to the parent of the task's oldest linked commit (earlier sessions of a resumed task included).

## Steps

1. **Task.** The `taskId` argument, else the current task (`Current task #T` in the "AWM: you are agent ..." line or `You were working on task #T` in the session-start context), else ask.

2. **Collect the changes:**

   ```
   node "<dir>/awm-handoff.mjs" --task <taskId> [--base <ref>]
   ```

   `<dir>` is the directory of the `awm-doc.mjs` path in the session-start context (none: tell the user to start a new session and stop). Run it from the task's repository (or `--cwd <dir>`). It only reads and prints one JSON object; exit 1 = bad input, exit 2 = AWM or git failed (tell the user).

   Fields: `base` (`ref`, `sha`, `source`: `arg`, `claim`, `linked`, `root` = whole history), `commits` (newest first), `diff`, `files` (max 50; `filesTruncated`), `uncommitted` (max 50; `uncommittedTruncated`), `openSubtasks`, `dod`, `dodRequired`, `unpushed` (commits no remote has; null = no remote), `openCriteria`, `reviewGate` (`required`; `state`: `none`, `failed`, `dirty`, `stale`, `open-findings`, `ok`) and `draft` (`changedHint`, `files`, `remaining`). With `base.source` = `root` or a file list too large for the task (e.g. main merged in after the claim), say so and re-run with `--base <ref>`.

3. **Write the `summary`.** `changed`: 1-3 sentences (what and why, not a commit list), from `draft.changedHint`, the diff and this conversation. `files`: exactly `draft.files` (never from memory; mention `filesTruncated` > 0). `remaining`: `draft.remaining` edited, plus known issues and follow-ups, `""` if none. Limits: 2000 characters each, 50 paths.

4. **Definition of Done.** Use `dod` (else the project's `definitionOfDone`). List `- [ ] <text> #<id>` and say which were verified in this session and how; only those go into `dodConfirmed`. Test evidence from the hooks ("AWM: tests green ...", "Test evidence: ...") counts unless a later test run failed. With `dodRequired`, never finish with an empty `dodConfirmed`: verify first; if nothing can be verified, hand off unfinished (7 (c)).
   **Criteria:** list `openCriteria` as `- [ ] <text>`; tick the verified ones with `update_criterion` (`done: true`, ids from `get_task` `criteria`), explain the others in `remaining` or `add_note`.

5. **Uncommitted and unpushed changes.** If `uncommitted` is non-empty, warn ("N files are not committed: ...") and offer to commit first (then `add_links` and re-run the script). Non-empty `unpushed`: push (and merge per the repo's rules) before finishing.

6. **Approval.** Show the draft (summary, DoD checklist with the ids to confirm) and wait for approval or edits; `--yes` skips this.

7. **Finish.**
   - **Review gate:** `reviewGate.required` and `state` not `ok`: run `/awm:awm-review` first (ask the user; fix the `review:` subtasks, commit, re-run this script). With `--yes` do not finish: hand off unfinished (below) and tell the user the gate state.
   - **No open subtasks:** `update_task` `status: "done"` with `summary` and `dodConfirmed` (`in_review` when the project requires review).
   - **Open subtasks, interactive:** ask: (a) mark them done with `update_subtask` and close, (b) close with them listed in `remaining`, (c) hand off unfinished: `update_task` with `summary` (no `status`), then `release_task` with `note: "Unfinished; see the handoff summary."`.
   - **Open subtasks with `--yes`:** always (c); tell the user it was released, not closed.
   - **After the PR is merged:** delete the merged local branch (`git branch -D <branch>` from a checkout that is not on it). Remove a worktree this session's task created: `ExitWorktree` with remove if entered via `EnterWorktree`, else `git worktree remove <path>` from outside it. Never touch other sessions' worktrees.

8. **Result.** Handle `hint` (a summary field is missing), `dodWarning` (verify and call again with all verified ids, or explain in `add_note`), `branchWarning` (push and merge, or explain), `criteriaWarning` and a `requireCriteria` rejection (tick the verified criteria, finish again). End with one line: task `#id`, new status, number of files.

## Notes

- With a SessionStart "Gates" line, run `node "${CLAUDE_PLUGIN_ROOT}/scripts/awm-gate.mjs" --task <id> --agent <agentId>` before `git push` / `gh pr create` and fix failures first.
- Running it again replaces the summary (the activity log keeps the history). The script and skill never change the repository.
