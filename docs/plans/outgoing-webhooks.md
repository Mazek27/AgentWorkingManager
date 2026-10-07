# Plan: outgoing-webhooks

> **outgoing-webhooks** — Per-project webhooks: POST JSON on selected event types
> (`task.status_changed`, `note.added`, ...). Retry policy, secret header, UI to manage them.
> Example targets: Slack, Discord, ntfy.

**Key decisions**

| Decision | Choice | Why |
|---|---|---|
| Event source | The activity log. Webhook event types = `ActivityType`s (`task.status_changed`, `note.added`, ...). | `activity.record` is already the single choke point for every domain change, with actor + payload. No second taxonomy. |
| Delivery model | Transactional outbox: `webhook_deliveries` rows inserted in the same SQLite transaction as the activity row; an async dispatcher sends them after commit. | Rolled-back changes never fire; pending deliveries survive restarts; retries need durable state anyway. |
| Who configures | REST/UI only. **No MCP tools.** | An agent (or a prompt injection) must not be able to point the board's data at an arbitrary URL. |
| SSRF | Pinned DNS lookup in `node:http(s)` + `net.BlockList`; private/loopback blocked unless `AWM_WEBHOOK_ALLOW_PRIVATE=1`; link-local/metadata always blocked; no redirects. | Global `fetch` has no lookup hook without `undici` (not a dep); `lookup` option validates the address actually connected to (no rebinding window). |
| Target formats | `json` (AWM envelope), `slack` (`{text}`), `discord` (`{content}`), `ntfy` (text/plain + `Title`/`Click`/`Tags` headers). | Slack/Discord/ntfy reject a generic JSON body; formatting is a pure function at send time. |
| Secrets | Optional HMAC signing `secret` + up to 5 custom headers (e.g. ntfy `Authorization`). Write-only over the API; URL returned masked. Stored plaintext in SQLite (like everything else). | Slack/Discord URLs are themselves secrets. Encryption at rest without a key store adds no real protection on a local single-user DB. |

## 1. Problem

AWM can only tell a human about changes through the open browser tab: `activity.record`
(`packages/server/src/services/activity.ts`) writes the row and emits `activity.added` on the in-process
`EventBus` (`src/events.ts`), whose only consumer is the SSE stream (`src/http/sse.ts`). Nothing leaves the
machine, so a user away from the UI does not learn that an agent finished (`task.status_changed` → `done`) or
got `blocked`, and there is no way to feed AWM events into Slack/Discord/ntfy or another tool. There is also
no outbound-HTTP code, so no SSRF policy, retry, or delivery record exists anywhere.

## 2. Scope

**In**
- Per-project webhooks: name, URL, format, subscribed event types, optional `toStatuses` filter for `*.status_changed`, optional signing secret, optional custom headers, enabled flag.
- Durable outbox + background dispatcher (in the `serve` process): retries with exponential backoff + jitter, `Retry-After` on 429, per-webhook serial delivery, global concurrency 4, lease-based crash recovery.
- Delivery log per webhook (status, attempts, HTTP code, short response snippet, error, duration, next retry), manual retry, "Send test".
- Auto-disable after 10 consecutive failed deliveries (activity `webhook.disabled`).
- SSRF guard (static check at save, pinned-DNS check at send), no redirects, 10 s timeout, 1 KiB response read cap.
- REST CRUD + SSE `webhook.changed`; Webhooks page in the web UI; CONTRACT + README.

**Out (non-goals)**
- MCP tools for webhooks; any CLAUDE.md protocol change.
- Incoming webhooks / two-way integrations (Slack slash commands etc.).
- Batching/digests ("5 subtasks done") and per-event templates; quiet hours.
- Global (cross-project) webhooks; webhooks on non-activity events (`agent.changed` heartbeats).
- Encryption of secrets at rest; OAuth targets (Slack apps), email/SMS.
- Replay of activity that happened before a webhook was created.
- HTTP(S) proxy support (`HTTPS_PROXY` is ignored by `node:https`).

## 3. Data model

**shared (`packages/shared/src/index.ts`)**

| Item | Definition |
|---|---|
| `ACTIVITY_TYPES` | + `'webhook.created' \| 'webhook.updated' \| 'webhook.deleted' \| 'webhook.disabled'` (config audit trail; project-level, `taskId = null`). |
| `WEBHOOK_EVENT_TYPES` | `ACTIVITY_TYPES` minus `webhook.*` (subscribable). `WebhookEventTypeSchema = z.enum(WEBHOOK_EVENT_TYPES)`. |
| `WEBHOOK_FORMATS` | `['json','slack','discord','ntfy']`; `WebhookFormatSchema`. |
| `DELIVERY_STATUSES` | `['pending','sending','success','failed']`; `DeliveryStatusSchema`. |
| `WebhookSchema` (API shape) | `{ id, projectId, name, urlDisplay, urlHost, format, events: WebhookEventType[], toStatuses: Status[] \| null, enabled: boolean, hasSecret: boolean, headerNames: string[], consecutiveFailures: int, disabledReason: string \| null, lastDelivery: { status, at, responseStatus: int \| null } \| null, createdAt, updatedAt }`. Never contains full URL, secret or header values. |
| `WebhookDeliverySchema` | `{ id, webhookId, projectId, activityId: Id \| null, event: WebhookEventType \| 'ping', status: DeliveryStatus, attempts: int, nextAttemptAt: ts \| null, lastAttemptAt: ts \| null, responseStatus: int \| null, responseSnippet: string \| null, error: string \| null, durationMs: int \| null, createdAt, updatedAt }`. `WebhookDeliveryDetailSchema` = + `envelope: WebhookEnvelope`. |
| `WebhookEnvelopeSchema` (body of `json` format; contract for receivers) | `{ version: 1, event, activityId: Id \| null, occurredAt: ts, project: {id, name}, task: {id, title, status: Status \| null} \| null, subtask: {id, title, status: Status \| null} \| null, agent: {id, name} \| null, data: Record<string, unknown>, url: string \| null }`. `data` = activity payload, strings truncated to 4000 chars. |
| `CreateWebhookInput` | `name: z.string().trim().min(1).max(100)`, `url: z.url({ protocol: /^https?$/ }).max(2000)`, `format: WebhookFormatSchema.default('json')`, `events: z.array(WebhookEventTypeSchema).min(1).max(WEBHOOK_EVENT_TYPES.length)` (deduped), `toStatuses: z.array(StatusSchema).min(1).max(4).nullable().optional()`, `secret: z.string().min(16).max(256).optional()`, `headers: z.record(HeaderName, HeaderValue).optional()` (max 5 keys; name `/^[A-Za-z0-9-]{1,64}$/`, not in `host, content-length, content-type, connection, transfer-encoding, user-agent, x-awm-*`; value max 1000, no CR/LF), `enabled: z.boolean().optional()`. |
| `UpdateWebhookInput` | All of the above optional; `secret: ...nullable()` (`null` clears), `headers: ...nullable()` (replaces whole map; `null` clears). |
| `ListDeliveriesQuery` | `{ limit: 1..200 = 50, status?: DeliveryStatus }`. |
| `ServerEventSchema` | `type` + `'webhook.changed'`; + `webhookId: Id.optional()`. |

**DB — migration `0001_webhooks`** (next free id at implementation time; other plans also claim `0001_*`). Mirror in `db/schema.ts`. `activity.type` has no CHECK in DDL → new activity types need no rebuild.

```sql
CREATE TABLE IF NOT EXISTS webhooks (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  format TEXT NOT NULL DEFAULT 'json' CHECK (format IN ('json','slack','discord','ntfy')),
  events TEXT NOT NULL,              -- JSON string[]
  to_statuses TEXT,                  -- JSON Status[] | NULL
  secret TEXT,
  headers TEXT,                      -- JSON Record<string,string> | NULL
  enabled INTEGER NOT NULL DEFAULT 1,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  disabled_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS webhooks_project_idx ON webhooks(project_id);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id TEXT PRIMARY KEY NOT NULL,
  webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  activity_id TEXT,                  -- NULL for 'ping'
  event TEXT NOT NULL,
  envelope TEXT NOT NULL,            -- JSON WebhookEnvelope (<= 64 KiB)
  status TEXT NOT NULL CHECK (status IN ('pending','sending','success','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  lease_until TEXT,
  last_attempt_at TEXT,
  response_status INTEGER,
  response_snippet TEXT,             -- <= 512 chars
  error TEXT,                        -- <= 500 chars
  duration_ms INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS webhook_deliveries_due_idx ON webhook_deliveries(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS webhook_deliveries_hook_idx ON webhook_deliveries(webhook_id, created_at);
```

Backfill: none (new tables). Existing DBs migrate in the existing IMMEDIATE migration tx. The envelope (not the rendered body) is stored, so format/URL/secret edits apply to pending deliveries.

## 4. Services

New `services/webhooks.ts` (sync, DB only) + `webhooks/` folder for I/O: `dispatcher.ts`, `send.ts`, `ssrf.ts`, `format.ts`, `envelope.ts`.

| Function | Signature | Notes |
|---|---|---|
| `activity.onRecorded` (new) | `(fn: (row: Activity) => void) => void` | `record()` calls hooks after insert, inside the caller's transaction. |
| `webhooks.list` | `(projectId) => Webhook[]` | `NotFoundError` for unknown project. `lastDelivery` via one grouped query. |
| `webhooks.mustGet` | `(id) => Webhook` | |
| `webhooks.create` | `(projectId, input: CreateWebhookInput, actor?) => Webhook` | `ctx.mutate`. `assertStaticUrlAllowed(url)` (see SSRF) → new domain error `InvalidInputError` (`errors.ts`, mapped to 400 in `http/errors.ts`; services must not import the HTTP `ValidationError`). Max 20 per project → `ConflictError`. Activity `webhook.created {name, host, events, format}`. Emit `webhook.changed`. |
| `webhooks.update` | `(id, input: UpdateWebhookInput, actor?) => Webhook` | Re-enabling resets `consecutive_failures=0`, `disabled_reason=NULL`. Disabling cancels pending deliveries (`failed`, `error='cancelled: webhook disabled'`). Activity `webhook.updated {changed: string[]}` (field names only; `url`/`secret`/`headers` appear as names, never values). No-op update → no activity. |
| `webhooks.delete` | `(id, actor?) => void` | Cascade deletes deliveries. Activity `webhook.deleted {name, host}`. |
| `webhooks.enqueueForActivity` | `(row: Activity) => void` (registered via `activity.onRecorded`) | Skips `webhook.*` types. Selects enabled webhooks of `row.projectId` whose `events` contains `row.type` and, for `*.status_changed`, whose `toStatuses` is null or contains `payload.to`. Builds envelope once (`envelope.ts`: reads project, task, subtask rows; for `*.deleted` uses `payload.title`, `status: null`), inserts one `pending` row per webhook (`next_attempt_at = now`). Runs in a **nested `ctx.mutate` (savepoint) inside try/catch**: any failure is logged and rolled back to the savepoint, never fails the agent's write. Emits `webhook.changed` per webhook. If the webhook already has ≥ 500 `pending` rows, insert as `failed` with `error='queue full'`. |
| `webhooks.enqueueTest` | `(id) => WebhookDelivery` | `event='ping'`, envelope with `data: {message: 'AWM test'}`; works when disabled (test only). |
| `webhooks.listDeliveries` | `(webhookId, q: ListDeliveriesQuery) => WebhookDelivery[]` | Newest first (`created_at DESC, rowid DESC`). |
| `webhooks.getDelivery` | `(id) => WebhookDeliveryDetail` | |
| `webhooks.retryDelivery` | `(id) => WebhookDelivery` | Only `failed` → `pending`, `attempts=0`, `next_attempt_at=now`; else `ConflictError`. Webhook disabled → `ConflictError('webhook disabled')`. |
| `webhooks.claimDue` | `(now, limit, leaseMs) => DeliveryJob[]` | Internal. One `ctx.mutate`: `UPDATE ... SET status='sending', lease_until=now+lease WHERE id IN (SELECT d.id FROM webhook_deliveries d JOIN webhooks w ... WHERE d.status='pending' AND d.next_attempt_at<=now AND w.enabled=1 AND NOT EXISTS (sending row of same webhook) ORDER BY d.next_attempt_at, d.rowid LIMIT ?) RETURNING`, at most 1 row per webhook. `DeliveryJob` = delivery + webhook `url, format, secret, headers`. No events emitted. |
| `webhooks.recordAttempt` | `(id, r: AttemptResult) => void` | Internal; `r = {ok, responseStatus?, snippet?, error?, durationMs, retryAfterMs?, retryable}`. `attempts++`. ok → `success`, webhook `consecutive_failures=0`. Retryable and `attempts < 6` → `pending`, `next_attempt_at = now + backoff`. Else → `failed`, `consecutive_failures++`; reaching 10 → `enabled=0`, `disabled_reason='10 consecutive failed deliveries'`, cancel pending, activity `webhook.disabled {reason}` (`agentId=null`). Unknown id (webhook deleted mid-flight) → silently ignored. Emits `webhook.changed`. |
| `webhooks.recoverExpiredLeases` | `(now) => number` | `sending` with `lease_until < now` → `pending` (counts as an attempt? no: attempts unchanged). Called on dispatcher start and every tick. |
| `webhooks.prune` | `(now) => number` | Delete `success`/`failed` rows older than 7 days, and beyond the newest 200 per webhook. Hourly. |

**Dispatcher (`webhooks/dispatcher.ts`)** — `createWebhookDispatcher(services, bus, opts: { allowPrivate, selfPort, concurrency=4, timeoutMs=10_000, send?: SendFn, now?: () => Date })` → `{ start(), stop(): Promise<void>, kick(), deliverNow(deliveryId): Promise<WebhookDelivery> }`.
- Started in `startServer` (not in `createServices` / `createApp`, so tests and `awm migrate` never send HTTP). `stop()` in `close()` before `sqlite.close()`: stops claiming, aborts in-flight (leases expire → resent next start; at-least-once).
- Wakes on `bus` `activity.added` (debounced `setImmediate`) and on a timer set to the earliest `next_attempt_at` (capped 30 s, so rows written by another process are picked up).
- Network I/O never inside a transaction: `claimDue` (tx) → `send` (async) → `recordAttempt` (tx).

**Backoff** (attempt n failed → wait): 10 s, 30 s, 2 min, 10 min, 30 min (± 20 % jitter); max 6 attempts (~43 min). `429`/`503` with `Retry-After` → that value, clamped to [1 s, 30 min].

| Outcome | Retry? |
|---|---|
| 2xx | success |
| network error, timeout, 408, 425, 429, 5xx | yes |
| 3xx | no (`error='redirect not followed'`) |
| other 4xx | no |
| SSRF block / invalid header | no |

**Send (`webhooks/send.ts`)** — `node:http`/`node:https` `request({ method:'POST', lookup: guardedLookup, agent: false, timeout })`; headers: `Content-Type`, `User-Agent: AWM-Webhook/<version>`, `X-AWM-Event`, `X-AWM-Delivery: <deliveryId>` (receiver dedupe), `X-AWM-Timestamp: <unix s>`, `X-AWM-Signature: sha256=<hex HMAC-SHA256(secret, "<timestamp>.<body>")>` when secret set, then custom headers. Read ≤ 1 KiB of response (store ≤ 512 chars), then destroy. Hard deadline = `timeoutMs` (connect + response).

**SSRF (`webhooks/ssrf.ts`)** — `net.BlockList`:
- Always blocked: `0.0.0.0/8`, `169.254.0.0/16` (cloud metadata), `224.0.0.0/4`, `240.0.0.0/4`, `255.255.255.255`, `::/128`, `fe80::/10`, `ff00::/8`; IPv4-mapped/NAT64 (`::ffff:0:0/96`, `64:ff9b::/96`) checked against the embedded IPv4.
- Blocked unless `AWM_WEBHOOK_ALLOW_PRIVATE=1`: `127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `198.18.0.0/15`, `::1`, `fc00::/7`, hostname `localhost`.
- Always blocked even with allow-private: loopback + AWM's own port (prevents a webhook driving `/api` → activity → webhook loops).
- `assertStaticUrlAllowed(url)` at create/update: http/https only, no userinfo, IP-literal hosts checked; hostnames accepted (resolved at send).
- `guardedLookup(host, opts, cb)`: `dns.lookup(host, {all:true})`; if **any** address is blocked → error `blocked address <ip>`; else connect to the first allowed. IP-literal hosts are checked before `request()` (Node skips `lookup` for literals). Redirects never followed (node:http default).

**Activity types + payloads**

| Type | Payload | taskId |
|---|---|---|
| `webhook.created` | `{name, host, events, format}` | null |
| `webhook.updated` | `{changed: string[]}` | null |
| `webhook.deleted` | `{name, host}` | null |
| `webhook.disabled` | `{name, reason}` (agentId null) | null |

Delivery state transitions write **no activity** (operational bookkeeping; would flood the log and could recurse). Documented as a deliberate exception in CONTRACT.

**Bus events**: `webhook.changed {projectId, webhookId}` on config CRUD, enqueue, attempt result, auto-disable. `context.ts` `eventKey` must include `webhookId` so per-webhook events in one tx are not merged.

**Envelope link**: `createServices(db, bus, { publicUrl })`; `publicUrl = AWM_PUBLIC_URL ?? server url` (`startServer`). `url = <publicUrl>/projects/<projectId>/tasks/<taskId>` (project URL when no task).

**Formats (`webhooks/format.ts`, pure)** — `render(format, env): { contentType, body, headers }`, one-line summary `"<project>: <agent|UI> <verb> <task title>"` (e.g. `awm: claude-code task "Fix login" in_progress → done`):
- `json`: envelope.
- `slack`: `{ text }`, mrkdwn escaped (`& < >`), link `<url|title>`.
- `discord`: `{ content, allowed_mentions: { parse: [] } }` (no `@everyone` injection via titles); content ≤ 2000 chars.
- `ntfy`: `text/plain` summary (+ note text ≤ 500); headers `Title` (ASCII-sanitized), `Tags` (`white_check_mark`/`warning`/`memo`), `Click: url`.

## 5. MCP tools

No change. Deliberately no webhook tools (config is a human/UI concern; prevents agent-driven exfiltration). CLAUDE.md agent-protocol block (`packages/server/src/cli/claude-md-block.ts`) unchanged; `awm init` untouched.

| Tool | Change |
|---|---|
| all | none (existing tools now also trigger deliveries through `activity.record`; results unchanged) |

## 6. REST & SSE

| Method | Path | Body / query | Returns | Errors |
|---|---|---|---|---|
| GET | `/api/projects/:id/webhooks` | — | `Webhook[]` (by `createdAt`) | 404 project |
| POST | `/api/projects/:id/webhooks` | `CreateWebhookInput` | `Webhook` (201) | 400 validation / blocked URL, 404, 409 limit |
| GET | `/api/webhooks/:id` | — | `Webhook` | 404 |
| PATCH | `/api/webhooks/:id` | `UpdateWebhookInput` | `Webhook` | 400, 404 |
| DELETE | `/api/webhooks/:id` | — | 204 | 404 |
| POST | `/api/webhooks/:id/test` | — | `WebhookDelivery` after the first attempt (waits ≤ timeout + 1 s; returns `pending` if the dispatcher is not running) | 404 |
| GET | `/api/webhooks/:id/deliveries` | `?limit=50&status=` | `WebhookDelivery[]` newest first | 400, 404 |
| GET | `/api/webhook-deliveries/:id` | — | `WebhookDeliveryDetail` | 404 |
| POST | `/api/webhook-deliveries/:id/retry` | — | `WebhookDelivery` | 404, 409 not failed / webhook disabled |

- `createApp` gets optional `dispatcher` (for `/test` `deliverNow`); routes in `http/routes/webhooks.ts`, mounted at `/webhooks` and `/webhook-deliveries`; project sub-routes in `projects.ts`. Actor from `x-awm-agent-id` as elsewhere.
- Existing host/origin guards apply (POST from foreign origins → 403).
- `urlDisplay` = `scheme://host[:port]/` + first path segment + `/…` + last 4 chars (e.g. `https://hooks.slack.com/services/…a9Xz`).

**SSE**: new `ServerEvent` `{"type":"webhook.changed","projectId":"p1","webhookId":"w1"}`.

| Event | Web invalidation |
|---|---|
| `webhook.changed` | `['webhooks', projectId]`, `['webhook', webhookId]`, `['webhookDeliveries', webhookId]` |
| `activity.added` (webhook.* types) | unchanged mapping (`['activity', projectId]`) |

`docs/CONTRACT.md`: REST rows, SSE type, activity payloads, "Webhooks" section (envelope v1, headers, signature verification recipe, retry table, at-least-once + `X-AWM-Delivery` dedupe, SSRF policy, no-activity-for-deliveries exception).

## 7. Claude Code plugin

No plugin impact. (No MCP tool/result change; hooks use existing REST endpoints only. No version bump; `capture-state.mjs`, `session-start.mjs`, skills, README, tests, `hooks.json`, `.mcp.json` untouched.)

## 8. Web UI

| Piece | Detail |
|---|---|
| Route | `/projects/:projectId/webhooks` → `pages/WebhooksPage.tsx`; "Webhooks" button in `ProjectPage` header. |
| `api/keys.ts`, `api/queries.ts` | `webhooks(projectId)`, `webhook(id)`, `webhookDeliveries(id)`; hooks `useWebhooks`, `useWebhookDeliveries`, `useCreateWebhook`, `useUpdateWebhook`, `useDeleteWebhook`, `useTestWebhook`, `useRetryDelivery`. `api/invalidate.ts`: `webhook.changed` case. |
| `WebhooksPage` | List of `WebhookRow`: name, format badge, `urlDisplay`, event count, enabled switch, last delivery chip (success/failed/pending + HTTP code + relative time), red "Disabled: 10 consecutive failures" banner with Re-enable. Empty state with "Add webhook". |
| `components/WebhookForm.tsx` (in `Modal`) | Name; URL (on edit: masked + "Replace URL" field, blank = keep); format select with presets (choosing Slack/Discord/ntfy pre-selects `task.status_changed` + `toStatuses: [done, blocked]`); events as grouped checkboxes (Task / Subtask / Notes / Project / Agent); `toStatuses` chips (shown when a `*.status_changed` is selected); secret (write-only: "set / replace / clear", generate button → random 32 chars shown once); headers key/value rows (max 5, values write-only). Server 400 details shown inline. |
| `components/DeliveryLog.tsx` | Expandable under a row: last 50 deliveries table (time, event, status, attempts, HTTP, duration, error/snippet, next retry). "Retry" on `failed`; click row → envelope JSON in a `<pre>` (`GET /api/webhook-deliveries/:id`). Status filter select. |
| Actions | "Send test" (spinner until result, toast-like inline result), Delete with `confirm()`. |
| `ActivityTimeline` | Labels for `webhook.created/updated/deleted/disabled` (switch is exhaustive over `ActivityType`, TS forces it). |
| UX | Keyboard: form is a native `<form>` (Enter submits, Esc closes `Modal`). No secrets ever rendered after save. |

## 9. Status rules / edge cases

| Case | Behaviour |
|---|---|
| Status rules (`todo/in_progress/done/blocked`) | Unchanged. `toStatuses` filters `*.status_changed` on `payload.to`. |
| Auto-promotion `todo → in_progress` | Records `task.status_changed` → delivered like any other (same actor as the subtask change). |
| `sync_subtasks` / `create_task` with N subtasks | N activity rows → N deliveries per subscribed webhook. Mitigation: `toStatuses`, per-webhook serial sending. Digests out of scope (Q6). |
| UI-originated change (`agentId = null`) | Delivered; envelope `agent: null`, summary says "UI". |
| REST with `x-awm-agent-id` (plugin hooks) | Attributed to the agent. |
| Agent disappears | No effect; name denormalized in the activity row. |
| Task deleted | `task.deleted` delivered with `task: {id, title (from payload), status: null}`; earlier pending deliveries keep their stored envelope. Task URL then 404s in UI (acceptable). |
| Webhook deleted mid-flight | Deliveries cascade; `recordAttempt` on missing id is a no-op. |
| Webhook disabled (manual/auto) | No new enqueues; pending → `failed` (`cancelled: webhook disabled`). Test still allowed. |
| Transaction rollback | Outbox rows roll back with the change → no delivery. Enqueue error → savepoint rollback, domain write commits, error logged. |
| Server crash/restart | `sending` rows with expired lease (30 s) → `pending`; may duplicate → receivers dedupe on `X-AWM-Delivery`. |
| Multiple processes on one DB | Claims are atomic (IMMEDIATE tx + lease); only `serve` runs a dispatcher. |
| DNS rebinding / mixed A records | Lookup pinned; any blocked address in the answer fails the delivery. |
| Webhook to AWM itself | Blocked (own port on loopback) even with allow-private. |
| Target down for hours | 6 attempts (~43 min) per delivery; 10 consecutive failures auto-disable; pending cap 500/webhook. |
| Large note text | Envelope strings ≤ 4000 chars; envelope ≤ 64 KiB; Discord ≤ 2000, ntfy ≤ 500 note chars. |
| Clock | ISO strings from `now()` compare lexicographically (same format). |
| Server bound to 0.0.0.0 | Anyone reaching the port can add webhooks (exfiltration); README security note; ties to `auth-token`. |

## 10. Tests

**Services** (`services/webhooks.test.ts`, `:memory:` DB, no network):
- `create validates URL scheme, userinfo and blocked IP literals`
- `create stores secret/headers but Webhook shape exposes only hasSecret/headerNames/urlDisplay`
- `create enforces 20 per project (ConflictError) and 404 for unknown project`
- `create/update/delete record webhook.* activity without URL or secret values`
- `status change enqueues one pending delivery per matching enabled webhook in the same tx`
- `toStatuses filters task.status_changed and subtask.status_changed by payload.to`
- `disabled webhook and unsubscribed types enqueue nothing; webhook.* types never enqueue`
- `rolled-back mutation leaves no delivery rows`
- `enqueue failure is swallowed and the domain write commits`
- `envelope for task.deleted uses payload title and null status`
- `claimDue returns at most one job per webhook and sets lease; concurrent claim gets none`
- `recordAttempt: success resets consecutiveFailures`
- `recordAttempt: retryable failure schedules backoff; 6th failure marks failed`
- `recordAttempt: Retry-After is honoured and clamped`
- `10 consecutive failures auto-disable, cancel pending and record webhook.disabled`
- `retryDelivery only from failed; 409 otherwise`
- `recoverExpiredLeases returns sending rows to pending`
- `prune keeps newest 200 per webhook and drops >7 days`
- `webhook.changed events are not merged across webhooks in one tx`

**Pure units**: `webhooks/ssrf.test.ts` (`blocks 127.0.0.1, 10/8, 169.254.169.254, ::1, fe80::, ::ffff:10.0.0.1, 64:ff9b::a00:1`; `allowPrivate permits 192.168.1.5 but not 169.254.x or own port`; `guardedLookup rejects mixed public+private answers`), `webhooks/format.test.ts` (`slack escapes <>&`, `discord sets allowed_mentions and truncates to 2000`, `ntfy sanitizes Title to ASCII`, `json equals envelope`), `webhooks/send.test.ts` (`signature = HMAC(secret, ts.body)`, `CR/LF in header values rejected`).

**Dispatcher** (`webhooks/dispatcher.test.ts`, local `http.createServer` on 127.0.0.1 with `allowPrivate: true`, fake `now`): `delivers on activity.added kick`, `retries 500 then succeeds`, `does not follow 302`, `times out slow target`, `serial per webhook, parallel across webhooks`, `stop() aborts in-flight and leaves lease to expire`.

**HTTP** (`http/app.test.ts`): `webhook CRUD round-trip with 400/404/409`, `GET never returns secret or full url`, `test endpoint returns delivery (dispatcher stub)`, `retry endpoint 409 on success delivery`, `foreign Origin POST → 403`, `SSE emits webhook.changed`.

**MCP** (`mcp/mcp.test.ts`): `tool list unchanged (no webhook tools)`, `update_task status over MCP enqueues a delivery attributed to the agent`.

**DB** (`db/db.test.ts`): `0001_webhooks applies on a 0000-only DB with data; FK cascade from webhooks to deliveries`.

**Manual UI checklist**
- [ ] Add ntfy webhook (`https://ntfy.sh/<random-topic>`), Send test → phone notification, log shows success 200.
- [ ] Slack + Discord incoming webhook URLs: agent sets task `done` → message with link; `@everyone` in a title does not ping.
- [ ] `toStatuses=[done, blocked]`: `in_progress` changes not sent.
- [ ] Point at `http://127.0.0.1:9` → save rejected (400) by default; with `AWM_WEBHOOK_ALLOW_PRIVATE=1` saved, delivery fails & retries with backoff visible in the log; Retry button works after fix.
- [ ] Hostname resolving to 10.x (e.g. `10.0.0.1.nip.io`) → delivery failed `blocked address`, no retry.
- [ ] 10 failures → banner + Re-enable; activity timeline shows `webhook.disabled`.
- [ ] Edit form never shows secret/header values/full URL; replace and clear work.
- [ ] Restart server with pending deliveries → they are sent after start.
- [ ] Two tabs: changes appear live via `webhook.changed`.

## 11. Implementation steps

| # | Step | Size |
|---|---|---|
| 1 | shared: activity types, `WEBHOOK_EVENT_TYPES`, formats, delivery statuses, `Webhook*` schemas, envelope, inputs, `ServerEvent` `webhook.changed` + `webhookId` | M |
| 2 | db: migration `0001_webhooks`, Drizzle tables, migration test | S |
| 3 | server: `activity.onRecorded`, `eventKey` incl. `webhookId`, `InvalidInputError` 400, `createServices` `publicUrl` option | S |
| 4 | server: `webhooks/ssrf.ts` + `format.ts` + `envelope.ts` (pure) + unit tests | M |
| 5 | server: `services/webhooks.ts` CRUD + enqueue + claim/record/recover/prune + service tests | L |
| 6 | server: `webhooks/send.ts` + `dispatcher.ts`, wire into `startServer`/`close`, `AWM_WEBHOOK_ALLOW_PRIVATE`, `AWM_PUBLIC_URL`; dispatcher tests | L |
| 7 | http: `routes/webhooks.ts`, project sub-routes, `createApp({dispatcher})`, app tests; MCP regression tests | M |
| 8 | web: keys/queries/invalidation, `ActivityTimeline` labels | S |
| 9 | web: `WebhooksPage`, `WebhookForm`, `DeliveryLog`, route + ProjectPage button | L |
| 10 | docs: CONTRACT.md (REST, SSE, activity, Webhooks section), README (env vars, Security notes, feature blurb); `pnpm build && pnpm test && pnpm typecheck`; manual checklist | S |

No plugin step (section 7).

## 12. Open questions

| # | Question | Proposed default |
|---|---|---|
| Q1 | Private/loopback targets (self-hosted ntfy on LAN/localhost): global env opt-in or per-webhook flag? | Env `AWM_WEBHOOK_ALLOW_PRIVATE=1` only; a per-webhook flag would be settable by anyone with API access. Link-local/metadata and AWM's own port stay blocked regardless. |
| Q2 | Expose the full webhook URL over the API (Slack/Discord URLs are secrets)? | No: return `urlDisplay`/`urlHost`; URL, secret and header values are write-only. |
| Q3 | Encrypt secrets at rest? | No; plaintext like the rest of the DB, documented in README Security notes. |
| Q4 | Allow agents to manage webhooks via MCP? | No tools (exfiltration risk); revisit only together with `auth-token`. |
| Q5 | Retry schedule and auto-disable threshold. | 6 attempts (10 s, 30 s, 2 m, 10 m, 30 m, ±20 % jitter); auto-disable after 10 consecutive failed deliveries. |
| Q6 | Batch bursts (e.g. `sync_subtasks`) into digests? | No for v1; `toStatuses` filter + presets defaulting to `[done, blocked]`. |
| Q7 | Base URL for links in messages. | `AWM_PUBLIC_URL`, else the server's own URL (`http://localhost:4000`). |
| Q8 | Delivery log retention. | 7 days and newest 200 per webhook; pending cap 500 per webhook. |
| Q9 | Deliver UI-originated changes (`agentId = null`)? | Yes; add an `agentOnly` flag later if noisy. |
| Q10 | Should delivery state changes write activity rows (CLAUDE.md rule "every state change writes the activity log")? | No: only config changes and auto-disable do; deliveries are operational and would flood/recurse. Documented exception. |
| Q11 | Migration id collides with other plans claiming `0001_*`. | Take the next free id when implementing; ids only need to sort after `0000_init`. |
| Q12 | `/test` endpoint: synchronous result or fire-and-forget? | Synchronous wait (≤ 11 s) for the first attempt; falls back to returning `pending`. |
