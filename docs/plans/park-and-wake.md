# Plan: park-and-wake (AWM-679)

Status: spec, accepted by the owner (D1-D4, question 2GuWP4tVJiaq); spike done (section 6). An agent that waits for a long run, a lease, an answer or another task ends its turn as **parked**, and the end of the wait resumes that same agent once. The main session does not relay.

Each claim about Claude Code carries a mark: **[doc]** documented, **[obs]** observed in session transcripts or in the section 6 spike, **[n/v]** not verified. Claims about this repo were read in the code at `487ae524`; line numbers are from that commit. Harness version here: 2.1.357.

## Summary

- **Most relays need no new mechanism.** Claude Code already wakes a background subagent when that subagent's own background command ends. The rule is: one wait = one `run_in_background` command owned by the waiting agent.
- A small script, `awm-wait.mjs`, is that command. It also keeps the agent live on the board and records the park.
- The board gets a **park record** beside the task status, not a new status.
- A mod (hooks module) covers the rest: a wait whose command is gone, and the notices that reach the main session for nothing. The spike passed (section 6).
- The board can never wake an agent, and nothing wakes one while its parent session is closed (section 4).

Why (audit of 880 subagents, 120 main sessions): 74 of 140 relayed messages said only "your run finished, continue". The median gap from hand-back to resume was 4.9 min, p90 175 min, 45 h in total. 391 of 819 notifications to main sessions were "waiting on its own background work"; after 89% of them the main session made no tool call.

## Owner decisions

| # | Question | Recommendation |
|---|---|---|
| D1 | What keeps a parked task from going stale? (a) the waiting process sends heartbeats; (b) the server exempts it until a deadline | **(a)**. No change to the stale, claim or cleanup rules, and a dead wait shows as stale in 15 min. With (b) a crashed session hides its task until the deadline. |
| D2 | A parked task went stale (its session died). May `autoResume` give it to an `awm worker`? | **Not before the park's deadline.** The run may still be going, and a worker would start it again. After the deadline: as today. |
| D3 | May the AWM mod send messages and mute notices? Today it only reads. | **Yes, if the spike passes**, with a repo switch like the other hooks (`hooks.wake`). **Off unless `true`** (changed from "default on" when it was built: a mod's send is not reviewed, so a repo opts in). |
| D4 | A delegated step ends with a report that has no result line: `done` as today, or leave it `in_progress`? | **Keep `done`**, so older agents behave as before. Only a result line changes it. |

## 1. From "run finished" to one resume

### 1a. The cheap path: the agent owns the wait (no relay)

"When that command ends, Claude Code sends the subagent a notification." [doc: [sub-agents](https://code.claude.com/docs/en/sub-agents)] In one orchestrating session, 183 such notifications reached 20 subagents after their turn had ended. [obs] The notice carries the command's description, exit code and output file, not the output itself. [obs]

`awm-lock.mjs acquire --wait <sec>` (`leaseAcquire`, `plugin/scripts/awm-lock.mjs:424`, up to 86400 s) already fits: started in the background it exits 0 with the token, or 3 when it gives up. `hold` (`renewLoop`, `:631`) keeps a lease for a process, but wakes nobody.

New `plugin/scripts/awm-wait.mjs`, always started with `run_in_background`:

| Form | Ends when |
|---|---|
| `-- <command>` | the command exits (preferred: the run itself is the wait) |
| `--status-file <path> [--pid <pid>]` | the file exists, or the pid is gone without it (for a detached run) |
| `--until-task <id> --status <s,...>` | the other task has one of the statuses (polls `GET /api/tasks/:id`; `waitForChange` exists over MCP only) |
| `--question <id>` | the question is answered or cancelled (polls the `questions` of `GET /api/tasks/:id`) |

Common options: `--agent`, `--task`, `--subtask`, `--timeout <sec>` (required), `--resume "<text>"`. The script:

1. writes the park record (section 2) and removes it when it ends;
2. sends `POST /api/agents/:id/heartbeat` every 5 min; a stop request in the answer ends the wait;
3. prints as its last lines the outcome (`exit 1 after 2 s`, `answered: ...`, `timed out`) and the resume text, so the agent finds both in the output file;
4. exits with the command's code, or 0 (condition met) / 3 (timed out) / 4 (process gone, no status file);
5. ends when its own parent process is gone, so no loop outlives its session;
6. goes on without a park record when the board is down or too old.

`awm-lock.mjs acquire --wait` gets the same park record (kind `lease`). It re-posts at least every 120 s, so the agent should stay live meanwhile (read in the code, not tested).

One wait per agent at a time. A failed run also wakes the agent, so the resume text must say what to do on a non-zero exit.

### 1b. What can address one agent when 1a does not apply

1a does not apply when the waiting command died, was never started, or belonged to a foreground subagent (its commands stop with its run [doc: [tools-reference](https://code.claude.com/docs/en/tools-reference)]).

| Path | Reaches | Use |
|---|---|---|
| Mod: `$.session.send({to: {agentId}, text})` | the chosen subagent, "the same delivery the SendMessage tool makes" [doc: [mods API](https://code.claude.com/docs/en/plugins/mods/api)]; a send to a finished one resumes it once, with its history, also in auto mode [obs: spike] | **the fallback wake** |
| Mod: `$.prompt.submit` | the main conversation, one turn [doc] | no |
| `asyncRewake` hook, exit 2 | the session [doc: [hooks](https://code.claude.com/docs/en/hooks)]; the input has no agent id | no |
| `SubagentStop` returning `block` | keeps the subagent running: a busy wait | no |
| `FileChanged`, `Notification`, async hooks | nobody that is idle [doc] | no |
| Monitor tool | whoever started it; at most 30 min per watch, 10 min in a `-p` run [doc] | worse than 1a for a single event |

### 1c. The mod

AWM already ships a module, `plugin/hooks/monitor/register.tsx`: a 2 s timer (`startTimer`, `:216`), `$.agent.list()` (`:123`), file reads and board GETs (`pollBoard`). Add to it, for park records of **its own session** only:

- **Wake.** When an agent has sent no heartbeat for 10 min and is not running, the wait is lost. Address it by the harness agent id in the park record, never through `$.agent.list()`: a finished agent can drop out of the list, and after `claude --resume` the list is empty, yet a send to the stored id works. [obs: spike] The mod checks the condition itself where it can (status file, task, question, deadline; for a lost lease wait the text says to acquire again). Then it calls `POST /api/agents/:id/park/wake`. The server hands the resume text out once (a second caller gets 409), and the mod sends it. The text says that this is a new run and needs a new `SubagentHandback`; without that, one auto-mode agent handed back its old report and the new answer was lost. [obs: spike]
- **Auto mode.** A mod's send is not reviewed; the woken agent's actions are (a requested force push was denied, 2 of 2). [obs: spike] So send only the resume text the agent itself stored.
- **Refused send** (`isDelivered: false`). "the session was stopped and nobody has sent input since": the mod gives the claim back and tries again after the next `turn.complete`. "was stopped ... Treat its work as cancelled": the mod drops the wake and does not retry. [obs: spike, headless interrupt, not the Esc key]
- **Mute.** `agent.report` fires "before an agent's report reaches its parent"; returning `{consumed: reason}` means "the parent gets no notice and waits no longer" [doc: [type declarations](https://raw.githubusercontent.com/anthropics/claude-code/main/mods/types/claude-code.d.ts)]. It fires for the "waiting on its own background work" notice; consuming it saves the parent's turn, and the later report still arrives. [obs: spike] Mute only when the agent has a live park record (own session, before its deadline, not wake-claimed) **and** `parentAgentId` is absent (the parent is the main conversation). A nested agent is never muted, also not when its parent has finished and the notice goes to main: a nested orchestrator that is still waiting for the agent would otherwise stop waiting (muting under a running parent was not tried). The event has no field for "interim", so the text must be exactly the harness's own note ("This agent has not reported yet: ..."); an interim text the agent wrote itself is shown.

Between the claim and the send a crash can lose one wake. That is the safe side: never two resumes. The task then shows "wake sent" and an old time.

## 2. Board state: the park record

Not a sixth status: `blocked` means an external blocker, and a new status would touch every status switch, filter and old client. The task stays `in_progress`.

One expand-only migration (number from `reserve_number`):

```sql
CREATE TABLE agent_parks (
  agent_id         TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  task_id          TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  subtask_id       TEXT REFERENCES subtasks(id) ON DELETE CASCADE,
  kind             TEXT NOT NULL,   -- command | file | lease | task | question
  target           TEXT NOT NULL,   -- what is waited for, one line
  resume           TEXT NOT NULL,   -- prepared text, max 2000 chars
  session_id       TEXT,            -- parent session
  harness_agent_id TEXT,            -- id for SendMessage / $.session.send
  since            TEXT NOT NULL,
  deadline         TEXT NOT NULL,
  wake_claimed_at  TEXT
);
```

- REST: `PUT` and `DELETE /api/agents/:id/park`, `POST /api/agents/:id/park/wake`. **No MCP tool**: the scripts write the record, and `tools/list` is at its size cap.
- Activity: `task.parked {kind, target, deadline}` and `task.unparked {reason, waitedSec}`. These rows also give the numbers to judge this plan by.
- The task DTO gets `parked?: [{agentId, agentName, subtaskId, kind, target, since, deadline, wakeClaimedAt}]`, left out when empty so existing goldens do not change. `resume` and the two session ids are only in the task detail.
- The record goes away when the wait ends, when its task is done or released, or when another agent claims the task.
- The two harness ids: the `SubagentStart` hook knows both (`saveSubagent`, `plugin/hooks/scripts/subagent-lifecycle.mjs:573`). `awm-wait.mjs` must be able to read them from the plugin's state by AWM agentId.

**What the owner sees:** a chip on the card and a line on the task page, for example `Parked 42 min: run "related tests", until 18:30`. Past the deadline it turns into a warning. A wait for a question stays in "Needs input" as today; other parks do not need the human and stay out of `GET /api/waiting`.

**How a parked task stays safe (with D1 = heartbeats):**

| Mechanism | Rule today | Parked |
|---|---|---|
| Stale sweep, `orphaned` | `last_seen_at` older than 15 min (`mark_stale`, `crates/awm-db/src/repo/agents.rs`) | not reached: a heartbeat every 5 min |
| Claim by another agent | `is_agent_stale` (`crates/awm-core/src/services/agents.rs:205`) | not reached. If the wait died, the claim result also returns the park record, so the new agent looks for the run first |
| Agent cleanup | `last_seen_at` only (`mark_removed_idle`), default 10 min | not reached at the default. A project that sets less than 5 min still removes parked agents; AWM-653 decides whether cleanup skips agents with open work |
| `autoResume` / `awm worker` | any `in_progress` task with a stale assignee (`due_tasks`, `crates/awm-db/src/repo/auto_resume.rs:18`) | one more condition: no park record with a deadline in the future (D2) |
| `awm-orchestrate.mjs state resume` | an orphaned task becomes `relaunch` (`classifyResume`, `plugin/scripts/lib/orchestrate.mjs`) | new action `parked`, tested before `relaunch`: prints what it waits for, the harness agent id and the resume text |

With D1 = (b) the same exemption has to go into all of these: the sweep, cleanup, `is_agent_stale` and its TypeScript twin `isTaskClaimableBy`, and `due_tasks`.

A park does not extend a lease. A long run that needs one uses `awm-lock.mjs hold` (AWM-869 documents it).

## 3. Hand-back contract

The harness has one hand-back for "done" and "I wait". The first line of the message tells them apart, like the `AWM-Delegate:` line does for prompts:

```
AWM-Result: parked kind=command until=2026-12-23T18:30:00Z
Waiting for: related tests of awm-core
Resume: Read <output file>. Exit 0: commit and go on with step 3. Else: fix the first failure and run it again.
```

`AWM-Result: done` and `AWM-Result: blocked` are the other two values. The agent writes the line; the board record is the source of truth when both exist. The agent starts the wait **first**, then hands back.

**`subagent-lifecycle.mjs`.** Today `subagentStop` sets a step to `done` for any report text and to `blocked` for none (`:715`). An interim stop therefore closes the step, and a "blocked because ..." report closes it too. Change:

| At SubagentStop | Step status | Mapping | Note |
|---|---|---|---|
| park record of this agent, or `parked` line | unchanged (`in_progress`) | kept | none (the record says it) |
| `blocked` line | `blocked` | removed | report |
| `done` line, or no line (D4) | `done` | removed | report |
| no report | `blocked` | removed | as today |

An own-task agent loses its mapping at every stop (`:672`); keep it too while parked. `rememberHandback` (`:341`) must clear the stored message after a parked stop, or the next stop reads the old one. Each stop replaces the step's measured effort (it does not add up), so the time spent parked must not be counted as work: the harness's `duration_ms` includes it. [obs: spike] `SubagentStart` fires again at the wake, with the same `agent_id`, and a second `SubagentStop` follows. [obs: spike]

**`awm-orchestrate`, on a parked hand-back** (section "When an agent hands back unfinished"):

1. Do nothing: no `get_task`, no `SendMessage`, no second agent. The slot stays used.
2. `awm-orchestrate.mjs status` lists parked tickets with kind, target and age. Act only on one that is past its deadline or stale: `SendMessage` the same agent the printed resume text, unchanged.
3. The agent is gone (the send fails): relaunch, with the resume text in the prompt. Not when the refusal says it was stopped and its work is cancelled: then start a new one only if the user asks.

`awm-delegate` step 6 and the wait lines in `plugin/agents/implementer.md:21` and `orchestrator.md:36` get the same rule and name `awm-wait.mjs`. The open-question rule (`:23`, `:38`) changes from "end the run with the question" to "park with `--question`". The question still goes into the hand-back, so the human sees it in chat. These texts change what agents do: protocol bump and plugin minor version. The orchestrate skill is near its 6000 byte limit, so replace text there, do not add.

An orchestrator that waits for its own subagents is not parked. "A run that only waits on agents of its own reports once they have" [doc: type declarations, `agent.report`], but do not rely on the harness to resume a nested one: in 2 of 2 manual-mode runs it was reported finished and never woken (its child's reports went to main), in one auto-mode run it was woken. The cause was not isolated. [obs: spike]

## 4. What stays impossible

| # | Limit | Evidence |
|---|---|---|
| 1 | **The AWM server cannot wake an agent.** Something inside the parent session has to deliver the message. | The documented ways to a subagent are the SendMessage tool, a mod, and the user typing into its transcript [doc: sub-agents, mods API]. No inbound address for one was found. |
| 2 | **A command hook or plain script cannot resume a chosen agent.** | `asyncRewake` wakes "an idle session" [doc: hooks]; no hook output names a target agent. The one exception is indirect: a script the agent itself started in the background (1a). |
| 3 | **An agent cannot simply keep waiting in its turn.** | Foreground commands have a timeout ceiling and can be moved to the background [doc: tools-reference]. The audit counted 203 blocked foreground sleeps [obs]. Parking is the normal state, not a failure. |
| 4 | **Nothing wakes an agent while its session is closed.** Background commands and mod timers belong to that process. | Transcripts persist, and a subagent can be resumed "after restarting Claude Code by resuming the same session" [doc: sub-agents]. A mod send to the stored id reaches it, also after the session was killed while it was parked; the old command's end is then never announced. [obs: spike] |
| 5 | **After Esc / Stop there is no automatic wake through a mod** until the user types something. | `Agent "<id>" was not resumed: the session was stopped and nobody has sent input since` [doc: mods API]. The real Esc key was not tried [n/v]. A headless interrupt, only an approximation, stopped a parked agent and its command: nothing woke it, and mod sends to it stayed refused after new input. A finished agent took a send again after the next user message. [obs: spike] |
| 6 | **An agent the user stopped with `x` refuses messages from Claude.** | "the message is refused and Claude is told the agent was cancelled" [doc: sub-agents]. The same for a mod is assumed: an `x`-stopped agent was not tried [n/v]. A send to one stopped by the headless interrupt is refused. [obs: spike] |
| 7 | **There is no native "parked" hand-back.** | `SubagentHandback` takes one `message`; its report status is only `completed`, `failed` or `stopped` [doc: type declarations]. Hence the text line in section 3. |
| 8 | **No setting that silences the interim notices was found.** | Not in the pages read. A mod's `agent.report` hook does it (main turns 3 to 2 per park) [obs: spike]. Without it every park costs the main session one turn. |
| 9 | **Unattended runs cannot wait for hours in one command.** | Background commands in `-p`, SDK, CI and cloud sessions get 30 min by default and 2 h at most; a `-p` run with a text prompt defaults to 10 min. Local interactive sessions have no limit [doc: tools-reference]. The agent is told about the stop and can wait again. |
| 10 | **"Delivered" does not mean "read".** | `isDelivered: true` means queued at the recipient [doc: type declarations]. In auto mode a woken agent once answered in plain text and then handed back its old report [obs: spike]. |

## 5. Not planned

- A server-side scheduler for wakes (limit 1), a REST long-poll route (a 15 s poll is enough), an MCP `park` tool.
- Several waits per agent, or conditions joined with and / or.
- Changes to `awm worker`: it already waits for an answer and resumes its own session (`wait_until`, `crates/awm-cli/src/commands/worker/runner.rs`).

## 6. Spike (before the hook and mod tickets)

Throwaway mod in a scratch repo, on CLI 2.1.357: headless `claude -p`, haiku, 7 runs for items 1-3 and 10 for items 4-6, mostly one run per case. Not tried: an interactive terminal, auto mode together with `--resume`, two sends at once, muting a nested child while its parent runs.

1. **Own command, no mod.** A background subagent parks on a 2 min command. Which hooks fire at the interim stop and at the wake: `SubagentStop`, and `SubagentStart` again? The code comment at `subagent-lifecycle.mjs:499` says it fires on a resume; the hooks page says only "when a subagent is spawned". What does the parent get?
   **Yes, it wakes itself**, with its history. `SubagentStop` at the interim stop; at the wake `SubagentStart` again (same `agent_id`), then `SubagentStop`. The parent gets two notices ("waiting on its own background work", "finished"), one turn each. `duration_ms` includes the parked time.
2. **Send to a finished subagent.** `$.session.send` from a timer: does it resume, once, with its history? Where does the next report go? Repeat for a nested subagent, with its parent running and with its parent finished.
   **Yes**: one send, one resume, with history. The report goes to main for a direct child, to the parent if it is still running, to main if the parent has finished. A finished child can leave `$.agent.list()`; the stored id still works.
3. **`agent.report` consumed.** Does it fire for the "waiting on its own background work" notice? Does `{consumed}` save the parent's turn, and does the later real report still arrive?
   **Yes to all three**, in manual and auto mode: main turns went from 3 to 2, and the real report arrived.
4. **After `claude --resume`.** Does `$.agent.list()` show the older subagents, and do 2 and 3 work on them?
   **The list is empty**; 2 and 3 work by id, for a finished, a nested and a killed-while-parked agent.
5. **Auto mode.** Is a mod's send reviewed, refused or passed? The declarations say a send to a new `to` is "judged again", but not by what.
   **Passed without review** (debug log: auto mode classifier skipped for the plugin's `SendMessage`). The woken agent's actions are still reviewed: a force push was denied, 2 of 2.
6. **After Esc.** Do the agent's own command notices still wake it?
   **Real Esc not tried** [n/v]. The stream-json interrupt, which may differ from the key, stopped the parked agent and its command. Owner steps, in any interactive session, about 2 min:
   1. Paste: `Start one background subagent (run_in_background true) with this prompt: "Run the Bash command sleep 60 with run_in_background true, then end your turn at once with INTERIM. When you are told it ended, finish with FINAL." Then run sleep 100 yourself in the foreground.`
   2. When the subagent has reported INTERIM or shows as waiting, and main is still in `sleep 100`, press Esc **once**. Type nothing.
   3. Wait until 90 s after the start, then open `/tasks`. Record whether the subagent and its `sleep 60` are running, stopped or finished, and whether FINAL appeared without input.
   4. Type `go on`. Record whether a held FINAL notice arrives now.

If 2 fails, drop the mod wake: the parent then sends the printed resume text (section 3, step 2). If 3 fails, drop the muting. Sections 1a, 2 and 3 stand without the mod.

**Outcome: D3 holds. Mod wake: yes. Muting: yes.** Evidence: items 2 to 5; conditions: section 1c. The open Esc check does not change this: it is about the agent's own command notice, not the mod.

## 7. Implementation tickets

| # | Title | Scope | Blocked by | Model, size |
|---|---|---|---|---|
| T1 | Spike: wake and mute a subagent from a mod | Section 6; results into this file. No product code. | - | opus, M |
| T2 | Board: park record for a waiting agent | Migration, service, three REST routes, activity rows, `parked` on the DTO, record in the claim result, `autoResume` condition (D2), CONTRACT, parity | - | opus, L |
| T3 | Plugin: `awm-wait.mjs`, one background command per wait | Section 1a, heartbeats, park record also from `awm-lock.mjs acquire --wait`, tests, plugin README | T2 | sonnet, M |
| T4 | Plugin: SubagentStop keeps a parked step open | Result line parser, the table in section 3, mapping kept across the second `SubagentStart`, parked time out of the effort (`duration_ms` includes it), tests | T1, T2 | sonnet, M |
| T5 | Protocol and skills: park instead of "not finished" | `awm-orchestrate`, `awm-delegate`, both agent files, guide text, protocol bump; include AWM-869 | T3, T4 | sonnet, M |
| T6 | `awm-orchestrate.mjs`: show parked tickets, `state resume` action `parked` | `status` output, `classifyResume`, tests | T2 | sonnet, S |
| T7 | Web: parked chip and task page line | Card, task page, overdue state, live update, the two activity labels | T2 | sonnet, S |
| T8 | Mod: wake lost waits and mute interim notices | Wake and mute as in section 1c (D3 holds): stored id, new-run resume text, no retry of a stopped agent, mute only under the main conversation; `hooks.wake` switch, README "Monitor pane" no longer read-only | T1, T3, T4; D3 | opus, L |

T1 goes first; T2 can run beside it. After T5 has run for one wave, count the relays and notices again from the activity rows and transcripts. If few lost waits remain, T8 shrinks to the muting.
