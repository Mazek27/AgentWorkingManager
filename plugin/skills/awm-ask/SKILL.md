---
name: awm-ask
description: This skill should be used when the user says "awm ask", "ask the human and wait", "wait for my answer", "I'll answer on the board", "ask me on the AWM board" or wants a question about the current task asked on the AWM (AgentWorkingManager) task board and answered there. Asks the question with ask_human, shows a desktop toast and waits for the answer on the board.
---

# AWM ask: ask the human on the board and wait for the answer

Ask the human a question about the current task (`ask_human`), show a desktop toast, and wait (`wait_for_answer`) instead of guessing. Reuse this session's `agentId` (none: run `/awm:awm-start`).

Arguments: `[--timeout <minutes>] [--options "a|b|c"] [--subtask <id>] <question>`.

- `--timeout <minutes>`: how long to wait; default 30, whole number clamped to 1..240.
- `--options "a|b|c"`: one-click answers, split on `|`, trimmed, empties dropped; 1..6 entries of at most 80 characters, else tell the user what is wrong and stop.
- `--subtask <id>`: the subtask the question is about.
- `<question>`: the rest, at most 2000 characters (missing: ask for it; longer: ask to shorten). Write it so it can be answered without this conversation (what is decided, the choices, your recommendation).

## Steps

1. **Task.** The current task (`Current task #T` in the "AWM: you are agent ..." line, else `You were working on task #T` in the session-start context); none: ask the user to claim one (`/awm:awm-start`) and stop.

2. **Ask:** `ask_human { taskId, agentId, question, options?, subtaskId?, toUser?, kind? }`. `kind` (`decision` | `approval` | `info` | `blocker`) only when clear from the request; `toUser` is one of `register_agent` `users`. Keep the `questionId`. On failure (e.g. 5 open questions, task done) tell the user and stop.

3. **Toast (best effort):**

   ```
   node "<dir>/awm-notify.mjs" --task <taskId> --question <questionId>
   ```

   Pass only the two ids, never the question text: the script reads question and options from the board, so no free text reaches the shell. `<dir>` is the directory of the `awm-doc.mjs` path in the session-start context (none: tell the user to start a new session and stop). It prints `{"shown":true|false}`; ignore failures, the question is on the board either way.

4. **Wait.** `iterations = ceil(timeout * 60 / 50)`. Round `i` calls `wait_for_answer { questionId, timeoutSec: 50, agentId }`; the last round uses the remaining seconds (`timeout * 60 - 50 * (iterations - 1)`, minimum 1). Stop once `status` is not `open`. After every 6th round still `open` print one line (`<elapsed>` = whole minutes waited; the default 30 minutes are 36 rounds, with a line after rounds 6, 12, 18, 24, 30):

   ```
   Still waiting for an answer to <questionId> (<elapsed> of <timeout> min).
   ```

5. **Answered:** state the answer in ONE sentence ("The answer is ...: I will ...") and act on it. **Cancelled:** say so and stop; do not guess.

6. **Timeout** (still `open`): tell the user, and offer: cancel with `cancel_question { questionId, agentId }`; keep it open, continue with another subtask and read the answer later from `get_task` `questions`; or wait another round (step 4 again).

## Notes

- The Notification hook toasts once per open question when Claude Code goes idle; the Stop hook does not nag while `openQuestions` > 0.
- Toasts are off with `hooks.notify: false` in `.claude/awm.json` or `AWM_NOTIFY=0`. The human answers on the board (buttons for options, free text always possible).
