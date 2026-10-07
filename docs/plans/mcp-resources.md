# Plan: mcp-resources

Feature (verbatim from `docs/FEATURE_PLANNING_PROMPT.md`):

> **mcp-resources** [MCP-cfg] — Expose `awm://project/{id}/tasks` and `awm://task/{id}` as MCP resources
> so agents can read without tool calls; keep tools for writes. Check the MCP SDK version in use.

SDK check: `packages/server/package.json` `@modelcontextprotocol/sdk ^1.32.0`, locked `1.32.1` (`pnpm-lock.yaml`). It has `McpServer.registerResource(name, uriOrTemplate, metadata, readCb)` and `ResourceTemplate(uriTemplate, { list, complete })`; no upgrade needed. (No `node_modules` in this worktree: step 1 verifies the exact signatures before coding.)

## 1. Problem

Board state is readable over MCP only through tools (`list_tasks`, `get_task` in `packages/server/src/mcp/tools.ts`). `createMcpServer` (`mcp/server.ts`) registers no resources, so the server advertises no `resources` capability: a user cannot `@`-mention a task in Claude Code to inline it into the prompt, and resource-aware MCP clients see nothing to browse. Every read costs a tool round-trip the model has to decide to make.

Reality check (drives the design): in Claude Code the *model* reads resources via the built-in `ReadMcpResourceTool`, which is itself a tool call; the zero-tool-call path is a **user `@`-mention** (content inlined into the prompt) or a client that attaches resources itself. So resources complement, not replace, `get_task`/`list_tasks`.

## 2. Scope

**In**
- Two resource templates, read-only, `application/json`:
  - `awm://project/{projectId}/tasks` → same JSON as `list_tasks` (`{ tasks: TaskWithCounts[] }`).
  - `awm://task/{taskId}` → same JSON as `get_task` (`TaskDetail`, activity trimmed to `MCP_TASK_ACTIVITY_LIMIT` = 20).
- `resources/list`: one entry per project (`awm://project/<id>/tasks`) + open tasks (`todo|in_progress|blocked`) across all projects, capped at 100, newest `updatedAt` first, for `@` autocomplete.
- `resources/templates/list`: the two templates (SDK-generated).
- One sentence in `MCP_INSTRUCTIONS`; README "MCP resources" section; plugin README note.

**Out (non-goals)**
- **Subscriptions** (`resources/subscribe`, `notifications/resources/updated`): impossible in the current stateless transport (see §4); not advertised.
- `notifications/resources/list_changed` (same reason; the list is a snapshot taken at connect/re-list).
- Any writes via resources; tools stay the only write path. No new/changed tools.
- Extra resources (`awm://projects`, `awm://project/{id}/agents`, `/activity`), query filters (`{?status}`), `completion/complete` for template variables, pagination cursors.
- Switching `/mcp` to stateful sessions.
- Hook support for `ReadMcpResourceTool` (resource reads don't set the session's current task).
- Web UI, REST, SSE, DB changes.

## 3. Data model

| Area | Change |
|---|---|
| Drizzle tables / columns | none |
| Migration / backfill | none |
| `@awm/shared` | none. Resource payloads reuse `TaskWithCounts` / `TaskDetail`; URIs are an MCP-layer concern (constants in `server/src/mcp/resources.ts`), not part of the server/web contract. |

## 4. Services

| Function | Signature | Notes |
|---|---|---|
| `tasks.listOpenRefs` (new, `services/tasks.ts`) | `(limit: number) => { id: string; title: string; status: Status; projectId: string; projectName: string }[]` | Read-only; single `SELECT tasks.id,title,status,project_id, projects.name … JOIN projects WHERE status IN ('todo','in_progress','blocked') ORDER BY tasks.updated_at DESC LIMIT ?`. No transaction needed (single statement, WAL snapshot). Type is server-local (never on the wire as-is). |
| `tasks.list`, `tasks.get`, `projects.list` | unchanged | Reused by the read callbacks. |

- No state change ⇒ **no activity rows, no bus events**. Resource reads carry no `agentId`, so they do **not** `touch()` the agent (`last_seen_at` unchanged).
- Stateless transport semantics (`mcp/index.ts`: `sessionIdGenerator: undefined`, `enableJsonResponse: true`, GET/DELETE → 405, fresh `McpServer` per POST, closed after reply):
  - `resources/list`, `resources/templates/list`, `resources/read` are plain request/response → work unchanged; resources are registered per request in `createMcpServer` (2 templates, negligible cost).
  - Server→client notifications have no channel (no standalone GET SSE stream, JSON responses, server closed after each POST) ⇒ no `updated` / `list_changed`. Clients re-read on demand.
  - `McpServer` auto-advertises `resources: { listChanged: true }` when a resource is registered (same as it already does for tools, also never sent). Harmless; `subscribe` is not advertised, so clients won't subscribe and `resources/subscribe` gets "method not found".

## 5. MCP tools

Tools: **no change** (still 10; names, args, results identical).

**Resources (new, `packages/server/src/mcp/resources.ts`, `registerResources(server, services)` called from `createMcpServer`):**

| Name | URI template | `list` callback | Read result (`contents[0]`) | Errors |
|---|---|---|---|---|
| `project-tasks` | `awm://project/{projectId}/tasks` | `projects.list()` → `{ uri, name: "<project> tasks", description: "<total> tasks, <in_progress> in progress, <blocked> blocked", mimeType }` | `{ uri, mimeType: 'application/json', text: JSON.stringify({ tasks: tasks.list(projectId) }, null, 2) }` | unknown project → JSON-RPC error `-32002` "Project <id> not found" |
| `task` | `awm://task/{taskId}` | `tasks.listOpenRefs(100)` → `{ uri, name: "<title>", description: "[<status>] <projectName> #<id>", mimeType }` | `{ uri, mimeType: 'application/json', text: JSON.stringify(trim(tasks.get(taskId)), null, 2) }` | unknown task → `-32002` "Task <id> not found" |

- Template metadata: `title` ("Project tasks" / "Task"), `description` one line each: "All tasks of a project with subtask counts (same JSON as list_tasks)." / "One task with subtasks, notes and last 20 activity entries (same JSON as get_task)."
- Variable handling: SDK passes `string | string[]`; take a string, `decodeURIComponent`, reject arrays/empty with `-32602`.
- Errors: resources have no `isError`; `NotFoundError` → `McpError(-32002 /* resource not found, per MCP spec */, message)`; other errors propagate (500-style JSON-RPC error). Mapping lives in a `readOrFail()` helper next to `run()`.
- Move `trim()` / `MCP_TASK_ACTIVITY_LIMIT` from `tools.ts` into `mcp/results.ts` so tools and resources share it (no behaviour change).
- Constants: `RESOURCE_LIST_LIMIT = 100`, `TASK_URI = 'awm://task/{taskId}'`, `PROJECT_TASKS_URI = 'awm://project/{projectId}/tasks'`, helpers `taskUri(id)`, `projectTasksUri(id)`.

**`MCP_INSTRUCTIONS` (`mcp/server.ts`)** — append to the last paragraph, after "Use list_tasks / get_task to re-read state if unsure.":

```
The same data is also readable as MCP resources (awm://project/{projectId}/tasks, awm://task/{taskId}); all changes go through the tools.
```

**CLAUDE.md block (`cli/claude-md-block.ts`)**: **no change.** The agent protocol (register → plan → update subtasks → done) is unchanged and resources are optional reads; existing `awm init` blocks stay valid, no re-run needed. (See open question 3.)

## 6. REST & SSE

No change: no endpoints, no `ServerEvent` types, no query invalidations. `docs/CONTRACT.md` unchanged (it covers REST/SSE/activity/status rules only; MCP surface is documented in README). `/mcp` host allowlist + CSRF guard (`app.ts`) already cover resource requests (same POST endpoint).

## 7. Claude Code plugin

| File | Change |
|---|---|
| `.mcp.json` | **No change.** Resources are discovered on connect from the existing `http` server; open sessions need `/mcp` → reconnect `plugin:awm:awm` (or a new session) to see them. |
| `hooks/hooks.json` | No change. |
| `hooks/scripts/capture-state.mjs` | No change. Resource reads go through `ReadMcpResourceTool` (not matched by `^mcp__(plugin_awm_)?awm__`) or user `@`-mentions (no tool at all); `TASK_TOOLS` and tool-name parsing unaffected. |
| `hooks/scripts/session-start.mjs` | No change (PROTOCOL lines stay 5; no per-session token cost added). |
| `skills/awm-start`, `skills/awm-plan` | No change (they steer the model to `get_task`/`list_tasks`, which cost the same as `ReadMcpResourceTool`). |
| `test/hooks.test.mjs` | No change. |
| `plugin/README.md` | Add after the "MCP tools appear as `mcp__plugin_awm_awm__<tool>`" paragraph: "The server also exposes read-only resources `awm://project/<projectId>/tasks` and `awm://task/<taskId>`; type `@` in Claude Code to attach an open task to your prompt (list refreshes on `/mcp` reconnect)." |
| `plugin/.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json` | version `0.1.0` → `0.1.1` (docs-only plugin change). |

## 8. Web UI

No change.

## 9. Status rules / edge cases

| Case | Behaviour |
|---|---|
| Statuses | Unaffected. `resources/list` shows only `todo|in_progress|blocked` tasks; `done` tasks remain readable by URI. |
| Task deleted after listing | Read → `-32002`; Claude Code's cached list goes stale until reconnect (no `list_changed`). |
| UI-originated changes (`agentId = null`) | Visible on next read; nothing pushed. |
| Agent disappears / liveness | Reads don't refresh `last_seen_at`; an agent that only reads resources looks idle (same as today without tool calls). |
| > 100 open tasks | List truncated to newest 100 by `updatedAt`; others still readable by URI. |
| Many projects | All projects listed (one entry each; `projects.list()` already loads all). |
| Malformed URI / unknown scheme | No template matches → the SDK's own "Resource ... not found" JSON-RPC error (exact code checked in step 1). |
| Concurrent writes during read | Single-statement reads on WAL ⇒ consistent snapshot per query; `tasks.get` composes several queries (same as `get_task` today). |
| Server restart mid-session | Reads keep working (stateless, no session id). |

## 10. Tests

**Services (`services/services.test.ts`)**
- `listOpenRefs returns only open tasks with project names, newest first`
- `listOpenRefs respects the limit`

**MCP (`mcp/mcp.test.ts`, existing stateless client)**
- `advertises resources without subscribe` — `getServerCapabilities().resources` defined, `.subscribe` falsy.
- `lists the two resource templates` — `listResourceTemplates()` uriTemplates equal `[awm://project/{projectId}/tasks, awm://task/{taskId}]`.
- `lists projects and open tasks as resources` — contains `awm://project/<pid>/tasks` and `awm://task/<open>`; excludes a `done` task; all `mimeType: application/json`.
- `reads awm://task/{id} with the same JSON as get_task` — `JSON.parse(contents[0].text)` deep-equals `call('get_task')`.
- `reads awm://project/{id}/tasks with the same JSON as list_tasks`.
- `unknown task/project id -> JSON-RPC error -32002`.
- `resource reads record no activity, emit no events and do not touch agents` — `events.length` and agent `lastSeenAt` unchanged.
- `resources/subscribe is rejected` — `client.subscribeResource` rejects.
- Existing `exposes the server instructions and 10 tools` stays green (tool list unchanged); add expectation that instructions contain `awm://task/`.

**Manual checklist**
- [ ] `pnpm build && pnpm serve`; in Claude Code `/mcp` → reconnect `plugin:awm:awm`; server shows resources.
- [ ] Type `@` → open tasks of all projects appear; selecting one inlines the task JSON; the model answers without calling `get_task`.
- [ ] Note the exact `@`-mention syntax for a plugin server (`@plugin:awm:awm:awm://task/<id>`?) and record it in both READMEs.
- [ ] Ask the model to "read the AWM resource for task X" → it uses `ReadMcpResourceTool`; result matches `get_task`.
- [ ] Restart the server, read again without reconnecting → works.
- [ ] Project `.mcp.json` from `awm init` (`mcp__awm__*`) shows the same resources.

## 11. Implementation steps

| # | Step | Size |
|---|---|---|
| 1 | Verify SDK 1.32.1 APIs in `node_modules` (`registerResource`, `ResourceTemplate` list callback shape, capability registration, error passthrough for `McpError` codes); adjust plan if they differ. No commit. | S |
| 2 | services: `tasks.listOpenRefs(limit)` + 2 service tests. | S |
| 3 | mcp: extract `trim`/limit to `mcp/results.ts`; add `mcp/resources.ts` (`registerResources`, URI helpers, `readOrFail`); call it from `createMcpServer`; `MCP_INSTRUCTIONS` sentence. | M |
| 4 | mcp tests (§10). `pnpm test`, `pnpm typecheck`. | M |
| 5 | plugin: `plugin/README.md` paragraph; version bump in `plugin.json` + `marketplace.json`. | S |
| 6 | docs: README "MCP resources" table under "MCP tools" (URIs, content, list cap, no subscriptions in stateless mode, `@`-mention usage); rollout note (`/mcp` reconnect). | S |

(No shared / db / http / web steps.)

## 12. Open questions

| # | Question | Proposed default |
|---|---|---|
| 1 | Goal check: in Claude Code the model still needs `ReadMcpResourceTool` (a tool call); the real win is user `@`-mentions and other resource-aware clients. Still worth shipping? | Yes; small, read-only, no protocol change. Don't steer agents toward resources in skills/hooks. |
| 2 | Which tasks go into `resources/list` (drives `@` autocomplete)? | Open tasks across all projects, newest 100. Alternative: none (templates only) if the list is noisy. |
| 3 | Mention resources in the CLAUDE.md block / SessionStart protocol? | No; keep the block unchanged so `awm init` needn't be re-run. Only `MCP_INSTRUCTIONS` gets one sentence. |
| 4 | `awm://project/{id}/tasks` content: all tasks (matches `list_tasks`) or open only? | All tasks, identical to `list_tasks`; add `{?status}` later if needed. |
| 5 | Not-found mapping: JSON-RPC `-32002` vs a successful read with an error text? | `-32002` (MCP spec "resource not found"). |
| 6 | Subscriptions later: would need stateful sessions (or a separate SSE GET stream), losing restart-survival. | Not planned; revisit only if a client actually uses subscriptions. |
| 7 | Should `capture-state` treat `ReadMcpResourceTool` on `awm://task/<id>` as "current task"? | No; reads stay passive. |
| 8 | Plugin version: parallel plans also bump `0.1.0`. | `0.1.1` here; resolve to the next free version at merge time. |
