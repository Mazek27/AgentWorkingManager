---
name: awm-handoff
description: This skill should be used when the user says "awm handoff", "write the handoff", "wrap up this task", "finish the AWM task" or "close the task with a summary" for a task on the AWM (AgentWorkingManager) task board. Collects the git changes of the task, drafts the handoff summary, checks the Definition of Done and finishes or releases the task.
---

# AWM handoff: wrap up a task with a verified summary

Write the handoff `summary` (`changed`, `files`, `remaining`, `followUps`, `ownerActions`, `notVerified`) from the real git changes, confirm only the Definition of Done items that were verified, and finish the task (or hand it off unfinished). Reuse this session's `agentId` (none: run `/awm:awm-start`).

Arguments: `[taskId] [--yes] [--base <ref>]`. `--yes` skips the approval question (step 6) and never closes a task with open subtasks (step 7). `--base <ref>` measures from that ref instead of the claim point; by default the base reaches back to the parent of the task's oldest linked commit (earlier sessions of a resumed task included).

## Steps

1. **Task.** The `taskId` argument, else the current task (`Current task #T` in the "AWM: you are agent ..." line or `You were working on task #T` in the session-start context), else ask.

2. **Collect the changes:**

   ```
   node "<dir>/awm-handoff.mjs" --task <taskId> [--base <ref>]
   ```

   `<dir>` is the directory of the `awm-doc.mjs` path in the session-start context (none: tell the user to start a new session; stop). Run it from the task's repository (or `--cwd <dir>`). It only reads and prints one JSON object: exit 1 = bad input, exit 2 = AWM or git failed (tell the user).

   Fields: `base` (`ref`, `sha`, `source`: `arg`, `claim`, `linked`, `root` = whole history), `commits` (newest first), `diff`, `files` (max 50; `filesTruncated`), `uncommitted` (max 50; `uncommittedTruncated`), `openSubtasks`, `dod`, `dodRequired`, `unpushed` (null = no remote), `openCriteria`, `reviewGate` (`required`; `state`: `none`, `failed`, `dirty`, `stale`, `open-findings`, `wrong-model`, `ok`; `model` = the model the gate forces; `problem`) and `draft` (`changedHint`, `files`, `remaining`, `followUps`, `ownerActions`, `notVerified`, `friction`). With `base.source` = `root` or a file list too large for the task: say so, re-run with `--base <ref>`.

3. **Write the `summary`.** `changed`: 1-3 sentences (what and why, not a commit list) from `draft.changedHint`, the diff and this conversation. `files`: exactly `draft.files` (never from memory; mention `filesTruncated` > 0). `remaining`: `draft.remaining` edited, plus known issues no list covers, `""` if none.
   **Lists.** Always pass all three, `[]` when there is nothing, and do not repeat their items in `remaining`: `followUps: [{title, why}]` (work for a later task), `ownerActions: [{text}]` (only the owner can do it: pull, restart, a decision), `notVerified: [text]` (what was not checked, e.g. "only related tests ran", "not viewed in a browser"). The `draft` lists are empty: fill them from the diff and this conversation.
   **Checks.** Before the handoff run the related tests, typecheck and lint through `node "<dir>/awm-test.mjs" <test|typecheck|lint> --task <taskId> -- <command>` (`<dir>` as above; lint defaults to `pnpm lint`) so the results land on the task; green test + typecheck confirm the tests DoD item.
   **Retro.** Always pass `summary.retro: {friction: [...], notes?}`: what slowed you down (flaky test, tool trap, unclear brief, waits), at most three short lines, or an explicit `[]` when nothing did. Start from `draft.friction` (failed tool calls of the task, empty without a tool trace): keep only real friction and say why. A missing retro never blocks the handoff.

4. **Definition of Done.** Use `dod` (else the project's `definitionOfDone`). List `- [ ] <text> #<id>` and say which were verified this session and how; only those go into `dodConfirmed`. Hook test evidence ("AWM: tests green ...", "Test evidence: ...") counts unless a later run failed. `dodRequired`: never finish with an empty `dodConfirmed`; nothing verifiable: hand off unfinished (7 (c)).
   **Criteria:** list `openCriteria` as `- [ ] <text>`; tick the verified ones by passing their ids (`get_task` `criteria`) as `criteriaDone` on the finishing `update_task` (step 7; no separate `update_criterion` calls), explain the rest in `notVerified` or `add_note`.

5. **Uncommitted and unpushed changes.** Non-empty `uncommitted`: warn ("N files are not committed: ..."), offer to commit (then `add_links`, re-run the script). Non-empty `unpushed` or an unmerged PR: run `/awm:awm-ship` (PR, gates, lease, merge, deploy) before finishing.

6. **Approval.** Show the draft (summary, DoD checklist with the ids to confirm); wait for approval or edits (`--yes` skips this).

7. **Finish.**
   - **Review gate:** `reviewGate.required` and `state` not `ok`: with `problem`, do not review; tell the user and hand off unfinished (below). Else run `/awm:awm-review` first, on `reviewGate.model` when given (ask the user; fix the `review:` subtasks, commit, re-run this script). With `--yes` do not finish: hand off unfinished (below) and tell the user the gate state.
   - **No open subtasks:** `update_task` `status: "done"` with `summary`, `dodConfirmed` and `criteriaDone` (`in_review` when the project requires review).
   - **Open subtasks, interactive:** ask: (a) mark them done (one `update_subtask` with `subtaskIds` and `status: "done"`) and close, (b) close, listing them in `followUps`, (c) hand off unfinished: `update_task` with `summary` (no `status`), then `release_task` with `note: "Unfinished; see the handoff summary."`.
   - **Open subtasks with `--yes`:** always (c); tell the user it was released, not closed.
   - **After the PR is merged:** delete the merged local branch (`git branch -D <branch>` from a checkout that is not on it). Remove a worktree this session's task created: `ExitWorktree` with remove if entered via `EnterWorktree`, else `git worktree remove <path>` from outside it. Never touch other sessions' worktrees.

8. **Result.** Handle `hint` (a summary field is missing), `dodWarning` (verify, call again with all verified ids, or explain in `add_note`), `branchWarning` (push and merge), `criteriaWarning` and a `requireCriteria` rejection (tick the verified criteria, finish again). End with one line: task `#id`, new status, number of files.

## Notes

- With a SessionStart "Gates" line, run `node "${CLAUDE_PLUGIN_ROOT}/scripts/awm-gate.mjs" --task <id> --agent <agentId>` before `git push` / `gh pr create` and fix failures first.
- Running it again replaces the summary (the activity log keeps the history). The script and skill never change the repository.
