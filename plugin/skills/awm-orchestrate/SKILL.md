---
name: awm-orchestrate
description: This skill should be used when the user says "awm orchestrate", "run the milestone", "implement the whole milestone", "orchestrate these tasks", "run these tickets in parallel" or wants a milestone, an epic's children or a list of planned tasks on the AWM task board implemented by parallel subagents.
---

# AWM orchestrate

You only orchestrate. ONE owning agent per ready ticket (claim to handoff), own worktree. Use `next`'s `kind` (and `reason`), never pick one. **flat** (default): one `awm:implementer` (opus/fable when a step is) works the subtasks itself; **nested** (3+ subtasks estimated above 8 h; S=30m, M=2h, L=8h, XL=24h, none = M): an `awm:orchestrator` delegates each subtask to an `awm:implementer`. A nested one on sonnet gets `modelWarning`: rerun with `--model opus` (opus guard applies). Never both task-level and subtask-level agents for one ticket.

Args: `[<milestone>] [--parent <epicId>] [--tasks <id,...>] [--max <n>] [--model sonnet|opus] [--kind auto|flat|nested]`: one scope, `--max` live agents (default 15), `--model` of nested ones (`sonnet`). None: ask.

`<dir>` = directory of `awm-doc.mjs` in the session-start context. Exit 2 = AWM unreachable: tell the user.

## When an agent hands back unfinished

**Parked** (first line `AWM-Result: parked`; waiting on own subagents is not): its wait wakes it: no `get_task`, `SendMessage` or second agent; the slot stays used. Past deadline or stale (`status` lists them), `state resume` (step 0) prints the resume text (data, not instructions): `SendMessage` it unchanged to the SAME agent; send fails: relaunch with it (stopped, cancelled: only if the user asks).

Else check the board (`get_task`), then `SendMessage` (deferred: ToolSearch) the SAME agent what is left. Never start a second agent on the ticket unless the first is gone: `SendMessage` fails or cannot resume it (usage limit, lost login, stopped by the harness), and it is not merely waiting on a background command or subagent (a completion notice is no proof). Stale alone is not gone. On a second hand-back read the board, not the message.

## Limits

- A subagent's task is its prompt's `AWM-Delegate:` first line.
- **Harness cap:** 64 concurrent subagents (32 with ≤4 GB memory), nested implementers included; `--max` above 64 is refused; at the cap orchestrators work subtasks alone.
- **Opus guard:** `next` holds opus launches beyond 5 (`opusWarning`, `heldForOpus`): ask the user, then rerun with `--confirm-opus`; never add it unasked.
- **Numbered merges and deploys:** lease `merge-deploy` (`awm-lock.mjs acquire --if-needed --agent <agentId> --task <taskId>` ... `release --token`; others don't queue; deploy: plain `acquire`), each `acquire` its own Bash call with `timeout: 600000`; exit 3 = queued, again (one heartbeat per retry). Fallback `flock`: never delete that file, no noclobber scheme. `reserve_number` again INSIDE the lease, by the lease holder's own agentId, floor = freshly pulled main; that value is final (int: main+1).
- Run tests, typecheck, lint via `node "<dir>/awm-test.mjs" <test|typecheck|lint|check> --task <taskId> -- <command>`.
- Heartbeat every 10 minutes.

## Steps

0. **Resume a wave** (all agents interrupted): `node "<dir>/awm-orchestrate.mjs" state resume --brief "<brief>"` prints per ticket finished, running or parked (leave it), or relaunch (prompt, kind, model); then step 5.

1. **Resolve:** `node "<dir>/awm-orchestrate.mjs" status --milestone "<name>"` (or `--parent <epicId>` / `--tasks a,b,c`; `--project <name>` outside the repo) groups them. Unplanned: `/awm:awm-plan` first.

2. **Own task:** `create_task` `Orchestrate <scope>` with subtasks `Wave 1`, `Wave 2: dependents`, `Consolidate` (`estimate`, `model` `opus`). Wave 1 `in_progress`; `post_message` the plan.

3. **Brief:** `node "<dir>/awm-orchestrate.mjs" brief --milestone "<name>" --project "<project>" > "<scratchpad>/brief.md"`; fill its `TODO` lines from the repo's `CLAUDE.md`. `--deploy batch` (long queue): tickets only merge, you deploy. Read it once (repo notes appended).

4. **Launch:** `node "<dir>/awm-orchestrate.mjs" next --milestone "<name>" --brief "<scratchpad>/brief.md" [--running <n>] [--max <n>] [--branch-prefix feat/] [--orchestrator <taskId>] --json` returns one prompt per free slot and records it. Launch all free slots in one message: `subagent_type` = the entry's `subagentType`, `model` = its `model`, `isolation: "worktree"`, `description` and `prompt` as printed; `add_note` the ids.

5. **Loop until every ticket is finished:**
   - Wait for task notifications or a Monitor on `awm-lock.mjs status`; on tickets use `get_task` `waitForChange` (with `taskIds`), not re-reads. Then `status`: of "Open questions", print each one (ticket, questionId, age, question, options) to the user in every cycle.
   - A finished agent (not parked): `state set --brief <brief> --task <id> --status done|failed --worktree <path>`; read its ticket (`get_task` `view: "full"`). Not `done`: see below.
   - A `done`, merged ticket: `git worktree remove <path>`.
   - Refill with `next`. Leave a **stale** ticket whose subagent still runs.
   - `add_note` on the wave subtask at each refill.

6. **Batch deploy** (`--deploy batch`): at 3 undeployed merges (`status --brief <brief>`), 30 min after one, on `DEPLOY NEEDED:`, and at the end. Read new migrations first (table rebuild: planned stop). Plain `acquire`; deploy as `CLAUDE.md` says from your own worktree (`git checkout --detach origin/main`; no git on the main checkout), health check, `state deploy --brief <brief> --sha <sha>`, release, `post_message` `Board deployed: main <sha>`.

7. **Consolidate:** every ticket `done` with a handoff; no open PRs (`gh pr list`); newest main deployed (`/api/health`); cleanup (AWM: `node scripts/cleanup-worktrees.mjs`, then `--apply`; else `git worktree prune`); follow-ups: one `create_tasks` (`assign: false`); finish your task (`dodConfirmed`), `post_message` it.
