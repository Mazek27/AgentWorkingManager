---
name: awm-orchestrate
description: This skill should be used when the user says "awm orchestrate", "run the milestone", "implement the whole milestone", "orchestrate these tasks", "run these tickets in parallel" or wants a milestone, an epic's children or a list of planned tasks on the AWM (AgentWorkingManager) task board implemented by parallel subagents. Makes the main session a pure orchestrator - one awm:orchestrator subagent per ready ticket in its own git worktree, a shared brief file, merge + deploy serialised by a lock, slots refilled as tickets finish and dependents become ready, then a consolidation step.
---

# AWM orchestrate: run many planned tickets through parallel agents

The main session only orchestrates and writes no code. Each ready ticket gets ONE agent that owns it (claims it, merges, deploys, writes the handoff), in its own worktree. The script decides the kind: **flat** (0-2 subtasks, or only S steps and none on opus): one `awm:implementer` on sonnet works the subtasks itself; **nested** (3+ subtasks not all S, or an opus step): an `awm:orchestrator` delegates each subtask to an `awm:implementer`. Never launch a task-level and a subtask-level agent for the same ticket. Keep slots full, watch the board, consolidate. Reuse this session's `agentId`/`projectId` (none: run `/awm:awm-start`).

Args: `[<milestone>] [--parent <epicId>] [--tasks <id,id,...>] [--max <n>] [--model opus|sonnet] [--kind auto|flat|nested]`: one scope, `--max` live agents (default 15), `--model` for the nested ones (default `opus`), `--kind` overrides the rule. No scope: ask the user.

`<dir>` is the directory of the `awm-doc.mjs` path in the session-start context. `awm-orchestrate.mjs` there is read-only (GETs only); exit 1 = bad input, exit 2 = AWM unreachable (tell the user).

## Limits

- **Harness cap: 20 concurrent subagents, nested implementers included.** `--max` above 20 is refused by the script; orchestrators that hit the cap do their subtasks themselves.
- **Opus guard:** more than 5 opus agents (running + new nested) are held by `next` (`opusWarning`, `heldForOpus`; flat ones still go out). Ask the user, then rerun with `--confirm-opus`; never add it unasked.
- **Launch all free slots in one message.** The SubagentStart hook cannot tell which call of a burst a subagent belongs to; each reads its task from the `AWM-Delegate:` first line of its own prompt.
- **One merge + deploy at a time:** the board lease `merge-deploy` (`awm-lock.mjs acquire --agent <agentId> --task <taskId>`, then merge, deploy, health check, `release --token`; `renew --token` when a build outlasts the 30 min ttl; `status --agent <agentId>` shows holder and queue). `acquire` waits up to 540 s: run it as its own Bash call with `timeout: 600000`; exit 3 = still queued, `acquire` again (one heartbeat per retry). No lease notes, no status posts: one note per merge. Fallback without board or with `--local`: `flock` on `/tmp/awm-merge-deploy.lock`; never delete that file, never use a noclobber/mkdir scheme. `reserve_number` is called again INSIDE the lease with the floor from the freshly pulled main (`superseded` = renumber).
- **Worktree guard:** git on the main checkout is blocked, so orchestrators deploy from their own worktree at `origin/main` (`git fetch origin && git checkout --detach origin/main`).
- **Heartbeats:** orchestrators call AWM at least every 10 minutes (the brief says so).

## Steps

1. **Resolve the tickets:** `node "<dir>/awm-orchestrate.mjs" status --milestone "<name>"` (or `--parent <epicId>` / `--tasks a,b,c`; `--project <name>` outside the repo). It groups the tickets (running, ready, needs input, waiting, stale, held, blocked, epics, finished) and shows free slots and each ticket's kind. Tickets without a plan are planned first (`/awm:awm-plan`).

2. **Orchestration task:** `create_task` (assigned to you) `Orchestrate <scope>` with wave subtasks (`Wave 1: <n> ready tickets`, `Wave 2: dependents`) and a last `Consolidate` one, each with `estimate` and `model` `opus`. Wave 1 `in_progress`; `post_message` the plan.

3. **Shared brief:** `node "<dir>/awm-orchestrate.mjs" brief --milestone "<name>" --project "<project>" > "<scratchpad>/brief.md"`. Fill the `TODO` lines from the repo's `CLAUDE.md` (reserved numbers, deploy command, health check, binding rules); keep the lease, merge, deploy-from-worktree, heartbeat and handoff parts. Agents read it only at start.

4. **Launch a wave:** `node "<dir>/awm-orchestrate.mjs" next --milestone "<name>" --brief "<scratchpad>/brief.md" [--running <n>] [--max <n>] [--branch-prefix feat/] --json` returns one prompt per free slot, with the task plan inlined (`--running` = live agents of this session when others share the scope). Launch all in one message with the Agent tool: `subagent_type` = the entry's `subagentType`, `model` = its `model`, `isolation: "worktree"`, `description` and `prompt` as printed; `add_note` the ids.

5. **Loop until every ticket is finished:**
   - Status check every 10 minutes: your heartbeat; shows stale agents. Leave a ticket alone while its agent runs.
   - A finished agent: read its ticket (`get_task` `view: "full"`: `status`, `summary`, `prs`, `commits`), not only its message. Not `done`: read the notes, then relaunch, take over, or ask the user.
   - Once a ticket is `done` and merged, `git worktree remove <path>` from this session.
   - Refill: run `next` again for newly ready tickets, up to the cap. A **stale** ticket: check whether its subagent still runs before relaunching.
   - `add_note` on the wave subtask at each refill; set a wave `done` and the next `in_progress` when its tickets finish.

6. **Consolidate** (all tickets finished): every ticket `done` with a handoff; no open PRs (`gh pr list`); main builds; the board runs on the newest main (`/api/health`, expected protocol version after a bump); cleanup with the repo script if any (AWM: `node scripts/cleanup-worktrees.mjs`, dry-run, then `--apply`), else `git worktree prune`; file real follow-ups from all `remaining` in one `create_tasks`; finish the orchestration task (what merged and deployed per ticket, `dodConfirmed`) and `post_message` it.

