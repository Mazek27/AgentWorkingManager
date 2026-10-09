---
name: awm-review
description: This skill should be used when the user says "awm review", "review this task", "code review the task", "review my changes on the board" or asks for a review of the work done on a task on the AWM (AgentWorkingManager) task board. Reviews the git changes of the task with a reviewer subagent and files every confirmed finding as a `review:` subtask.
---

# AWM review: review a task's changes and file the findings as subtasks

Review the changes made for an AWM task with ONE reviewer subagent, file every confirmed finding as a `review:` subtask of the task, then fix them. Use the AWM MCP tools (server `awm`) by their bare names and pass your `agentId` to every call. Reuse the `agentId` and `projectId` of this session (AWM session-start context, "AWM: you are agent ..." prompt line, or `register_agent` earlier in the conversation); if there is none, run `/awm:awm-start` first.

Arguments: `[--base <ref>] [--level low|medium|high]`. `--base <ref>` reviews the changes since that git ref instead of the point where you claimed the task. `--level` forces a review level (default: chosen from the size of the diff).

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
   node "<dir>/awm-review.mjs" scope --task <taskId> [--base <ref>] [--level <level>]
   ```

   **Script location rule:** `<dir>` is the directory of the `awm-doc.mjs` path printed in the AWM session-start context (protocol step 13: `node "<dir>/awm-doc.mjs" ...`). If the context has no such path, tell the user this skill needs the AWM plugin's session-start context (start a new session) and stop. The `scope` command only reads (AWM and git) and prints one JSON object; exit 1 means bad input (read the message and fix the arguments), exit 2 means AWM or git failed (tell the user the message).

   Fields: `base` (`ref`, `sha`, `source`: `arg` = `--base`, `claim` = last commit before you claimed the task, `linked` = parent of the task's oldest linked commit when that lies before the claim (a resumed task), else of its first linked commit, `root` = whole history), `diffCommand` (`git diff <sha>`: committed, staged and unstaged changes since the base), `files` (`path`, `insertions`, `deletions`), `untracked` (new files, not in the diff), `stat` (`files`, `insertions`, `deletions`, `lines`), `level`, `model` and `existingReview` (titles of the task's earlier `review:` subtasks).

   If `stat.files` is 0 and `untracked` is empty, there is nothing to review: tell the user and stop. If `base.source` is `root` or the file list looks far too large for the task (for example `main` was merged in after the claim), say so and offer to re-run with `--base <ref>` before spending a review on it.

3. **Reviewer subagent.** Spawn ONE subagent with the Agent (Task) tool, `model` = the `model` from `scope`. It has none of your context, so the prompt is self-contained and contains:
   - the task: `taskId`, its title and your `agentId`;
   - the scope: `base.sha`, `diffCommand`, the `files` list and the `untracked` files (to read in full);
   - `existingReview`: these were already reported; do not raise them again;
   - the focus of the `level` (see Levels), and that it only reports findings in the changed code;
   - how to work: read the diff with `diffCommand`, list candidate problems, then verify each one by reading the surrounding code (callers, types, tests) before marking it `confirmed`. A candidate it cannot confirm is `uncertain`; one it disproves is `rejected`. Do not edit any file;
   - the findings format, a JSON document:

     ```json
     { "findings": [
       { "file": "src/a.ts", "line": 42, "summary": "Null deref when the list is empty",
         "verdict": "confirmed", "scenario": "Call parse([]) -> items[0].id throws TypeError" }
     ] }
     ```

     `file` is repo-relative (`/` or `\`), `line` is optional (an integer >= 1), `summary` is 1-200 characters (one sentence: what is wrong), `verdict` is `confirmed`, `uncertain` or `rejected`, `scenario` is optional text (up to 20000 characters). Every `confirmed` finding needs a reproducible failure `scenario`: the input or sequence of steps and the wrong result;
   - how to finish: write the findings JSON to a temporary file with the Write tool (UTF-8, outside the repository, e.g. in the system temp folder), run the apply command with `--findings <file>` and return its output as the result:

     ```
     node "<dir>/awm-review.mjs" apply --task <taskId> --agent <agentId> --level <level> --base-sha <sha> --findings "<file>"
     ```

     with `<dir>` filled in (the real scripts directory, from the Script location rule) and `<level>` / `<sha>` from `scope`. Scenarios hold code, `$`, backticks and non-ASCII text, so never put the JSON in a shell command line or an unquoted heredoc. Only if a file cannot be written, pipe the JSON to `--findings -` safely: in Bash with a quoted heredoc (`<<'EOF'`), in PowerShell with a single-quoted here-string (`@'` ... `'@`, the closing `'@` at column 0) after `$OutputEncoding = New-Object System.Text.UTF8Encoding $false` (stock Windows PowerShell 5.1 pipes ASCII and turns `zły` into `z?y`). The subagent reports through AWM via this script only and must not change the status of the task or of any subtask. With no findings it still runs `apply` with `{ "findings": [] }`, which notes that no issues were found. If `apply` exits 2 after printing a JSON line with `partialFailure` on stderr, the subagent returns that line and the error.

   `apply` files every `confirmed` finding as a subtask `review: <file>:<line> <summary>` (the scenario goes into that subtask's notes), skips findings that match an earlier `review:` subtask (attaching the scenario to it when that subtask has no notes yet), and adds one task note listing the `uncertain` and `rejected` findings that were not filed.

4. **Relay.** Read the `apply` output the subagent returned (`created`, `skipped`, `invalid`, `noteAdded`) and tell the user: N filed as `review:` subtasks (titles), M skipped as duplicates of earlier review subtasks, and the uncertain/rejected findings from the task note. If `invalid` is not empty, say which findings were malformed. If the subagent did not run `apply` or it failed, run it yourself with the findings it returned; re-running is safe (filed findings are skipped, a missing scenario note is added to the existing subtask).

5. **Fix.** Work through the new `review:` subtasks: `update_subtask` to `in_progress`, fix the problem (the subtask notes hold the scenario), re-check it, then `update_subtask` to `done`. After every commit call `add_links` as usual. Rejected findings need no action; ask the user about the uncertain ones if they look important.

## Notes

- Re-running the review later does not duplicate earlier `review:` subtasks: a finding in the same file with the same summary, or within 3 lines of an existing `review:` subtask (any status, also `done`), is skipped.
- `scope` never changes anything. Only `apply` writes to AWM (subtasks and notes, never a task or subtask status), and neither touches the repository.
- Review subtasks are plain subtasks, so the task can only be finished once they are `done` (or you say in the summary why one is not fixed).
- Notes and subtask notes are Markdown (GFM).
