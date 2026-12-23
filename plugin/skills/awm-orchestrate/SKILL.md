---
name: awm-orchestrate
description: This skill should be used when the user says "awm orchestrate", "run the milestone", "implement the whole milestone", "orchestrate these tasks", "run these tickets in parallel" or wants a milestone, an epic's children or a list of planned tasks on the AWM (AgentWorkingManager) task board implemented by parallel subagents. One owning subagent per ready ticket in its own worktree, a shared brief, merge + deploy under a lock, slots refilled, then consolidation.
---

# AWM orchestrate: run many planned tickets through parallel agents

The main session only orchestrates. Each ready ticket gets ONE owning agent (claim to handoff) in its own worktree. The script picks the kind: **flat** (0-2 subtasks, or only S steps, none on opus): one sonnet `awm:implementer` works the subtasks itself; **nested**: an `awm:orchestrator` delegates each subtask to an `awm:implementer`. Never a task-level and a subtask-level agent for one ticket. Reuse this session's `agentId`/`projectId` (none: `/awm:awm-start`).

Args: `[<milestone>] [--parent <epicId>] [--tasks <id,...>] [--max <n>] [--model sonnet|opus] [--kind auto|flat|nested]`: one scope, `--max` live agents (default 15), `--model` of nested ones (`sonnet`). No scope: ask.

`<dir>` = the directory of `awm-doc.mjs` in the session-start context. `awm-orchestrate.mjs` only reads AWM (writes `wave-state.json` beside the brief); exit 2 = AWM unreachable: tell the user.

## Limits

- **Harness cap: 64 concurrent subagents (32 with 4 GB of memory or less), nested implementers included.** `--max` above 64 is refused; orchestrators at the cap work their subtasks alone.
- **Opus guard:** `next` holds nested launches beyond 5 opus agents (`opusWarning`, `heldForOpus`): ask the user, then rerun with `--confirm-opus`; never add it unasked.
- **Launch all free slots in one message.** Each subagent reads its task from the `AWM-Delegate:` first line of its prompt.
- **One merge + deploy at a time:** lease `merge-deploy` (`awm-lock.mjs acquire --agent <agentId> --task <taskId>` ... `release --token`), each `acquire` its own Bash call with `timeout: 600000`; exit 3 = queued, again (one heartbeat per retry). Fallback `flock` on `/tmp/awm-merge-deploy.lock`: never delete that file, no noclobber scheme. `reserve_number` again INSIDE the lease, by the lease holder's own agentId, with the floor from the freshly pulled main: that value is final (int: main+1); renumber whenever it differs from your files.
- **Worktree guard:** git on the main checkout is blocked; agents deploy from their worktree at `origin/main` (`git checkout --detach origin/main`).
- **Checks on the board:** implementers and you run related tests, typecheck and lint before a commit/merge through `node "<dir>/awm-test.mjs" <test|typecheck|lint|check> --task <taskId> [--subtask <id>] -- <command>` (retried passes feed the flaky registry).
- **Heartbeats:** agents call AWM every 10 minutes (per the brief); you need no timed turns.

## Steps

0. **Resume a wave** (new session after a usage limit or lost login): `node "<dir>/awm-orchestrate.mjs" state resume --brief "<brief>"` prints per ticket finished, running (leave it) or relaunch (with its prompt, kind and model); then step 5.

1. **Resolve:** `node "<dir>/awm-orchestrate.mjs" status --milestone "<name>"` (or `--parent <epicId>` / `--tasks a,b,c`; `--project <name>` outside the repo) groups the tickets with free slots and kinds. Unplanned tickets: `/awm:awm-plan` first.

2. **Orchestration task:** `create_task` (assigned to you) `Orchestrate <scope>` with subtasks `Wave 1`, `Wave 2: dependents`, `Consolidate` (`estimate`, `model` `opus`). Wave 1 `in_progress`; `post_message` the plan.

3. **Shared brief:** `node "<dir>/awm-orchestrate.mjs" brief --milestone "<name>" --project "<project>" > "<scratchpad>/brief.md"`; fill its `TODO` lines from the repo's `CLAUDE.md`. Read once at start. The same repository notes file (`.claude/awm-brief.md`, or `briefFile`) is appended to the shared brief.

4. **Launch:** `node "<dir>/awm-orchestrate.mjs" next --milestone "<name>" --brief "<scratchpad>/brief.md" [--running <n>] [--max <n>] [--branch-prefix feat/] [--orchestrator <taskId>] --json` records the launches in the wave state, returns one prompt per free slot. Launch all in one message: `subagent_type` = the entry's `subagentType`, `model` = its `model`, `isolation: "worktree"`, `description` and `prompt` as printed; `add_note` the ids.

5. **Loop until every ticket is finished:**
   - Wait for task notifications or a Monitor on `awm-lock.mjs status`; to wait on the board, `get_task` `taskIds` (20 max) with `waitForChange: {since}` (newest `updatedAt` of a `view: "status"` answer) instead of re-reading tickets. Then `status`: of its "Open questions", print each one (ticket, questionId, age, question, options) to the user in every cycle.
   - A finished agent: `state set --brief <brief> --task <id> --status done|failed --worktree <path>`; read its ticket (`get_task` `view: "full"`), not only its message. Not `done`: read the notes, then relaunch, take over or ask the user.
   - A `done`, merged ticket: `git worktree remove <path>`.
   - Refill with `next`. A **stale** ticket: is its subagent still running? Then leave it.
   - `add_note` on the wave subtask at each refill.

6. **Consolidate:** every ticket `done` with a handoff; no open PRs (`gh pr list`); the board on the newest main (`/api/health`); cleanup (AWM: `node scripts/cleanup-worktrees.mjs`, then `--apply`; else `git worktree prune`); real follow-ups in one `create_tasks`; finish the orchestration task (`dodConfirmed`) and `post_message` it.

A usage limit or lost login ends every agent (`Interrupted by` note per ticket): resume with step 0.
