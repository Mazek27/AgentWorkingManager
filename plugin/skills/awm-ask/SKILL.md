---
name: awm-ask
description: This skill should be used when the user says "awm ask", "ask the human and wait", "wait for my answer", "I'll answer on the board", "ask me on the AWM board" or wants a question about the current task asked on the AWM (AgentWorkingManager) task board and answered there. Asks the question with ask_human, shows a desktop toast and waits for the answer on the board.
---

# AWM ask: ask the human on the board and wait for the answer

Ask the human a question about the current AWM task on the board (`ask_human`), show a desktop toast so it is not missed, and wait for the answer (`wait_for_answer`) instead of guessing. Use the AWM MCP tools (server `awm`) by their bare names and pass your `agentId` to every call. Reuse the `agentId` and `projectId` of this session (AWM session-start context, "AWM: you are agent ..." prompt line, or `register_agent` earlier in the conversation); if there is none, run `/awm:awm-start` first.

Arguments: `[--timeout <minutes>] [--options "a|b|c"] [--subtask <id>] <question>`.

- `--timeout <minutes>`: how long to wait for the answer. Default 30, a whole number clamped to 1..240.
- `--options "a|b|c"`: one-click answers, split on `|` and trimmed (empty entries dropped). 1..6 entries of at most 80 characters each; otherwise tell the user what is wrong and stop (nothing is asked).
- `--subtask <id>`: the subtask the question is about (`subtaskId`).
- `<question>`: the rest of the arguments, at most 2000 characters. If it is missing, ask the user for it; if it is longer, ask them to shorten it. Write it so it can be answered without this conversation (what is being decided, the choices and your recommendation).

## Steps

1. **Task.** Use the current task: the `Current task #T` part of the "AWM: you are agent ..." prompt line, else the `You were working on task #T` line of the session-start context. If there is neither, ask the user to claim a task first (`/awm:awm-start`) and stop.

2. **Ask.** Call `ask_human { taskId, agentId, question, options?, subtaskId?, toUser?, kind? }` (`options`, `subtaskId`, `toUser` and `kind` only when given; `toUser` = the user name of the person to ask, one of `register_agent` `users`; `kind` = `decision` (pick one of the options) | `approval` (yes/no sign-off before acting) | `info` (a fact or pointer only the human has) | `blocker` (the human must act outside the board), passed only when it is clear from the user's request). Keep the `questionId` from the result. If it fails (for example the task already has 5 open questions, or it is done), tell the user the error and stop.

3. **Toast (best effort).** Run the script with Bash or PowerShell:

   ```
   node "<dir>/awm-notify.mjs" --task <taskId> --question <questionId>
   ```

   Pass only the two ids, never the question text: the script reads the question and its options from the board and shows the toast `AWM: question on #<taskId>` / `<question> [a / b / c]` itself, so no free text reaches the shell. **Script location rule:** `<dir>` is the directory of the `awm-doc.mjs` path printed in the AWM session-start context (protocol step 13: `node "<dir>/awm-doc.mjs" ...`). If the context has no such path, tell the user this skill needs the AWM plugin's session-start context (start a new session) and stop. The script prints `{"shown":true}` or `{"shown":false}`; ignore any failure, the question is on the board either way.

4. **Wait.** `iterations = ceil(timeout * 60 / 50)`. Round `i` (1..iterations) calls `wait_for_answer { questionId, timeoutSec: 50, agentId }`; the last round uses the remaining seconds instead (`timeout * 60 - 50 * (iterations - 1)`, minimum 1). Stop as soon as the result's `status` is not `open`. After every 6th round (about every 5 minutes) that is still `open`, print one line:

   ```
   Still waiting for an answer to <questionId> (<elapsed> of <timeout> min).
   ```

   `<elapsed>` = whole minutes waited so far. Example: the default 30 minutes are 36 rounds of 50 s, with a line after rounds 6, 12, 18, 24 and 30.

5. **Answered** (`status: "answered"`): state the answer in ONE sentence ("The answer is ...: I will ...") and act on it.

6. **Cancelled** (`status: "cancelled"`): say the question was cancelled on the board and stop; do not guess an answer.

7. **Timeout** (still `open` after the last round): tell the user no answer came within `<timeout>` min and offer three choices:
   - cancel it with `cancel_question { questionId, agentId }`;
   - keep it open and continue with another subtask, then read the answer later from the `questions` of `get_task` (look for this `questionId` with `status: "answered"`);
   - wait another round (run step 4 again with the same `timeout`).

## Notes

- Waiting keeps you live on the board: every `wait_for_answer` call refreshes your heartbeat, so the task is not marked orphaned while you wait.
- The Stop hook does not nag about a quiet task while it has open questions (`openQuestions` > 0).
- The Notification hook reminds the human once per open question with a desktop toast when Claude Code goes idle or waits for input.
- Toasts are off with `hooks.notify: false` in `.claude/awm.json` (the Notification hook) or `AWM_NOTIFY=0` in the environment (the hook and `awm-notify.mjs`). The question is on the board either way.
- The human answers on the board (task page or overview); one-click options are shown as buttons, a free-text answer is always possible.
