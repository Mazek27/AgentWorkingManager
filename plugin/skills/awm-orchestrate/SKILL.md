---
name: awm-orchestrate
description: This skill should be used when the user says "awm orchestrate", "run the milestone", "implement the whole milestone", "orchestrate these tasks", "run these tickets in parallel" or wants a milestone, an epic's children or a list of planned tasks on the AWM (AgentWorkingManager) task board implemented by parallel subagents. Makes the main session a pure orchestrator - one awm:orchestrator subagent per ready ticket in its own git worktree, a shared brief file, merge + deploy serialised by a lock, slots refilled as tickets finish and dependents become ready, then a consolidation step.
---

# AWM orchestrate: run many planned tickets through parallel task orchestrators

The main session only orchestrates: it writes no code. Every ready ticket goes to its own `awm:orchestrator` subagent (which claims it, delegates each subtask to an `awm:implementer` on the subtask's `model`, merges, deploys and writes the handoff, see `/awm:awm-delegate` "Orchestrating a planned task"). You launch them, keep the slots full, watch the board and consolidate at the end. Use the AWM MCP tools (server `awm`) by their bare names and pass your `agentId` to every call; reuse the `agentId` and `projectId` of this session (if there is none, run `/awm:awm-start` first).

Arguments: `[<milestone>] [--parent <epicId>] [--tasks <id,id,...>] [--max <n>] [--model opus|sonnet]`: one scope (a milestone name or id, the children of an epic, or a list of task ids), `--max` live orchestrators (default 15), `--model` for the orchestrators (default `opus`; `sonnet` for routine plans). Without a scope, ask the user which milestone or tasks to run.

**Script location rule:** `<dir>` is the directory of the `awm-doc.mjs` path printed in the AWM session-start context (`node "<dir>/awm-doc.mjs" ...`). The script `awm-orchestrate.mjs` there is read-only (it only GETs from AWM). Exit 1 = bad input (fix the arguments), exit 2 = AWM unreachable (tell the user). Without the script, do its work with `list_tasks` (`milestone` filter) and the `awm-delegate.mjs brief` header.

## Limits (learned the hard way)

- **Harness cap: 20 concurrent subagents, nested implementers included.** `--max 15` orchestrators leaves room for a few of their implementers; orchestrators that hit the cap do their subtasks themselves. Never raise `--max` above 20.
- **Launch all free slots in one message.** The plugin's SubagentStart hook cannot tell which Agent call of a parallel burst a subagent belongs to, so in a burst it names no task id: each subagent reads its task from the `AWM-Delegate:` line on the first line of its own prompt, which wins over the task id in the hook context (the script's prompts carry that line). Bursts of any size are safe this way; only the harness cap above limits them.
- **One merge + deploy at a time, one lease.** All orchestrators, of every session and machine, share the server lease `merge-deploy`, held with `awm-lock.mjs` (`acquire --agent <agentId> --task <taskId>` -> merge, deploy, health check -> `release --token`; `renew --token` when a long docker build outlasts the 30 minute ttl). It lives on the board, so it serialises across machines; the project page shows holder and queue, and a stale holder or the ttl frees it. Fallback (no agent, `--local`, board unreachable or without leases): the script uses `flock` on `/tmp/awm-merge-deploy.lock`, a file that is never removed and whose existence means nothing: never delete it, never use a noclobber / mkdir scheme. Migration numbers and protocol / plugin versions are reserved with `reserve_number` (never taken from main alone): at merge time, inside the lease, call it again with the floor from the freshly pulled main branch: re-checked AFTER the lock is acquired, never before, so a reservation taken while the ticket queued is kept or renumbered (`superseded`; two tickets once took the same plugin version by checking while they queued).
- **The worktree guard blocks git on the main checkout**, so orchestrators deploy from their own worktree at `origin/main` (`git fetch origin && git checkout --detach origin/main`), never from the main checkout. It also refuses git (and `flock` with computed arguments) inside `flock ... bash -c '...'`; the lease needs no holder process (it is a row on the board), so the steps run as plain Bash calls. Never improvise a background holder.
- **Heartbeats.** An agent silent for 15 minutes is marked stale and its ticket orphaned. Keep your own AWM calls flowing (the status check below), and the brief tells each orchestrator to make an AWM call at least every 10 minutes. Waiting on the lease is where orchestrators went silent: an `acquire` waits up to 540 s, so it runs as its own Bash call with `timeout: 600000` (the default 120 s tool timeout ends it early), with an `add_note` right before it and right after it returns; on exit 3 (still queued, the server keeps the place 180 s) another `add_note` and `acquire` again, one heartbeat per retry.

## Steps

1. **Resolve the tickets.**

   ```
   node "<dir>/awm-orchestrate.mjs" status --milestone "<name>"     # or --parent <epicId> / --tasks a,b,c; --project <name> outside the repo
   ```

   It lists the tickets in groups: running, ready, needs input (open questions), waiting (with the open `blockedBy`), stale, held by another agent, blocked, epics (never launched themselves) and finished, plus the free slots. Read the latest planning handoff or consolidation document of the milestone if there is one (`get_task` on the planning task, `get_document`). Every ticket you launch needs a subtask plan with a `model` per step; plan the ones without (`/awm:awm-plan`) first. Tickets with open `ask_human` questions wait until the human answers: list them for the user.

2. **Orchestration task.** `create_task` (assigned to you) titled `Orchestrate <scope>` with wave subtasks (`Wave 1: <n> ready tickets`, `Wave 2: dependents as they unblock`, ...) and a last `Consolidate: all tickets done, board + health check, handoff` step, each with `estimate` and `model` `opus`. Set wave 1 `in_progress`. `post_message` the plan (tickets per wave, max live agents) to the project.

3. **Shared brief.** Write it once to a file in the session scratchpad (else a temp folder outside the repo) and point every prompt at it, so prompts stay short and a rule change reaches every later launch:

   ```
   node "<dir>/awm-orchestrate.mjs" brief --milestone "<name>" --project "<project>" > "<scratchpad>/brief.md"
   ```

   Fill the `TODO` lines from the repo's `CLAUDE.md` (numbers reserved with `reserve_number`, the deploy command and health check, other binding rules). Keep the lease (`awm-lock.mjs acquire --agent ... --task ...` / `release`, never a noclobber scheme), merge, deploy-from-worktree, heartbeat and handoff parts. If you change the brief later, say so in the next progress note: running orchestrators read it only at their start.

4. **Launch a wave.**

   ```
   node "<dir>/awm-orchestrate.mjs" next --milestone "<name>" --brief "<scratchpad>/brief.md" [--running <n>] [--max <n>] [--branch-prefix feat/] --json
   ```

   It returns one prompt per free slot (`--max` minus the running tickets; pass `--running` with the number of orchestrators this session has live when other sessions work on the same scope). Launch them all with the Agent tool in one message: `subagent_type: "awm:orchestrator"`, `isolation: "worktree"`, `model` = `--model` (omit for opus), `description` and `prompt` from the script, unchanged. Record the launched ids with `add_note` on the wave subtask.

5. **Loop until every ticket is finished.**
   - Keep a status check every 10 minutes (a Monitor or a short `status` run while you wait): it keeps your heartbeat and shows stale orchestrators early.
   - When an orchestrator finishes, read its ticket on the board, not only its final message: `get_task` with `view: "full"` (`status`, `summary`, `prs`, `commits`). Not `done`: read its notes, then relaunch it with a sharper brief, take it over, or ask the user.
   - Worktree cleanup: once an orchestrator's ticket is `done` and merged, remove its worktree (path from the Agent result or its report) from this main session: `git worktree remove <path>`. Orchestrators cannot remove the worktree they stand in and may not run git on other worktrees.
   - `read_messages`: merges, deploys, renumbered migrations and blockers from the orchestrators.
   - Refill: run `next` again and launch the newly ready tickets (dependents unblock when their `blockedBy` tickets are done) up to the cap.
   - A **stale** ticket (orchestrator silent past 15 minutes): check whether its subagent still runs before relaunching; a relaunch takes it over with `claim_task`.
   - Progress: `add_note` on the wave subtask at each refill (merged / deployed tickets, PRs, what was launched); set a wave `done` when all its tickets are finished and the next one `in_progress`.

6. **Consolidate** (when `status` says all tickets are finished):
   - Every ticket `done` with a handoff; no open PRs left (`gh pr list`), the main branch builds.
   - The board is up on the newest main: the health check of the repo (e.g. `curl -s http://localhost:4000/api/health`, including the expected protocol version after a bump).
   - Clean up: run the repo's cleanup script, if it has one (AWM: `node scripts/cleanup-worktrees.mjs`, dry-run first, then `--apply` for merged clean worktrees and merged local branches; `--apply --remote` also deletes merged remote branches and needs the permission described in the plugin README "Cleanup" section); without one, `git worktree prune`.
   - Collect the `remaining` of all handoffs; file the real follow-ups with one `create_tasks` (unassigned).
   - Finish the orchestration task: `update_task` done + `summary` (what was merged and deployed, per ticket in short) + `dodConfirmed`, and `post_message` the result.

## Notes

- Do not touch a ticket while its orchestrator runs: the orchestrator owns its status.
- Tickets of one scope can still touch the same files; the merge-deploy lease serialises the merges and each orchestrator resolves conflicts in its own worktree.
- The lease, by hand: `node "<dir>/awm-lock.mjs" status --agent <agentId>` (free, or held by whom and since when, plus the queue), `acquire --agent <agentId> --task <taskId> [--owner <label>] [--ttl <sec>]` (exit 3 = still queued, run it again: the server keeps the place for 180 s), `renew --token <token> [--ttl <sec>]`, `release --token <token>`. The MCP tools `acquire_lease` / `renew_lease` / `release_lease` (name `merge-deploy`) do the same. A holder whose orchestrator died frees the lease when its agent goes stale (15 minutes) or after its ttl (30 minutes by default). In the file fallback (`--local`, no board) do not delete the lock file to "unstick" it.
- Small scopes (one or two short tickets) are faster inline or with `/awm:awm-delegate --orchestrator`.
