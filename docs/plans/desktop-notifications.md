# Plan: desktop-notifications

Browser notifications (Notification API) for `blocked`, `needs_input`, `done` and agent registered; per-event toggles in localStorage; optional sound.

## 1. Problem

The UI learns about changes only through `ServerEvent`s (`packages/shared/src/index.ts`), which carry ids only: `{type, projectId, taskId?, subtaskId?}`. `useLiveUpdates.ts` turns them into query invalidations and discards them, so a user who is in another window never learns that an agent got `blocked` or finished. Even if the web wanted to notify, the event does not say *what* changed (status, agent, title), and `EventBus` dedupe in `services/context.ts` (`eventKey`) collapses several `activity.added` for one task into one. `needs_input` does not exist yet (`Status` = `todo|in_progress|done|blocked`; no `ask_human`).

## 2. Scope

| In | Out (non-goals) |
|---|---|
| Notify on: task -> `blocked`, subtask -> `blocked`, task -> `done`, agent registered | Push when no AWM tab is open (needs Service Worker + Web Push) |
| Enrich `activity.added` SSE event with a small `activity` hint (type, id, status, titles, agentName) | Subtask `done` notifications (too noisy; open question) |
| Per-kind toggles + "only when tab is in background" + sound toggle, stored in `localStorage` (`awm.notifications.v1`) | Server-side storage of preferences, per-project filters, quiet hours |
| Settings popover (bell button in header), permission request, Test button | Mobile/Android notifications (need `ServiceWorkerRegistration.showNotification`; belongs to `ui-polish` PWA) |
| Click on a notification focuses the tab and navigates to the task | `needs_input` rule (see section 9 + Q1); only the rules table is made ready for it |
| Short WebAudio beep, no audio asset | Custom sounds, volume slider |

No MCP tool, no REST endpoint, no DB change.

## 3. Data model

| Layer | Change |
|---|---|
| DB / Drizzle | None. No migration, no backfill. |
| `shared` zod | Add `ActivityHintSchema = z.object({ id: Id, type: ActivityTypeSchema, status: StatusSchema.optional(), title: z.string().max(120).optional(), subtaskTitle: z.string().max(120).optional(), agentName: z.string().nullable() })`. Extend `ServerEventSchema` with `activity: ActivityHintSchema.optional()`. Only set on `activity.added` and only for `task.status_changed`, `subtask.status_changed`, `agent.registered` (others emit exactly as today). Export `ActivityHint` type. |
| Web local prefs (not a contract; plain TS in `web/src/lib/notify.ts`, validated by hand, no new dep) | `NotificationPrefs = { enabled: boolean; onlyWhenHidden: boolean; sound: boolean; kinds: { blocked: boolean; done: boolean; agentRegistered: boolean } }`. Defaults: `enabled:false, onlyWhenHidden:true, sound:false, kinds all true`. Stored as JSON under `awm.notifications.v1`; unknown/invalid JSON -> defaults; unknown keys dropped, missing keys defaulted (forward compatible when `needsInput` is added). |

Truncation: titles cut to 120 chars server-side (SSE messages stay tiny; notes text is never put in events).

## 4. Services

| Item | Change |
|---|---|
| `activity.record(input)` (`services/activity.ts`) | After insert, build `hint` only when `row.type` is one of the three types above: `status` = `payload.to` (status types); `title` = task title (select `tasks.title` by `taskId`; a task row always exists for status changes); `subtaskTitle` = subtask title (select by `subtaskId`); `agentName` = `row.agentName`; `id` = `row.id`. Emit `{type:'activity.added', projectId, taskId?, subtaskId?, activity: hint}`. Also add `subtaskId` to every `activity.added` emit when the row has one (currently omitted; web invalidation ignores it). |
| `createContext` (`services/context.ts`) | `eventKey` must include `activity.id` when present, otherwise N status changes on one task in one transaction (e.g. `sync_subtasks`, task `done` + subtask changes) dedupe to one event and notifications are lost. Events without `activity` keep today's key. |
| Invariants | Hint is derived from the row just written inside the same `ctx.mutate`; events still publish only after commit and are dropped on rollback (already guaranteed by `ctx`). No extra writes, 1-2 indexed selects per relevant activity. |
| Concurrency | None new; reads happen inside the caller's IMMEDIATE transaction. |
| Activity types | No new types, no payload changes. |
| Bus events | `activity.added` gains optional `activity` field (backward compatible; old web ignores it). |

## 5. MCP tools

No change to tools, args or results. The CLAUDE.md block (`packages/server/src/cli/claude-md-block.ts`) and `awm init` are untouched. Agents are unaware of notifications.

| Tool | Change |
|---|---|
| all | none |

## 6. REST & SSE

| Item | Change |
|---|---|
| REST endpoints | None. |
| SSE | `event: change` data for `activity.added` may now contain `"activity":{"id","type","status?","title?","subtaskTitle?","agentName"}`. Example: `{"type":"activity.added","projectId":"p1","taskId":"t1","activity":{"id":"a9","type":"task.status_changed","status":"blocked","title":"Fix login","agentName":"claude-code"}}`. |
| Dedupe note | Events carrying `activity` are never merged with each other (key includes `activity.id`). |
| Web invalidation mapping | Unchanged (`activity.added` -> `['task', taskId]`, `['activity', projectId]`). Notifications are a second, independent consumer of the same parsed event. |
| `docs/CONTRACT.md` | Update the SSE section (new optional `activity` field, which activity types carry it, dedupe rule) and mention `subtaskId` on `activity.added`. |

## 7. Claude Code plugin

No plugin impact. (Plugin uses MCP tools and REST only; it never reads `/api/events`. No version bump, no hook/skill/README/test changes.)

## 8. Web UI

| Piece | Detail |
|---|---|
| `lib/notify.ts` (pure, no React) | `loadPrefs()/savePrefs()`; `classify(ev: ServerEvent): {kind, title, body, tag, url} \| null` driven by a rules table keyed on `(activity.type, activity.status)`: `task.status_changed:blocked` -> kind `blocked` "Task blocked"; `subtask.status_changed:blocked` -> `blocked` "Subtask blocked"; `task.status_changed:done` -> `done` "Task done"; `agent.registered` -> `agentRegistered`. Body = `<title>` (+ ` / <subtaskTitle>`) + ` - <agentName>`. `url` = `/projects/:projectId/tasks/:taskId`. `tag` = `awm-<activity.id>` so two open tabs show one notification (same-tag replace). Returns null if `agentName == null` (change made in the UI by the user themselves). |
| `hooks/useLiveUpdates.ts` | Add a tiny subscriber set: `subscribeLiveEvents(fn)`; the `change` handler calls subscribers with the parsed event after `invalidateForEvent`. No React state added. |
| `hooks/useNotifications.ts` | `useNotificationPrefs()` via `useSyncExternalStore` over localStorage (+ `storage` event for cross-tab sync). `useNotifier()` mounted once in `Layout` (inside the Router, so `useNavigate` works): subscribes to live events; checks `prefs.enabled`, `Notification.permission === 'granted'`, kind toggle, `onlyWhenHidden` (`document.visibilityState === 'hidden' \|\| !document.hasFocus()`); coalesces same `(kind, taskId)` within 500 ms into one notification "N subtasks blocked" (sync bursts); shows `new Notification(title,{body,tag})`; `onclick` -> `window.focus(); navigate(url); n.close()`; plays beep if `prefs.sound`. All wrapped in try/catch (never breaks the SSE handler). |
| `components/NotificationSettings.tsx` | Bell button in the `Layout` header next to `ConnectionIndicator`; opens existing `Modal`. Contents: master switch (turning on calls `Notification.requestPermission()` from the click); checkboxes Blocked, Done, Agent registered; "Only when this tab is in the background"; "Play sound"; Test button (fires a sample notification + beep, bypasses background rule). Status line from permission: `denied` -> "Blocked by the browser; allow notifications for this site in browser settings"; `Notification` undefined or `!isSecureContext` -> "Notifications need localhost or HTTPS" and controls disabled. Bell shows a slash icon when disabled/denied. |
| Sound | `lib/sound.ts`: one `AudioContext`, 880 Hz sine, 150 ms, gain 0.1 with quick fade. Context created/resumed on the settings click (autoplay policy). If suspended, silently skip. |
| UX notes | Controls are native checkboxes (keyboard/screen reader ok); `aria-label` on bell; no toast fallback when permission is denied (non-goal). Style with existing `btn`, `card`, `mutedText` from `lib/ui.ts`. |

## 9. Status rules / edge cases

| Case | Behaviour |
|---|---|
| Task -> `blocked` / `done` by agent | Notify (if toggled). |
| Subtask -> `blocked` by agent | Notify as "Subtask blocked". Subtask `done`: never. |
| Auto-promotion `todo -> in_progress` | Not a notified kind. |
| Task `done` with open subtasks | Notify normally (UI warning badge already exists). |
| UI-originated change (`agentName = null`) | Suppressed: user caused it. Test button is the only exception. |
| REST with `x-awm-agent-id` (hooks) | Counts as agent change -> notified. |
| `sync_subtasks` burst (many blocked) | Server emits one event each; web coalesces within 500 ms per `(kind, taskId)`. |
| Task/subtask deleted | `*.deleted` carries no hint -> no notification. A `blocked` event for a task deleted before the browser handles it still notifies; click lands on the 404 EmptyState (acceptable). |
| Agent registered | Fires on every `register_agent` call, including re-registration of an existing agent name (service records `agent.registered` each time). Acceptable; Q3. |
| SSE reconnect | No replay in the bus, so no flood after reconnect. First connect never notifies (`hello` is not a change). |
| Agent disappears | No event, no notification (stale handling belongs to `heartbeat-auto-release`). |
| `needs_input` | Status/tool do not exist. When `needs-input` lands: add `needs_input` to `Status`, one row in the rules table, one key in `kinds`, one checkbox. No other change (hint carries `status` generically). |
| Multiple tabs | Same `tag` -> one visible notification per browser (best effort); prefs sync via `storage` event. |

## 10. Tests

Server (vitest, existing files):

| Test | File |
|---|---|
| `activity.added` for `task.status_changed` carries hint `{id,type,status:'blocked',title,agentName}` | `services/services.test.ts` |
| `subtask.status_changed` hint includes `subtaskTitle` and `subtaskId` on the event | `services/services.test.ts` |
| `agent.registered` hint has `agentName`, no `taskId` | `services/services.test.ts` |
| UI-originated status change -> hint `agentName: null` | `services/services.test.ts` |
| other activity types (`task.updated`, `note.added`) emit without `activity` | `services/services.test.ts` |
| two status changes on one task in one `mutate` -> two `activity.added` events (dedupe fix) | `services/services.test.ts` |
| rolled-back transaction emits no hinted event | `services/services.test.ts` |
| SSE stream delivers `change` JSON that parses with `ServerEventSchema` incl. `activity` | `http/app.test.ts` |
| `sync_subtasks` over MCP with 3 blocked items -> 3 hinted events | `mcp/mcp.test.ts` |
| Update any existing assertions on exact `activity.added` shape (now may include `subtaskId`) | existing tests |

Web: no test runner exists (`"test": "echo no tests in web"`). Add `vitest` to `packages/web` for the pure `lib/notify.ts` only (S): `classify` rules table (blocked/done/registered/ui-originated/unknown), `loadPrefs` defaults and corrupted JSON, coalescing helper. Fallback if maintainer declines (Q4): move `classify` to `packages/shared` and test it from server tests.

Manual UI checklist:

- [ ] Fresh profile: bell shows off; enabling prompts for permission; deny -> help text, controls stay off.
- [ ] Grant; background the tab; agent sets task `blocked` -> notification with title, body, agent; click focuses tab and opens the task.
- [ ] Same for task `done`, subtask `blocked`, new agent registration; each toggle off silences only its kind.
- [ ] Foreground tab with "only when background" on: no notification; off: notification shown.
- [ ] Change status from the UI itself: no notification.
- [ ] Sound on/off, Test button works; no error in console before any click (autoplay policy).
- [ ] `sync_subtasks` blocking 5 items -> one coalesced notification.
- [ ] Two tabs: one notification, toggles sync via `storage`.
- [ ] Open via `http://<LAN-ip>:4000`: controls disabled with "needs localhost or HTTPS".
- [ ] Reload page: prefs persist; corrupted localStorage value falls back to defaults.

## 11. Implementation steps

| # | Step | Size |
|---|---|---|
| 1 | shared: `ActivityHintSchema`, extend `ServerEventSchema`, export type | S |
| 2 | server: `context.ts` `eventKey` includes `activity.id` (+ test) | S |
| 3 | server: `activity.record` builds hint + emits `subtaskId`; fix existing tests (+ new service tests) | M |
| 4 | server: SSE + MCP tests for hinted events | S |
| 5 | web: `lib/notify.ts` (prefs store, `classify`, coalesce) + vitest setup + unit tests | M |
| 6 | web: `lib/sound.ts`; `subscribeLiveEvents` in `useLiveUpdates.ts` | S |
| 7 | web: `useNotifications.ts` (`useNotificationPrefs`, `useNotifier` mounted in `Layout`) | M |
| 8 | web: `NotificationSettings.tsx` + bell in header, permission/secure-context states | M |
| 9 | docs: CONTRACT.md (SSE section), README one-liner under UI features; `pnpm build && pnpm test && pnpm typecheck`; manual checklist | S |

(Section 7 of the master prompt: plugin untouched, so no plugin step.)

## 12. Open questions

| # | Question | Proposed default |
|---|---|---|
| Q1 | `needs_input` does not exist yet. Ship without it, or wait for `needs-input`? | Ship now without it; rules table makes adding it a 3-line change when that feature lands. |
| Q2 | Notify for subtask `done`? | No (noise). Task `done` only. |
| Q3 | `agent.registered` fires on every `register_agent` incl. re-registration of an existing name. Notify only for first registration (needs a flag in the hint, e.g. from `existing == null`)? | Notify only for new agents: add `isNew` to the hint (S, server). Otherwise every Claude session start pings. |
| Q4 | Add vitest to `packages/web` for the pure logic, or put `classify` into `shared`? | Add vitest to web (pure files only). |
| Q5 | Suppress notifications for changes made from the UI (`agentName = null`)? | Yes. |
| Q6 | Default for "only when tab is in the background"? | On. |
| Q7 | Notifications when the UI is opened over plain HTTP on the LAN (not a secure context) are impossible; accept and disable, or wait for the `ui-polish` PWA/HTTPS work? | Accept; show explanatory text. |
| Q8 | Include project name in the body (needs a lookup from the cached `['projects']` query)? | Yes if cached, otherwise omit; no extra fetch. |

## 13. Implementation notes (2026-10-08)

Adjusted to the codebase at implementation time:

- `needs-input` landed as a separate `questions` table (not a status), so "needs input" = the `question.asked` activity (hint carries the clipped `question` text) -> kind `needsInput`; `Status` is unchanged.
- Hint fields: `id`, `type`, `agentName`, `from` / `status`, `title`, `subtaskTitle`, `question`, `isNew` (Q3 default: `agent.registered` notifies only when `isNew`). Hinted types are `HINTED_ACTIVITY_TYPES` in shared: the three planned ones plus `question.asked`, `task.orphaned`, `agent.stale`; kinds `orphaned` / `agentStale` default off.
- `activity.record(input, { isNew })` builds the hint; `agents.register` passes `isNew: !existing`.
- Rows created directly in a status (a task created `blocked`, a `sync_subtasks` item created `blocked`) record no `*.status_changed`, so they do not notify.
- Q8: the project name comes from the cached `['projects']` query when present.
- Web tests: `lib/notify.test.ts` (vitest, node env) covers rules, prefs, gate and coalescing.
