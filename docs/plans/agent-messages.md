# Plan: agent-messages

Feature (catalog entry, verbatim):

> **agent-messages** [MCP] — Lightweight inter-agent inbox per project. `post_message(projectId, text,
> toAgentId?)`, `read_messages(agentId, since?)`. Messages are shown in the UI timeline.
> Retention policy.

## 1. Problem

Agents working on the same project have no way to talk to each other or to the human. The only
free-text channel is `add_note` (`tasksService.addNote` in `packages/server/src/services/tasks.ts`), which is bound to one
task and is only seen by an agent that calls `get_task` on that task. `register_agent` (`agentsService.register`) returns
only `openTasks`, so a new session cannot learn "agent B is refactoring `db/`, don't touch it". A human
watching the UI can't send an instruction to a running agent either. Nothing in the
plugin hooks (`session-start.mjs`, `stop-reminder.mjs`) shows the agent anything except task state.

## 2. Scope

**In**
- `messages` table (project-scoped, broadcast or direct), per-agent read cursor.
- MCP: `post_message`, `read_messages`; `register_agent` result gains `unreadMessages` and `liveAgents`.
- REST: post/list project messages, inbox summary for hooks. SSE `message.changed`.
- Activity `message.posted` so messages show in the existing timeline; a Messages panel with a composer in the project page.
- Retention: keep the newest N per project and drop rows older than D days, pruned when a message is posted.
- Plugin: inbox line at session start, Stop-hook nudge for unread messages, updated protocol/skills.

**Out (non-goals)**
- Threads, replies-to, reactions, edit/delete of single messages, attachments, Markdown rendering.
- Linking a message to a task (`taskId`), see Open questions.
- Push delivery into a running agent (MCP is stateless request/response; hooks are the only nudge).
- Per-session agent identity (agents stay unique by `(projectId, name)`), read receipts, unread state for humans. Resolved by 0.1 per-session-agent-identity: the plugin now registers each session as `claude-code-<sid6>` (fallback `claude-code`) and the CLAUDE.md block / `MCP_INSTRUCTIONS` ask for a unique name per concurrent session; the server is unchanged.
- Cross-project messages; timer-based retention sweep; configurable retention via env/CLI.

## 3. Data model

**Migration `0001_messages`** (append to `MIGRATIONS` in `packages/server/src/db/migrations.ts`; mirror in `schema.ts`):

```sql
CREATE TABLE IF NOT EXISTS messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,          -- monotonic, never reused (cursor target)
  id TEXT NOT NULL UNIQUE,                        -- nanoid, the public id
  project_id TEXT NOT NULL REFERENCES projects(id),
  from_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,  -- NULL = human (UI)
  from_name TEXT,                                 -- denormalized; NULL = human
  to_agent_id TEXT REFERENCES agents(id) ON DELETE CASCADE,     -- NULL = everyone
  to_name TEXT,                                   -- denormalized
  text TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_project_seq_idx ON messages(project_id, seq);
CREATE INDEX IF NOT EXISTS messages_project_created_idx ON messages(project_id, created_at);

CREATE TABLE IF NOT EXISTS message_cursors (
  agent_id TEXT PRIMARY KEY NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  last_read_seq INTEGER NOT NULL DEFAULT 0
);
```

| Decision | Why |
|---|---|
| `seq AUTOINCREMENT` + `id` nanoid | Cursor needs strict order; `createdAt` ties within one ms; plain `rowid` can be reused after retention empties the table. `seq` is never exposed. |
| Cursor in its own table, not `agents` | `select().from(agents)` would leak a new column into every `Agent` response; missing row = `0`, so no backfill. |
| Names denormalized | Same pattern as `activity.agent_name`; agents are never renamed. |

**Backfill:** none (new tables; existing agents have no cursor row = 0, and there are no messages).

**`@awm/shared` (`packages/shared/src/index.ts`)**

| Item | Definition |
|---|---|
| `MESSAGE_TEXT_MAX` | `2000` |
| `MESSAGE_RETENTION` | `{ maxPerProject: 1000, maxAgeDays: 14 }` |
| `MessageSchema` | `{ id, projectId, fromAgentId: Id\|null, fromName: string\|null, toAgentId: Id\|null, toName: string\|null, text, createdAt }` |
| `MessageBriefSchema` | `MessageSchema.omit({ projectId: true })` (MCP results) |
| `PostMessageInput` | `{ projectId: Id, text: z.string().trim().min(1).max(MESSAGE_TEXT_MAX), toAgentId: Id.optional(), agentId: Id.optional() }` |
| `ReadMessagesInput` | `{ agentId: Id, since: z.iso.datetime().optional(), limit: z.number().int().min(1).max(100).optional() }` (default 20) |
| `InboxSummarySchema` | `{ unread: int, latest: MessageSchema.nullable() }` |
| `ACTIVITY_TYPES` | add `'message.posted'` |
| `ServerEventSchema.type` | add `'message.changed'` |

## 4. Services

New `packages/server/src/services/messages.ts`, `createMessagesService(ctx, { activity, agents, projects })`, wired in `services/index.ts` as `messages`.

| Function | Behaviour |
|---|---|
| `post(input: PostMessageInput, actor?: Actor): Message` | `ctx.mutate`: `projects.mustGet(projectId)`; sender = `actor?.agentId ?? input.agentId` → `agents.mustGet`, must have `projectId` = input else `ConflictError`; `toAgentId` → `agents.mustGet`, same-project check (`ConflictError`), `toAgentId === sender` → `ConflictError("Cannot message yourself")`; insert; `pruneRetention(projectId)`; `activity.record({type:'message.posted', taskId:null, agentId: sender})`; `emit message.changed`. After commit `agents.touch(sender)`. |
| `read(input: ReadMessagesInput): { messages: MessageBrief[]; skipped: number }` | `ctx.mutate`: `agents.mustGet(agentId)`. Visible = same project AND (`to_agent_id IS NULL` OR `= agentId`) AND (`from_agent_id IS NULL` OR `!= agentId`). **Unread mode** (no `since`): `seq > cursor`; return newest `limit` in chronological order; `skipped` = older unread not returned; upsert cursor `last_read_seq = MAX(last_read_seq, newestSeq)` (monotonic when two sessions share an agent row). **History mode** (`since`): `created_at > since`, newest `limit`, cursor untouched. `agents.touch`. No activity, no event. |
| `inbox(agentId): InboxSummary` | Read-only unread count + newest unread message (for hooks). `NotFoundError` for unknown agent. |
| `unreadCount(agentId): number` | Used by `agents.register`. |
| `listForProject(projectId, limit = 50): Message[]` | All messages (incl. direct) newest first, for the UI. `NotFoundError` for unknown project. |
| `pruneRetention(projectId)` (internal) | Two indexed DELETEs in the caller's transaction: `created_at < now − maxAgeDays`, and `seq NOT IN (SELECT seq … WHERE project_id = ? ORDER BY seq DESC LIMIT maxPerProject)`. Emits nothing extra (same `message.changed`). No activity per deleted row. |

**Changed:** `agents.register` returns `unreadMessages: number` and `liveAgents: {id, name}[]` (same project, `lastSeenAt` within `AGENT_LIVE_WINDOW_MS`, excluding self). To avoid a service cycle, put `unreadCountFor(db, agentId)` / `liveAgentsOf(db, projectId, exceptId)` in a query helper (`services/message-queries.ts`, like `task-queries.ts`).

**Activity:** `message.posted` `{ messageId, toAgentId, toName, text }` with `text` truncated to 200 chars (`…` suffix); `agentId` = sender (null from UI); `taskId`/`subtaskId` null.

**Bus:** `{ type: 'message.changed', projectId }` on post (prune included); `activity.added` comes from `activity.record`. Reads emit nothing.

**Invariants:** read cursor never decreases; retention never deletes the newest message of a project by count rule; all post work in one IMMEDIATE transaction (events only after commit, per `ctx.mutate`).

## 5. MCP tools

| Tool | Status | Purpose | Args | Result | Errors |
|---|---|---|---|---|---|
| `post_message` | new | Send a short message to all agents of the project (and the UI), or to one agent. | `projectId`, `text` (≤2000), `toAgentId?` (omit = everyone), `agentId` (**required**: sender) | `{ id, createdAt }` | unknown project/agent → isError; recipient/sender in another project, self-message → isError; empty/too long text → isError |
| `read_messages` | new | Unread messages for you (broadcasts + direct), oldest→newest; marks them read. `since` re-reads history without marking. | `agentId`, `since?` (ISO), `limit?` (1–100, default 20) | `{ messages: [{id, fromAgentId, fromName, toAgentId, toName, text, createdAt}], skipped }` (`fromName: null` = human via UI) | unknown agent, invalid `since` → isError |
| `register_agent` | **changed** | adds two fields | unchanged | `{ agentId, projectId, projectName, openTasks, unreadMessages, liveAgents: [{id, name}] }` | unchanged |

Descriptions (one line each):
- `post_message`: "Posts a short message to every agent on this project (omit toAgentId) or to one agent (toAgentId from liveAgents / read_messages). Use for coordination: what you are changing, what you finished, what you need. Returns { id, createdAt }."
- `read_messages`: "Returns your unread project messages (broadcasts and ones sent to you), oldest first, and marks them read. fromName null = the human (UI). Pass since (ISO) to re-read older messages. Returns { messages, skipped }."

`mcp.test.ts` tool count 10 → 12.

**CLAUDE.md block (`packages/server/src/cli/claude-md-block.ts`)** — replace line 6 with the two lines below (new item 6, old 6 becomes 7):

```md
6. Messages: if `register_agent` reports `unreadMessages` > 0, call `read_messages` and follow instructions from the human (`fromName: null`). Call `read_messages` again before picking a new task. Use `post_message` (no `toAgentId` = everyone) to say what you are changing or have finished when other agents may be affected; one or two sentences.
7. Always pass `agentId`. Keep notes short and factual (what changed, what is left).
```

**`MCP_INSTRUCTIONS` (`packages/server/src/mcp/server.ts`)** — append protocol step:

```
6. Messages: register_agent returns unreadMessages; if > 0 call read_messages (fromName null = the human; follow those instructions). Re-check read_messages before picking a new task. Use post_message (omit toAgentId to reach everyone) to announce what you are changing or have finished when it may affect other agents. Keep messages to one or two sentences.
```

`awm init` already replaces the block in place (`upsertBlock`); no init logic change.

## 6. REST & SSE

| Method | Path | Body / query | Returns | Errors |
|---|---|---|---|---|
| POST | `/api/messages` | `PostMessageInput` (body `agentId` ignored; `x-awm-agent-id` header = sender, else UI) | `Message` (201) | 400, 404 (project/recipient), 409 (cross-project / self) |
| GET | `/api/projects/:id/messages?limit=50` | `limit` 1–200 | `Message[]` newest first (incl. direct) | 404 |
| GET | `/api/agents/:id/inbox` | — | `InboxSummary` (does **not** mark read) | 404 |

New route file `http/routes/messages.ts` (POST), additions to `routes/projects.ts` and `routes/agents.ts`. Mount `/messages` in `app.ts`.

**SSE:** new `ServerEvent.type` `message.changed` `{projectId}`.

**Web invalidation (`api/invalidate.ts`, `api/keys.ts`):**

| Event | Invalidate |
|---|---|
| `message.changed` | `['messages', projectId]` |
| `activity.added` (unchanged) | covers the timeline entry |

## 7. Claude Code plugin

| File | Change |
|---|---|
| `hooks/scripts/capture-state.mjs` | `TASK_TOOLS` and tool-name regex unchanged. `post_message` / `read_messages` fall through (do not change the current task). Comment listing the tools that are deliberately ignored. |
| `hooks/scripts/session-start.mjs` | `PROTOCOL` gains line `6. Messages: read_messages when register_agent shows unreadMessages > 0 (and before a new task); post_message to tell others what you change/finish.` If `state.agentId` (resume/compact): `GET /api/agents/:id/inbox`; when `unread > 0` add `Inbox: N unread AWM message(s), latest from <name\|human>: "<60 chars>" — call read_messages.` Errors ignored. |
| `hooks/scripts/stop-reminder.mjs` | Inbox check independent of the task check: needs `state.agentId`; `GET /api/agents/:id/inbox`; if `unread > 0` and `latest.id !== state.inboxNotifiedId` → save `inboxNotifiedId` and block once with `AWM: N unread message(s) (latest from X: "..."). Call read_messages and act on them, then stop.` When both reasons apply, one block with both sentences. `stop_hook_active` still short-circuits. 404 on agent → clear `agentId`. |
| `hooks/scripts/lib.mjs` | Doc comment: new state field `inboxNotifiedId`. |
| `skills/awm-start/SKILL.md` | Step 1: note `unreadMessages`; if > 0 call `read_messages` and show them before the task list. "While working": line on `post_message`. |
| `skills/awm-plan/SKILL.md` | "Executing the plan": optional broadcast via `post_message` when starting work that touches shared areas; check `read_messages` when nudged. |
| `plugin/README.md` | Hooks table (session-start inbox line, Stop inbox nudge), state example (`inboxNotifiedId`), capture-state tool list note. |
| `plugin/test/hooks.test.mjs` | Fake server: `GET /api/agents/:id/inbox`. Cases in §10. |
| `hooks/hooks.json`, `.mcp.json` | **No change** (SessionStart/Stop already registered). |
| `.claude-plugin/plugin.json`, `/.claude-plugin/marketplace.json` | version `0.1.0` → `0.2.0`; description mentions messages. |

Rollout: hook scripts are live immediately; skills need `/reload-plugins` or a new session; MCP tools need `/mcp` reconnect after `pnpm build` + restart; `awm init <repo>` again for the CLAUDE.md block.

## 8. Web UI

| Item | Change |
|---|---|
| `api/keys.ts` | `messages: (projectId) => ['messages', projectId]` |
| `api/queries.ts` | `useProjectMessages(projectId)` (`GET …/messages?limit=50`), `usePostMessage(projectId)` (POST, invalidates messages + activity) |
| `api/invalidate.ts` | `message.changed` case |
| `components/ActivityTimeline.tsx` | `describeActivity` case `message.posted`: `→ everyone: "text"` / `→ <toName>: "text"` (switch is exhaustive, TS forces it) |
| `components/MessagesPanel.tsx` (new) | List newest-last (scroll pinned to bottom), sender (`you (UI)` for null), recipient badge for direct messages, relative time (`useTick`). Composer: textarea (Enter = send, Shift+Enter = newline, max 2000, counter near limit), recipient `<select>` "Everyone" + project agents (live ones first, from `useProjectAgents`). Error text on failure; clears on success. |
| `pages/ProjectPage.tsx` | Aside gets two tabs: "Activity" / "Messages" (tab state local; default Activity). Badge with message count posted since page open is out of scope. |

## 9. Status rules / edge cases

| Case | Behaviour |
|---|---|
| Task statuses `todo/in_progress/done/blocked` | Unaffected; messages never change status. Protocol suggests `post_message` when blocked on another agent, but `blocked` + `add_note` stays the rule. |
| UI-originated message | `fromAgentId`/`fromName` null, activity `agentId` null; agents see `fromName: null` = human. |
| Sender omitted over MCP | Rejected by schema (`agentId` required) so agent messages never look human. |
| Two sessions with the same agent name | Share one agent row → one inbox and one cursor; whoever reads first consumes. Cursor `MAX()` keeps it monotonic. Documented; see Open questions. |
| Agent disappears (stale) | Messages to it stay until retention; no delivery guarantee. `liveAgents` only lists live agents. |
| Agent re-registers | Same row, cursor kept → sees what it missed (newest 20 + `skipped`). |
| New agent | Cursor 0 → first `read_messages` returns the newest 20 retained messages, `skipped` = rest. |
| Flood of broadcasts | Newest `limit` returned; older unread (incl. direct) counted in `skipped`; `since` recovers them. |
| Retention | On each post in that project: delete older than 14 d and beyond newest 1000. Activity rows (truncated text) remain, like other activity. Cursor is unaffected (`seq` never reused). |
| Deletes | Task deletes: no link, no effect. Agents/projects are never deleted today; FKs (`SET NULL` sender, `CASCADE` recipient + cursor) keep it consistent if added later. |
| Cross-project recipient / self-message | `ConflictError` → 409 / isError. |

## 10. Tests

**Services (`services.test.ts`, `describe('messages')`)**
- `post stores a broadcast, records message.posted (truncated text) and emits message.changed + activity.added after commit`
- `post direct message denormalizes from/to names; UI post has null sender`
- `post rejects unknown project/agent (NotFoundError), cross-project recipient and self-message (ConflictError) without emitting`
- `read returns broadcasts and own direct messages, excludes own and others' direct messages, oldest first, and marks read`
- `read twice returns nothing new; a later post is unread again`
- `read with limit returns the newest N with skipped and moves the cursor to the newest`
- `read with since returns history and does not move the cursor`
- `cursor never moves backwards (interleaved reads on one agent)`
- `inbox and unreadCount match read without marking`
- `retention drops messages beyond maxPerProject and older than maxAgeDays, only in the posting project; seq is not reused`
- `register returns unreadMessages and liveAgents (excludes self and stale agents)`

**DB (`db.test.ts`)**
- `migration 0001 applies on a 0000-only database with existing agents and is idempotent`

**MCP (`mcp.test.ts`)**
- `exposes the server instructions and 12 tools` (updated; instructions contain `read_messages`)
- `post_message / read_messages round trip between two agents (broadcast + direct)`
- `post_message without agentId, unknown agent, and invalid since return isError`

**REST (`app.test.ts`)**
- `POST /api/messages as UI and with x-awm-agent-id; GET /api/projects/:id/messages newest first`
- `GET /api/agents/:id/inbox reports unread without marking read`
- `messages endpoints return 400/404/409`

**CLI (`init.test.ts`)**: `block mentions read_messages and post_message; re-init replaces old block`.

**Plugin (`hooks.test.mjs`)**
- `session-start: protocol mentions post_message; adds inbox line when the resumed agent has unread messages`
- `stop-reminder: blocks once for unread messages, stays quiet for the same latest id, combines with stale-task reason`
- `stop-reminder: no inbox request without agentId`
- `capture-state: post_message / read_messages do not change the current task`

**Manual UI checklist**
- [ ] Post "Everyone" message from UI → appears in Messages tab and Activity tab of an open second browser tab (SSE).
- [ ] Direct message: recipient select lists agents; badge shows recipient.
- [ ] Enter sends, Shift+Enter newline; empty disabled; 2000 limit enforced; error shown on 4xx.
- [ ] Agent `post_message` shows agent name; timeline entry links nothing (no task).
- [ ] Dark mode readable; long text wraps; list stays scrolled to newest.

## 11. Implementation steps

| # | Step | Size |
|---|---|---|
| 1 | `shared`: constants, `MessageSchema`/`MessageBriefSchema`, `PostMessageInput`, `ReadMessagesInput`, `InboxSummarySchema`, `message.posted`, `message.changed` | S |
| 2 | `db`: migration `0001_messages`, Drizzle `messages` + `message_cursors`, db test | S |
| 3 | `services`: `message-queries.ts`, `messages.ts` (post/read/inbox/list/prune), wire in `index.ts`, `register` fields, service tests | M |
| 4 | `mcp`: `post_message`, `read_messages`, `register_agent` result, `MCP_INSTRUCTIONS`, MCP tests | S |
| 5 | `http`: `routes/messages.ts`, project/agent routes, mount, REST tests | S |
| 6 | `cli`: CLAUDE.md block text, init test | S |
| 7 | `plugin`: session-start, stop-reminder, capture-state comment, lib doc, skills, README, tests, version bump 0.2.0 | M |
| 8 | `web`: keys/queries/invalidate, `describeActivity`, `MessagesPanel`, ProjectPage tabs | M |
| 9 | `docs`: CONTRACT (REST rows, SSE type + invalidation, activity payload, new "Messages" section: visibility, cursor, retention), README (tools table, protocol, data model) | S |

## 12. Open questions

| # | Question | Proposed default |
|---|---|---|
| 1 | Agents are unique by `(projectId, name)` and the protocol always uses `"claude-code"`, so parallel sessions share one inbox. Introduce per-session identity? | No, out of scope; document it. Revisit with claim-task / heartbeat features. |
| 2 | Retention limits and configurability. | 1000 per project and 14 days, constants in `shared`; no env/CLI knob. |
| 3 | Should the Stop hook block for every unread message or only direct/human ones? | Block once per new latest unread message (any kind); dedupe via `inboxNotifiedId`. |
| 4 | Optional `taskId` on messages (show in task timeline)? | No; mention the task id in the text. |
| 5 | Should agents see direct messages addressed to other agents? | No (only broadcasts + own direct); the UI sees all. |
| 6 | `register_agent` growth: include `liveAgents` or add a `list_agents` tool? | `liveAgents: [{id, name}]` in `register_agent`; no new tool. |
| 7 | Activity payload text: full or truncated? | Truncated to 200 chars; full text lives in `messages` until retention. |
| 8 | Should humans have unread state / a badge in the UI? | No; Messages tab only. |
