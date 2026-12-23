---
name: awm-ask
description: This skill should be used when the user says "awm ask", "ask the human and wait", "wait for my answer", "I'll answer on the board", "ask me on the AWM board" or wants a question about the current task asked on the AWM (AgentWorkingManager) task board and answered there. Asks the question with ask_human, shows a desktop toast and waits once for the answer on the board; a later answer arrives through the plugin hooks.
---

# AWM ask: ask the human on the board

Ask the human a question about the current task (`ask_human`), show a desktop toast and wait once (`wait_for_answer`) instead of guessing; still open: do other work, the plugin hooks report the answer. Reuse this session's `agentId` (none: run `/awm:awm-start`).

Arguments: `[--timeout <minutes>] [--options "a|b|c"] [--recommended <option>] [--subtask <id>] <question>`.

- `--timeout <minutes>`: poll this long instead of once, whole number clamped to 1..240. Only when the user asked in this chat for a longer wait; a subagent never does (nobody sees its wait).
- `--options "a|b|c"`: one-click answers, split on `|`, trimmed, empties dropped; 1..6 entries of at most 80 characters, else tell the user what is wrong and stop.
- `--recommended <option>`: the option you advise; must equal one of the options, else tell the user and stop. With options and no flag, pick it yourself.
- `--subtask <id>`: the subtask the question is about.
- `<question>`: the rest, at most 2000 characters (missing: ask for it; longer: ask to shorten). Write it so it can be answered without this conversation (what is decided, the choices, your recommendation).

## Steps

1. **Task.** The current task (`Current task #T` in the "AWM: you are agent ..." line, else `You were working on task #T` in the session-start context); none: ask the user to claim one (`/awm:awm-start`) and stop.

2. **Ask:** `ask_human { taskId, agentId, question, options?, recommended?, ifNoAnswer?, subtaskId?, toUser?, kind? }`. With `options` always give `recommended` and `ifNoAnswer` (what you do meanwhile, at most 500 characters). Set `kind`: `decision` or `info` (only these proceed while the owner is away), `approval` for sign-offs, `blocker` when the human must act outside the board; `toUser` is one of `register_agent` `users`. Keep the `questionId`. On failure (e.g. 5 open questions, task done) tell the user and stop.

   **`proceedWith` in the result** (owner away): skip steps 3 to 6, say what you go on with in one sentence and do it. Do not wait and do not ask again; the owner confirms or overturns it later. `away: true` with a `hint` (no `proceedWith`): go on with work that does not depend on the answer; only when there is none, continue below.

3. **Toast (best effort):**

   ```
   node "<dir>/awm-notify.mjs" --task <taskId> --question <questionId>
   ```

   Pass only the two ids, never the question text: the script reads question and options from the board, so no free text reaches the shell. `<dir>` is the directory of the `awm-doc.mjs` path in the session-start context (none: tell the user to start a new session and stop). It prints `{"shown":true|false}`; ignore failures, the question is on the board either way.

4. **Wait once:** `wait_for_answer { questionId, timeoutSec: 50, agentId }`. Only with `--timeout`: `iterations = ceil(timeout * 60 / 50)` rounds, the last one with the remaining seconds (`timeout * 60 - 50 * (iterations - 1)`, minimum 1); stop once `status` is not `open`, and after every 6th round still `open` print one line (`<elapsed>` = whole minutes waited):

   ```
   Still waiting for an answer to <questionId> (<elapsed> of <timeout> min).
   ```

   Ask once: never ask the same question again while it is open.

5. **Answered:** state the answer in ONE sentence ("The answer is ...: I will ...") and act on it. **Cancelled:** say so and stop; do not guess.

6. **Still open:** stop polling. `add_note` on the task (`subtaskId` when given) "Waiting for the answer to <questionId>", leave the task `in_progress` (never `blocked` for a question) and continue with work that does not depend on the answer: the plugin's UserPromptSubmit and Stop hooks report it. Nothing left to do: end the turn with the question repeated in chat, so the human can answer there or on the board:

   ```
   No answer yet to <questionId>: <question> (options: <options>). Answer here or on the board; I continue once it is answered.
   ```

   Resume when the answer arrives: the human's next chat message, or a hook that reports the answer. A subagent gets no hook report: it reads the answer with `get_task` `questions`; when it cannot go on it parks (`awm-wait.mjs --question <questionId> --task <taskId> --agent <agentId before the dot> --timeout <sec>` with `run_in_background`, final message's first line `AWM-Result: parked`) and ends its run; the message still carries the question and the questionId, so the agent that launched it can relay it. The wait's end resumes it.

7. **Cancel only with a reason.** When the question is no longer needed (decided elsewhere, e.g. in chat, or overtaken by events), call `cancel_question { questionId, reason, agentId }` with `reason` = "<the decision or why it is moot>; decided by <who>, in <where>" (e.g. "decided by the user in the main chat"). It is the board's record of the decision: never cancel without it, never "owner decision" without the decision itself.

## Notes

- The Notification hook toasts once per open question when Claude Code goes idle; the Stop hook does not nag while `openQuestions` > 0.
- Toasts are off with `hooks.notify: false` in `.claude/awm.json` or `AWM_NOTIFY=0`. The human answers on the board (buttons for options, free text always possible).
