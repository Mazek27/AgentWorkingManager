# AWM monitor pane (Claude Code mod in the AWM plugin)

Date: 2026-10-13. Status: approved design, implementation planned on the AWM board.

## Goal

A live pane inside Claude Code that shows, in one place, everything about the running agent session:
the AWM task it works on, what the main session is doing (turn, tools, tokens, cost, context), and the
subagents (running / idle / finished, what each one does, how long, which AWM subtask). It replaces
switching between the terminal, the board and `~/.awm` files.

## Scope (what the user chose)

- A **pane** (`$.ui.open`, drawn by `ui.render` on `Pane`) with three sections: Task (board), Session, Subagents.
- A slash command `/awm:monitor` is the way to open it on demand (the pane opens unasked only where it is a
  sidebar, i.e. `e.viewport.isFullscreen`). No statusline work.
- Lives in the AWM plugin of this repo (`plugin/`), shipped with `awm@awm`. Plugin version bump to the next free
  minor (0.52.0 at planning time; re-check the board before taking it). No protocol bump: the mod changes no agent
  instructions.

Out of scope: editing the board from the pane, teammates / workflows beyond what `$.agent.list()` already
returns, desktop / vscode specific layouts (the tree is plain `Box` / `Text`, so it validates on every surface).

## Architecture

Claude Code function hooks (plugin-authoring API, build 2.1.296). `plugin/hooks/hooks.json` keeps its command
hooks and gains `"modules": ["./monitor/register.tsx"]`. Both `awm init --hooks` (`packages/server/src/cli/hooks.ts`)
and `plugin/test/hooks.test.mjs` read only `json.hooks`, so the extra key is harmless; a test asserts that.

Files:

| File | Role |
| --- | --- |
| `plugin/hooks/monitor/register.tsx` | the hooks module: `register(on)`; hooks, timers, pane open, drawing |
| `plugin/hooks/monitor/lib/model.ts` | pure state reducers: agents map, session counters, tool ring; no `claude-code` import |
| `plugin/hooks/monitor/lib/format.ts` | pure formatting: durations, token counts, progress bar, row clipping to `bodyColumns` |
| `plugin/hooks/monitor/lib/board.ts` | pure: build the board request (url, headers) and reduce a `TaskDetail` + inbox to `BoardSnapshot` |
| `plugin/types/index.d.ts` | `$.state` contract (`interface PluginState { awm: {...} }`), named in `plugin.json` as `"types"` |
| `plugin/hooks/monitor/register.test.ts` | engine tests via `claude plugin test plugin` (`claude-code/testing`) |
| `plugin/test/monitor-lib.test.mjs` | vitest tests of the pure `lib/*.ts` modules |
| `plugin/vitest.config.mjs` | `exclude: ['hooks/monitor/**']` so vitest never picks the engine test |
| `plugin/README.md` | a "Monitor pane" section (what it shows, `/awm:monitor`, settings) |

State lives in `$.state` (survives hot reloads), keys under plugin `awm`:

- `monitorAgents: Record<string, MonitorAgent>`; `MonitorAgent = { id, type, description, status: AgentStatus,
  startedAt, endedAt?, parentId?, model?, subtaskTitle? }`.
- `monitorSession: { model?, turnId?, turnStartedAt?, turnsDone, lastTurn?: { usage, endedAt, reason },
  totals: { input, output, cacheRead, cacheWrite }, costUsd?, contextPercent?, contextTokens?, contextWindow?,
  tools: ToolRow[] (last 12: { id, tool, startedAt, doneAt?, isError? }) }`.
- `monitorBoard: BoardSnapshot | null` = `{ fetchedAt, ok, error?, task?: { id, taskKey, title, status, priority,
  subtaskCounts, subtasks: {title, status}[] (open ones first, max 20), openQuestions, assignedAgent: {name,
  staleAt} }, inboxUnread?, control?: 'paused' | 'stopping' }`.
- `monitorOpen: boolean` (whether the pane is placed; set from `$.ui.open`'s `isPlaced` and `ui.close`).

Module-level values (lost on reload, fine): the `$.clock.every` handle, an in-flight fetch flag.

## Data flow

Events hooked (all call `next(e)` and never block the chain; every hook is wrapped so a failure is logged with
`$.ui.log(..., { to: 'debug' })` and the chain goes on):

- `session.start`: register the command, read the model (`$.session.model()`), open the pane when
  `isFullscreen` is known true (else wait for the command), start the board timer.
- `command.run` `{ command: 'monitor' }`: `$.ui.open({ id: 'awm-monitor', title: 'AWM monitor' })`, answer
  `{ text }`.
- `agent.spawn`: before `next` record `pending` with `tool_use_id`; after `next` move it under the returned
  `agentId` with `running`; on `deny` drop it. A `$.clock.every(2000)` tick reconciles with `$.agent.list()`
  (status, `completed` time) while the pane is placed; the tick is 10 s while it is not.
- `tool.call` (any tool): push a `ToolRow`, await `next`, mark `doneAt` and `isError`.
- `turn.start` / `turn.complete`: turn id and start time; on complete add `usage` to `totals`, `turnsDone++`,
  then `$.session.usage()` for `context` and `cost`.
- Board timer (`$.clock.every`, 10 s placed / 30 s hidden): `$.fs.read` of `~/.awm/sessions/<sessionId>.json`
  (`AWM_HOME` via `$.env.get`, session id via `$.session.id()`), then `$.http.fetch(GET /api/tasks/<taskId>)` and
  `GET /api/agents/<agentId>/inbox` with `Authorization: Bearer` from `AWM_TOKEN` or `$AWM_HOME/token`; base url
  `AWM_URL` or `http://127.0.0.1:4000`. A failed fetch keeps the last snapshot and sets `ok: false, error`.
- `ui.render` `{ component: 'Pane', requestId: 'awm-monitor' }`: reads the four state values with `read($, …)`
  (so each write redraws) and returns the tree sized to `e.props.bodyColumns`, rows cut to `e.viewport.rows`.
  A render hook never writes state.

## The drawing

```
AWM monitor                                   (title by the engine)
Task  AWM-57 Acceptance criteria checklist   in_progress p1
      ████████░░ 6/8 subtasks · ?1 question · stale in 11 min · inbox 3
Session  claude-opus-5-5 · turn 14 running 0:42 · ctx 38% · 212k in / 9k out · $1.84
  tools  Bash ✓ 1.2s · Read ✓ · Edit ✓ · Bash … running
Subagents  2 running · 1 idle · 5 done
  ▶ awm:implementer  Implement board reducer        3:12  sub: board.ts
  ▶ Explore          find hook template tests        0:40
  ◦ awm:reviewer     Review task (idle)              8:01
  ✓ awm:test-runner  Run related tests               1:05
```

Rows are plain `Text` in a `Box flexDirection="column"`; status glyph and colour: running accent, idle dim,
completed dim with ✓, failed / killed red ✗. When no task is current, the Task section says
`no AWM task claimed`. When the board is unreachable, it shows the last snapshot plus `board offline (<error>)`.

## Error handling

- Every `$` call inside timers is try / caught; a timer never throws into the engine.
- Fetch timeout: `$.http.fetch` has none, so the board tick skips when a fetch is in flight (flag) and the
  snapshot carries `fetchedAt` for the user to see staleness.
- Missing session state file (plugin hooks not yet run) = `task: undefined`, no error row.
- A tree that does not validate is drawn by the engine instead and logged; the engine tests assert the tree
  validates on `terminal`.

## Testing

- `claude plugin validate plugin` passes (lists the hooks and `$` calls).
- `tsc -p plugin` type-checks once the engine laid `plugin/.claude-plugin/types/` (loaded with
  `claude --plugin-dir plugin`); the implementer adds a `tsconfig.json` in `plugin/` that extends it.
- `claude plugin test plugin`: `register.test.ts` covers: command opens the pane; `agent.spawn` + `$.agent.list`
  reconcile to the right counts; `tool.call` ring keeps 12 rows; `turn.complete` adds usage; the Pane render
  returns a validating tree with the task title, counts and agent rows; a failed board fetch keeps the old snapshot.
- vitest `plugin/test/monitor-lib.test.mjs`: `format.ts` (durations, bar, clipping), `model.ts` reducers,
  `board.ts` request + reduce.
- Existing: `plugin/test/hooks.test.mjs` (hooks.json form) and `packages/server` `hooks.ts` tests still pass with
  the `modules` key.

## Delivery

Feature branch `feat/awm-monitor-pane`, PR, merge, `node scripts/deploy.mjs` (the board image ships the plugin
folder for `awm init`; no DB migration), plugin version bump, `/reload-plugins` note in the handoff.
