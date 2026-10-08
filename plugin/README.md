# awm — Claude Code plugin for the AWM task board

Connects Claude Code to a running [AgentWorkingManager](../README.md) server and keeps the board in sync with what the agent is doing, without relying on the agent remembering the protocol:

- registers the AWM **MCP server** (`http://localhost:4000/mcp`, with `Authorization: Bearer ${AWM_TOKEN:-}`) via the plugin's `.mcp.json`;
- **hooks** inject the project's open tasks at session start, remember the agent/task IDs, mirror `TodoWrite` lists to subtasks, nudge the agent when its task goes quiet or all its subtasks are done without a handoff, remind it at `git commit` and link each commit (SHA + changed files) to the task, and snapshot progress before context compaction;
- two **skills**: `awm-start` (register + pick a task) and `awm-plan` (turn a description into a task with a subtask plan); both read the project notes and record durable decisions with `set_project_notes`.

## Install

Requirements: Node.js >= 20 on `PATH` (hooks run `node`), and the AWM server running (`pnpm serve` in the AWM repo).

```bash
# register the AWM repo as a local marketplace (the directory containing .claude-plugin/marketplace.json)
claude plugin marketplace add C:\path\to\AgentWorkingManager
# install the plugin (id = <plugin>@<marketplace>)
claude plugin install awm@awm
```

Inside a session the equivalents are `/plugin marketplace add C:\path\to\AgentWorkingManager` and `/plugin install awm@awm`. Check with `claude plugin list`. Because the marketplace is a local directory, Claude Code loads the plugin in place: edits take effect on the next session or after `/reload-plugins`.

For development without installing: `claude --plugin-dir C:\path\to\AgentWorkingManager\plugin`.

The plugin's MCP tools appear as `mcp__plugin_awm_awm__<tool>`. If the project was also set up with `awm init` (project `.mcp.json`, tools `mcp__awm__<tool>`), both work; the hooks recognise either prefix. Using one of the two is enough.

The server also exposes read-only MCP resources `awm://project/<projectId>/tasks` and `awm://task/<taskId>` (same JSON as `list_tasks` / `get_task`). Type `@` in Claude Code to attach a project's task list or an open task to your prompt; the list is a snapshot, refreshed on `/mcp` reconnect (or a new session). Writes still go through the tools.

## Hooks

| Event | Script | Behaviour |
|---|---|---|
| `SessionStart` (startup, resume, clear, compact) | `session-start.mjs` | Finds the project whose name equals the cwd folder name (case-insensitive) or whose `rootPath` equals the cwd, and adds context: the project notes (`GET /api/projects/:id/notes`; when non-empty, `Project notes (v<version>):` plus the first ≤1,500 chars cut at a line break like `register_agent`'s short form, and `… (truncated; get_project_notes for the rest)` when longer; a failed request is skipped silently) before up to 15 open tasks (archived tasks are never listed; `- [status] title (done/total subtasks) #id`, plus ` (held by <name>)` when another agent that is still live holds it, i.e. not marked stale and seen within the last 15 min, ` (orphaned: its agent stopped responding; claim_task to take over)` when the task's `orphaned` flag is set, ` waiting on #a, #b` when a `blockedBy` task is not done, and ` [needs input: N]` when the task has `openQuestions`; within a status, ready tasks come first, then orphaned ones), a 13-step protocol reminder tagged `Protocol v14` (step 1 names this session's agent: `claude-code-<first 6 chars of session_id>`, or `claude-code` without a session id, see [Agent identity](#agent-identity), and passes `protocolVersion 14`; step 2 takes a ready (`isReady`) task, orphaned ones included, with `claim_task`, may add `template: "<name>"` to `create_task` when a project template fits, records ordering with `blockedBy` and reads the handoffs first (`recentHandoffs`, `summary`, `dependencyHandoffs`); step 5 asks the human with `ask_human` / `wait_for_answer` instead of using `blocked`; step 6 links each commit (SHA + key files) with `add_links`; step 7 finishes with `update_task` `done` + `summary {changed, files, remaining}` (the handoff) + `dodConfirmed` (ids of the Definition-of-Done items the agent verified); step 8 hands unfinished work back with `release_task`; step 9: `read_messages` when `register_agent` reports `unreadMessages` > 0 (and before a new task), `post_message` to tell others what it changes or finished; step 10: `agentId` is the heartbeat, ~15 min of silence marks the agent stale and its tasks orphaned; step 11: follow the project notes and record new durable decisions with `set_project_notes` mode `"append"`; step 12: descriptions, notes and handoffs are Markdown; step 13: long Markdown goes into task documents (`attach_document`, or `node "<absolute plugin path>/scripts/awm-doc.mjs" …` for files, see [Document upload script](#document-upload-script)) and `add_note` is one short entry per call), a version-check line when `GET /api/meta` reports a different protocol than the plugin's (see [Versions](#versions)) and, if this session already had a task, "You were working on task #id ... — continue from there". Unknown project → "no tasks yet" + protocol. Server down → one line telling you to start it. It also reads `GET /api/projects/:id/handoffs?limit=3` (in parallel with the tasks; a 404 from an older server is ignored) and, for handoffs with a non-empty `remaining`, adds `Open follow-ups from recent handoffs:` with one `- '<title>' #<taskId>: <remaining, ≤160 chars>` line each. When the session state already has an `agentId` (resume, clear, compact), it first sends a heartbeat (`POST /api/agents/:id/heartbeat`), so an agent marked stale while idle is live again before the task list is read, and reads `GET /api/agents/:id/inbox`: with unread messages it adds `Inbox: N unread AWM message(s), latest from <name\|human>: "<60 chars>" — call read_messages.` (errors ignored). It also reads `GET /api/projects/:id/templates` (in parallel with the tasks; errors and 404 ignored) and, when the project has templates, adds `Templates: feature, bugfix — create_task template: "<name>" appends their steps.` (at most 10 names, then `…`) right before the protocol reminder. When the project (from `GET /api/projects`, no extra request) has a non-empty `definitionOfDone`, it adds `Definition of done (confirm via update_task dodConfirmed):` and one `- <text> #<id>` line per item after the templates line. |
| `PostToolUse` on `^mcp__(plugin_awm_)?awm__` | `capture-state.mjs` | Reads the tool result and stores `agentId`/`projectId`/`projectName` (`register_agent`) and the current task (`create_task`, `claim_task`, `get_task`, `update_task`, `add_note`, `sync_subtasks`, `restore_task`, `update_subtask`, `add_subtasks`, `add_links`, and the `taskId` of a successful `ask_human` / `wait_for_answer` / `cancel_question`; last touched wins). `update_task` to `done` clears the current task, and so does `release_task` of the current task. `post_message` / `read_messages` and the project-notes tools `get_project_notes` / `set_project_notes`, the template tools `list_templates` / `set_template` / `delete_template` (like `list_projects` / `list_tasks`) never change the current task. No output. |
| `PreToolUse` on `Bash` / `PowerShell` | `pretool-reminder.mjs` | Only for commands that run `git commit` (also `git -C <dir> commit`, after `&&` / `;`; not `git commit-tree`). No network. With a current task, at most once per 10 min (`lastCommitRemindedAt`), adds context for Claude: "AWM: before this commit, update task #id 'title': update_subtask done for the finished steps (or update_task status "done" + summary {changed, files, remaining} if the task is finished). After the commit the AWM hook links its SHA and files to this task (put [awm:&lt;taskId&gt;] in the message to link another task), so no add_links is needed for it.". Registered but without a current task: once per session (shared `tipShown`) "AWM: no current AWM task, so this commit will not be linked to one; ...". The output is only `hookSpecificOutput.additionalContext`: it never allows, denies or asks (no `permissionDecision`), so the normal permission prompt still applies. |
| `PostToolUse` on `Bash` / `PowerShell` | `posttool-links.mjs` | After a `git commit` whose output has git's summary line (`[branch abc1234] message`), runs `git show --name-only <sha>` in the hook's `cwd` and calls `POST /api/tasks/:id/links` with the full SHA and the changed files (repo-relative, at most 100) and `x-awm-agent-id` = the session's agent. The task is the `[awm:<taskId>]` marker in the commit message (or in the command), else the session's current task; no task, or no SHA (`nothing to commit`, `git commit -q`) → nothing. When `git show` fails (e.g. a commit in another repo) only the short SHA is linked; a 400 for the files retries with the SHA only. On success it tells Claude "AWM: linked commit abc1234 and N file(s) to task #id (no add_links needed for it)."; any other failure (server down, 404, 409 cap) is silent. This is phase 2 of linked files and commits: protocol step 6 (`add_links` after each commit) is done by the hook. |
| `PostToolUse` on `TodoWrite` / `TaskCreate` / `TaskUpdate` | `todo-sync.mjs` | Mirrors Claude's own task list to the current AWM task via `PUT /api/tasks/:taskId/subtasks/sync` (no prune, `x-awm-agent-id`), mapping `pending/in_progress/completed` → `todo/in_progress/done`. `TodoWrite` (older Claude Code) syncs the whole list. `TaskCreate` (current Claude Code) records Claude's task number (`Task #N created ...`) → subject in the session state and syncs one `todo` item. `TaskUpdate` resolves the title from that map (or its `subject`) and syncs one item; unknown ids and `deleted` cause no request. Without a current AWM task it shows, once per session, a tip to create one. If the server answers 409 (the task waits on unfinished `blockedBy` tasks, so the agent may not start it), it shows once per task "AWM: task #id is waiting on unfinished dependencies; subtasks were not synced ..." and keeps the current task. A 404 forgets the current task: a deleted task is forgotten like a missing one (a trashed task answers 404 until it is restored). |
| `Stop` | `stop-reminder.mjs` | First sends a heartbeat for the session's `agentId` (`POST /api/agents/:id/heartbeat`; the server marks agents silent for 15 min stale and their tasks orphaned). Then, if the current task is `in_progress`, has no open questions (`openQuestions` > 0 means the agent is legitimately waiting on a human) and **all of its subtasks are done** (at least one), it blocks the stop once per task (`handoffRemindedTaskId`) with: "AWM: all N subtasks of task #id 'title' are done but the task is still in_progress. If it is finished, call update_task status "done" with summary {changed, files, remaining} (and dodConfirmed for the Definition-of-Done items you verified); otherwise add_subtasks for the remaining work. Then stop." Otherwise, if its newest activity (ignoring rows not written by the agent: `task.orphaned`, `question.answered`) is older than 10 min and no reminder was given in the last 30 min, blocks the stop once with: "AWM: task #id 'title' is in_progress with no update for N min. Call update_subtask / add_note with current progress (and update_task status done + summary {changed, files, remaining} if finished), then stop.". Independently, with an `agentId` it reads `GET /api/agents/:id/inbox` (marks nothing read): when there are unread messages and the newest unread one is not the one it already nudged about (`inboxNotifiedId`), it blocks once with "AWM: N unread message(s) (latest from X: "..."). Call read_messages and act on them, then stop." (both reasons in one block when both apply); a 404 "Agent not found" clears the stored `agentId`. A 404 for the current task (deleted, or moved to the trash) forgets it. Never blocks when `stop_hook_active` is true. |
| `PreCompact` (manual, auto) | `precompact-note.mjs` | Appends a note to the current task: `Context compaction (<trigger>) at <ISO>.` plus a todo snapshot (`- [x]` done, `- [~]` in progress, `- [ ]` pending): the last `TodoWrite` list in the transcript or, if there is none, the `TaskCreate`/`TaskUpdate` titles and statuses tracked in the session state. |

All hook scripts are dependency-free Node ESM, use a 3 s HTTP timeout and **never fail the session**: any error (server down, unexpected payload) ends with exit code 0 and no output.

After updating the plugin to a version that adds hook events (0.14.0 added `PreToolUse` and the `Bash` `PostToolUse` entry) or changes `.mcp.json` (0.15.0 added the `Authorization` header), run `/reload-plugins` or start a new session; edits to the scripts themselves apply on the next hook run.

**Dedupe.** The same scripts can also be installed per project with `awm init --hooks` (below). When both are active, Claude Code runs both copies of a hook with the same payload; `main()` in `lib.mjs` lets only the first one run: it creates `~/.awm/locks/<sha1>.lock` (key = script name, `session_id`, `hook_event_name`, `tool_use_id`, `source`, `trigger`, `stop_hook_active`) with an exclusive create, and a copy that finds a lock younger than `AWM_DEDUPE_MS` (default 5000 ms) exits silently. Older locks are taken over; locks older than an hour are deleted by `SessionStart` / `Stop`. Any filesystem error means "run" (fail open), and so does a payload without `session_id`.

### Installed via `awm init --hooks`

Projects set up with `awm init` (instead of the plugin) can get the same hooks: `awm init <repo> --hooks [stop|pretool|all|none]` writes entries into `<repo>/.claude/settings.local.json` that run these scripts from the AWM checkout, generated from `hooks/hooks.json` (the single template: every command must keep the form `node "${CLAUDE_PLUGIN_ROOT}/hooks/scripts/<name>.mjs"`; `${CLAUDE_PLUGIN_ROOT}` is replaced by the absolute plugin path). Each command ends with `--awm-source=init` (how `awm init` recognises its own entries) and, for a non-default `--url`, `--awm-url=<origin>` (the hooks' REST base URL, taking precedence over `AWM_URL`). Sets: `stop` (default; `capture-state` + `stop-reminder`), `pretool` (`capture-state` + `pretool-reminder` + `posttool-links`), `all` (every entry of `hooks.json`), `none` (remove them). Re-running `awm init` refreshes installed entries (new paths, timeouts); `awm init --remove` removes them. Having both the plugin and init hooks is safe (see Dedupe); point both at the same checkout. See the root README.

## Skills

- **`/awm:awm-start`** — triggers on "start working", "what should I do", "awm start", "pick a task". Calls `register_agent`, shows the `claimableTasks` (ready tasks only, plus how many others are held, blocked or waiting on dependencies), asks which to take (or what new work to plan), then takes the task with `claim_task` (on a conflict it names the holder and offers another) and sets its first open subtask `in_progress`, or hands off to `awm-plan`. A task with `isReady: false` is shown as "waiting on #id" and not started: it lists the `blockedByTasks` and asks whether to pick another task or work on a blocker. Tasks with `openQuestions` are marked "needs input"; after claiming, answered questions from `get_task` are acted on and open ones shown to the user. With `unreadMessages` > 0 it calls `read_messages` and shows the messages before the task list. `recentHandoffs` with a non-empty `remaining` are listed as open follow-ups; after claiming, the task's `summary` (previous handoff) and `dependencyHandoffs` are read first. While working, human decisions go through `ask_human` / `wait_for_answer` / `cancel_question`, and coordination with other agents through `post_message`. Finishing: `update_task` `done` + `summary {changed, files, remaining}`. Stopping early: `release_task` with a note. It reads `projectNotes` (or `get_project_notes` when truncated), shows a one-line summary before the tasks, and records durable decisions with `set_project_notes` `mode: "append"`. Project task templates (`templates`) are listed in one line. With a project Definition of Done (`definitionOfDone`), finishing also passes `dodConfirmed` = the ids of the items the agent verified (a `dodWarning` lists unconfirmed ones).
- **`/awm:awm-plan`** — triggers on "plan this", "awm plan", "create a task for ...". Writes a 3–12 step plan (verb-first, independently checkable subtasks), calls `create_task` with `subtasks` (and `blockedBy` when the work waits on an open task; several tasks are created in order and linked with `blockedBy`), confirms briefly and starts the first subtask. Includes guidance for scope changes (`add_subtasks`), blockers (`blocked` + `add_note`), questions for the human (`ask_human` + `wait_for_answer`), optional `post_message` broadcasts when touching shared areas, related open follow-ups from `recentHandoffs`, and finishing (`update_task` done + `summary {changed, files, remaining}`). When a project template fits it passes `template: "<name>"` to `create_task` (its steps are appended after the task-specific ones; `list_templates` shows them; `set_template` only on request). It reads the project notes before writing the plan and records durable decisions with `set_project_notes` `mode: "append"`. When the project has a Definition of Done, the plan ends with a "Verify Definition of Done" step and finishing passes `dodConfirmed`.

## Document upload script

`scripts/awm-doc.mjs` uploads a local Markdown file to a task, so long specs, plans and reports never go through MCP tool arguments (`attach_document` takes at most 20,000 chars inline). It is not a hook (not in `hooks.json`); agents run it with Bash / PowerShell. The SessionStart protocol reminder (step 13) prints the exact command with this plugin's absolute path:

```bash
node "<plugin>/scripts/awm-doc.mjs" --agent <agentId> --task <taskId> [--subtask <id>] --file <path.md> [--name <name.md>] [--as note] [--awm-url <url>]
```

- Default: `POST /api/tasks/:id/documents` with `name` = `--name` or the file's basename (must end in `.md`) and the file content (UTF-8, a leading BOM is dropped, at most 262,144 bytes). The same name on the same task / subtask stores a new version; identical content is reported as `unchanged`. Prints `{"documentId", "name", "version", "unchanged"}`.
- `--as note`: `POST /api/tasks/:id/notes` with the content as one note entry (at most 20,000 chars). Prints `{"entryId"}`.
- `--agent` falls back to `AWM_AGENT_ID` and is required (it attributes the upload). `--awm-url` (or `AWM_URL`, default `http://localhost:4000`) and `AWM_TOKEN` / `~/.awm/token` work as for the hooks; the timeout is 10 s.
- Exit codes: 0 success; 1 usage or file error (missing file, NUL byte, empty, too large), nothing sent; 2 server or network error (the server's message on stderr).

## Agent identity

The server dedupes agents by `(project, name)`, so sessions that register with the same name share one `agentId` (one live marker, one activity trail). The plugin therefore gives every Claude Code session its own name, `claude-code-<first 6 chars of session_id>` (`agentName()` in `hooks/scripts/lib.mjs`), which the session-start protocol and both skills tell the agent to use. The resulting `agentId` is stored per session in the state file, and `todo-sync` / `precompact-note` send it as `x-awm-agent-id`, so parallel sessions are attributed separately. Each new session adds one agent row; old rows are not cleaned up.

## Versions

Two independent numbers:

| Version | Where | Meaning |
|---|---|---|
| Plugin semver (`0.19.0`) | `.claude-plugin/plugin.json`, the repo's `.claude-plugin/marketplace.json`, `package.json` (kept equal) | Any plugin change. A **minor** bump when the plugin adopts a new AWM protocol. |
| AWM protocol (`14`) | `PROTOCOL_VERSION` in `hooks/scripts/lib.mjs` | The agent-facing protocol the hook text and skills implement. Must equal `AWM_PROTOCOL_VERSION` in `@awm/shared` (a server test enforces it). |

At session start the hook fetches `GET /api/meta` (in parallel with `/api/projects`) and adds one line only on a mismatch:

- server protocol newer → `AWM server speaks protocol N, this plugin P: update the plugin (/plugin → awm → update, then /reload-plugins). ...`
- server protocol older, or no `/api/meta` (a server built before protocol versioning) → `AWM server is older than the plugin (protocol N < P): rebuild and restart AWM (pnpm build && pnpm serve).`

`register_agent` also returns `protocolNotice` on a mismatch; the protocol and skills tell the agent to relay it to the user once.

## Configuration

| Env var | Default | Effect |
|---|---|---|
| `AWM_URL` | `http://localhost:4000` | Base URL the **hooks** use for the REST API (a trailing `/mcp` is stripped). |
| `AWM_DEBUG` | unset | `1` → hooks print a one-line reason to stderr when something fails (visible in `claude --debug`). |
| `AWM_TOKEN` | unset | API token of an AWM server that requires one (non-loopback bind, see the AWM README "Security notes"). Sent by the **MCP** connection (`.mcp.json` header `Bearer ${AWM_TOKEN:-}`, read when Claude Code starts) and by the **hooks** (`Authorization: Bearer`). The hooks fall back to `$AWM_HOME/token`, the file `awm serve` writes on the server machine. Unset is fine for a server on the same machine (loopback clients need no token). |
| `AWM_HOME` | `~/.awm` | Where hook state, dedupe locks and (for the hooks) the token file are read (mainly for tests). |
| `AWM_DEDUPE_MS` | `5000` | Dedupe window for duplicate hook runs (plugin + `awm init` hooks); `0` disables the lock. |

Hooks written by `awm init --hooks --url <url>` pass `--awm-url=<origin>`, which wins over `AWM_URL`.

`AWM_URL` does **not** change the MCP endpoint: that lives in `plugin/.mcp.json` (`http://localhost:4000/mcp`). For another port, edit that file, or skip the plugin's MCP entry and run `awm init <repo> --url http://localhost:<port>/mcp` for a project-scoped server, and set `AWM_URL` for the hooks.

## State

Per-session state is stored in `~/.awm/sessions/<session_id>.json`:

```json
{ "agentId": "...", "projectId": "...", "projectName": "...", "taskId": "...", "taskTitle": "...",
  "lastRemindedAt": "...", "tipShown": true, "inboxNotifiedId": "...", "handoffRemindedTaskId": "...",
  "lastCommitRemindedAt": "...", "updatedAt": "...",
  "claudeTasks": { "3": "Write tests" }, "claudeTaskStatus": { "3": "in_progress" } }
```

Files are small; delete the directory at any time to reset. Dedupe locks are empty files in `~/.awm/locks/` (pruned after an hour).

## Troubleshooting

- **Session starts with "AWM server at ... requires a token" / `/mcp` shows the server as failed or "needs authentication"** — the server binds to a non-loopback address and wants its API token: set `AWM_TOKEN` (the value of `~/.awm/token` on the server machine) in the environment Claude Code starts in, then restart Claude Code (or `/mcp` → reconnect). Do not use the OAuth "Authenticate" flow: AWM has no OAuth (its `/.well-known/*` endpoints answer 404). If your Claude Code rejects the empty default in `${AWM_TOKEN:-}`, replace the plugin's `headers` with a `headersHelper` script that prints `{"Authorization": "Bearer <token>"}`, or use `awm init --token-env` in the project instead.
- **Session starts with "AWM server not reachable"** — start the server (`pnpm serve` in the AWM repo), then restart Claude Code (the MCP connection is made at startup).
- **MCP tools missing / failing** — check `/mcp`; the `plugin:awm:awm` server must be connected. If AWM runs on another port, edit `plugin/.mcp.json` (or use `awm init --url ...`) and set `AWM_URL` for the hooks.
- **Todos not mirrored** — there must be a current task: create or open one with `create_task` / `get_task` first. Check `~/.awm/sessions/<session_id>.json` for `taskId`.
- **Protocol mismatch line at session start / `protocolNotice`** — the plugin and the AWM server implement different protocol versions: update the plugin (`/plugin` → awm → update, `/reload-plugins`) or rebuild and restart AWM, whichever is older. See [Versions](#versions).
- **Commit not linked** — the commit output must contain git's `[branch sha]` line (not with `-q`), and the session needs a current task or an `[awm:<taskId>]` marker in the message; check with `AWM_DEBUG=1`.
- **Hooks silent** — run `claude --debug` with `AWM_DEBUG=1`, or use `/hooks` to confirm the plugin hooks are loaded. Hooks need `node` on `PATH`.

## Tests

```bash
pnpm --filter @awm/plugin test   # spawns each hook against a fake in-process AWM server
```
