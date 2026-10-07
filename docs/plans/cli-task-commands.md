# Plan: cli-task-commands

> **cli-task-commands** — `awm task list|claim|done|note <id>`, `awm status` (one-line summary
> for a shell prompt). Talks to the running server over REST.

Depends on **claim-task** (`docs/plans/claim-task.md`): its `tasks.claim/release` services and `agents.isStale` must exist first. That plan explicitly defers the REST claim/release endpoints to this one.

## 1. Problem

The only ways to touch the board are the web UI and MCP. A human working in a terminal (or an agent shelling out without MCP) cannot list, take, finish or annotate a task without opening a browser. `packages/server/src/cli.ts` only has `serve`, `migrate` and `init`; none of them talk to a running server. There is also no cheap "what is in flight here" signal for a shell prompt. REST already covers list/patch/note (`routes/tasks.ts`, `routes/projects.ts`), but claiming has no REST endpoint (`claim-task` adds only the service + MCP tool).

## 2. Scope

**In**
- `awm task list [--status <s>] [--all] [--json]`
- `awm task claim <id>`, `awm task release <id> [--note <t>]`
- `awm task done <id> [--note <t>]`
- `awm task note <id> <text|-> [--subtask <subId>]` (`-` = read stdin)
- `awm status [--json]`: one line, prompt-safe
- Shared options on all of them: `--project <name|id>` (env `AWM_PROJECT`), `--url <url>` (env `AWM_URL`), `--agent <id>` (env `AWM_AGENT_ID`)
- REST `POST /api/tasks/:id/claim` and `POST /api/tasks/:id/release` (thin wrappers over the claim-task services)
- Task id: full id or unique prefix (min 4 chars)

**Out (non-goals)**
- No direct SQLite access: the CLI is a pure REST client and requires a running server.
- No `awm task create/show/delete/block`, no subtask commands, no interactive picker, no colour/TUI.
- No `awm agent register` (the CLI cannot register agents; an agent id is supplied from outside).
- No auth (none exists yet), no output caching, no shell-completion scripts.
- No MCP, web UI, DB or plugin changes.

## 3. Data model

| Item | Change |
|---|---|
| Drizzle tables / migration | None |
| Shared zod | Add `ReleaseTaskInput = z.object({ note: z.string().min(1).max(20000).optional() })` (REST body of release; claim has no body, the agent comes from the header). Claim-task's own `ClaimTaskInput` (MCP) is unchanged. |
| Backfill | None |

## 4. Services

No new service functions: REST calls `tasks.claim(taskId, agentId)` and `tasks.release(taskId, agentId, note?)` as defined in claim-task (activity `task.claimed` / `task.released`, bus `task.changed`, all inside `ctx.mutate`; concurrency handled there). Everything else uses existing `tasks.update`, `tasks.addNote`, `tasks.list`, `projects.list`.

CLI side (not a service; lives in `packages/server/src/cli/`). All logic takes an injectable context `{ fetch, cwd, env, stdout, stderr }` so tests drive it through `app.request` with no network.

| Module | Responsibility |
|---|---|
| `cli/client.ts` | `resolveBaseUrl(opts, env)`: `--url` > `AWM_URL` > `http://localhost:${AWM_PORT ?? 4000}`; strips trailing `/` and `/mcp` (same rule as `plugin/hooks/scripts/lib.mjs#baseUrl`). `apiCall(ctx, method, path, body?, agentId?)`: JSON, `x-awm-agent-id` header when an agent id is set, 5 s timeout (800 ms for `status`). Throws `CliError(message, exitCode)`: HTTP error -> server's `{error}` text, exit 1; network error -> `AWM server not reachable at <url> (start it with: awm serve)`, exit 2. |
| `cli/resolve.ts` | `resolveProject(ctx, opt)`: `GET /api/projects`; `--project` / `AWM_PROJECT` matches id or case-insensitive name; otherwise cwd: longest `rootPath` that is cwd or an ancestor of it (path-normalised, case-insensitive on win32), then project whose name equals `basename(cwd)`. No match -> `CliError("No AWM project for <cwd>; pass --project <name>. Known: a, b, c")`. Never creates a project. `resolveTask(ctx, ref, project)`: full-length id (21 chars) -> `GET /api/tasks/:id`; else prefix match (>= 4 chars) over `GET /api/projects/:id/tasks`; 0 hits -> not found, >1 -> `Ambiguous id "ab12": ab12xx…, ab12yy…` (lists up to 5). |
| `cli/task-cmd.ts` | One handler per subcommand (below). Returns text, never calls `process.exit`. |
| `cli/status-cmd.ts` | `awm status`. |
| `cli/format.ts` | `shortId` (first 8 chars), `taskLine`, `statusLine`. ASCII only (Windows consoles). |
| `cli.ts` | Registers `task` (commander subcommand group) and `status`; one `run(handler)` wrapper maps `CliError` to stderr + exit code. |

Subcommand behaviour:

| Command | Requests | Output (stdout) | Notes |
|---|---|---|---|
| `task list` | `resolveProject`, `GET /api/projects/:id/tasks[?status=]` | `<id8>  <status>  <done>/<total>  <@agent>  <title>` per line, header `project <name> (<n> tasks)`; empty -> `No open tasks.` | Default = open (`todo`, `in_progress`, `blocked`, filtered client-side because the API takes one status); `--status` passes through; `--all` = everything. `--json` prints the raw `TaskWithCounts[]`. Title truncated to terminal width (`process.stdout.columns`, default 100) unless `--json`. |
| `task claim <id>` | `resolveTask`, then **with agent id**: `POST /api/tasks/:id/claim` (header). **Without agent id** (human): `GET` task, refuse if `done`/`blocked`, else `PATCH {status:'in_progress'}` | `claimed <id8> "<title>"` (agent) / `started <id8> "<title>" (unassigned; set AWM_AGENT_ID to claim as an agent)` (human) | Not atomic client-side in the human path; acceptable because humans override (CONTRACT: UI is unguarded). 409 from the server is printed verbatim (`Task is held by <name> (last seen <iso>)`). |
| `task release <id>` | `POST /api/tasks/:id/release {note?}` | `released <id8>` | Requires agent id; otherwise error `release needs an agent id (--agent / AWM_AGENT_ID); to unassign as a human use the web UI`. |
| `task done <id>` | optional `POST /api/tasks/:id/notes {text}` (first), then `PATCH {status:'done'}` | `done <id8> "<title>"`; stderr warning `warning: N subtasks still open` when `subtaskCounts.total - done > 0` | Already `done` -> `already done <id8>`, exit 0, no writes. Note-then-status order so a failed status change does not lose the note; the two calls are not atomic (acceptable). |
| `task note <id> <text>` | `POST /api/tasks/:id/notes {text, subtaskId?}` | `noted <id8>` | `text` = `-` reads all of stdin; empty text -> usage error (exit 2). `--subtask` takes a full subtask id (validated server-side, 404 otherwise). |
| `status` | `GET /api/projects` only (counts are already in `taskCounts`) | `awm <project>: 2 doing, 5 todo, 1 blocked` (zero parts omitted; all zero -> `awm <project>: idle`) | Prompt-safe: server down / no matching project / any error -> prints nothing, exit 0 (`--verbose` prints the reason to stderr). 800 ms timeout. `--json` prints `{project, todo, in_progress, blocked, done}`. Uses the same project resolution. |

Exit codes: 0 ok, 1 domain/HTTP error, 2 usage error or server unreachable. `status` is always 0 unless `--verbose` and failing.

## 5. MCP tools

No change. Existing tool names, args and results are untouched; the MCP instructions and the CLAUDE.md block in `packages/server/src/cli/claude-md-block.ts` are unchanged (the agent protocol does not change, so `awm init` re-apply is not needed). Optional README-only mention that agents *may* shell out to `awm task note` is deliberately not added to the protocol block (token cost, MCP is the supported path).

## 6. REST & SSE

New REST (agent actor is mandatory, taken from the existing `x-awm-agent-id` header via `actorFrom`):

| Method | Path | Body | Returns | Errors |
|---|---|---|---|---|
| POST | `/api/tasks/:id/claim` | none | `TaskDetail` (200) | 400 `Claiming requires a registered agent: send x-awm-agent-id` (header missing or unknown agent); 404 task; 409 per claim-task rules (done, blocked, held by live agent, other project) |
| POST | `/api/tasks/:id/release` | `ReleaseTaskInput` | `TaskDetail` (200) | 400 as above; 404; 409 (`Task is not assigned to you`, `Task is done`) |

- Routes live in `http/routes/tasks.ts`; they call `s.tasks.claim/release`, then return `s.tasks.get(id)`. Missing actor -> `ValidationError`-style 400 (no new error class).
- SSE: no new `ServerEvent` types. `task.changed` and `activity.added` are emitted by the services; web invalidation mapping unchanged.
- `docs/CONTRACT.md` updates: two table rows; "Agent attribution from REST" gains "claim/release require a valid header (400 otherwise)"; the new CLI-relevant facts go in a short **CLI** section (REST-only client; project resolution order; exit codes). Activity payloads for `task.claimed`/`task.released` are added by claim-task, not here.
- The existing Host/Origin guards need no change: the CLI sends no `Origin`, and `Host` is derived from the URL (`localhost`/`127.0.0.1`). For a non-loopback bind the user passes `--url http://<bindhost>:<port>`.

## 7. Claude Code plugin

**No plugin impact.** No MCP tool/result change, no protocol change, no hook/skill/`hooks.json`/`.mcp.json` change, no version bump. (Hooks use REST read/mutate routes only, none of which change.)

## 8. Web UI

No change from this feature. CLI-originated changes surface through existing SSE invalidation. Attribution: with an agent id they show that agent; without, they show as "you (UI)" like any header-less REST call (see open question 8).

## 9. Status rules / edge cases

| Case | Behaviour |
|---|---|
| `claim` as agent on `todo` | `in_progress`, assigned (claim-task rules) |
| `claim` as human | status only, assignee untouched; refuses `done`/`blocked` with the same wording as the server |
| `claim` on a task held by a live agent | 409 passthrough, exit 1; humans in the status-only path may still start it (human override) |
| `done` with open subtasks | allowed, stderr warning (matches CONTRACT: no hard block) |
| `done` on a task already `done` | no-op success |
| `done` by human on an agent's task | allowed (UI-equivalent); agent-actor guard from claim-task only applies to assignee changes |
| Unknown `AWM_AGENT_ID` | header ignored by `actorFrom`: claim/release get 400 (message names the cause); note/done are attributed to the UI. CLI does not pre-validate (one less request) |
| Agent from another project | 409 from claim-task |
| Task deleted between resolve and write | 404 printed, exit 1 |
| Prefix ambiguity / too short | exit 1 with candidates / "need at least 4 characters" |
| Server down | exit 2 with start hint; `status` silent |
| Project renamed / duplicates by rootPath | longest-rootPath wins; ties -> first by `createdAt` order from the API |
| Windows paths | normalise `\` -> `/`, strip trailing slash, lowercase compare on win32 (same as plugin `normalizePath`) |
| Quoting on shells | `note -` + stdin is the documented way for multi-line/special-char text |

## 10. Tests

**HTTP** (`packages/server/src/http/app.test.ts`, `describe('claim/release REST')`)
- `claim assigns the task to the header agent and returns TaskDetail`
- `claim without header returns 400`
- `claim with unknown agent id returns 400`
- `claim of a task held by a live agent returns 409`
- `release unassigns and returns in_progress task to todo`
- `release with note appends note.added`

**CLI** (`packages/server/src/cli/task-cmd.test.ts`; context fetch adapter = `app.request` + `host: localhost:4000`, same setup as `app.test.ts`; `cwd` injected)
- `resolveProject matches by rootPath ancestor before folder name`
- `resolveProject errors with known project names when nothing matches`
- `resolveTask resolves a unique prefix and rejects ambiguous / too-short prefixes`
- `task list defaults to open tasks; --all and --status override; --json is raw`
- `task claim as agent calls POST claim and sends x-awm-agent-id`
- `task claim as human sets in_progress without assignee and refuses done/blocked`
- `task release requires an agent id`
- `task done writes note first then status, warns on open subtasks, is idempotent on done`
- `task note appends to task and to a subtask; reads stdin for "-"`
- `status prints counts, omits zero parts, prints "idle" when all zero`
- `status prints nothing and exits 0 when server unreachable or project unknown`
- `unreachable server -> exit code 2 with hint; HTTP error -> server message, exit 1`
- `resolveBaseUrl precedence and /mcp stripping`

**Manual checklist**
- [ ] `pnpm build && pnpm serve`; in a registered project folder: `pnpm awm task list`, `... status`
- [ ] Run from a sub-directory of the project (rootPath ancestor match)
- [ ] `AWM_AGENT_ID=<id> awm task claim <prefix>`; UI shows assignee + activity entry live
- [ ] Second agent id claiming the same task gets the 409 text
- [ ] `echo "multi\nline" | awm task note <id> -`; `awm task done <id> --note "x"` with open subtasks shows the warning
- [ ] Stop the server: `awm status` prints nothing and exits 0; `awm task list` exits 2
- [ ] PowerShell and Git Bash on Windows; prompt snippet works in bash PS1 and PowerShell `prompt`

## 11. Implementation steps

| # | Step | Size |
|---|---|---|
| 0 | Prerequisite: claim-task merged (shared inputs, services, `isStale`) | (other plan) |
| 1 | `shared`: add `ReleaseTaskInput` (+ export) | S |
| 2 | `server/http`: `POST /api/tasks/:id/claim` and `/release` + HTTP tests | S |
| 3 | `cli/client.ts` (base URL, `apiCall`, `CliError`) + tests | S |
| 4 | `cli/resolve.ts` (project by cwd/flag, task by prefix) + tests | M |
| 5 | `cli/format.ts` + `cli/task-cmd.ts` (list, claim, release, done, note) + tests | M |
| 6 | `cli/status-cmd.ts` + tests | S |
| 7 | `cli.ts`: register `task` group and `status`, `--url/--project/--agent` options, exit-code wrapper | S |
| 8 | Docs: CONTRACT.md (rows, header rule, CLI section); README CLI reference table, usage examples, bash/PowerShell/starship prompt snippets, `pnpm link --global` hint | S |
| 9 | `pnpm typecheck && pnpm test`, manual checklist | S |

(Plugin and web: no steps.)

## 12. Open questions

| # | Question | Proposed default |
|---|---|---|
| 1 | Hard dependency on claim-task? | Yes, land it first. If not, drop the claim/release endpoints and make `claim` the status-only human path. |
| 2 | Human `claim` without an agent id: status-only (unassigned) start? | Yes, with the "unassigned" hint in the output. |
| 3 | How does a CLI user get an agent id? | Only via `--agent` / `AWM_AGENT_ID` (taken from an MCP session or the plugin's `~/.awm/sessions/*.json`). No `awm agent register` yet. |
| 4 | Ship `task release` (not in the catalog line; claim-task's plan assigned its REST endpoint here)? | Yes. |
| 5 | `task list` default scope? | Open tasks only; `--all` for everything. |
| 6 | `status` output format and caching for per-prompt use (node start-up is ~50-100 ms)? | Plain `awm <project>: 2 doing, 5 todo, 1 blocked`, no cache; document using it in `PROMPT_COMMAND`/tmux interval rather than every keystroke. |
| 7 | Project resolution: ancestor `rootPath` then folder name, never auto-create? | Yes. |
| 8 | Label human CLI changes distinctly from the UI in the activity log (e.g. `x-awm-client: cli`)? | No; "you (UI)" is acceptable for v1. |
| 9 | Task id prefix: min length 4, shown length 8? | Yes. |
| 10 | Make `awm` globally runnable (`pnpm link --global`, or publish)? | README hint only; no packaging work. |
| 11 | Should `task done` with open subtasks need `--force`? | No: warn only, consistent with CONTRACT status rules. |
