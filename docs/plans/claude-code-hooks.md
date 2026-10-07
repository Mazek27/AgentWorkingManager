# Plan: claude-code-hooks

<FEATURE>

**claude-code-hooks** — Extend `awm init` to install Claude Code hooks (`Stop`, optionally
`PreToolUse`) that remind the agent to update subtask status / write a handoff. Hook scripts
should be idempotent and removable (`awm init --remove`).

</FEATURE>

**Core decision:** `awm init` does not ship its own hook scripts. It installs project-local hook
entries that point at the plugin's existing scripts in the AWM checkout
(`<awm>/plugin/hooks/scripts/*.mjs`), generated from `plugin/hooks/hooks.json` as the single
template. Double-firing (plugin + init hooks in one session) is prevented inside the scripts by a
per-event "first runner wins" lock in `lib.mjs`, not by detecting which installs exist.

## 1. Problem

- `runInit` (`packages/server/src/cli/init.ts`) writes only `.mcp.json` + the CLAUDE.md block; README calls it the setup with "no hooks or skills". Projects using `awm init` instead of the plugin rely on the agent remembering the protocol, so subtasks stay `in_progress` and tasks end without a summary.
- The plugin's hooks (`plugin/hooks/hooks.json`) use `${CLAUDE_PLUGIN_ROOT}`, which only exists for plugin hooks, so they cannot be pasted into project settings as-is.
- `stop-reminder.mjs` only covers "task quiet > 10 min"; nothing reminds the agent to write a handoff when all subtasks are done but the task is still `in_progress` (CONTRACT "Status rules": no auto-complete), and nothing nudges at a commit.
- `lib.mjs` `main()` has no dedupe: if both the plugin and project-level hooks are active, every script runs twice (two `decision: block` reasons, two notes, two SessionStart contexts).

## 2. Scope

| In | Out (non-goals) |
|---|---|
| `awm init --hooks [sets]` writes AWM hook entries into `<repo>/.claude/settings.local.json` (merged, other keys/hooks untouched) | Copying scripts into the target repo; a separate script set for init |
| Sets: `stop` (default; `capture-state` + `stop-reminder`), `pretool` (`capture-state` + new `pretool-reminder`), `all` (every entry in `plugin/hooks/hooks.json`), `none` (remove AWM hooks only) | Writing to shared `.claude/settings.json` or user `~/.claude/settings.json` (machine-specific absolute paths) |
| Re-running `awm init` refreshes already-installed AWM hooks (paths, matchers, timeouts) without `--hooks` | Auto-detecting / editing `enabledPlugins` |
| `awm init --remove` undoes everything init wrote (`mcpServers.awm`, CLAUDE.md block, AWM hook entries) | Editing `.gitignore` (hint only) |
| `lib.mjs`: per-event dedupe lock (plugin + init coexist safely); `--awm-url=` argv override for non-default `--url` | Prompt-type (`type: "prompt"`) hooks, `SubagentStop`, `SessionEnd` |
| `stop-reminder.mjs`: new handoff rule (all subtasks done, task `in_progress`) | Structured handoff fields (`handoff-summary` feature) |
| New `pretool-reminder.mjs` (PreToolUse `Bash`, `git commit` checkpoint), also added to the plugin | Blocking/denying tools; any `permissionDecision` |

No DB, shared-schema, service, MCP, REST or web change.

## 3. Data model

| Layer | Change |
|---|---|
| SQLite / Drizzle | None. No migration, no backfill. |
| `shared` zod | None (settings files are Claude Code's format, not the AWM contract; typed locally in `init.ts`). |
| Hook session state (`~/.awm/sessions/<sid>.json`, plugin-internal) | New optional fields: `handoffRemindedTaskId: string` (stop handoff rule, once per task), `lastCommitRemindedAt: ISO` (pretool rate limit). `tipShown` reused by pretool. |
| Dedupe locks (plugin-internal) | `~/.awm/locks/<sha1>.lock` (empty files; mtime = acquire time). Pruned when older than 1 h. |
| Generated settings entry (target repo) | Example below. AWM handlers are identified only by the command suffix `--awm-source=init` (no extra JSON keys, so Claude Code's settings validation is unaffected). |

```json
{
  "hooks": {
    "PostToolUse": [
      { "matcher": "^mcp__(plugin_awm_)?awm__",
        "hooks": [{ "type": "command", "timeout": 5,
          "command": "node \"C:/path/AgentWorkingManager/plugin/hooks/scripts/capture-state.mjs\" --awm-source=init" }] }
    ],
    "Stop": [
      { "hooks": [{ "type": "command", "timeout": 10,
          "command": "node \"C:/path/AgentWorkingManager/plugin/hooks/scripts/stop-reminder.mjs\" --awm-source=init" }] }
    ]
  }
}
```

Rules: forward slashes, path double-quoted; ` --awm-url=<origin>` appended only when `--url` is not the default; AWM groups are appended as separate matcher groups (never merged into user groups).

## 4. Services

No AWM service changes. New/changed functions live in the CLI and the plugin lib.

### CLI (`packages/server/src/cli/hooks.ts`, new; used by `init.ts`)

| Function | Signature | Notes |
|---|---|---|
| `resolvePluginDir` | `(override?: string) => string` | `--plugin-dir` > env `AWM_PLUGIN_DIR` > walk up from `import.meta.url` to a dir containing `plugin/.claude-plugin/plugin.json`. Throws `"Hooks need the AWM checkout: plugin/ not found (use --plugin-dir)"`. |
| `loadHookTemplate` | `(pluginDir) => HookTemplate[]` where `HookTemplate = {event, matcher?, script, timeout?}` | Parses `hooks.json`; each command must match `^node "\$\{CLAUDE_PLUGIN_ROOT\}/hooks/scripts/([\w-]+\.mjs)"$`, else throws (sync guard). |
| `selectHooks` | `(tpl, sets: HookSet[]) => HookTemplate[]` | `HOOK_SETS = { stop: ['capture-state.mjs','stop-reminder.mjs'], pretool: ['capture-state.mjs','pretool-reminder.mjs'], all: <every script> }`; union, template order kept. |
| `buildHookCommand` | `(pluginDir, script, {url?}) => string` | `node "<abs>/hooks/scripts/<script>" --awm-source=init[ --awm-url=<origin>]`. |
| `installedAwmScripts` | `(settings) => string[]` | Script names of handlers carrying the marker (drives "refresh on re-run"). |
| `removeAwmHooks` | `(settings) => settings` | Drops marked handlers, then groups emptied by that, then empty event arrays, then empty `hooks`. Pure. |
| `upsertAwmHooks` | `(settings, entries) => settings` | `removeAwmHooks` then append one group per entry. Pure, idempotent (byte-identical output on re-run). |
| `removeBlock` (in `init.ts`) | `(md: string) => string` | Inverse of `upsertBlock`: cuts the marked block and one adjacent blank line. |

`runInit(opts)` changes: `InitOptions += { hooks?: HookSet[] | 'none'; pluginDir?: string; remove?: boolean }`. Order: resolve plugin dir + read/parse all three files first (any error → nothing written), then write. `InitResult += { settingsPath: string; hooksAction: 'created'|'updated'|'unchanged'|'removed'|'skipped'; hookScripts: string[]; warnings: string[] }`. Remove mode returns per file `'removed' | 'deleted' | 'absent'` (a file is deleted only if it becomes `{}` / empty after removal).

Warnings (printed, non-fatal): `disableAllHooks: true` in the target settings; `.gitignore` exists and does not mention `settings.local.json`.

### Plugin lib (`plugin/hooks/scripts/lib.mjs`)

| Function | Behaviour |
|---|---|
| `acquireOnce(input)` | Key = sha1(`basename(argv[1])`, `session_id`, `hook_event_name`, `tool_use_id`, `source`, `trigger`, `stop_hook_active`). `openSync(lock,'wx')` → run. `EEXIST` and mtime younger than `AWM_DEDUPE_MS` (default 5000) → skip silently. Older → rewrite, run. Any fs error → run (fail-open). No `session_id` → run. |
| `main(fn)` | Calls `acquireOnce` after `readStdin`, before `fn`. |
| `pruneLocks()` | Deletes lock files older than 1 h; called by `session-start` and `stop-reminder`. |
| `baseUrl()` | `--awm-url=<url>` argv > `AWM_URL` > default. |

Concurrency: the `wx` create is the atomic step; both copies of a hook receive the same payload at the same time, exactly one proceeds. Different scripts on one event (different basenames) never collide.

Activity types / bus events: none new. Hooks keep using existing REST mutations (activity is written by the services as today).

## 5. MCP tools

No change to tools, args or results.

| Tool | Change |
|---|---|
| all | none |

CLAUDE.md agent-protocol block (`claude-md-block.ts`): **no change** (the protocol is unchanged; hooks only remind of steps 3 and 5). `awm init` re-run is still how hook entries get refreshed.

## 6. REST & SSE

None. No new endpoints, `ServerEvent` types or invalidations. Hooks use existing endpoints only: `GET /api/projects`, `GET /api/projects/:id/tasks`, `GET /api/tasks/:id`, `POST /api/tasks/:id/notes`, `PUT /api/tasks/:id/subtasks/sync` (with `x-awm-agent-id`). `docs/CONTRACT.md`: no change.

## 7. Claude Code plugin

| File | Change |
|---|---|
| `hooks/scripts/lib.mjs` | `acquireOnce` + `pruneLocks` in `main()`; `--awm-url=` argv in `baseUrl()`. |
| `hooks/scripts/stop-reminder.mjs` | Handoff rule (checked before the stale rule): task `in_progress`, `subtaskCounts.total > 0`, `done === total`, `handoffRemindedTaskId !== task.id` → save `handoffRemindedTaskId`, emit `{decision:'block', reason}`: `AWM: all N subtasks of task #id 'title' are done but the task is still in_progress. If it is finished, call update_task status "done" with notes (what changed, key files, what remains); otherwise add_subtasks for the remaining work. Then stop.` Calls `pruneLocks()`. |
| `hooks/scripts/pretool-reminder.mjs` (new) | PreToolUse on `Bash`. No network. If `tool_input.command` matches `/\bgit\b[^|;&\n]*\bcommit\b/`: with `state.taskId` and `lastCommitRemindedAt` older than 10 min → save it, emit `hookSpecificOutput {hookEventName:'PreToolUse', additionalContext: "AWM: before this commit, update task #id 'title': update_subtask done for finished steps and add_note what this commit contains (or update_task done + summary if the task is finished)."}`; with `state.agentId` but no task and `!tipShown` → tip once: `AWM: no current task, this commit is not tracked; create_task or get_task first.` Never emits `permissionDecision`. Otherwise silent. |
| `hooks/scripts/session-start.mjs` | Calls `pruneLocks()`. Protocol lines unchanged. |
| `hooks/scripts/capture-state.mjs` | No change (`TASK_TOOLS`, tool-name regex already cover `mcp__awm__*`). |
| `hooks/hooks.json` | Add `PreToolUse` group `{matcher:"Bash", command: node "${CLAUDE_PLUGIN_ROOT}/hooks/scripts/pretool-reminder.mjs", timeout: 5}`; update `description`. Needs `/reload-plugins` or a new session. All commands must keep the template form (enforced by `loadHookTemplate` + plugin test). |
| `.mcp.json` | No change. |
| `skills/awm-start`, `skills/awm-plan` | No change. |
| `plugin/README.md` | Hooks table: new `PreToolUse` row, `Stop` row gains the handoff rule; new section "Installed via `awm init --hooks`" (same scripts, `--awm-source=init`, `--awm-url`, dedupe = safe to have both); Configuration: `AWM_DEDUPE_MS`; State: new fields + `~/.awm/locks`. |
| `test/hooks.test.mjs` | `runHook` sets `AWM_DEDUPE_MS=0` by default; new cases (section 10). |
| Version | `plugin/.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json`: `0.1.0` → `0.2.0` (keep `plugin/package.json` in step). |

Hook script edits take effect immediately for both plugin and init installs (same files); the `hooks.json` change needs `/reload-plugins`; init-installed entries need `awm init <repo>` re-run + new session.

## 8. Web UI

None.

## 9. Status rules / edge cases

| Case | Behaviour |
|---|---|
| Plugin + init hooks both active | Each event's handlers race on the same lock; one runs. Two MCP servers (`awm` + `plugin:awm:awm`) still both appear; README keeps "use one". |
| Plugin and init point to different checkouts/versions | Dedupe still works (key ignores path); whichever wins runs its version. Documented: point both at the same checkout. |
| Task `todo` / `blocked` | No Stop reminder (both rules need `in_progress`); pretool commit reminder uses local state only and still fires (cheap, rate-limited). |
| Task marked `done` in the UI (`agentId = null`) | `stop-reminder` sees `done`, clears state; pretool may remind once more until the next Stop clears state (accepted, state-only design). |
| Task deleted | `GET /api/tasks/:id` 404 → state cleared (existing). |
| All subtasks done, agent then adds subtasks | `done < total` → handoff rule idle; it does not re-fire for the same task (once per task). |
| `stop_hook_active: true` | No reminder (existing guard; handoff rule inside the same guard). |
| Agent disappears / session ends | Nothing to clean; session file and locks age out (locks pruned after 1 h). |
| Server down | Scripts fail open, exit 0, no output (existing). `pretool-reminder` never calls the server. |
| AWM checkout moved/deleted | `node` fails to load the script → non-blocking hook error; fix: re-run `awm init` (refresh) or `awm init --remove`. |
| `--url` non-default | Hooks get `--awm-url=<origin>`; plugin hooks keep `AWM_URL`. |
| Target settings invalid JSON | Abort before writing any file. |
| User edited an AWM handler (e.g. timeout) | Re-run overwrites it (marker-owned); removing the marker makes it user-owned and untouched. |
| Identical Stop payload twice within 5 s | Second deduped; harmless (Stop reminders are rate-limited anyway). |

## 10. Tests

Server (`packages/server/src/cli/init.test.ts`, `hooks.test.ts`; temp dirs, fixture plugin dir):

| Name |
|---|
| `--hooks installs capture-state + stop-reminder into .claude/settings.local.json with absolute quoted paths` |
| `second run with --hooks is byte-identical (idempotent)` |
| `preserves foreign hooks, permissions, env and unknown keys` |
| `--hooks pretool adds PreToolUse(Bash); --hooks all mirrors every hooks.json entry; sets are de-duplicated` |
| `re-run without --hooks refreshes installed AWM hooks and adds none to a project without them` |
| `--hooks none removes only AWM handlers and prunes groups/events it emptied` |
| `--remove deletes mcpServers.awm, the CLAUDE.md block and AWM hooks; deletes files left empty; keeps foreign content` |
| `--remove on an uninitialised directory is a no-op (all 'absent')` |
| `non-default --url appends --awm-url=<origin> to hook commands` |
| `aborts without writing when settings.local.json is invalid JSON or plugin dir is missing` |
| `loadHookTemplate rejects a command not in the template form` |
| `loadHookTemplate parses the real plugin/hooks/hooks.json` (sync guard against the repo file) |
| `warns on disableAllHooks and on .gitignore without settings.local.json` |

Plugin (`plugin/test/hooks.test.mjs`):

| Name |
|---|
| `dedupe: two parallel runs with the same payload -> one output, one request` |
| `dedupe: different script or tool_use_id -> both run` |
| `dedupe: stale lock (> AWM_DEDUPE_MS) is taken over` |
| `stop-reminder: handoff block when all subtasks done and task in_progress, once per task` |
| `stop-reminder: handoff rule idle for done/blocked tasks and when subtasks remain` |
| `pretool-reminder: git commit with a current task -> additionalContext, then quiet for 10 min` |
| `pretool-reminder: non-commit Bash / no agentId -> no output, no request` |
| `pretool-reminder: registered but no task -> tip once (shared tipShown)` |
| `pretool-reminder: never emits permissionDecision or decision` |
| `--awm-url argv overrides AWM_URL` |
| `hooks.json: every command matches node "${CLAUDE_PLUGIN_ROOT}/hooks/scripts/<name>.mjs"` |

MCP tests: none (no MCP change).

Manual checklist:
- [ ] `pnpm awm init <scratch> --hooks`; start Claude Code there; `/hooks` lists the two AWM entries.
- [ ] Register + create task with subtasks, mark all subtasks done, end turn → one handoff block, not repeated.
- [ ] Edit session state `lastRemindedAt`/activity age to force stale → stale reminder once.
- [ ] `--hooks pretool`; run `git commit` → context line appears once in 10 min; commit proceeds with normal permission prompt.
- [ ] Install the plugin too → each reminder appears once, SessionStart context once (with `--hooks all`).
- [ ] Windows path with spaces works; `awm init --remove` restores the original files.

## 11. Implementation steps

| # | Step | Size |
|---|---|---|
| 0 | Verify against current Claude Code hook docs: PreToolUse `hookSpecificOutput.additionalContext` support, settings `hooks` shape, hooks run with Git Bash on Windows. Adjust pretool output if needed. | S |
| 1 | shared / db / services / mcp / http: no change (confirm, skip). | – |
| 2 | Plugin `lib.mjs`: `acquireOnce`, `pruneLocks`, `--awm-url`; `runHook` sets `AWM_DEDUPE_MS=0`; dedupe + argv tests. | M |
| 3 | `stop-reminder.mjs` handoff rule + tests. | S |
| 4 | `pretool-reminder.mjs` + `hooks.json` PreToolUse entry + template-form test; version bump 0.2.0; `plugin/README.md`. | M |
| 5 | Server `cli/hooks.ts` (resolve, template, select, build, upsert/remove) + unit tests. | M |
| 6 | `init.ts`: `hooks`/`remove`/`pluginDir` options, read-all-then-write, `removeBlock`, result fields, warnings; `cli.ts` flags `--hooks [sets]`, `--plugin-dir <path>`, `--remove` + output lines; init tests. | M |
| 7 | Docs: root `README.md` (CLI reference, "Manual setup with `awm init`" now covers hooks, remove), repo `CLAUDE.md` convention line ("`plugin/hooks/hooks.json` is also the template for `awm init --hooks`; keep the `node \"${CLAUDE_PLUGIN_ROOT}/hooks/scripts/<name>.mjs\"` form"), `FEATURE_PLANNING_PROMPT.md` rollout note (re-run `awm init` refreshes hooks). | S |
| 8 | `pnpm test`, `pnpm typecheck`, manual checklist. | S |

CLI surface after the change:

```
awm init [targetDir] [--url <url>] [--hooks [stop|pretool|all|none]] [--plugin-dir <path>] [--remove]
```

## 12. Open questions

| # | Question | Proposed default |
|---|---|---|
| 1 | Should `awm init` install hooks by default or only with `--hooks`? | Opt-in `--hooks` (writes machine-specific paths and runs code); re-runs refresh already-installed hooks. |
| 2 | Target file: only `.claude/settings.local.json`, or also offer shared `.claude/settings.json` / user scope? | Local only; user scope is what the plugin is for. |
| 3 | Reference scripts in the AWM checkout vs copy them into the repo? | Reference (single source, edits apply immediately); `--plugin-dir` for non-standard layouts. |
| 4 | `--remove`: undo everything init wrote, or hooks only? | Everything; `--hooks none` removes hooks only. |
| 5 | Ship `pretool-reminder` in the plugin's `hooks.json` too (on for all plugin users)? | Yes; it is network-free, rate-limited and never blocks. |
| 6 | Handoff Stop rule for plugin users as well? | Yes (same script); once per task. |
| 7 | Dedupe window and key (5 s, script + session + event + tool_use_id/source/trigger/stop_hook_active)? | Accept; `AWM_DEDUPE_MS` to tune, fail-open on fs errors. |
| 8 | Should init warn when the `awm` plugin is enabled (redundant hooks/MCP server)? | No; dedupe makes it harmless and reading `enabledPlugins` is fragile. |
| 9 | If PreToolUse `additionalContext` is unsupported in the user's Claude Code, fall back to what? | Emit nothing (stay silent) rather than a `systemMessage` the model never sees. |
| 10 | Append `.claude/settings.local.json` to `.gitignore` automatically? | No; print a hint. |
| 11 | Should the handoff text already ask for `changed / files / remaining` structure ahead of `handoff-summary`? | Yes, as free-text notes; switch to structured fields when `handoff-summary` lands. |
