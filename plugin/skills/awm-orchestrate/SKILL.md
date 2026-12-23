---
name: awm-orchestrate
description: This skill should be used when the user says "awm orchestrate", "run the milestone", "implement the whole milestone", "orchestrate these tasks", "run these tickets in parallel" or wants a milestone, an epic's children or a list of planned tasks on the AWM (AgentWorkingManager) task board implemented by parallel subagents. One owning subagent per ready ticket in its own worktree, a shared brief, merge + deploy under a lock, slots refilled, then consolidation.
---

# AWM orchestrate: run many planned tickets through parallel agents

You only orchestrate. Each ready ticket gets ONE owning agent (claim to handoff) in its own worktree. Use the `kind` (and `reason`) `next` returns, never pick one. **flat** (default): one `awm:implementer` (opus when a step is) works the subtasks itself; **nested** (3+ subtasks estimated above 8 h; S=30m, M=2h, L=8h, XL=24h, none = M): an `awm:orchestrator` delegates each subtask to an `awm:implementer`. A nested one on sonnet gets `modelWarning`: rerun with `--model opus` (opus guard applies). Never a task-level and a subtask-level agent for one ticket.

Args: `[<milestone>] [--parent <epicId>] [--tasks <id,...>] [--max <n>] [--model sonnet|opus] [--kind auto|flat|nested]`: one scope, `--max` live agents (default 15), `--model` of nested ones (`sonnet`). No scope: ask.

`<dir>` = the directory of `awm-doc.mjs` in the session-start context. Exit 2 = AWM unreachable: tell the user.

## When an agent hands back unfinished

Check the board (`get_task`), then `SendMessage` (deferred: ToolSearch) the SAME agent what is left. Never start a second agent on the ticket unless the first is gone: `SendMessage` fails or cannot resume it (new session after a usage limit or lost login, stopped by the harness), and it is not merely waiting on a background command or subagent (a completion notice is no proof). Stale alone is not gone. On a second hand-back read the board, not the message.

## Limits

- A subagent's task is its prompt's `AWM-Delegate:` first line.
- **Harness cap: 64 concurrent subagents (32 with 4 GB of memory or less), nested implementers included.** `--max` above 64 is refused; at the cap orchestrators work their subtasks alone.
- **Opus guard:** `next` holds opus launches beyond 5 opus agents (`opusWarning`, `heldForOpus`): ask the user, then rerun with `--confirm-opus`; never add it unasked.
- **Numbered merges and deploys:** lease `merge-deploy` (`awm-lock.mjs acquire --if-needed --agent <agentId> --task <taskId>` ... `release --token`; others don't queue; deploy: plain `acquire`), each `acquire` its own Bash call with `timeout: 600000`; exit 3 = queued, again (one heartbeat per retry). Fallback `flock`: never delete that file, no noclobber scheme. `reserve_number` again INSIDE the lease, by the lease holder's own agentId, floor = freshly pulled main; that value is final (int: main+1).
- **Worktree guard:** no git on the main checkout; deploy from the worktree (`git checkout --detach origin/main`).
- **Checks:** run tests, typecheck, lint via `node "<dir>/awm-test.mjs" <test|typecheck|lint|check> --task <taskId> -- <command>`.
- **Heartbeats:** every 10 minutes.

## Steps

0. **Resume a wave** (all agents interrupted): `node "<dir>/awm-orchestrate.mjs" state resume --brief "<brief>"` prints per ticket finished, running (leave it) or relaunch (with its prompt, kind and model); then step 5.

1. **Resolve:** `node "<dir>/awm-orchestrate.mjs" status --milestone "<name>"` (or `--parent <epicId>` / `--tasks a,b,c`; `--project <name>` outside the repo) groups the tickets. Unplanned tickets: `/awm:awm-plan` first.

2. **Orchestration task:** `create_task` (yours) `Orchestrate <scope>` with subtasks `Wave 1`, `Wave 2: dependents`, `Consolidate` (`estimate`, `model` `opus`). Wave 1 `in_progress`; `post_message` the plan.

3. **Shared brief:** `node "<dir>/awm-orchestrate.mjs" brief --milestone "<name>" --project "<project>" > "<scratchpad>/brief.md"`; fill its `TODO` lines from the repo's `CLAUDE.md`. `--deploy batch` (long lease queue): tickets only merge, you deploy. Read it once (repo notes `.claude/awm-brief.md` / `briefFile` appended).

4. **Launch:** `node "<dir>/awm-orchestrate.mjs" next --milestone "<name>" --brief "<scratchpad>/brief.md" [--running <n>] [--max <n>] [--branch-prefix feat/] [--orchestrator <taskId>] --json` returns one prompt per free slot and records it. Launch all free slots in one message: `subagent_type` = the entry's `subagentType`, `model` = its `model`, `isolation: "worktree"`, `description` and `prompt` as printed; `add_note` the ids.

5. **Loop until every ticket is finished:**
   - Wait for task notifications or a Monitor on `awm-lock.mjs status`; on tickets use `get_task` `waitForChange` (with `taskIds`), not re-reads. Then `status`: of its "Open questions", print each one (ticket, questionId, age, question, options) to the user in every cycle.
   - A finished agent: `state set --brief <brief> --task <id> --status done|failed --worktree <path>`; read its ticket (`get_task` `view: "full"`). Not `done`: see below.
   - A `done`, merged ticket: `git worktree remove <path>`.
   - Refill with `next`. Leave a **stale** ticket whose subagent still runs.
   - `add_note` on the wave subtask at each refill.

6. **Batch deploy** (`--deploy batch`): at 3 undeployed merges (`status --brief <brief>`), 30 minutes after one, on `DEPLOY NEEDED:`, and at the end. Read new migrations first (table rebuild: planned stop). Plain `acquire`; deploy from your own detached `origin/main` worktree as `CLAUDE.md` says, health check, `state deploy --brief <brief> --sha <sha>`, release, `post_message` `Board deployed: main <sha>`.

7. **Consolidate:** every ticket `done` with a handoff; no open PRs (`gh pr list`); the newest main deployed (`/api/health`); cleanup (AWM: `node scripts/cleanup-worktrees.mjs`, then `--apply`; else `git worktree prune`); real follow-ups in one `create_tasks`; finish your task (`dodConfirmed`), `post_message` it.
