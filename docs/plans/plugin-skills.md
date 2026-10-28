# Plan: plugin-skills

Record of what was built for the AWM milestone "Plugin: skille i konfiguracja" (plugin 0.29.0, no protocol bump (protocol 21 at merge time)).
User documentation lives in `plugin/README.md` (hooks, skills, scripts, statusline, repo settings) and the root
`README.md` (`awm init`); this file is the design record.

## Goal

Make the AWM plugin more useful in daily work without changing the agent protocol:

- per-repository settings (`.claude/awm.json`) instead of one-size-fits-all hooks;
- four user-invoked skills that wrap common steps of the protocol: `awm-handoff`, `awm-review`, `awm-resume`, `awm-ask`;
- a desktop toast when a question to the human is waiting (Notification hook);
- an optional statusline segment (`AWM ▸ <task> · 3/7 · ?1 · stale in 12 min`) and `awm init --statusline`.

## AWM tasks

| AWM task | Feature | Main files |
|---|---|---|
| `bTh68B-v5ZZt` | `.claude/awm.json` settings, `awm init` defaults, docs and versions (this task also carries the integration work) | `plugin/hooks/scripts/{settings,lib,session-start,todo-sync,stop-reminder,pretool-reminder,posttool-links}.mjs`, `packages/server/src/cli/{repo-settings,init}.ts`, `plugin/test/settings.test.mjs` |
| `pt_bvAs0QzB9` | `/awm:awm-handoff` | `plugin/skills/awm-handoff/SKILL.md`, `plugin/scripts/awm-handoff.mjs`, `plugin/scripts/lib/{cli,git,handoff}.mjs` |
| `BgvUjPSim6bm` | `/awm:awm-review` | `plugin/skills/awm-review/SKILL.md`, `plugin/scripts/awm-review.mjs`, `plugin/scripts/lib/review.mjs` |
| `sXXvoYid86g8` | `/awm:awm-resume` | `plugin/skills/awm-resume/SKILL.md`, `plugin/scripts/awm-resume.mjs`, `plugin/scripts/lib/resume.mjs` |
| `esdwioF0ltMN` | `/awm:awm-ask` and the Notification toast | `plugin/skills/awm-ask/SKILL.md`, `plugin/hooks/scripts/{notify,toast}.mjs`, `plugin/scripts/awm-notify.mjs`, `plugin/hooks/hooks.json` |
| `6ngjaZMTx4KH` | statusline and `awm init --statusline` | `plugin/statusline/{awm-status,format}.mjs`, `packages/server/src/cli/{statusline,init,hooks}.ts`, `packages/server/src/cli.ts` |

Out of scope at first: `SaUAWyxYbtVH` waited for the merge of the concurrent plugin-hooks branch (it builds on the
`SubagentStart` / `SubagentStop` hook). It shipped later, see "Agent roles and `/awm:awm-delegate`" below.

## What was built

### Repo settings (`bTh68B-v5ZZt`)

- `readRepoSettings(cwd)` and `validProjectName` in `lib.mjs` (raw reader: `{}` on missing or invalid, BOM stripped, never
  throws). The same function is added by the plugin-hooks branch (keys `gate`, `dodAutoConfirm`); keep ONE when merging.
- `settings.mjs`: `DEFAULT_SETTINGS`, `HOOK_SWITCHES`, `validateSettings` (invalid value = default + warning, unknown keys
  preserved), `loadSettings` / `hookEnabled` / `settingsWarnings` (cached per cwd), `pickAutoClaimTask`, `autoClaimLine`.
- Hooks read the switches (`todoSync`, `stopReminder`, `commitReminder`, `commitLinks`, `notify`), `staleReminderMin`
  and `autoClaim`; `project` is applied inside `projectIdentity` and wins over the `rootPath` match in `findProject`.
- `awm init`: `repo-settings.ts` (`DEFAULT_REPO_SETTINGS`, `defaultRepoSettingsText`, `inspectRepoSettings`,
  `isDefaultRepoSettings`), `--no-repo-settings`, removal only while unmodified, informational `--check`. A server test
  keeps the defaults in sync with the plugin's `DEFAULT_SETTINGS` (values and key order).
- `awm-start` / `awm-plan` skills read `project` and `defaults.template` / `defaults.milestone`.

### Skills and scripts

- Shared helpers: `plugin/scripts/lib/cli.mjs` (`UsageError`, `parseArgs`, `runCli`, `fetchTask`, `fetchTaskActivity`,
  `fetchProject`), `lib/git.mjs` (`git`, `repoRoot`, `claimTime`, `resolveBase`, `diffFiles`, `uncommittedFiles`,
  `commitsSince`, `linkedCommitsOf`), and the pure modules `lib/handoff.mjs`, `lib/review.mjs`, `lib/resume.mjs`.
  Test helper: `plugin/test/helpers/git-repo.mjs` (temp repos).
- Script rules: dependency-free ESM, `--awm-url` / `AWM_URL`, token as in the hooks, 10 s timeout, one JSON (or Markdown)
  result, exit 0 / 1 (usage) / 2 (server, network, git). Skills locate the scripts through the directory of the
  `awm-doc.mjs` path in the SessionStart context.
- `awm-handoff`: the script is read-only and measures the changes from the last commit before the claim (first-parent
  history; reaching back to the parent of the oldest linked commit when that is older, so a resumed task covers its
  earlier sessions; fallbacks: the parent of the first linked commit, the whole history; `--base` overrides); the skill writes the `summary`, confirms only
  verified Definition-of-Done items and finishes or releases the task.
- `awm-review`: `scope` picks the level from the changed lines (low = haiku up to 200, medium = sonnet up to 1000, high =
  opus above); one reviewer subagent returns findings JSON; `apply` files `confirmed` ones as `review: <file>:<line> <summary>`
  subtasks, de-duplicated against earlier reviews (also for paths with spaces), and adds one summary note.
- `awm-resume`: a capped Markdown digest (files to open limited to 15, symlinks leaving the repo are not offered, linked
  commits ordered by commit time); `--latest` reads the session state.
- `awm-ask`: `ask_human`, best-effort toast, `wait_for_answer` rounds of 120 s, the timeout choices. The skill calls
  `awm-notify.mjs --task <taskId> --question <questionId>`: the script reads the question from the board, so the
  question text (backticks, `$(...)`) never reaches a shell command line.

### Notification toast (`esdwioF0ltMN`)

- `toast.mjs` (text cleaning, per-platform command, `showToast`; Windows runs a fixed PowerShell script via
  `-EncodedCommand` with the text passed in environment variables), `notify.mjs` (one toast per open question, state
  `toastedQuestionIds`, last 20), the `Notification` entry in `hooks.json` (also picked up by `awm init --hooks all`).
- Off with `hooks.notify: false` or `AWM_NOTIFY=0`; `AWM_TOAST_LOG` writes toasts to a file for tests.

### Statusline (`6ngjaZMTx4KH`)

- `format.mjs` (pure `formatSegment`), `awm-status.mjs` (stdin JSON, session state, 10 s cache, 800 ms API timeout, any
  failure = empty output and exit 0; not a hook, so it does not go through `main()`).
- `awm init --statusline [none]` writes the marked entry into `.claude/settings.local.json` (`statusline.ts`:
  `buildStatusLineCommand`, `inspectStatusLine`, `upsertAwmStatusLine`, `removeAwmStatusLine`); a custom statusLine is never
  replaced; re-runs refresh the entry; `--check` / `--remove` cover it.

## Protocol decision: no bump

`AWM_PROTOCOL_VERSION` and the plugin `PROTOCOL_VERSION` are unchanged (main is at protocol 21 when this branch merges).
Per "Protocol versioning" in `docs/CONTRACT.md` a bump is for changed agent behaviour, not for optional tools or wording:

- the four skills are optional and user-invoked; they only orchestrate existing MCP tools (`update_task`, `release_task`,
  `add_subtasks`, `add_note`, `claim_task`, `ask_human`, `wait_for_answer`, `cancel_question`);
- the Notification hook, the statusline and `awm init --statusline` are user-facing, not agent-facing;
- `.claude/awm.json` is opt-in per repository; the hooks announce what it changes (project name, auto-claim line);
- no fingerprinted text changed, so `packages/server/src/protocol.test.ts` passes unchanged. The new skills contain no
  protocol number so later bumps never touch them.

Only the plugin got a feature minor bump, 0.29.0 (`plugin.json`, `package.json`, `marketplace.json`, kept equal; 0.27.0, 0.27.1 and 0.28.0 were taken
by other branches that merged first).

## Agent roles and `/awm:awm-delegate` (`SaUAWyxYbtVH`, protocol 24, plugin 0.32.0)

| AWM task | Feature | Main files |
|---|---|---|
| `SaUAWyxYbtVH` | agent roles on the server and web, `/awm:awm-delegate` | `packages/server/src/db/migrations.ts` (`0031_agent_role`), `packages/server/src/services/{agents,task-queries}.ts`, `packages/web/src/components/agents/AgentRoleBadge/`, `packages/web/src/lib/{agentRoles,taskFilters}.ts`, `plugin/skills/awm-delegate/SKILL.md`, `plugin/scripts/awm-delegate.mjs`, `plugin/scripts/lib/delegate.mjs`, `plugin/hooks/scripts/{delegate-marker,subagent-lifecycle}.mjs` |

- Server: `agents.role` (`planner` | `implementer` | `reviewer` | `other`, nullable, additive migration); `register_agent` /
  `POST /api/agents/register` take an optional `role` (re-registering replaces it, omitting keeps it); `?role=` on the task
  lists and `list_tasks` `role` filter by the assignee's role (CONTRACT "Agent roles").
- Web: a role badge on the Agents page, a Role select in the List filters and the Board's "More filters" (URL `role`,
  also stored by saved views).
- Plugin: the skill creates the subagent's task (unassigned, so the subagent claims it) or a subtask of the current task,
  gets the prompt header from `awm-delegate.mjs brief`, launches the subagent and reads its handoff with `get_task`. The
  header's first line, `AWM-Delegate: task=<id> [subtask=<id>] role=<role>`, is the contract with the `SubagentStart`
  hook: it registers the subagent with the role and binds it to that task or subtask instead of creating a new subtask.
  The marker parser lives in `hooks/scripts/delegate-marker.mjs` (dependency-free) and is re-exported by
  `scripts/lib/delegate.mjs`.
- Protocol 24: the MCP instructions and the plugin protocol lines mention the optional `role` and that delegation goes
  through `/awm:awm-delegate`.

## Known limitations

- `.claude/awm.json` is read from the session's cwd, not the repository root: a session started in a subdirectory does not
  see it.
- `hooks.stopReminder: false` silences every Stop-hook nudge (task, handoff, follow-ups, version check, inbox); only the
  heartbeat is still sent.
- Statusline: the stale countdown assumes the default 15 minutes (`AGENT_STALE_AFTER_MS`); a server started with
  `--stale-after` differs. `awm init --statusline` writes the project-local file, which overrides a statusLine in
  `.claude/settings.json` or `~/.claude/settings.json`; a user-level statusLine is not inspected. To keep your own
  statusline, call `awm-status.mjs` from it.
- `awm-ask` shows its own toast and the Notification hook may toast the same question once more when Claude Code next goes
  idle (at most one extra reminder). `awm-notify.mjs --title/--message` (manual use) parses a value that starts
  with `--` as a flag; use the `=` form there (a single leading `-` is fine). Toasts are best effort: a missing
  `notify-send` / `osascript` still reports `shown: true`. The macOS toast (`osascript`) was not tested and may mangle non-ASCII text.
- `awm-review`: findings travel through a UTF-8 temp file (`--findings <file>`); stdin is only a fallback because of shell
  quoting and Windows PowerShell 5.1 encoding. `apply` is idempotent, so a partial failure can be re-run.
- `awm-handoff` takes the Definition of Done from the project (the task detail has none); `awm-resume` shows linked commits
  by commit time, but commits unknown to the clone are listed last as "(not in this clone)".
- Merge note: `session-start.mjs` has a second `import ... from './lib.mjs'` line (kept to leave the shared import list
  untouched); fold it into the main import after the plugin-hooks merge.

## Subtask models and the task orchestrator (`5_kXczymvgXm`)

- Server: a nullable subtask `model` (`opus` | `sonnet` | `haiku`) on create_task / create_tasks / add_subtasks /
  sync_subtasks (`{title, estimate, model}`) and update_subtask; a missing model is accepted with a `modelWarning`.
- Plugin: `awm-plan` requires a model per step and hands larger plans to the new `awm:orchestrator` agent
  (`agents/orchestrator.md`, opus) via `awm-delegate`; the orchestrator claims the task and runs one `awm:implementer`
  per subtask with `model` = the subtask's model (falls back to doing the steps itself without an Agent tool). The board's
  roles stay a closed list, so the orchestrator registers as `implementer`. The protocol lines mention
  `{title, estimate, model}` and the orchestrator.

## Skill awm-orchestrate (`hTaY6g7dC7Z3`)

- `/awm:awm-orchestrate` turns the flow used for milestone "features one" (task `pChyJ3Q8LjEx`) into a repeatable
  procedure: the main session only orchestrates, one `awm:orchestrator` per ready ticket in its own worktree, a shared
  brief file, merge + deploy serialised by `flock /tmp/awm-merge-deploy.lock`, slots refilled as tickets finish, then a
  consolidation step.
- `scripts/awm-orchestrate.mjs` (read-only, logic in `scripts/lib/orchestrate.mjs`): `status` (launch groups and free
  slots), `next` (the prompts for the free slots, reusing the `awm-delegate` header), `brief` (the shared-brief skeleton).
- Encoded limits: harness cap of 20 concurrent subagents including nested implementers, at most 8 launches per message
  (lifted by AWM-410, below; prompts say the `AWM-Delegate:` line wins), deploy from the
  worktree at `origin/main` (the worktree guard blocks git on the main checkout), a 10-minute heartbeat.
- No protocol bump: a workflow over existing tools (like the plugin 0.29.0 skills). Plugin 0.47.0.
- One lock protocol (AWM-431, `pkECC47-nP1h`): orchestrators of different sessions had used the lock two ways, `flock`
  (leaves an empty file) and a noclobber create-if-absent loop (waits for the file to vanish): a noclobber waiter hung on
  the stale empty file and once merged while a flock holder held the lock. The worktree guard also refuses git inside
  `flock ... bash -c`, so orchestrators improvised background holders. Now `flock` only, on a file that is never
  removed, held with `scripts/awm-lock.mjs` (`acquire` / `release --token` / `status`, logic in `scripts/lib/lock.mjs`):
  a detached `flock -w <wait> <lock> sh -c ...` holder that waits for a release file or its ttl (30 min), so the merge,
  deploy and `post_message` run as separate tool calls under one lock and plain `flock` users stay compatible. The
  skill and the `brief` skeleton say so. No protocol bump (skill + brief only, not fingerprinted protocol text).
- Waiting on the lock (AWM-422, `IWmKBKLxHcHQ`): an orchestrator went silent ~20 min queued on the lock (the Bash call
  outlived the default 120 s tool timeout, no AWM call while queued), and two tickets took the same plugin version by
  checking it before they held the lock. The `brief` skeleton, the skill and `agents/orchestrator.md` now say: each
  `acquire` is its own Bash call with `timeout: 600000`, on exit 3
  `acquire` again (one heartbeat per retry; no lease notes, AWM-560), and the plugin / protocol / migration numbers are re-checked only after
  the lock is acquired. Lock semantics unchanged. No protocol bump.
- FIFO queue on the lock (AWM-461, `hf4fytMf9ke8`): `flock` is not FIFO, and an `acquire` that gave up (exit 3 after
  540 s) went to the back of flock's waiters on every retry, so one ticket waited ~36 min behind later ones. Now each
  waiting `acquire` writes a ticket in `<lock>.queue/` (`<ms>-<token>`, name order = arrival order; mtime refreshed
  every 2 s) and only the first live ticket starts its `flock -w` holder. Exit 3 (or SIGINT / SIGTERM) parks the ticket
  for `--park` seconds (default 120): a re-run with the same `--owner` adopts it and keeps its place. A parked ticket
  ahead holds the turn only while the lock is busy (an abandoned park never idles a free lock); a ticket whose acquire
  died or went silent for 20 s is skipped and pruned. flock stays the only mutual exclusion, so plain `flock` users and
  older `awm-lock.mjs` versions keep excluding and waiting on it (unordered). `status` lists the queue. No protocol bump.
- No per-message launch cap (AWM-410, `hsGglg28X9qD`): the "at most 8 launches per message" rule worked around the
  SubagentStart hook binding parallel delegates to the wrong task. Since AWM-244 / AWM-409 a burst start names no task
  id when the target is ambiguous (the subagent reads its `AWM-Delegate:` line) and `verifySubagent` rebinds the
  mapping on the subagent's first hook. Checked with simulated bursts in `test/hooks.test.mjs` ('parallel delegates
  (ambiguous burst)': 12 same-type calls mixing delegated and unmarked, and an orchestrate wave of 10
  `awm:orchestrator` + 3 `Explore`), not live (other orchestrator trees held the shared subagent cap). `next` now
  returns every free slot for one message (`DEFAULT_BATCH` null; `--batch <n>` still limits it); the harness cap of
  20 and `--max` 15 stay. No protocol bump (skill + script text, not fingerprinted).
- Mixed burst keeps every unmarked step (AWM-460, `cCeXCkfRkWHi`): in a burst of one `subagent_type` that mixes
  delegated and unmarked calls, a delegate could guess the unmarked call (its start made that call's step subtask,
  deleted on its rebind) while the unmarked subagent took the delegated call (dropped on its verify), so the unmarked
  subagent ended without a step and its report was lost. Now `verifySubagent` flags such a mapping `needsStep` (not for
  a delegate agent type) and `restoreStepSubtask` (`lib.mjs`, one hook at a time per subagent via a step lock) creates
  a new step titled after its real prompt on the spawner's or the session's task, from `main()` after any of its hooks
  and in `SubagentStop` before the report. Re-create rather than hand over: the two subagents verify in either order,
  and nothing writes another subagent's mapping. No protocol bump (hook behaviour only).
- Flat vs nested, inline context, enforced caps (AWM-561, `yEuqCrr56w3L`): a transcript audit found most opus
  orchestrators launched exactly one implementer, 7 parallel opus agents hit the weekly limit, a "max 6 live" wave
  started 15 agents with a task-level and subtask-level owner on the same tickets, and subagents re-read their task
  with `get_task`. Now `agentKindOf` picks **flat** (0-2 subtasks, or only S steps, no opus step: one sonnet
  `awm:implementer` owns the ticket and works its subtasks itself) or **nested** (an `awm:orchestrator`); `next` returns
  `kind`, `subagentType` and `model` per prompt (`--kind` overrides). Prompts inline the task context (`formatContext` in
  `lib/delegate.mjs`: description capped at 6000 chars, Definition of Done, criteria, subtasks with notes, answered
  questions); `awm-delegate.mjs brief` appends the same block (`--bare` omits it). `--max` above 20 is refused, a todo
  ticket with an in-progress subtask counts as held (one owner per task), and the opus guard (`applyOpusGuard`, limit 5)
  holds nested launches beyond 5 live opus agents until the user confirms (`--confirm-opus`; JSON `opusWarning`,
  `heldForOpus`). No protocol bump (orchestrate / delegate skills are not fingerprinted). Wave-state resume relaunches with the recorded or computed kind. Plugin 0.89.0.

## Cleanup after merge (dP1fCmWpMjUQ)

Agent worktrees and merged branches piled up after each merge, so the flow now cleans up after itself:

- **Merge:** `gh pr merge <n> --merge --delete-branch --repo <owner>/<repo>`. With `--repo` gh deletes only the remote
  branch; plain `--delete-branch` also switches the checkout to main, which fails in a worktree.
- **Orchestrator:** after the deploy it detaches its worktree at `origin/main`, deletes its merged local branch and names
  the worktree path in its report. It never removes the worktree it stands in; the main session does.
- **Main session:** `git worktree remove <path>` for each finished ticket, and at consolidation the repo's cleanup script
  `scripts/cleanup-worktrees.mjs` (dry-run by default, `--apply`, `--apply --remote`; the keep rules are in the root README).
- **Permissions:** remote branch deletion is refused by the auto-mode classifier even after a board approval, so the user
  allows `gh pr merge`, the cleanup script and `git push origin --delete` in Claude Code settings (documented in
  `plugin/README.md`, "Cleanup").
- **No protocol bump:** only skill and agent text changed (the merge step and the cleanup step), no MCP instructions, no
  CLAUDE.md block and no fingerprinted text. Plugin patch bump only.
