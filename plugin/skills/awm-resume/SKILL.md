---
name: awm-resume
description: This skill should be used when the user says "awm resume", "resume task", "continue the AWM task", "restore context", "where was I" or asks to pick up an AWM (AgentWorkingManager) task again, and after /clear or a context compaction when the work on a board task continues. Rebuilds the context of the task from the board and git (handoff, notes, answered questions, files, commits) and continues with the next step.
---

# AWM resume: rebuild the context of a task and continue

Pick up an AWM task where it was left: take (or re-take) the task, read its handoff, notes and answered questions, open the files it touched, and continue with the next subtask. Use the AWM MCP tools (server `awm`) by their bare names and pass your `agentId` to every call. Reuse the `agentId` and `projectId` of this session (AWM session-start context, "AWM: you are agent ..." prompt line, or `register_agent` earlier in the conversation); if there is none, run `/awm:awm-start` first.

Arguments: `[taskId]`.

## Limits

The digest is capped so a resume stays cheap: at most 15 files to open (up to 50 more are only listed), the 10 newest commits (40 lines each), task notes up to 2000 characters, the 10 newest note entries (600 characters each) and subtask notes up to 400 characters. If you need more, read it with `get_task`.

## Steps

1. **Task.** Use the `taskId` argument. Without one, use the current task: the `Current task #T` part of the "AWM: you are agent ..." prompt line, else the `You were working on task #T` line of the session-start context (both come from the state the plugin saves per session). If there is neither, run the script with `--latest` in step 3 instead of `--task`: it picks the newest task of this project in the AWM session state, and you must confirm that task with the user before claiming it.

2. **Claim.** Call `claim_task` with the `taskId` and your `agentId`. (With `--latest` the task is only known after step 3: run step 3 first, confirm the task with the user, then claim it.)
   - Success (the task is yours, also when you already held it or took over an orphaned one): continue. If the result has `wipWarning` (you now hold more `in_progress` tasks than the project's WIP limit; it never blocks), tell the user in one line and finish or `release_task` one of your other tasks before claiming more.
   - Held by another live agent: tell the user who holds it and offer a read-only review of the digest (step 3) or another task. Do not edit code for that task and do not take it over.
   - Waiting on dependencies: show the `blockedByTasks` of the result (title, status, `#id`) and stop.

3. **Digest.** Run the script with Bash or PowerShell, from the repository the task is about (or pass `--cwd <dir>`):

   ```
   node "<dir>/awm-resume.mjs" --task <taskId>
   ```

   or `node "<dir>/awm-resume.mjs" --latest` when step 1 found no task.

   **Script location rule:** `<dir>` is the directory of the `awm-doc.mjs` path printed in the AWM session-start context (protocol step 13: `node "<dir>/awm-doc.mjs" ...`). If the context has no such path, tell the user this skill needs the AWM plugin's session-start context (start a new session) and stop.

   The script only reads (AWM and git), never claims or changes anything, and prints Markdown: `Handoff`, `Subtasks` with the `Next step`, `Notes`, `Questions`, `Files to open`, `Other linked files` and `Commits` (`git show --stat` per commit; "(not in this clone)" when the commit is not in this repository). Exit 1 means bad input (read the message; "no recent task for this project in the AWM session state" with `--latest` means ask the user which task), exit 2 means AWM or git failed (tell the user the message). With `--latest` the output has a line "Picked from session state ...: confirm with the user."; do so before claiming.

4. **Read.** Read the handoff (what changed, what remains), the notes and the questions. Act on the answered ones: an `answered:` line is a decision of the human, so follow it instead of asking again. An `open:` question is still waiting; do not repeat it, and use `wait_for_answer` only when you cannot go on without it.

5. **Open the files.** Open the paths under "Files to open" with the Read tool, at most 15. Only mention the "Other linked files" (do not read them unless a step needs them). The commit stats show which files each commit touched.

6. **Continue.** Summarise in 3-5 lines: what the task is, what is done, what remains and any answered decision that changes the plan. Propose the next step: the digest's `Next step` (the first `in_progress` subtask, else the first `todo`). Set it to `in_progress` with `update_subtask` (if it is not already) and go on with it, unless the user asked you to wait. After every commit call `add_links` as usual.

## Notes

- The script never claims; claiming is `claim_task` (step 2).
- If the task is already `done`, say so and ask the user what they want (reopening is the user's call).
- Notes and subtask notes are Markdown (GFM).
