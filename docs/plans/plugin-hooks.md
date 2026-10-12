# Plugin hooks milestone — implementation plan

> Note: the version and migration numbers in this plan were superseded during execution. The work shipped as protocol v23 / plugin 0.31.0 and migrations 0028_task_prs, 0029_subtask_effort (main took 0019-0027 and v16-v22 meanwhile).

AWM milestone **"Plugin: hooki"** (`GOd_z4cb-Lxt`), branch `worktree-plugin-hooks` (based on main `37d7929`).

**Goal.** Make the plugin hooks do more of the protocol themselves and survive a down server: an offline outbox
for hook REST writes, an AWM subtask + agent per Claude Code subagent, a warn/block gate before push / PR create /
PR merge, automatic PR links on tasks, time + token effort per subtask, and test-run results as Definition-of-Done
evidence. One version bump at the end (protocol 17, plugin 0.24.0).

## Global Constraints

Binding for every task below.

- **Repo rules (CLAUDE.md).** ESM; relative TS imports with `.js`; zod v4 schemas in `@awm/shared` validate at the
  boundary; every state change goes through a service (activity row + bus event); REST/MCP are thin layers;
  `docs/CONTRACT.md` changes in the same commit as any API change. Web: shadcn primitives in `src/components/ui`,
  one folder per component (`<domain>/<Name>/<Name>.tsx` + `index.ts`), `@/` imports, `Tip` instead of `title=`,
  node-only `renderToStaticMarkup` tests via `src/test/renderStatic`; `src/noLegacy.test.ts` must stay green.
- **Hook scripts.** Zero dependencies, Node >= 20 ESM, every entry point is `await main(async (input) => ...)` from
  `plugin/hooks/scripts/lib.mjs` (dedupe + fail-open, exit 0, never throws to Claude Code). Network calls go through
  `api()` (3 s default timeout). Any failure = silent (log with `debug()` only).
- **hooks.json form.** Every command is exactly `node "${CLAUDE_PLUGIN_ROOT}/hooks/scripts/<name>.mjs"` (enforced by
  `plugin/test/hooks.test.mjs` "hooks.json" and `packages/server/src/cli/hooks.test.ts`; `awm init --hooks` uses the
  file as its template via `loadHookTemplate()` in `packages/server/src/cli/hooks.ts`). New events used here:
  `SubagentStart`, `SubagentStop`, `PostToolUseFailure` (no change needed in the template loader: it is event-agnostic).
- **New hook scripts (exact names).** `subagent-lifecycle.mjs`, `push-gate.mjs`, `test-result.mjs`. PR capture extends
  `posttool-links.mjs`; effort tracking extends `capture-state.mjs` / `todo-sync.mjs` / `subagent-lifecycle.mjs`.
- **Per-repo settings.** File `<cwd>/.claude/awm.json` (cwd = hook `input.cwd || process.cwd()`), read ONLY through
  `readRepoSettings(cwd)` in `lib.mjs` (Task 1; same name/contract as branch `worktree-plugin-skills`). Typed keys
  in this milestone: `gate: "warn" | "block"` (absent = warn) and `dodAutoConfirm: string[]`. Unknown keys pass through.
- **Outbox.** `$AWM_HOME/outbox.jsonl` (default `~/.awm/outbox.jsonl`), dead letters `$AWM_HOME/outbox.failed.jsonl`,
  lock `$AWM_HOME/outbox.lock`. Line format v1 (one JSON object per line):
  `{"v":1,"id":"<16 hex>","ts":"<ISO original time>","method":"POST|PUT|PATCH","path":"/api/...","body":{...},"agentId":"<id>|null","sessionId":"<sid>|null"}`.
  Only these writes are queued (via `sendOrQueue`): `POST /api/tasks/:id/links`, `POST /api/tasks/:id/notes`,
  `PUT /api/tasks/:id/subtasks/sync`, `PATCH /api/subtasks/:id`. Never queued: GETs, register, heartbeat, subtask creation.
- **Original-time header.** `X-AWM-Original-Timestamp: <ISO-8601>`; honoured only by `POST /api/tasks/:id/links` and
  `POST /api/tasks/:id/notes` (activity row `createdAt`, note entry `createdAt`). Never 400s.
- **Migrations.** Main's latest is `0018_note_entries_documents`. This milestone adds `0019_task_prs` (Task 4; now `0028_task_prs`) and
  `0020_subtask_effort` (Task 5; now `0029_subtask_effort`, after main's `0023_review_gate`, `0024_leases` and board organization's `0025`-`0027`). Parallel branches (`feat/board-organization` and others) also add migrations: at
  rebase time renumber ours to follow whatever main has (ids sort lexicographically in `runMigrations`; never reuse an
  id that main already applied).
- **Versions.** Main today: protocol 15, plugin 0.22.0. Reserved elsewhere: v16 / 0.23.0 (`feat/board-organization`),
  v18 / 0.25.0 (`worktree-plugin-skills`). This milestone: **protocol 17, plugin 0.24.0**, bumped ONCE in Task 7.
  Tasks 1–6 never touch `PROTOCOL_VERSION`, `AWM_PROTOCOL_VERSION`, plugin versions or protocol texts
  (`MCP_INSTRUCTIONS`, `claude-md-block.ts`, `protocolLines()`, skills); their AWM "bump wersji" subtasks are closed
  with a note "version bump in Task 7".
- **Docs per task.** Each task updates its rows in `plugin/README.md` (Hooks table, State, Configuration) and its
  sections in `docs/CONTRACT.md`. Board text emitted by hooks is English.
- **Verify** before every commit: `pnpm build && pnpm typecheck && pnpm test` from the repo root (plugin tests:
  `pnpm --filter @awm/plugin test`). Commit messages end with `[awm:<taskId>]` of the AWM task.
- **Session payload facts (Claude Code hooks reference).** Common: `session_id`, `transcript_path`, `cwd`,
  `hook_event_name`; inside a subagent also `agent_id`, `agent_type`. `SubagentStart`: `agent_id`, `agent_type`
  only (NO prompt). `SubagentStop`: `agent_id`, `agent_type`, `agent_transcript_path`, `last_assistant_message`,
  `stop_hook_active`. Bash `tool_response`: `{stdout, stderr, interrupted, isImage}`. A failing Bash command fires
  `PostToolUseFailure` with `error` (first line `Exit code N`, then output) and `is_interrupt`, not `PostToolUse`.
  PreToolUse on the `Agent` tool (older name `Task`) has `tool_input.{prompt, description, subagent_type}` and
  `tool_use_id`. Design defensively: a missing field = do nothing.

## Rulings

1. **Protocol bump: yes, v17 + plugin 0.24.0, in Task 7 only.** `add_links` gains `prs` and agents that open/merge a
   PR outside the `gh` CLI (e.g. the GitHub MCP) must call `add_links prs` themselves: that changes protocol step 6
   text, i.e. agent behaviour. Subagent registration reuses the existing step-1 phrase ("You are registered on the
   AWM board as agent ..."), so it needs no extra protocol text. Task 7 must run after `feat/board-organization`
   (v16) is on main; if it is not, ask_human before bumping.
2. **`prs` is a new task-level field, not `externalRef`** (that holds the GitHub issue link). PRs are task-only:
   `add_links` with `subtaskId` and `prs` is a 400. Max 20 per task, 20 per call. List items get `prCount` (board icon)
   instead of the URL list.
3. **Outbox scope.** Heartbeats are NOT queued (a replayed heartbeat would fake liveness; the next live call
   heartbeats anyway). Register and subtask creation are not queued (their ids are needed now). Delivery is
   at-least-once: links/sync/PATCH are idempotent; a replayed note may duplicate if a response was lost (accepted).
   Order is preserved: `sendOrQueue` replays the outbox before sending a new write and queues the new write when the
   replay cannot finish.
4. **Original timestamp** is applied to activity `createdAt` and note-entry `createdAt` only; task/subtask
   `updatedAt` stays "now" (when the server learned it) and statuses never change because of it. Accepted range
   `[now − 7 days, now + 60 s]` (future within 60 s clamps to now); otherwise ignored. Never an error.
5. **`readRepoSettings(cwd)`** is the minimal forward-compatible reader (Task 1): `{}` on missing/invalid file,
   unknown keys passed through, invalid values of the two typed keys dropped (consumers apply defaults). The full
   settings task (`bTh68B-v5ZZt`, other milestone) extends it; do not add other keys here.
6. **Subagent subtasks.** SubagentStart has no prompt, so the prompt/description is captured at PreToolUse on
   `Agent|Task` into per-call pending files and claimed FIFO (matching `subagent_type`) at SubagentStart. Per-entry
   files (not the session JSON) avoid lost updates between parallel subagents. Result status: `done` when
   `last_assistant_message` is non-empty, else `blocked` (Claude Code reports no explicit error to SubagentStop).
   Hooks firing inside a subagent (`input.agent_id`) never change the session's current task and `todo-sync` skips them.
   Later (task UW7rivcttmrr, plugin 0.37.0): a subagent in auto mode reports through `SubagentHandback`, so the report
   is that call's `message` (captured at PreToolUse on `SubagentHandback`, else read from `agent_transcript_path`),
   before `last_assistant_message` and the transcript's last text; subagent tokens count sidechain lines (a subagent's
   own transcript marks them all). Light plugin agents (`LIGHT_AGENT_TYPES` in `agent-types.mjs`) get no subtask or
   agent, `awm:inbox-digest` uses the parent's agentId; tool-less built-ins (`TOOLLESS_AGENT_TYPES`) get no AWM
   context and no registration but keep their subtask.
7. **Gate rules.** `git push`: open questions. `gh pr create`: open questions, subtasks `in_progress`.
   `gh pr merge`: open questions, subtasks `in_progress`, no handoff `summary`, unconfirmed DoD items, last test run
   red (Task 6). Default `warn` (additionalContext); `gate: "block"` → `permissionDecision: "deny"`. No current task,
   server unreachable or any error → silent allow (never blocks).
8. **Effort shape.** Stored `{seconds, inputTokens?, outputTokens?, cacheReadTokens?, measuredAt, agentId}`;
   `inputTokens` = `input_tokens + cache_creation_input_tokens`, cache reads separate. Tokens optional (unknown when the
   transcript is missing/too large). The server stamps `measuredAt` and `agentId` (actor). "Per template step" in
   Metrics = grouped by normalised subtask title (subtasks keep no template reference). Overlapping in-progress
   subtasks each count the shared window (documented limitation); subagent subtasks are measured from their own
   transcript at SubagentStop.
9. **Test evidence → DoD.** Hooks never set statuses or `dodConfirmed`. Green runs record matching DoD item ids in the
   session state; the Stop hook's handoff reminder and the test hook's context tell the agent which ids it may pass
   in `dodConfirmed`. The `awm-handoff` skill does not exist yet: out of scope (state key `dodEvidence` is its future input).
10. **awm init sets.** `HOOK_SETS.pretool` gains `push-gate.mjs` and `test-result.mjs`; `subagent-lifecycle.mjs`
    is installed only by `--hooks all`.

---

## Task 1: Hook infrastructure — outbox with replay, original timestamp, repo settings (AWM Tqn8e1MgwVgJ)

AWM subtasks: `mZOT-YLfdIZ1` design (steps 1), `H_twYi42UdQ1` lib.mjs (steps 2–4), `yncusls-oePM` server +
CONTRACT (step 5), `8_ZwnIYwszit` tests (step 6), `fP5eNPIzWbYT` README + bump (step 7; no bump — see Global Constraints).

**Files**
- modify `plugin/hooks/scripts/lib.mjs`, `posttool-links.mjs`, `todo-sync.mjs`, `precompact-note.mjs`
- modify `packages/server/src/http/routes/tasks.ts`, `packages/server/src/services/tasks.ts`,
  `packages/server/src/services/note-entries.ts`, `packages/server/src/services/activity.ts`
- create `packages/server/src/http/original-time.ts`
- tests: `plugin/test/hooks.test.mjs` (or a new `plugin/test/outbox.test.mjs`), `packages/server/src/http/app.test.ts`
- docs: `plugin/README.md`, `docs/CONTRACT.md`

**Steps**
1. Design (put the format in the README "Outbox" section): line format and file paths from Global Constraints.
   Limits: entry body ≤ 64 KiB (larger → not queued, debug log); outbox ≤ 500 lines (overflow moves the oldest to
   failed with `reason: "overflow"`); replay per run ≤ 25 entries and ≤ 2500 ms; entries older than 24 h → failed
   `reason: "expired"`; failed file keeps the newest 1000 lines. A failed line = the entry plus
   `{"failedAt", "reason": "expired"|"overflow"|"rejected", "status"?: number, "error"?: string}`.
2. `lib.mjs` exports (signatures exact):
   - `outboxPath()`, `outboxFailedPath()` → string paths under `awmHome()`.
   - `withOutboxLock(fn, {waitMs = 250} = {})` → runs `fn()` holding `outbox.lock` (`openSync(path, 'wx')`, retry
     every 25 ms with a synchronous sleep `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)`; a lock
     older than 30 s is unlinked and retried once). Not acquired within `waitMs` → runs `fn()` anyway (fail-open).
     Always unlinks its own lock.
   - `enqueue(entry)` → appends one line under the lock; applies the size/overflow limits. Never throws.
   - `async replayOutbox({maxEntries = 25, budgetMs = 2500} = {})` → `'empty' | 'drained' | 'partial' | 'offline'`.
     Under the lock: read lines, process in order: expired → failed; send via `api(path, {method, body, headers:
     {...agentHeaders(agentId), 'x-awm-original-timestamp': ts}})`; success → drop; `ApiError` 4xx except 408/429 →
     failed `rejected` with status + message; network error / timeout / 5xx / 408 / 429 → stop (`offline`). Rewrite
     the remaining lines atomically (tmp + rename). Unparseable lines → failed `rejected`.
   - `async sendOrQueue(path, {method, body, agentId, sessionId})` → `{status: 'sent', result} | {status: 'queued'}`;
     throws `ApiError` 4xx like `api()`. Order: if the outbox has entries, `replayOutbox()` first; if it did not
     return `'drained'`/`'empty'`, enqueue and return queued. Else send; on network error/timeout/5xx enqueue
     (`ts` = now) and return queued.
   - `outputText(resp)` moved here from `posttool-links.mjs` (Bash `{stdout, stderr}` / string / JSON); re-import it there.
   - `readRepoSettings(cwd)` → object: reads `<cwd>/.claude/awm.json`; missing / unreadable / invalid JSON / not an
     object → `{}`. Otherwise all keys pass through, except: `gate` kept only when `"warn"` or `"block"`;
     `dodAutoConfirm` kept only as an array of trimmed non-empty strings (≤ 20 entries, each ≤ 50 chars; any other
     value → key dropped). No caching across calls is required.
   - `acquireOnce` key additionally includes `input.agent_id ?? ''` (parallel subagent events in one session must
     not dedupe each other; used by Task 2).
3. `main()`: track in a module variable whether any `api()` call in this run got an HTTP response (2xx or
   `ApiError`); after `fn` resolves, if so and the outbox file is non-empty, `await replayOutbox()` (errors swallowed).
4. Use `sendOrQueue` in: `posttool-links.mjs` (the links POST, incl. the SHA-only 400 retry), `todo-sync.mjs` (sync
   PUT; keep 404/409 handling), `precompact-note.mjs` (notes POST). When queued, `posttool-links` emits
   `AWM: server unreachable; commit <sha7> link queued and will be sent when the board is back.`
5. Server: `http/original-time.ts` exports `originalTimestamp(c: Context, nowMs = Date.now()): string | undefined`
   (header `x-awm-original-timestamp`; rules from Ruling 4; returns ISO via `new Date(ms).toISOString()`).
   `RecordActivityInput` gains optional `createdAt?: string` (default `now()`); `noteEntries.add(taskId, input,
   actor, at?: string)`; `tasks.addLinks(id, input, actor?, opts?: {at?: string})` and `tasks.addNote(id, input,
   actor?, opts?: {at?: string})` pass `at` to the activity row / note entry only. Routes `POST /:id/links` and
   `POST /:id/notes` pass `{at: originalTimestamp(c)}`. MCP unchanged. CONTRACT: new section "Original timestamp
   (hook outbox)" + mention in the two REST rows and in "Agent attribution from REST".
6. Tests.
   - plugin: server down (url to a closed port) → `posttool-links` writes one outbox line with agentId/ts and emits the
     queued message; next hook with the fake server up replays in order, sends `x-awm-original-timestamp` = original
     `ts`, empties the file; a 400 on replay moves the entry to `outbox.failed.jsonl` (`rejected`, status 400) and
     the next entry is still sent; expired entry → failed; 5xx stops replay and keeps the rest; a new write while
     the outbox is non-empty and the server still down is appended after the old ones; overflow at 500; stale lock
     taken over; `readRepoSettings`: missing file, invalid JSON, `gate: "block"`, `gate: "nope"` dropped,
     `dodAutoConfirm` filtering, unknown key passed through; `acquireOnce` with different `agent_id` → both run.
   - server (`app.test.ts`): links/notes with a valid past header → activity `createdAt` and note entry `createdAt`
     equal it, task `updatedAt` is recent; future > 60 s, older than 7 days, garbage → ignored (now); no 400.
7. README: "Outbox" subsection (files, format, what is queued, replay rules, limits), Configuration note that
   `.claude/awm.json` exists (keys documented by the tasks that use them), State/Files list.

Verify: `pnpm build && pnpm typecheck && pnpm test`.

---

## Task 2: SubagentStart/SubagentStop — a subtask and an agentId per subagent (AWM QjOftfndRilv)

AWM subtasks: `Ccw2Mtosa03V` payload check (step 1), `RcfePo9zRKOv` script + state (steps 2–5),
`W5U4TWvONRSR` hooks.json (step 6), `PHKykWCONymX` tests (step 7), `bKDItyOFdTTo` README + bump (step 8; no protocol
text change, bump in Task 7).

Depends on Task 1 (`sendOrQueue`, `agent_id` in the dedupe key).

**Files**: create `plugin/hooks/scripts/subagent-lifecycle.mjs`; modify `plugin/hooks/hooks.json`, `lib.mjs`,
`capture-state.mjs`, `todo-sync.mjs`, `posttool-links.mjs`, `plugin/test/hooks.test.mjs`,
`packages/server/src/cli/hooks.test.ts` (sync guard list), `plugin/README.md`.

**Steps**
1. Confirm payloads against the hooks reference (facts in Global Constraints); record in the subtask note any
   difference found with `AWM_DEBUG=1` on a real run. Everything below is fail-open on missing fields.
2. `lib.mjs` additions:
   - `subagentDir(sessionId)` → `join(stateDir(), '<safe sid>.subagents')`; `pendingDir(sessionId)` →
     `join(stateDir(), '<safe sid>.pending')` (same sanitising as `statePath`).
   - `loadSubagent(sessionId, agentId)` / `saveSubagent(sessionId, agentId, obj)` / `removeSubagent(...)` — one JSON
     file per subagent: `{subtaskId, taskId, agentId: string|null, agentName, title, startedAt}`.
   - `sessionActor(input, state)` → `{agentId, taskId, subtaskId, inSubagent}`: when `input.agent_id` has a saved
     subagent → its agentId (fallback `state.agentId`), taskId, subtaskId, `inSubagent: true`; when `input.agent_id`
     is set but unknown → session values, no subtaskId, `inSubagent: true`; else session values, `inSubagent: false`.
3. `subagent-lifecycle.mjs`, dispatch on `input.hook_event_name`:
   - **PreToolUse** (`tool_name` `Agent` or `Task`, `tool_use_id` present, session has `taskId`): write
     `<pendingDir>/<tool_use_id>.json` = `{toolUseId, subagentType, description, prompt (first 2000 chars), at}`.
     Prune pending files older than 10 min. No output.
   - **SubagentStart** (needs `agent_id`, session `taskId` + `agentId`): pick the oldest pending file whose
     `subagentType` equals `agent_type` (case-insensitive), else the oldest; claim it by reading then `unlinkSync`
     (ENOENT → try the next). Title = first non-empty line of `prompt`, else `description`, else
     `Subagent (<agent_type>)`; whitespace collapsed, clipped to 120 chars. Calls (parent agent header):
     `POST /api/tasks/:taskId/subtasks {titles:[title]}` → `Subtask[]`; `POST /api/agents/register {name:
     "<state.agentName || agentName(sid)>/sub-<agent_id first 8 chars>", project: state.projectName, rootPath,
     protocolVersion: PROTOCOL_VERSION}`; `PATCH /api/subtasks/:id {status: "in_progress"}` with the subagent's header.
     Save the subagent file. Output `{hookSpecificOutput: {hookEventName: "SubagentStart", additionalContext}}`:
     `You are registered on the AWM board as agent "<name>" (agentId <id>, projectId <pid>) by the AWM plugin: reuse
     this agentId (pass it to every AWM call) and skip register_agent. Your step is subtask #<sid> '<title>' of task
     #<taskId>: use subtaskId <sid> for add_note / add_links; do not change other subtasks or the task status. When
     you finish, your final message is recorded as the step's report and the step is closed.`
     Subtask creation fails (404/409/unreachable) → no output, nothing saved. Register fails → keep the subtask,
     agentId null, context without the "registered" sentence (only the subtask sentence).
   - **SubagentStop** (saved subagent for `agent_id`): report = `last_assistant_message` trimmed. Non-empty → note
     `Subagent report (<agent_type>):\n\n<report clipped to 2000 chars, "…" when cut>` and status `done`; empty →
     note `Subagent ended without a final report (error or interrupted).` and status `blocked`. Both via
     `sendOrQueue` with the subagent's agentId (fallback the parent's): `POST /api/tasks/:taskId/notes {text,
     subtaskId}` then `PATCH /api/subtasks/:id {status}`. Remove the subagent file. Never outputs a decision.
4. `capture-state.mjs`: when `sessionActor(...).inSubagent`, do not change `taskId`/`taskTitle`/`lastRemindedAt`
   and do not set `versionCheckDue`/`followUpsDue` (a subagent's AWM calls must not move the orchestrator).
   `todo-sync.mjs`: return immediately when `input.agent_id` is set.
5. `posttool-links.mjs`: use `sessionActor`; a commit made inside a known subagent is linked with `subtaskId` and the
   subagent's agent header (marker `[awm:<id>]` for another task still wins and drops `subtaskId`).
6. `hooks.json`: add handler `subagent-lifecycle.mjs` (timeout 10) under `PreToolUse` with matcher `Agent|Task`
   (new group), and new events `SubagentStart` / `SubagentStop` (no matcher). Update the top-level `description`.
7. Tests (`hooks.test.mjs`, new `describe('subagent-lifecycle')`): PreToolUse writes a pending file; SubagentStart
   creates the subtask (request body, parent header), registers `<parent>/sub-<8>`, PATCHes in_progress with the
   subagent header, emits the context; two pending entries matched by `agent_type`; no current task → no requests;
   server unreachable → no output, no saved mapping; SubagentStop with a report → note (clipped at 2000) + done;
   empty report → blocked; server down at stop → both writes in the outbox; unknown `agent_id` at stop → nothing;
   capture-state inside a subagent keeps the session task; todo-sync skips subagents; a commit inside a subagent is
   linked to its subtask. `hooks.json` test: add `subagent-lifecycle.mjs` to the expected scripts. Server
   `cli/hooks.test.ts` sync guard: add it to the `arrayContaining` list.
8. README: Hooks table rows (PreToolUse `Agent|Task`, SubagentStart, SubagentStop), State section (`.subagents/`,
   `.pending/` dirs), note "after updating, `/reload-plugins` (new hook events)".

Verify: `pnpm build && pnpm typecheck && pnpm test`.

---

## Task 3: PreToolUse gate before git push / gh pr create / gh pr merge (AWM pgEY_FQYqaSZ)

AWM subtasks: `Rnt7glSeWPGA` rules + messages (step 1), `eRmJIfD-f1eP` detection + REST checks (step 2),
`1CCX01RRniOu` warn/block modes (step 3), `1bvHQ2opfJah` tests (step 4), `vd9x4o20JZN9` hooks.json + README + bump
(step 5; bump in Task 7).

Depends on Task 1 (`readRepoSettings`).

**Files**: create `plugin/hooks/scripts/push-gate.mjs`; modify `lib.mjs`, `hooks.json`,
`packages/server/src/cli/hooks.ts` (`HOOK_SETS.pretool`), `packages/server/src/cli/hooks.test.ts` and
`init-hooks.test.ts` (expected counts), `plugin/test/hooks.test.mjs`, `plugin/README.md`.

**Steps**
1. Rules (Ruling 7) and messages. Detection exports in `lib.mjs`, same command-boundary style as `GIT_COMMIT_RE`
   (start or after `\s ; & | ( {` backtick, git global options allowed):
   `gateCommand(command) → 'push' | 'pr-create' | 'pr-merge' | ''` (`git push` incl. `git -C x push`;
   `gh pr create`; `gh pr merge`; not `git push-x`, not inside `git log --grep push`).
2. `push-gate.mjs` (PreToolUse `Bash|PowerShell`): no session/command match/current task (`sessionActor`) → exit.
   `GET /api/tasks/:taskId` (any error → exit silently). Findings (array of short strings):
   - all: `task.openQuestions > 0` → `N open question(s) to the human`;
   - pr-create, pr-merge: subtasks with `status === 'in_progress'` → `N subtask(s) still in_progress: '<t1>', ...` (≤ 3 titles);
   - pr-merge: `!task.summary` → `no handoff summary (update_task done, or in_review under the review gate, + summary first)`; DoD: project items from
     `GET /api/projects/:projectId` `definitionOfDone` — unconfirmed = items not `confirmed` in `task.dodCheck`
     (null dodCheck → all items) → `N Definition-of-Done item(s) not confirmed: #id, ...`.
   - Task 6 adds: last test run red.
   No findings → no output. Message: `AWM gate (<git push|gh pr create|gh pr merge>) for task #<id> '<title>':
   <findings joined by "; ">.` + warn suffix ` Resolve these or tell the user why it is fine.`
3. Mode = `readRepoSettings(cwd).gate === 'block' ? 'block' : 'warn'`. warn → `{hookSpecificOutput: {hookEventName:
   'PreToolUse', additionalContext: msg}}`; block → `{hookSpecificOutput: {hookEventName: 'PreToolUse',
   permissionDecision: 'deny', permissionDecisionReason: msg + ' (gate: "block" in .claude/awm.json)'}}`.
   Unreachable server / any error → no output in both modes.
4. Tests: `gateCommand` table (positive/negative cases incl. PowerShell `;` chains); for each command × each
   condition (questions, in_progress subtasks, no summary, DoD unconfirmed/confirmed, nothing) the expected
   output/no output; block mode via a temp cwd with `.claude/awm.json` → deny JSON; invalid settings → warn; server
   unreachable in block mode → no output, exit 0; no current task → no request.
5. `hooks.json`: new handler `push-gate.mjs` (timeout 5) in the existing `PreToolUse` `Bash|PowerShell` group.
   `HOOK_SETS.pretool` += `push-gate.mjs`; update counts in `cli/hooks.test.ts` (`selectHooks(...)` length) and
   `cli/init-hooks.test.ts` (`--hooks pretool` handler count). README: Hooks row, "Gate" subsection with the rule
   table and `.claude/awm.json` `{"gate": "block"}` example, `awm init` set list.

Verify: `pnpm build && pnpm typecheck && pnpm test`.

---

## Task 4: PR capture — `prs` links on the task after gh pr create / merge (AWM 7p7wNBjD2GB0)

AWM subtasks: `nJigblPM0ER1` schema + migration + add_links/update_task + CONTRACT (steps 1–3), `TUFFCFyET-rh`
plugin parsing (step 4), `927UpSPhWiL7` UI chip (step 5), `tBzq_P2_pY-D` tests (step 6), `mhoSidVh0-oX` README +
bump (step 7; bump in Task 7).

Depends on Task 1 (`sendOrQueue`, `outputText`), Task 2 (`sessionActor`).

**Files**: `packages/server/src/db/migrations.ts`, `db/schema.ts`, `packages/shared/src/index.ts`,
`services/links.ts`, `services/tasks.ts`, `services/task-queries.ts`, `mcp/tools.ts`, `docs/CONTRACT.md`,
`plugin/hooks/scripts/posttool-links.mjs`, `lib.mjs`, web `src/lib/prs.ts` (+ test), `components/task/LinkList/*`,
`components/task/FilesTable/FilesTable.tsx`, `components/tasks/TaskChips/TaskChips.tsx` (+ tests), plugin README.

**Steps**
1. Migration `0028_task_prs` (renumbered from `0019`: main took 0019-0027): `ALTER TABLE tasks ADD COLUMN prs TEXT NOT NULL DEFAULT '[]';` Drizzle:
   `prs: text('prs', {mode: 'json'}).$type<string[]>().notNull().$defaultFn(() => [])` (not selected for lists,
   like `files`).
2. Shared: `LINK_LIMITS.prsPerCall = 20`, `LINK_LIMITS.prsPerEntity = 20`;
   `PrUrlSchema = z.url({protocol: /^https?$/}).max(500)`; `AddLinksInput` gains `prs: z.array(PrUrlSchema).max(20).optional()`,
   refine "provide files, commits or prs", refine `!(subtaskId && prs?.length)` → message `prs are task-level: omit subtaskId`;
   `UpdateTaskInput.prs: z.array(PrUrlSchema).max(20).optional()` (REPLACES); `TaskDetailSchema.prs: z.array(z.string())`;
   `TaskWithCountsSchema.prCount: z.number().int()`; `LinksResultSchema` gains `prs: z.array(z.string())` (the task's
   list) and `added.prs?: string[]`.
3. Server: `links.ts` `normalizePrUrl(u)` (trim, drop query + hash, strip trailing `/`) and `mergePrs(existing,
   incoming): Merge` (exact match after normalising). `tasks.addLinks`: merge prs into the task; > 20 →
   `ConflictError('Too many PRs linked (max 20)')`; activity `links.changed` payload `added.prs` / `removed.prs`
   only when non-empty. `tasks.update`: `prs` replaces (diff into `links.changed`). `task-queries.ts`: list items
   select `prCount` = `json_array_length(tasks.prs)`; detail returns `prs`. MCP `add_links`: describe `prs`
   ("PR URLs; task-level only"); `update_task`: describe `prs` (REPLACES). CONTRACT: "Links" section, REST rows for
   `POST /api/tasks/:id/links` and `PATCH /api/tasks/:id`, `TaskWithCounts.prCount`, `links.changed` payload.
4. Plugin (`posttool-links.mjs`, PostToolUse Bash/PowerShell), lib exports `isGhPrCreate(cmd)`, `isGhPrMerge(cmd)`,
   `prUrlFrom(text)` (`/https?:\/\/[^\s"'<>]+\/pull\/\d+/`, last match), `prNumberFrom(text)`:
   - `gh pr create`: URL from the output → `sendOrQueue('/api/tasks/:taskId/links', {method: 'POST', body: {prs:
     [url]}})`; task = `[awm:<id>]` in the command, else the session's current task. Emit `AWM: linked PR #<n> to
     task #<id>.` (or the queued message).
   - `gh pr merge`: only when the output matches `/merged pull request/i` (not `--auto` "will be automatically
     merged"). Resolve `gh pr view <arg> --json number,url,state,mergeCommit` (`execFileSync`, cwd, 5 s timeout,
     `windowsHide`; `<arg>` = the number/URL/branch argument of the merge command, else none); state `MERGED` →
     links `{prs: [url], commits: [mergeCommit.oid]}` and note `Merged PR #<n> (<sha7>)` (`sendOrQueue` notes).
     `gh` failing → note `Merged PR #<n>` from the output's number, no commit link.
   - The commit path of the script is unchanged.
5. Web: `src/lib/prs.ts` `prLabel(url) → 'PR #12'` (from `/pull/(\d+)` or `/merge_requests/(\d+)`, else the URL
   path tail). `LinkList` gets optional `prs?: string[]`: a "Pull requests" group of chips (`Badge` + anchor,
   `target="_blank" rel="noreferrer"`, `Tip` with the full URL) above files; `FilesTable` passes `task.prs`
   (subtask `LinkList` usage unchanged). `TaskChips`: `prCount > 0` → `Badge` with a git-pull-request icon and
   `aria-label`/`tip` `N linked PR(s)`.
6. Tests: server — migration applies; `add_links` prs append + dedupe (trailing slash/query) + cap 409 + subtaskId
   400; `update_task` replace; `prCount` on lists; activity payload; MCP add_links with prs. Plugin — gh pr create
   output → POST body `{prs:[url]}`; marker wins; merge with stubbed `gh` (put a fake `gh` script first on `PATH`
   in the test env; on Windows a `gh.cmd`) → links + note; `--auto` output → nothing; `gh` missing → note without
   SHA; server down → queued. Web — `prLabel` cases; `LinkList` renders PR chips with href + `data-tip`;
   `TaskChips` PR badge present/absent.
7. README: posttool-links row (PRs), troubleshooting line for `gh`.

Verify: `pnpm build && pnpm typecheck && pnpm test`.

---

## Task 5: Time + token effort per subtask (AWM ATqAa1WO2xYl)

AWM subtasks: `GjSGUVpOk6s7` schema + migration + zod + CONTRACT (step 1), `SUyBx0VpC8pn` REST/MCP + aggregate
(step 2), `yOzIHgWbsAG8` plugin measuring (steps 3–4), `qnNZNcXe1itC` UI (step 5), `8DmTV7BpTTvL` tests (step 6).

Depends on Task 1 (`sendOrQueue`), Task 2 (subagent files, `sessionActor`).

**Files**: `db/migrations.ts`, `db/schema.ts`, `packages/shared/src/index.ts`, `services/subtasks.ts`,
`services/task-queries.ts`, `services/metrics.ts`, `mcp/tools.ts`, `mcp/results.ts`, `docs/CONTRACT.md`;
plugin `lib.mjs`, `capture-state.mjs`, `todo-sync.mjs`, `subagent-lifecycle.mjs`; web `src/lib/effort.ts` (+ test),
`components/task/SubtaskRow/SubtaskEffortChip.tsx` (private to SubtaskRow), `components/metrics/StepEffortCard/`,
`pages/project/MetricsPage/MetricsPage.tsx`.

**Steps**
1. Migration `0029_subtask_effort` (renumbered from `0020`): `ALTER TABLE subtasks ADD COLUMN effort TEXT;` (nullable JSON, no backfill).
   Shared:
   ```ts
   export const EffortInput = z.object({
     seconds: z.number().int().min(0).max(30 * 24 * 3600),
     inputTokens: z.number().int().min(0).optional(),
     outputTokens: z.number().int().min(0).optional(),
     cacheReadTokens: z.number().int().min(0).optional(),
   });
   export const EffortSchema = EffortInput.extend({ measuredAt: Timestamp, agentId: Id.nullable() });
   const Count = z.number().int().nonnegative();
   export const EffortTotalsSchema = z.object({
     seconds: Count, inputTokens: Count, outputTokens: Count, cacheReadTokens: Count, // sums
     measured: Count,   // live subtasks with effort
     withTokens: Count, // of those, with token counts
   });
   ```
   `SubtaskSchema.effort: EffortSchema.nullable()`; `UpdateSubtaskInput.effort: EffortInput.nullable().optional()`
   (null clears); `TaskDetailSchema.effort: EffortTotalsSchema.nullable()` (null when no live subtask has effort);
   `ProjectMetricsSchema.effort: { steps: StepEffort[], agents: AgentEffort[] }` with
   `StepEffort = {title, count, totalSeconds, avgSeconds, avgInputTokens: number|null, avgOutputTokens: number|null}`
   and `AgentEffort = {agentId: Id.nullable(), name, count, totalSeconds, avgSeconds, avgInputTokens|null, avgOutputTokens|null}`.
2. Server: `subtasks.update` stores `{...effort, measuredAt: now(), agentId: actor?.agentId ?? null}`; records
   `subtask.updated {changed: ['effort'], effort}` and emits `subtask.changed`; never promotes the parent or
   changes a status. Detail aggregate over live subtasks in `task-queries.ts`. MCP: `update_subtask` describes
   `effort` ("normally sent by the AWM plugin"); `lean()` in `results.ts` also drops `effort` while null. Metrics:
   live subtasks of the project's tasks with `effort.measuredAt` in the window; steps grouped by
   `title.trim().toLowerCase()` (display the most recent original title), sorted by `totalSeconds` desc, max 100;
   agents grouped by `effort.agentId` (name from agents, null → `METRICS_UI_AGENT_NAME`); token averages over
   entries that have tokens (null when none). CONTRACT: Metrics, Subtask schema, `PATCH /api/subtasks/:id`, TaskDetail.
3. Plugin measuring (`lib.mjs`):
   - `transcriptUsage(path, fromIso, toIso) → {inputTokens, outputTokens, cacheReadTokens} | null`: skip when the file
     is missing or > 50 MB; JSONL lines with `type === 'assistant'`, `timestamp` within `[from, to]`, `message.usage`;
     de-duplicate by `message.id` (Claude Code writes one line per content block); `inputTokens = input_tokens +
     cache_creation_input_tokens`, `cacheReadTokens = cache_read_input_tokens`, `outputTokens = output_tokens`.
     Whole-file mode when `fromIso` is null (subagent transcripts).
   - `trackSubtaskTransitions(sessionId, transitions: {subtaskId, status}[], transcriptPath)` → state key
     `subtaskTimers: {<subtaskId>: {startedAt}}`; `in_progress` without a timer → start; `todo` → drop timer;
     `blocked` → keep; `done` with a timer → `sendOrQueue('/api/subtasks/:id', {method: 'PATCH', body: {effort:
     {seconds, ...usage}}})` and drop the timer. Timers older than 7 days are pruned.
4. Wire it: `capture-state.mjs` — `update_subtask` result → `[{subtaskId: result.id, status: result.status}]`;
   `sync_subtasks` result (TaskDetail) → every `result.subtasks[i]` `{id, status}`; other tools none; skipped when
   `inSubagent`. `todo-sync.mjs` — after a successful sync, diff the returned `TaskDetail.subtasks` statuses for the synced titles
   and pass transitions. `subagent-lifecycle.mjs` — at SubagentStop, `seconds = now − startedAt` and
   `transcriptUsage(agent_transcript_path, null, null)` → effort PATCH (before the status PATCH).
5. Web: `src/lib/effort.ts` `formatDuration(seconds)` (`45s`, `12m`, `1h 05m`) and `formatTokens(n)` (`950`,
   `34k`, `1.2M`); `SubtaskEffortChip` in `SubtaskRow` when `subtask.effort` (Badge mono `12m · 34k tok`, `Tip` with
   in/out/cache-read breakdown and measuredAt via `RelativeTime`); `StepEffortCard` (SectionCard with two tables:
   per step and per agent: count, avg time, avg in/out tokens, total time) on `MetricsPage` below the existing
   cards; empty state "No measured steps in this window".
6. Tests: server — PATCH effort stores + stamps agent/measuredAt, null clears, activity row, no status change;
   detail aggregate; metrics grouping/window/token-null averages; MCP update_subtask effort; migration. Plugin —
   `transcriptUsage` on a fixture JSONL (dedupe by message.id, window, cache split, missing file); timer start via
   capture-state `update_subtask in_progress`, PATCH on `done` with seconds ≥ 0 and tokens; todo-sync transitions;
   subagent stop sends effort; server down → PATCH queued. Web — `formatDuration`/`formatTokens`; SubtaskRow chip
   markup + `data-tip`; StepEffortCard rows and empty state.

Verify: `pnpm build && pnpm typecheck && pnpm test`.

---

## Task 6: Test results as Definition-of-Done evidence (AWM GKXkioqGprRs)

AWM subtasks: `HD_VE0Bdv6jA` parsers + note format (step 1), `zyTRKy1j5mZd` test-result.mjs (step 2),
`5qrIya85fDUQ` DoD mapping + Stop hook (step 3; `awm-handoff` out of scope, Ruling 9), `D3XO9oJfXPXs` tests
(step 4), `02NhqcXMAD-i` hooks.json + README + bump (step 5; bump in Task 7).

Depends on Task 1 (`readRepoSettings`, `sendOrQueue`, `outputText`), Task 2 (`sessionActor`), Task 3 (gate).

**Files**: create `plugin/hooks/scripts/test-result.mjs` and `plugin/hooks/scripts/test-parsers.mjs` (pure parsers,
imported by the hook; dependency-free); modify `hooks.json`, `stop-reminder.mjs`, `push-gate.mjs`,
`packages/server/src/cli/hooks.ts` (`HOOK_SETS.pretool`), server cli tests (counts), `plugin/test/hooks.test.mjs`
(+ new `plugin/test/test-parsers.test.mjs` with fixtures in `plugin/test/fixtures/test-output/`), `plugin/README.md`.

**Steps**
1. `test-parsers.mjs`: `detectRunner(command) → 'vitest'|'jest'|'pytest'|'go'|'cargo'|'npm-script'|''`
   (`pnpm|npm|yarn [run] test`, `pnpm -r test`, `vitest`, `npx vitest`, `pytest`, `python -m pytest`, `go test`,
   `cargo test`); `parseTestOutput(text) → {runner, passed, failed, skipped, durationSec: number|null, failures:
   string[], unit: 'tests'|'packages'} | null` trying all parsers (an npm script may run any runner), summing
   multiple summaries (pnpm -r):
   - vitest: `Tests  3 failed | 751 passed | 2 skipped (756)`, `Duration  12.34s`; failures from ` FAIL  <file> > <name>` / `×` lines.
   - jest: `Tests:       1 failed, 2 skipped, 40 passed, 43 total`, `Time:        3.2 s`; failures from `●` lines.
   - pytest: `=== 3 failed, 120 passed, 2 skipped in 4.56s ===`; failures from `FAILED <nodeid>`.
   - go: `--- PASS/FAIL/SKIP: Name` counts when present, else package lines `ok`/`FAIL` (`unit: 'packages'`); failures `--- FAIL: Name`.
   - cargo: every `test result: ok|FAILED. N passed; M failed; K ignored; ... finished in 0.03s`; failures `test <name> ... FAILED`.
   ANSI escapes stripped first. Note format: `tests: <passed> passed, <failed> failed[, <skipped> skipped][ (<d> s)]
   — <runner>` (+ `\nFailures:\n- <name>` for at most 5, then `- … N more`).
2. `test-result.mjs`: events `PostToolUse` (text = `outputText(tool_response)`) and `PostToolUseFailure` (text =
   `input.error`; skip when `is_interrupt`), Bash/PowerShell, command must `detectRunner`. No parse → nothing. Target
   = `sessionActor`: subagent subtask, else the current task's first `in_progress` subtask (`GET /api/tasks/:id`),
   else the task. `sendOrQueue` note `{text, subtaskId?}`. State `lastTestRun: {taskId, ok, at, summary}` where
   `ok = failed === 0 && passed > 0` (and `PostToolUseFailure` with no parse but `Exit code N≠0` is not recorded).
   Red after green (previous `lastTestRun` of the same task `ok`) → note prefixed `Warning: tests failed after a
   green run.` Never changes statuses.
3. DoD evidence: on green, keywords = `['test']` + `readRepoSettings(cwd).dodAutoConfirm` (case-insensitive
   substring on item text); items from `GET /api/projects/:projectId` `definitionOfDone` → state
   `dodEvidence: {<taskId>: {itemIds, at, summary}}`; red clears that task's entry. When items matched, emit
   `AWM: tests green (<summary>). Definition-of-Done item(s) #a, #b can be confirmed via dodConfirmed when you finish the task.`
   `stop-reminder.mjs` `handoffReason`: when `dodEvidence[task.id]` exists append ` Test evidence: <summary> at
   <at>; confirm #a, #b in dodConfirmed.` `push-gate.mjs`: for `gh pr merge` (and `gh pr create`) add finding
   `last test run failed (<summary>)` when `lastTestRun.taskId === task.id && !ok`.
4. Tests: one fixture per runner (vitest single + `pnpm -r` multi, jest, pytest, go -v and package mode, cargo
   multi) incl. a red variant each; ANSI stripping; detectRunner table; hook: green note on the in_progress subtask,
   failures list capped at 5, PostToolUseFailure path, `is_interrupt` skipped, red-after-green warning, dodEvidence
   with default keyword and with `dodAutoConfirm` from `.claude/awm.json`, red clears evidence, Stop handoff sentence
   includes evidence, gate finding on red, non-test command → no request, server down → note queued.
5. `hooks.json`: handler `test-result.mjs` (timeout 10) in the `PostToolUse` `Bash|PowerShell` group and a new
   `PostToolUseFailure` group with matcher `Bash|PowerShell`. `HOOK_SETS.pretool` += `test-result.mjs`; update server
   cli test counts and the `hooks.json` plugin test list. README: Hooks rows, "Test evidence" subsection,
   `dodAutoConfirm` in the `.claude/awm.json` docs, State keys `lastTestRun`, `dodEvidence`, `subtaskTimers`.

Verify: `pnpm build && pnpm typecheck && pnpm test`.

---

## Task 7: Versions, protocol v17 and docs (AWM —)

Runs last, after Tasks 1–6, and only when `feat/board-organization` (protocol 16 / plugin 0.23.0) is on main (rebase
first; otherwise ask_human). Close the "bump wersji" subtasks of the AWM tasks (`bKDItyOFdTTo`, `vd9x4o20JZN9`,
`fP5eNPIzWbYT`, `mhoSidVh0-oX`, `02NhqcXMAD-i`) with a link to this commit.

**Files**: `packages/shared/src/index.ts` (`AWM_PROTOCOL_VERSION = 17`), `plugin/hooks/scripts/lib.mjs`
(`PROTOCOL_VERSION = 17`, `protocolLines` step 6), `packages/server/src/mcp/server.ts` (`MCP_INSTRUCTIONS` step 6),
`packages/server/src/cli/claude-md-block.ts` (step 6), `plugin/skills/awm-start/SKILL.md`,
`plugin/skills/awm-plan/SKILL.md` (commit bullet), `packages/server/src/protocol.test.ts` (new `17` fingerprint
entry), `plugin/.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, `plugin/package.json` (all
`0.24.0`; descriptions mention subagent subtasks, push/PR gate, PR links, effort, test evidence, offline outbox),
`plugin/README.md`, `docs/CONTRACT.md`, `README.md` ("Agent protocol" if it quotes step 6), `docs/plans/README.md` (index row).

**Steps**
1. Rebase onto main; renumber migrations `0019_task_prs` / `0020_subtask_effort` if main has taken those numbers
   (update CONTRACT/plan mentions); rerun tests.
2. Step 6 text (all copies, same meaning): after each commit `add_links` (SHA + key files) — the plugin links
   commits and `gh pr create` / `gh pr merge` PRs itself; a PR opened or merged another way (e.g. the GitHub MCP):
   `add_links` with `prs: [url]` on the task. Every protocol text says `v17` / `protocolVersion 17`.
3. Fingerprints: compute the three sha256 values (the test prints the actual hashes on failure) and add entry `17`.
4. Plugin version 0.24.0 in the three files; README "Versions" pairs line (`plugin 0.24.0 = protocol 17 (...)`) and
   the note listing hook events added in 0.24.0 (`SubagentStart`, `SubagentStop`, `PostToolUseFailure`, PreToolUse
   `Agent|Task`) → `/reload-plugins`; CONTRACT "Protocol versioning" current version 17 + table row 17 (PR links via
   `add_links prs`; plugin 0.24.0 hooks: subagent subtasks/agents, gate, PR capture, effort, test evidence, outbox).
5. Verify end to end: `pnpm build && pnpm typecheck && pnpm test`; `node packages/server/dist/cli.js init --check`
   on this repo shows the block as outdated (expected until `awm init` is rerun); start a session with
   `claude --plugin-dir plugin` against the Docker board and check `/hooks` lists the new events.
