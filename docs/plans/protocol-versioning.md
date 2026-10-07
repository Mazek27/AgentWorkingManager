# Plan: protocol-versioning

Feature (verbatim from `docs/FEATURE_PLANNING_PROMPT.md`):

> **protocol-versioning** [MCP] — `protocolVersion` in `register_agent` result and in the CLAUDE.md
> block marker; `awm init --check` reports an outdated block and `awm init` upgrades it in place.

## 1. Problem

The agent protocol exists in five hand-synced copies with no version: `CLAUDE_MD_BLOCK` (`server/src/cli/claude-md-block.ts`, frozen into each repo by `awm init`), `MCP_INSTRUCTIONS` (`server/src/mcp/server.ts`, always current), `PROTOCOL` in `plugin/hooks/scripts/session-start.mjs`, the `awm-start`/`awm-plan` skills, and README. A repo's CLAUDE.md block goes stale silently when the server changes (markers `<!-- awm:start -->`/`<!-- awm:end -->` carry no version; `upsertBlock` in `cli/init.ts` can only blindly replace), and `register_agent` (`mcp/tools.ts`) returns nothing an agent could compare against. Nothing relates the plugin's semver (`plugin/.claude-plugin/plugin.json` 0.1.0) to what the server expects. Side finding: the current block's step 1 omits `name`, which `RegisterAgentInput` requires.

## 2. Scope

**In**
- One integer `AWM_PROTOCOL_VERSION` in `@awm/shared` (starts at `1`; legacy unversioned = `0`).
- `register_agent`: optional input `protocolVersion`; result gains `protocolVersion` and, only on mismatch, a one-line `protocolNotice`.
- Versioned CLAUDE.md start marker `<!-- awm:start protocol=1 -->`; legacy marker still recognised.
- `awm init --check` (read-only report, exit codes); `awm init` upgrades in place, refuses to downgrade (`--force` overrides) and refuses a corrupt block.
- `GET /api/meta` → `{ name, serverVersion, protocolVersion }` (used by the SessionStart hook).
- Plugin declares the protocol it implements; SessionStart warns on mismatch.
- Drift guard: test fingerprints of all protocol texts keyed to the version.
- Activity `agent.registered` payload records the client protocol status; timeline chip.
- `awm --version` reads package.json and prints the protocol (`0.1.0 (protocol 1)`).

**Out (non-goals)**
- Negotiation / serving older protocol variants (server speaks exactly one version).
- Rejecting outdated clients (notice only, never `isError`).
- Persisting client protocol on `agents` (no migration; see Q3).
- `--check` of `.mcp.json` URL, multi-repo scan, auto-running `awm init`.
- Semver for the protocol; changelog of protocol versions beyond a CONTRACT table.
- Web footer showing server/protocol version.

**Version numbers and how they relate**

| Version | Lives in | Bumped when | Checked by |
|---|---|---|---|
| `AWM_PROTOCOL_VERSION` (int) | `packages/shared/src/index.ts` | The agent-facing protocol changes: required call order, tool names/args/statuses the instructions mention, result fields agents must act on. Not for wording fixes or optional new tools. | `register_agent`, `awm init [--check]`, SessionStart hook, fingerprint test |
| Server semver | `packages/server/package.json` | Releases | MCP `serverInfo.version` (already), `/api/meta.serverVersion`, `awm --version` |
| Plugin semver | `plugin/.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, `plugin/package.json` | Any plugin change; **minor** bump when the plugin adopts a new protocol | Claude Code plugin manager |
| Plugin's implemented protocol | `PROTOCOL_VERSION` in `plugin/hooks/scripts/lib.mjs` | Set equal to `AWM_PROTOCOL_VERSION` in the same commit as the bump (plugin is zero-dep, cannot import shared) | SessionStart vs `/api/meta`; server fingerprint test asserts equality |

Rule: MCP instructions are the authority (served live). CLAUDE.md block, plugin text and skills are cached copies tagged with the version they implement.

## 3. Data model

- **No tables/columns, no migration.** Existing DBs untouched.
- Activity `agent.registered` payload: `{name}` → `{name, clientProtocol: number | null, protocolStatus: 'current' | 'outdated' | 'newer'}`. Old rows lack the keys (UI treats absence as "unknown", no chip). No backfill.

**`@awm/shared` additions**

| Name | Definition |
|---|---|
| `AWM_PROTOCOL_VERSION` | `1` (`as const`) |
| `ProtocolStatusSchema` | `z.enum(['current','outdated','newer'])` |
| `protocolStatus(client?: number, server = AWM_PROTOCOL_VERSION)` | `undefined` or `< server` → `outdated`; `=` → `current`; `>` → `newer` |
| `RegisterAgentInput` | `+ protocolVersion: z.number().int().min(0).max(1000).optional()` |
| `MetaSchema` | `{ name: z.literal('awm'), serverVersion: z.string(), protocolVersion: z.number().int() }` |
| `RegisterAgentResultSchema` (new, documents the existing inline shape) | `{ agentId, projectId, projectName, protocolVersion: int, protocolNotice: z.string().optional(), openTasks: TaskWithCounts[] }` |

## 4. Services

| Function | Change |
|---|---|
| `agents.register(input)` → `RegisterResult` | `+ protocolVersion: number`, `+ protocolStatus: ProtocolStatus`. Computed via `protocolStatus(input.protocolVersion)` before `ctx.mutate`; `activity.record` payload `{name, clientProtocol: input.protocolVersion ?? null, protocolStatus}` inside the existing transaction. |
| `protocolNotice(status, client?)` (new, `services/protocol.ts`) | Pure; returns string or `undefined` for `current`. Texts in §5. |

- Invariants: register never fails because of the protocol; status computed server-side only.
- Concurrency: none new (same single `ctx.mutate` transaction).
- Bus: unchanged (`agent.changed`; `activity.added` from `activity.record`).
- `awm init` logic stays in `cli/init.ts` (filesystem, not a service; no activity/bus).

## 5. MCP tools

| Tool | Purpose | Args | Result | Errors |
|---|---|---|---|---|
| `register_agent` **(changed)** | as today + version handshake | `name`, `project`, `rootPath?`, `sessionLabel?`, **`protocolVersion?`** (int; describe: "Protocol version your AWM instructions declare (e.g. 1).") | `{agentId, projectId, projectName, protocolVersion, protocolNotice?, openTasks}` | non-integer/negative `protocolVersion` → `isError` "Invalid input" |

No new tools. `protocolNotice` texts (`{c}` = client, `{s}` = server):

- outdated, arg missing: `Your AWM instructions are unversioned (protocol 0); this server speaks protocol {s}. Follow the server's MCP instructions. Tell the user once: run "awm init <repo>" to refresh CLAUDE.md, or update the awm plugin.`
- outdated: same with `protocol {c}`.
- newer: `Your AWM instructions are protocol {c}; this AWM server is older (protocol {s}). Some steps may not work. Tell the user once: rebuild and restart AWM.`

`MCP_INSTRUCTIONS` (`mcp/server.ts`): first line `AWM agent protocol v1.`; step 1 adds `protocolVersion = 1` and "If the result has protocolNotice, relay it to the user once." Interpolate `${AWM_PROTOCOL_VERSION}`.

**CLAUDE.md block** (`claude-md-block.ts`; version interpolated from `AWM_PROTOCOL_VERSION`; end marker unchanged):

```markdown
<!-- awm:start protocol=1 -->
## AWM task board

This project is tracked on the local AWM task board (MCP server `awm`). Follow this protocol (AWM protocol v1):

1. At session start call `register_agent` with `name` = `"claude-code"`, `project` = this folder's name, `rootPath` = the current working directory and `protocolVersion` = `1`. Keep the returned `agentId` and pass it to every later AWM call. If the result contains `protocolNotice`, tell the user once (this block may be outdated; `awm init` refreshes it).
2. Before working, either pick an open task from the `register_agent` result or call `create_task` with a short `subtasks` plan (one subtask per concrete step).
3. Set a subtask to `in_progress` before you start it and to `done` right after you finish it (`update_subtask`).
4. If you get stuck, set the subtask or task to `blocked` and explain why with `add_note`.
5. When the work is complete, call `update_task` with `status: "done"` and a final summary in the notes.
6. Always pass `agentId`. Keep notes short and factual (what changed, what is left).
<!-- awm:end -->
```

Marker parsing: `CLAUDE_MD_START_RE = /<!-- awm:start(?:\s+protocol=(\d+))?\s*-->/` (group absent ⇒ v0). `CLAUDE_MD_START` stays the exact current marker string (tests count it).

## 6. REST & SSE

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/meta` (new, `http/routes/meta.ts`, mounted in `app.ts`) | — | `Meta` `{ "name": "awm", "serverVersion": "0.1.0", "protocolVersion": 1 }` |

- `serverVersion` read once from `packages/server/package.json` (reuse the reader in `mcp/server.ts`, move to `util.ts`).
- Behind `hostGuard` like all `/api`; GET so no origin check.
- No REST register endpoint exists → nothing else changes. No new `ServerEvent`; no new query invalidations (timeline already refetches on `activity.added`).
- CONTRACT.md: add the row; update `agent.registered` payload; new section "Protocol versioning" (bump rule from §2 table, marker format, notice semantics, `/api/meta`).

## 7. Claude Code plugin

| File | Change |
|---|---|
| `hooks/scripts/lib.mjs` | `export const PROTOCOL_VERSION = 1;` and move the protocol lines here as `export const PROTOCOL_LINES` (importable by tests; `session-start.mjs` runs on import). |
| `hooks/scripts/session-start.mjs` | Line 1 of protocol: `register_agent (name "claude-code", project = folder name, rootPath = cwd, protocolVersion 1)`; append to line 1 "relay protocolNotice to the user once". Fetch `GET /api/meta` alongside `/api/projects` (`Promise.allSettled`; projects failure keeps today's "not reachable" path). Mismatch line (only when mismatched): server newer → `AWM server speaks protocol {s}, this plugin {p}: update the plugin (/plugin → awm → update, then /reload-plugins). Follow the MCP server instructions where they differ.`; server older or `/api/meta` 404 → `AWM server is older than the plugin (protocol {s or "0"} < {p}): rebuild and restart AWM (pnpm build && pnpm serve).` |
| `hooks/scripts/capture-state.mjs` | No change (`TASK_TOOLS`, parsing unaffected; extra result fields ignored). Regression test only. |
| `skills/awm-start/SKILL.md` | Step 1 adds `protocolVersion: 1`; "If the result has `protocolNotice`, tell the user in one line, then continue." |
| `skills/awm-plan/SKILL.md` | Step 1 (`register_agent` fallback) adds `protocolVersion: 1`. |
| `README.md` | SessionStart row: mentions the version check line; new short "Versions" section (plugin semver vs protocol int, table from §2); Troubleshooting: "protocol mismatch" line. |
| `test/hooks.test.mjs` | Tests in §10; existing session-start tests add a `GET /api/meta` route; request-order assertions updated. |
| `hooks/hooks.json`, `.mcp.json` | **No change** (so no `/reload-plugins` needed for hooks; skills changes need `/reload-plugins` or a new session). |
| Versions | `plugin.json`, `marketplace.json`, `plugin/package.json`: `0.1.0` → `0.2.0`. |

## 8. Web UI

| Where | Change |
|---|---|
| `components/ActivityTimeline.tsx` (`agent.registered` case) | When `p.protocolStatus` is `outdated` or `newer`, append ` · outdated instructions (protocol {clientProtocol ?? 0})` / ` · newer client (protocol N)` as an amber chip. Absent key → unchanged text. |

No new components, state or routes.

## 9. Status rules / edge cases

No change to `todo | in_progress | done | blocked` or the CONTRACT status rules. Protocol edge cases:

| Case | `awm init --check` | Exit | `awm init` |
|---|---|---|---|
| No CLAUDE.md / no block | `missing` | 1 | create / append (today) |
| Legacy `<!-- awm:start -->` | `outdated (v0 → v1)` | 1 | replace in place |
| `protocol=N`, N < current | `outdated` | 1 | replace in place |
| N = current, body ≠ canonical | `modified` | 1 | replace, print `replaced locally modified block` |
| N = current, body = canonical | `current` | 0 | `unchanged` |
| N > current | `newer (written by a newer awm)` | 2 | refuse; `--force` replaces |
| Start without end, or >1 start marker | `corrupt` | 2 | refuse (today it appends a 2nd block — bug fixed); fix by hand |
| CRLF file | compare after `\r\n`→`\n` | — | write block using the file's EOL |

- Agent never re-registers mid-session → notice shown once per session; SessionStart line shown per session start.
- Agents disappearing / UI changes (`agentId = null`) / deletes: not affected (no new rows; UI never registers).
- Plugin + `awm init` both active: both texts tagged; agent passes whichever version it read; worst case one notice.
- Old plugin (no `protocolVersion` arg) against new server → `outdated` notice (desired nudge to update).

## 10. Tests

**Server (vitest)**

| File | Cases |
|---|---|
| `services/services.test.ts` | `register returns protocolVersion and status current when client matches`; `register without protocolVersion -> outdated, activity payload {name, clientProtocol:null, protocolStatus:'outdated'}`; `register with higher protocolVersion -> newer` |
| `mcp/mcp.test.ts` | `register_agent result has protocolVersion and no protocolNotice when current`; `register_agent without protocolVersion returns protocolNotice mentioning awm init`; `register_agent with newer protocolVersion returns rebuild notice`; `register_agent rejects non-integer protocolVersion with isError`; `instructions mention protocol v1 and protocolVersion` |
| `http/app.test.ts` | `GET /api/meta returns name, serverVersion and protocolVersion`; `GET /api/meta rejects foreign Host` |
| `cli/init.test.ts` | `writes the versioned start marker`; `check reports missing/current/outdated(legacy v0)/outdated/modified/newer/corrupt`; `check writes nothing`; `upgrades a legacy unversioned block in place keeping surrounding text`; `refuses a newer block unless force`; `refuses a corrupt block (start without end, duplicate start)`; `CRLF file is current and keeps CRLF on rewrite`; existing 3 cases still pass |
| `protocol.test.ts` (new) | `protocolStatus maps undefined/lower/equal/higher`; `protocol texts match recorded fingerprints for AWM_PROTOCOL_VERSION` (sha256 of `CLAUDE_MD_BLOCK`, `MCP_INSTRUCTIONS`, plugin `PROTOCOL_LINES`; failure message: "protocol text changed: bump AWM_PROTOCOL_VERSION if agent behaviour changes, then update fingerprints"); `plugin PROTOCOL_VERSION equals AWM_PROTOCOL_VERSION` (dynamic import of `plugin/hooks/scripts/lib.mjs`); `every protocol text names protocolVersion and the current version` |

**Plugin (`hooks.test.mjs`)**: `session-start: no version line when /api/meta matches`; `session-start: update-plugin line when server protocol is newer`; `session-start: rebuild line when /api/meta is 404 or older`; `session-start: protocol reminder passes protocolVersion`; `session-start: unreachable server still emits the single line`; `capture-state: register_agent result with protocolNotice still stores agent/project`.

**Manual checklist**
- [ ] Old repo with legacy block: `awm init --check` → outdated, exit 1; `awm init` → updated; `--check` → current, exit 0.
- [ ] Session with legacy block: `register_agent` result shows `protocolNotice`; agent relays it; timeline shows amber chip.
- [ ] Session with current plugin: no notice, no chip, no SessionStart mismatch line.
- [ ] New plugin against a server built from an older commit (no `/api/meta`): SessionStart shows the rebuild line.
- [ ] `awm --version` prints `0.1.0 (protocol 1)`.

## 11. Implementation steps

| # | Step | Size |
|---|---|---|
| 1 | shared: `AWM_PROTOCOL_VERSION`, `ProtocolStatusSchema`, `protocolStatus()`, `RegisterAgentInput.protocolVersion`, `MetaSchema`, `RegisterAgentResultSchema`; build | S |
| 2 | services: `agents.register` status + activity payload; `services/protocol.ts` notice texts; service tests | S |
| 3 | mcp: `register_agent` arg/result/notice, versioned `MCP_INSTRUCTIONS`; mcp tests | S |
| 4 | http: `util.ts` package version reader, `GET /api/meta`; app test | S |
| 5 | cli: versioned block + start regex, `inspectBlock()`, robust `upsertBlock` (corrupt/CRLF), `runInit({force})`, `runCheck()` + exit codes, `--check`/`--force` flags, `awm --version`; init tests | M |
| 6 | `protocol.test.ts` fingerprints + plugin-constant equality (needs step 7's `lib.mjs` export; land together or stub) | S |
| 7 | plugin: `lib.mjs` constants, session-start meta check + text, skills, README, tests, version 0.2.0 in 3 files | M |
| 8 | web: timeline chip | S |
| 9 | docs: CONTRACT (`/api/meta`, payload, "Protocol versioning"), README (CLI ref `init --check/--force`, protocol section incl. `name` + `protocolVersion`, tools table, "Rolling out" note), repo `CLAUDE.md` one line: "protocol text change → decide on `AWM_PROTOCOL_VERSION` bump, update fingerprints" | S |

## 12. Open questions

| # | Question | Proposed default |
|---|---|---|
| 1 | Protocol version format: integer or semver? | Integer; bump only on agent-behaviour changes. |
| 2 | `register_agent` without `protocolVersion`: treat as outdated (notice) or unknown (silent)? | Outdated + notice (that is exactly the legacy-block and old-plugin case). |
| 3 | Persist client protocol on `agents` (badge in agent list) instead of activity payload only? | No; activity payload only, no migration. |
| 4 | `awm init` over a locally modified current-version block: overwrite, warn, or refuse? | Overwrite with a warning line (keeps today's behaviour). |
| 5 | Block written by a newer awm: refuse without `--force`? | Yes. |
| 6 | Should `--check` also verify `.mcp.json` `mcpServers.awm` (presence/URL)? | No for now; follow-up. |
| 7 | Where does the plugin declare its protocol: `lib.mjs` constant or a custom key in `plugin.json`? | `lib.mjs` (unknown manifest keys may fail plugin validation); equality enforced by server test. |
| 8 | SessionStart when `/api/meta` is 404 (pre-versioning server): warn or stay silent? | Warn with the rebuild line. |
| 9 | Plugin version bump 0.1.0 → 0.2.0 in `plugin.json`, `marketplace.json` and `plugin/package.json` (keep all three equal)? | Yes. |
| 10 | Ordering with other [MCP] plans that edit the block (project-memory, claim-task, …): land this first and have each later plan bump the protocol? | Yes; v1 = today's text + `name` fix + `protocolVersion` arg. |
| 11 | Strict fingerprint test (any text change fails until fingerprints are updated)? | Yes; forces a conscious bump decision. |
