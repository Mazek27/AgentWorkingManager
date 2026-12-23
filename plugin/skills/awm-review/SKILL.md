---
name: awm-review
description: This skill should be used when the user says "awm review", "review this task", "code review the task", "review my changes on the board" or asks for a review of the work done on a task on the AWM (AgentWorkingManager) task board. Reviews the git changes of the task with a reviewer subagent and files every confirmed finding as a `review:` subtask.
---

# AWM review: review a task's changes and file the findings as subtasks

Review the changes made for an AWM task with ONE reviewer subagent, file every confirmed finding as a `review:` subtask, then fix them. Reuse this session's `agentId` (none: run `/awm:awm-start`).

Arguments: `[--base <ref>] [--level low|medium|high] [--focus security|correctness|any]`. `--base` reviews from that ref instead of the claim point (default: the parent of the task's oldest linked commit, so earlier sessions of a resumed task are included). `--level` forces a level (default: by diff size). `--focus` narrows the review (default: the project's review gate focus, else `any`).

Commit your work first: a review of uncommitted changes is recorded as dirty and does not satisfy the merge gate.

## Levels

| Level | Picked for | Reviewer model | Focus |
| --- | --- | --- | --- |
| `low` | up to 200 changed lines | `haiku` | correctness bugs only, high confidence |
| `medium` | up to 1000 changed lines | `sonnet` | `low` plus edge cases, error handling, Windows paths |
| `high` | more than 1000 changed lines | `opus` | `medium` plus security, concurrency, performance, API contract |

Changed lines = insertions + deletions of tracked files since the base (untracked files are listed, not counted).

## Steps

1. **Task.** The current task (`Current task #T` in the "AWM: you are agent ..." line, else `You were working on task #T` in the session-start context); else ask.

2. **Scope**, from the task's repository (or `--cwd <dir>`):

   ```
   node "<dir>/awm-review.mjs" scope --task <taskId> [--base <ref>] [--level <level>] [--focus <focus>]
   ```

   `<dir>` is the directory of the `awm-doc.mjs` path in the session-start context (none: tell the user to start a new session and stop). It only reads and prints one JSON object; exit 1 = bad input, exit 2 = AWM or git failed (tell the user).

   Fields: `base` (`ref`, `sha`, `source`: `arg`, `claim`, `linked`, `root`), `diffCommand` (`git diff <sha>`), `files` (`path`, `insertions`, `deletions`), `untracked`, `stat`, `level`, `model` (the gate's model when set, else the level's), `focus`, `reviewGate` (`enabled`, `focus`, `model`, `maxFindingsSeverity`, or null) and `existingReview` (titles of earlier `review:` subtasks).

   `stat.files` 0 and no `untracked`: nothing to review, stop. `base.source` `root` or a far too large file list (e.g. main merged in after the claim): say so and offer `--base <ref>` first.

3. **Reviewer subagent.** Spawn ONE with the Agent (Task) tool: `subagent_type: "awm:reviewer"`, `model` = the `model` from `scope` (the `model` you put in its prompt, and in `apply --model`, is the one actually launched; a gate that forces a model rejects any other). Its system prompt (`agents/reviewer.md`) holds the rules (candidate -> verify -> `confirmed`/`uncertain`/`rejected`, the findings JSON, running `apply`, never editing files). It has none of your context and works as you (the SubagentStart hook hands it your agentId: never put your agentId or credential in its prompt), so the prompt carries only: `taskId` and title, `level` and its focus, `focus`, `model`, the scripts directory `<dir>`, and from `scope`: `base.sha`, `diffCommand`, `files`, `untracked`, `existingReview`.

   No `awm:reviewer` type (older plugin): use `general-purpose` and put the rules of `agents/reviewer.md` into the prompt.

   `apply` files every `confirmed` finding as a subtask `review: <file>:<line> <summary>` (optional `severity` first in its notes, the scenario in its notes), skips findings matching an earlier `review:` subtask (attaching the scenario if it has no notes yet) and adds one task note listing the uncertain and rejected ones.

4. **Relay** the `apply` output (`created`, `skipped`, `invalid`, `noteAdded`, `verdict`, `recorded`): the `verdict` (`pass`/`fail` by the project's tolerated severity; recorded on the task for the current HEAD when `recorded` is true, else say `recordError`), N filed (titles), M skipped as duplicates, the uncertain/rejected findings from the task note, and any malformed (`invalid`). If the subagent did not run `apply` or it failed, run it yourself with its findings; re-running is safe.

5. **Fix.** Work through the new `review:` subtasks (notes hold the scenario) (`update_subtask` in_progress, then done) with `add_links`; rejected findings need no action, ask the user about important uncertain ones. After fixing and committing, run the review again to record a passing verdict.

## Notes

- A re-run does not duplicate: a finding in the same file with the same summary, or within 3 lines of an existing `review:` subtask (any status), is skipped.
- `scope` changes nothing; only `apply` writes (subtasks and notes, never a status), and neither touches the repository.
- Finish the task once the review subtasks are `done`, or say why one is not fixed.
