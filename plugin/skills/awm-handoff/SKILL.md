---
name: awm-handoff
description: This skill should be used when the user says "awm handoff", "write the handoff", "wrap up this task", "finish the AWM task" or "close the task with a summary" for a task on the AWM (AgentWorkingManager) task board. Collects the git changes of the task, drafts the handoff summary, checks the Definition of Done and finishes or releases the task.
---

# AWM handoff: wrap up a task with a verified summary

Write the handoff `summary` (`changed`, `files`, `remaining`) of an AWM task from the real git changes, confirm only the Definition of Done items that were verified, and finish the task (or hand it off unfinished). Use the AWM MCP tools (server `awm`) by their bare names and pass your `agentId` to every call. Reuse the `agentId` and `projectId` of this session (AWM session-start context, "AWM: you are agent ..." prompt line, or `register_agent` earlier in the conversation); if there is none, run `/awm:awm-start` first.

Arguments: `[taskId] [--yes] [--base <ref>]`. `--yes` skips the approval question (step 6) and never closes a task that still has open subtasks (step 7). `--base <ref>` measures the changes from that git ref instead of the point where you claimed the task.

The base covers all linked work of the task, also the commits of earlier sessions of a resumed task (it reaches back to the parent of the oldest linked commit); `--base <ref>` always overrides it.

## Steps

1. **Task.** Use the `taskId` argument. Without one, use the current task: the `Current task #T` part of the "AWM: you are agent ..." prompt line, else the `You were working on task #T` line of the session-start context. If there is neither, ask the user which task.

2. **Collect the changes.** Run the script with Bash or PowerShell:

   ```
   node "<dir>/awm-handoff.mjs" --task <taskId> [--base <ref>]
   ```

   **Script location rule:** `<dir>` is the directory of the `awm-doc.mjs` path printed in the AWM session-start context (protocol step 13: `node "<dir>/awm-doc.mjs" ...`). If the context has no such path, tell the user this skill needs the AWM plugin's session-start context (start a new session) and stop. Run it from the repository the task is about (or pass `--cwd <dir>`). It only reads (AWM and git) and prints one JSON object; exit 1 means bad input (read the message and fix the arguments), exit 2 means AWM or git failed (tell the user the message).

   Fields: `base` (`ref`, `sha`, `source`: `arg` = `--base`, `claim` = last commit before you claimed the task, `linked` = parent of the task's oldest linked commit when that lies before the claim (a resumed task), else of its first linked commit, `root` = whole history), `commits` (newest first), `diff` (tracked files changed and line counts), `files` (sorted, repo-relative, at most 50; `filesTruncated` = how many more there were), `uncommitted` (changed but not committed, at most 50; `uncommittedTruncated` = how many more), `openSubtasks`, `dod`, `reviewGate` (`required`: the project's second-model review gate is on; `state`: `none`, `failed`, `dirty`, `stale`, `open-findings` or `ok`) and `draft` (`changedHint`, `files`, `remaining`). If `base.source` is `root`, the commit list and file list cover the whole history; say so and offer `--base <ref>` before writing the summary. If the file list looks too large for the task (for example `main` was merged in after the claim), re-run with `--base <ref>` (the commit the task really started from).

3. **Write the `summary`.**
   - `changed`: 1-3 sentences, from `draft.changedHint`, the diff and this conversation (what and why, not a list of commits).
   - `files`: exactly `draft.files`. Paths come from the diff, never from memory. If `filesTruncated` > 0, mention in `changed` or `remaining` that more files were touched.
   - `remaining`: `draft.remaining`, edited, plus known issues and follow-ups; `""` if there are none.

4. **Definition of Done.** Use `dod` from the script; when it is empty, use the project's `definitionOfDone` (`register_agent` / `get_task` result or the "Definition of done" lines of the session-start context). List every item as `- [ ] <text> #<id>` and say which ones were actually verified in this session and how (a test run, a command, a file you read). Only those ids go into `dodConfirmed`; never confirm an item you did not verify. Test evidence from the AWM hooks counts as verified: when this session got `AWM: tests green (...). Definition-of-Done item(s) #a, #b can be confirmed ...` (test hook) or `Test evidence: ...; confirm #a, #b in dodConfirmed.` (Stop hook) for this task, put those ids in `dodConfirmed`, unless a later test run of the task failed. For the unverified ones, offer to verify them now.

   **Acceptance criteria.** List `openCriteria` (unticked texts from the script) as `- [ ] <text>`. Tick each one you verified in this session with `update_criterion` (`done: true`; the ids come from `get_task`'s `criteria`), and never tick one you did not check. Explain the others in `remaining` or with `add_note`. An empty `openCriteria` means nothing to do.

5. **Uncommitted changes.** If `uncommitted` is non-empty, warn the user ("N files are not committed: ...") and offer to commit first (then `add_links` the commit and run the script again). The summary should describe committed work.

6. **Approval.** Show the draft (`changed`, `files`, `remaining`, the DoD checklist with the ids you will confirm) and wait for the user's approval or edits. With `--yes`, skip this question and continue.

7. **Finish.**
   - **Review gate:** when `reviewGate.required` and `reviewGate.state` is not `ok`, run `/awm:awm-review` first (interactive: ask the user; fix the `review:` subtasks, commit, then re-run this script). With `--yes` do not finish: hand off unfinished as below (`update_task` with `summary`, no `status`, then `release_task`) and tell the user the review gate is not satisfied (state).
   - **No open subtasks** (`openSubtasks` is empty): `update_task` with `taskId`, `agentId`, `status: "done"`, `summary`, `dodConfirmed`.
   - **Open subtasks, interactive:** ask which of three: (a) mark them done with `update_subtask` and close the task, (b) close the task anyway with them listed in `remaining`, (c) hand off unfinished work. For (c) call `update_task` with `summary` (no `status`), then `release_task` with `note: "Unfinished; see the handoff summary."`.
   - **Open subtasks with `--yes`:** always (c), and tell the user the task was released, not closed, because subtasks are open.
   - **After the PR is merged:** delete the merged local branch (`git branch -D <branch>` from a checkout that is not on it). If this session works in a worktree of its own that the task created, remove it: `ExitWorktree` with remove when the session entered it with `EnterWorktree`, else `git worktree remove <path>` from outside it. Never touch other sessions' worktrees.

8. **Result.** If the `update_task` result has a `hint`, `dodWarning` or `criteriaWarning`, follow the `awm-start` rules: a `hint` means a summary field is missing (add it and call again); a `dodWarning` lists the unconfirmed items: verify them and call `update_task` again with all verified ids, or explain in `add_note` why they do not apply; a `criteriaWarning` lists unticked acceptance criteria: tick the verified ones with `update_criterion`, explain the rest in `add_note`. A rejection naming acceptance criteria (`requireCriteria`) means: tick the verified ones, then finish again. Finish with one line: the task `#id`, its new status and the number of files in the summary.

## Notes

- When the project has gates (SessionStart "Gates" line), run `node "${CLAUDE_PLUGIN_ROOT}/scripts/awm-gate.mjs" --task <id> --agent <agentId>` before `git push` / `gh pr create`, and fix failures first.
- Run it again after more work: a new summary replaces the old one (the board keeps the latest handoff, the activity log keeps the history).
- The script and this skill never change the repository. Only `update_task`, `update_subtask` and `release_task` write to AWM.
- The summary limits: `changed` and `remaining` up to 2000 characters each, `files` up to 50 paths. `summary`, `remaining` and notes are Markdown (GFM): short paragraphs, `-` lists, backticks for paths, commands, ids and SHAs.
