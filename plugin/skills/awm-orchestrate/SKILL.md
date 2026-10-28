---
name: awm-orchestrate
description: This skill should be used when the user says "awm orchestrate", "run the milestone", "implement the whole milestone", "orchestrate these tasks", "run these tickets in parallel" or wants a milestone, an epic's children or a list of planned tasks on the AWM (AgentWorkingManager) task board implemented by parallel subagents. Makes the main session a pure orchestrator - one awm:orchestrator subagent per ready ticket in its own git worktree, a shared brief file, merge + deploy serialised by a lock, slots refilled as tickets finish and dependents become ready, then a consolidation step.
---

# AWM orchestrate: run many planned tickets through parallel task orchestrators

The main session only orchestrates and writes no code. Each ready ticket goes to its own `awm:orchestrator` subagent (claims it, delegates each subtask to an `awm:implementer` on the subtask's `model`, merges, deploys, writes the handoff; see `/awm:awm-delegate` "Orchestrating a planned task"). You launch them, keep slots full, watch the board, consolidate. Reuse this session's `agentId`/`projectId` (none: run `/awm:awm-start`).

Args: `[<milestone>] [--parent <epicId>] [--tasks <id,id,...>] [--max <n>] [--model opus|sonnet]`: one scope, `--max` live orchestrators (default 15), `--model` for them (default `opus`). No scope: ask the user.

`<dir>` is the directory of the `awm-doc.mjs` path in the session-start context. `awm-orchestrate.mjs` there only reads AWM and writes the wave state `wave-state.json` beside the brief; exit 1 = bad input, 2 = AWM unreachable (tell the user).

## Limits

- **Harness cap: 20 concurrent subagents, nested implementers included.** Never raise `--max` above 20; orchestrators that hit the cap do their subtasks themselves.
- **Launch all free slots in one message.** The SubagentStart hook cannot tell which call of a burst a subagent belongs to; each reads its task from the `AWM-Delegate:` first line of its own prompt.
- **One merge + deploy at a time:** the board lease `merge-deploy` (`awm-lock.mjs acquire --agent <agentId> --task <taskId>`, then merge, deploy, health check, `release --token`; `renew --token` when a build outlasts the 30 min ttl; `status --agent <agentId>` shows holder and queue). `acquire` waits up to 540 s: run it as its own Bash call with `timeout: 600000`; exit 3 = still queued, `acquire` again (one heartbeat per retry). No lease notes, no status posts: one note per merge. Fallback without board or with `--local`: `flock` on `/tmp/awm-merge-deploy.lock`; never delete that file, never use a noclobber/mkdir scheme. `reserve_number` is called again INSIDE the lease with the floor from the freshly pulled main (`superseded` = renumber).
- **Worktree guard:** git on the main checkout is blocked, so orchestrators deploy from their own worktree at `origin/main` (`git fetch origin && git checkout --detach origin/main`).
- **Heartbeats:** orchestrators call AWM every 10 minutes (the brief says so); you do not: no fixed-interval heartbeat turns.

## Steps

0. **Resume a wave** (new session after a usage limit or lost login): `node "<dir>/awm-orchestrate.mjs" state resume --brief "<brief>"` prints per ticket finished (remove its worktree), running (leave it) or relaunch (its prompt); then go on at step 5.

1. **Resolve the tickets:** `node "<dir>/awm-orchestrate.mjs" status --milestone "<name>"` (or `--parent <epicId>` / `--tasks a,b,c`; `--project <name>` outside the repo). It groups running, ready, needs input, waiting, stale, held by another agent, blocked, epics (never launched), finished, plus free slots. Tickets without a subtask plan (a `model` per step) are planned first (`/awm:awm-plan`).

2. **Orchestration task:** `create_task` (assigned to you) `Orchestrate <scope>` with wave subtasks (`Wave 1: <n> ready tickets`, `Wave 2: dependents as they unblock`) and a last `Consolidate: all tickets done, board + health check, handoff`, each with `estimate` and `model` `opus`. Wave 1 `in_progress`; `post_message` the plan.

3. **Shared brief:** `node "<dir>/awm-orchestrate.mjs" brief --milestone "<name>" --project "<project>" > "<scratchpad>/brief.md"`. Fill the `TODO` lines from the repo's `CLAUDE.md` (reserved numbers, deploy command, health check, binding rules); keep the lease, merge, deploy-from-worktree, heartbeat and handoff parts. Running orchestrators read it only at start: note any later change.

4. **Launch a wave:** `node "<dir>/awm-orchestrate.mjs" next --milestone "<name>" --brief "<scratchpad>/brief.md" [--running <n>] [--max <n>] [--branch-prefix feat/] [--orchestrator <orchestration taskId>] --json` records the launched tickets in the wave state and returns one prompt per free slot (`--running` = live orchestrators of this session when others share the scope). Launch all in one message with the Agent tool: `subagent_type: "awm:orchestrator"`, `isolation: "worktree"`, `model` = `--model` (omit for opus), `description` and `prompt` as printed; `add_note` the ids.

5. **Loop until every ticket is finished:**
   - Wait for task notifications (an orchestrator finished) or a Monitor on `awm-lock.mjs status` (lease change); no fixed-interval heartbeat turns. Then run `status`: its "Open questions" section lists every open question of the unfinished tickets (also the ones the orchestrators' implementers asked) with its age: print each one (ticket, questionId, age, question, options) to the user in every cycle, never "no questions" without that check.
   - A finished orchestrator: `state set --brief <brief> --task <id> --status done|failed --worktree <path>`, read its ticket (`get_task` `view: "full"`: `status`, `summary`, `prs`, `commits`), not only its message. Not `done`: read its notes, then relaunch, take over or ask the user.
   - A `done`, merged ticket: `git worktree remove <path>` from this session.
   - Refill: run `next` again for newly ready tickets, up to the cap. A **stale** ticket: check whether its subagent still runs before relaunching (a relaunch takes it over with `claim_task`).
   - `add_note` on the wave subtask at each refill; set a wave `done` and the next `in_progress` when its tickets finish.

6. **Consolidate** (all tickets finished): every ticket `done` with a handoff; no open PRs (`gh pr list`); main builds; the board runs on the newest main (`/api/health`, expected protocol version after a bump); cleanup with the repo script if any (AWM: `node scripts/cleanup-worktrees.mjs`, dry-run, then `--apply`), else `git worktree prune`; file real follow-ups from all `remaining` in one `create_tasks`; finish the orchestration task (summary of what merged and deployed per ticket, `dodConfirmed`) and `post_message` the result.

## Notes

- Leave a ticket alone while its orchestrator runs. A usage limit or login loss ends every agent: each ticket gets an `Interrupted by` note (StopFailure hook); resume with step 0.
