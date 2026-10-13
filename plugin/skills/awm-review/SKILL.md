---
name: awm-review
description: This skill should be used when the user says "awm review", "review this task", "code review the task", "review my changes on the board" or asks for a review of the work done on a task on the AWM (AgentWorkingManager) task board. Reviews the git changes of the task with a reviewer subagent and files every confirmed finding as a `review:` subtask.
---

# AWM review: review a task's changes and file the findings as subtasks

Review the changes made for an AWM task with ONE reviewer subagent, file every confirmed finding as a `review:` subtask of the task, then fix them. Use the AWM MCP tools (server `awm`) by their bare names and pass your `agentId` to every call. Reuse the `agentId` and `projectId` of this session (AWM session-start context, "AWM: you are agent ..." prompt line, or `register_agent` earlier in the conversation); if there is none, run `/awm:awm-start` first.

Arguments: `[--base <ref>] [--level low|medium|high] [--focus security|correctness|any]`. `--base <ref>` reviews the changes since that git ref instead of the point where you claimed the task. `--level` forces a review level (default: chosen from the size of the diff). `--focus` narrows the review (`security`, `correctness` or `any`; default: the project's review gate focus, else `any`).

Commit your work first: a review of uncommitted changes is recorded as dirty and does not satisfy the merge gate.

The base covers all linked work of the task, also the commits of earlier sessions of a resumed task (it reaches back to the parent of the oldest linked commit); `--base <ref>` always overrides it.

## Levels

| Level | Picked for | Reviewer model | Focus |
| --- | --- | --- | --- |
| `low` | up to 200 changed lines | `haiku` | correctness bugs only, high confidence |
| `medium` | up to 1000 changed lines | `sonnet` | `low` plus edge cases, error handling, Windows paths |
| `high` | more than 1000 changed lines | `opus` | `medium` plus security, concurrency, performance, API contract |

"Changed lines" = insertions + deletions of the tracked files since the base (untracked files are listed, not counted). The script picks the level and model; `--level` overrides it.

## Steps

1. **Task.** Use the current task: the `Current task #T` part of the "AWM: you are agent ..." prompt line, else the `You were working on task #T` line of the session-start context. If there is neither, ask the user which task to review.

2. **Scope.** Run the script with Bash or PowerShell, from the repository the task is about (or pass `--cwd <dir>`):

   ```
   node "<dir>/awm-review.mjs" scope --task <taskId> [--base <ref>] [--level <level>] [--focus <focus>]
   ```

   **Script location rule:** `<dir>` is the directory of the `awm-doc.mjs` path printed in the AWM session-start context (protocol step 13: `node "<dir>/awm-doc.mjs" ...`). If the context has no such path, tell the user this skill needs the AWM plugin's session-start context (start a new session) and stop. The `scope` command only reads (AWM and git) and prints one JSON object; exit 1 means bad input (read the message and fix the arguments), exit 2 means AWM or git failed (tell the user the message).

   Fields: `base` (`ref`, `sha`, `source`: `arg` = `--base`, `claim` = last commit before you claimed the task, `linked` = parent of the task's oldest linked commit when that lies before the claim (a resumed task), else of its first linked commit, `root` = whole history), `diffCommand` (`git diff <sha>`: committed, staged and unstaged changes since the base), `files` (`path`, `insertions`, `deletions`), `untracked` (new files, not in the diff), `stat` (`files`, `insertions`, `deletions`, `lines`), `level`, `model` (the review gate's model when the project sets one, else the level's), `focus`, `reviewGate` (`enabled`, `focus`, `model`, `maxFindingsSeverity` of the project's gate, or null) and `existingReview` (titles of the task's earlier `review:` subtasks).

   If `stat.files` is 0 and `untracked` is empty, there is nothing to review: tell the user and stop. If `base.source` is `root` or the file list looks far too large for the task (for example `main` was merged in after the claim), say so and offer to re-run with `--base <ref>` before spending a review on it.

3. **Reviewer subagent.** Spawn ONE subagent with the Agent (Task) tool: `subagent_type: "awm:reviewer"` and `model` = the `model` from `scope` (it overrides the agent's default `sonnet`). The agent's system prompt (`agents/reviewer.md` in the plugin) holds the fixed rules: the candidate -> verify -> `confirmed`/`uncertain`/`rejected` loop, the findings JSON format, safe JSON writing, running `apply`, and never editing files or changing statuses. It has none of your context, so the prompt carries only the data of this run:
   - `taskId` (and its title), your `agentId`, the `level` and its focus (see Levels), the `focus` and the `model` from `scope`;
   - the scripts directory `<dir>` (from the Script location rule);
   - from `scope`: `base.sha`, `diffCommand`, the `files` list, the `untracked` files and `existingReview`.

   If the `awm:reviewer` type is not available (an older plugin or no plugin agents), use `general-purpose` instead and put the rules of `agents/reviewer.md` into the prompt (read that file from the plugin directory next to `<dir>`).

   `apply` files every `confirmed` finding (the optional `severity` goes first into its notes) as a subtask `review: <file>:<line> <summary>` (the scenario goes into that subtask's notes), skips findings that match an earlier `review:` subtask (attaching the scenario to it when that subtask has no notes yet), and adds one task note listing the `uncertain` and `rejected` findings that were not filed.

4. **Relay.** Read the `apply` output the subagent returned (`created`, `skipped`, `invalid`, `noteAdded`, `verdict`, `recorded`) and tell the user the `verdict` (`pass` or `fail`, by the project's tolerated severity; a verdict is recorded on the task for the current HEAD when `recorded` is true, else say `recordError`) and: N filed as `review:` subtasks (titles), M skipped as duplicates of earlier review subtasks, and the uncertain/rejected findings from the task note. If `invalid` is not empty, say which findings were malformed. If the subagent did not run `apply` or it failed, run it yourself with the findings it returned; re-running is safe (filed findings are skipped, a missing scenario note is added to the existing subtask).

5. **Fix.** Work through the new `review:` subtasks: `update_subtask` to `in_progress`, fix the problem (the subtask notes hold the scenario), re-check it, then `update_subtask` to `done`. After every commit call `add_links` as usual. After fixing the `review:` subtasks (and committing), run the review again to record a passing verdict. Rejected findings need no action; ask the user about the uncertain ones if they look important.

## Notes

- Re-running the review later does not duplicate earlier `review:` subtasks: a finding in the same file with the same summary, or within 3 lines of an existing `review:` subtask (any status, also `done`), is skipped.
- `scope` never changes anything. Only `apply` writes to AWM (subtasks and notes, never a task or subtask status), and neither touches the repository.
- Review subtasks are plain subtasks, so the task can only be finished once they are `done` (or you say in the summary why one is not fixed).
- Notes and subtask notes are Markdown (GFM).
