# Plan: rate-and-payload-limits — body size and per-IP rate limits

> **rate-and-payload-limits** [MCP-cfg] — Body size limit and simple per-IP rate limit on `/mcp` and
> `/api`; clear 413/429 errors; configurable via env.

## 1. Problem

`createApp` (`packages/server/src/app.ts`) puts only `hostGuard`, `cors` and `originGuard` (`http/csrf.ts`) in front of `/api/*` and `/mcp`. Nothing bounds request size or request rate. `parseBody` (`http/validate.ts`) calls `c.req.json()` and `createMcpHandler().handle` (`mcp/index.ts`) calls `transport.handleRequest(request)`; both buffer the whole body in memory before zod or the SDK can reject it. The zod field caps (e.g. `notes` 20 000 chars, 100 subtasks) apply only after parsing. A runaway agent loop or a hostile client on a LAN bind (`--host 0.0.0.0`, README "Security notes") can exhaust memory or hammer SQLite writes. A rejected request is always a generic 400/500, never a clear 413/429.

## 2. Scope

**In**
- Body size cap for `POST|PUT|PATCH|DELETE` on `/api/*` and `/mcp`: `413`, checked on `Content-Length` and on the streamed bytes (chunked bodies).
- Fixed-window per-IP rate limit, separate counters for the `/api` and `/mcp` groups: `429` plus `Retry-After`.
- Env config with safe defaults; `0` disables a limit. Invalid values fail at startup with a clear message.
- Error shapes: REST `{error, ...}`; `/mcp` JSON-RPC-shaped body (same style as `methodNotAllowed` in `mcp/index.ts`).
- Explicit exemptions: SSE stream, CORS preflight, static UI files.
- `docs/CONTRACT.md` and README updates; tests.

**Out (non-goals)**
- Per-agent or per-token limits (needs identity; see **auth-token**).
- Trusting `X-Forwarded-For` / reverse-proxy awareness (open question 3).
- Slow-request defences (`server.headersTimeout`, `requestTimeout`), SSE connection caps, JSON-RPC batch-size caps, limits on response size.
- Persisting counters, distributed limiting, dynamic reconfiguration.
- CLI flags (env only, as the catalog entry says; flags can be added later in `cli.ts` without design change).
- Any MCP tool, schema or protocol change.

## 3. Data model

| Item | Change |
|---|---|
| Tables / columns | **None.** Counters are in-memory only. |
| Migration / backfill | **None.** |
| `shared/src/index.ts` | **None** for domain schemas. Optional: export `LimitErrorBody = { error: string; maxBytes?: number; retryAfterSec?: number }` type only if the web wants to read it (not needed now, so skip). |
| New server module | `packages/server/src/http/limits.ts` (config parse + two middleware factories). |

Config (parsed once at startup):

| Env var | Default | Meaning | Validation |
|---|---|---|---|
| `AWM_MAX_BODY_BYTES` | `1048576` (1 MiB) | Max request body for body-carrying methods; `0` = off | integer >= 0 |
| `AWM_RATE_LIMIT` | `600` | Max requests per IP per window, **per group** (`/api`, `/mcp`); `0` = off | integer >= 0 |
| `AWM_RATE_WINDOW_MS` | `60000` | Window length | integer >= 1000 |

Default sizing rationale: the largest legitimate body is `create_task` (description 10 000 + 100 x 300-char subtasks) or `add_note` / `notes` 20 000 chars, which is under 100 KB even at 4 bytes/char UTF-8. 1 MiB leaves ample headroom. All local agents and the browser share `127.0.0.1`, hence one bucket per group; 600/min (10/s) is above realistic use (each UI mutation fans out to about 5 query refetches via SSE invalidation) and still stops a runaway loop within seconds.

## 4. Services

No service changes: no state change, no activity, no bus event (these are transport guards, like `hostGuard`).

`http/limits.ts` API (signatures only):

| Function | Signature | Notes |
|---|---|---|
| `loadLimits` | `(env: NodeJS.ProcessEnv) => LimitsConfig` | `LimitsConfig = { maxBodyBytes: number; rateLimit: number; rateWindowMs: number }`; throws `Error` with the offending var name. Called from `cli.ts` `serve` action so a bad value exits 1 (existing `parseAsync().catch` handler). |
| `DEFAULT_LIMITS` | `LimitsConfig` | Used when `createApp` gets no `limits` (secure by default; existing tests unaffected, they stay far below 600 req/min). |
| `createRateLimiter` | `(opts: { limit; windowMs; group: 'api' \| 'mcp'; now?: () => number }) => MiddlewareHandler` | Fixed window per `ip + group`; `now` injectable for tests (same style as `heartbeatMs`). |
| `createBodyLimit` | `(opts: { maxBytes; mcp: boolean }) => MiddlewareHandler` | Wraps `hono/body-limit` `bodyLimit({ maxSize, onError })`; skips GET/HEAD/OPTIONS. |

Invariants and concurrency:
- Node is single-threaded; the counter update (`Map.get` / increment) is synchronous, so no locking.
- Memory bound: lazy sweep of expired entries every N=1000 requests plus a hard cap of 10 000 keys (on overflow drop expired, then oldest); no timers (nothing to clean up in `close()`).
- Client IP: `getConnInfo(c).remote.address` from `@hono/node-server/conninfo` (already a dependency, `^1.19`); strip `::ffff:` prefix. If no socket info (e.g. `app.request()` in tests), key `'unknown'`. `X-Forwarded-For` is ignored (spoofable on a direct bind).
- Rate limiting runs **before** body reading, so a flooded client costs no parsing; body limit runs after it.
- Body limit mechanics (Hono): `Content-Length` over the cap is rejected without reading. Otherwise the body stream is wrapped and errors out when the cap is crossed; the handler then fails to parse and Hono's `onError` replaces the response with 413. No domain code runs on a truncated body, so there are no partial side effects. This must be verified by test for both `parseBody` and the MCP transport (which reads `c.req.raw` at handler time, so it sees the wrapped request).

Middleware order in `createApp` (replaces the current block):

| # | Middleware | Paths |
|---|---|---|
| 1 | `hostGuard` (existing) | `*` |
| 2 | `cors` (existing) | `/api/*` (answers OPTIONS itself, so preflight never reaches the limiter) |
| 3 | `originGuard` (existing) | `/api/*`, `/mcp` |
| 4 | rate limiter (api group) | `/api/*`, except `GET /api/events` |
| 5 | rate limiter (mcp group) | `/mcp` |
| 6 | body limit (REST variant) | `/api/*` |
| 7 | body limit (MCP variant) | `/mcp` |

Static files and the SPA fallback are registered after these and are not touched.

Exemption details:
- **SSE** `GET /api/events`: long-lived, one request per connection and no body. It is skipped by the limiter (a reconnect storm would otherwise lock the UI out of its own API) and by the body limit (GET). The limiter must not wrap the streaming response; it only increments a counter before `next()`.
- **MCP streaming**: `/mcp` is stateless JSON (`enableJsonResponse: true`); GET/DELETE return 405 and no SSE stream exists, so there is nothing to exempt. 405 responses still count toward the rate limit (cheap, keeps the rule uniform).

## 5. MCP tools

No tool, argument or result-shape changes. The agent protocol and the CLAUDE.md block (`packages/server/src/cli/claude-md-block.ts`) are unchanged, so `awm init` needs no re-run. Only the transport-level error changes:

| Case | HTTP | Body (`/mcp`) | Headers |
|---|---|---|---|
| Body > `AWM_MAX_BODY_BYTES` | 413 | `{"jsonrpc":"2.0","error":{"code":-32000,"message":"Payload too large (max 1048576 bytes)."},"id":null}` | none |
| Over rate limit | 429 | `{"jsonrpc":"2.0","error":{"code":-32000,"message":"Rate limit exceeded; retry in 12s."},"id":null}` | `Retry-After: 12` |

Notes:
- The JSON-RPC `id` is `null` because the body is not parsed (rate limit) or is truncated (size). MCP clients surface these as a failed tool call / transport error; nothing agent-visible needs documenting beyond the message text, which is self-explanatory and short.
- Pre-existing zod caps (`notes` 20 000 chars etc.) keep producing `isError` tool results; the 1 MiB cap sits well above them so agents hit field-level errors first.

## 6. REST & SSE

| Case | Status | Body | Headers |
|---|---|---|---|
| Body over cap (`/api/*` unsafe methods) | 413 | `{"error":"Payload too large","details":{"maxBytes":1048576}}` | none |
| Over rate limit | 429 | `{"error":"Too many requests","details":{"retryAfterSec":12}}` | `Retry-After: 12` |
| Every non-exempt response (success and error), when limiting is on | any | n/a | `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset` (seconds to window end) |

- Reuses the existing `{ error, details? }` format from `http/errors.ts`; `docs/CONTRACT.md` "Errors" line becomes `400 | 404 | 409 | 413 | 429 | 500` (it currently omits 409 and 415 too; fix while there).
- Add a CONTRACT section "Limits" with the env table, exemptions (SSE, preflight, static files), IP keying and the fact that `/api` and `/mcp` have separate counters.
- No new `ServerEvent` types; no web query-invalidation changes.
- Precedence: a request with a forbidden Host/Origin gets 403 before it can consume rate budget.

## 7. Claude Code plugin

**No plugin impact.**
- Tool names, args and results are unchanged, so `capture-state.mjs`, `session-start.mjs`, the skills, `plugin/README.md`, `hooks.json` and `.mcp.json` stay as they are; no version bump.
- Hooks send small payloads (largest is `PUT /api/tasks/:id/subtasks/sync`, at most 100 items x 300 chars, about 40 KB). `lib.mjs` `api()` already throws `ApiError` on any non-2xx and every hook swallows errors (exit 0), so a 429 degrades to "skipped" under `AWM_DEBUG=1` without breaking a session.
- No change to the rollout notes (no tool list change, so no `/mcp` reconnect needed): `pnpm build`, restart `pnpm serve`.

## 8. Web UI

No required UI changes. `api/client.ts` `apiFetch` already turns any non-2xx JSON `{error}` into `ApiError(status, message)`, so a 413/429 shows the server message wherever errors are displayed today. TanStack `retry: 1` (App.tsx) retries once immediately; acceptable (rate-limit blocks are brief).

## 9. Status rules / edge cases

| Case | Behaviour |
|---|---|
| Task/subtask status rules | Unaffected; limits sit below services. A 429/413 means the request never reached a service, so nothing is half-applied. |
| Agent disappearing | Unaffected. A rate-limited agent's `lastSeenAt` is not refreshed (the tool never ran); it can look stale if throttled for long. Window defaults make this a seconds-scale effect. |
| UI-originated changes (`agentId = null`) | Share the loopback IP bucket with agents (same group `/api` for REST; agents on `/mcp` are counted separately, so UI and agents don't starve each other). |
| Several machines behind one NAT, or a reverse proxy | All share one IP bucket (no `X-Forwarded-For` trust); raise `AWM_RATE_LIMIT` or set `0`. |
| Fixed-window edge | Up to 2x the limit across a window boundary; accepted for simplicity. |
| `Content-Length` lies / missing | Handled by the stream-counting path. |
| `AWM_MAX_BODY_BYTES=0` / `AWM_RATE_LIMIT=0` | That guard is not installed. |
| Deletes | `DELETE` is body-limited like other unsafe methods (normally empty body). |
| Server restart | Counters reset (in-memory). |

## 10. Tests

New `packages/server/src/http/limits.test.ts` (vitest, `createApp` with explicit `limits`, injected `now`), plus MCP cases against a real server:

| Test | Asserts |
|---|---|
| `loadLimits uses defaults when env is empty` | 1 MiB / 600 / 60000 |
| `loadLimits rejects invalid values` | `abc`, `-1`, `1.5`, window `<1000` throw naming the var |
| `loadLimits accepts 0 to disable` | |
| `REST: body over cap returns 413 JSON` | via `Content-Length`; body `{error, details.maxBytes}` |
| `REST: chunked body over cap returns 413` | `ReadableStream` body without length (`duplex: 'half'`); no task row created |
| `REST: body at cap is accepted` | boundary |
| `REST: GET ignores body limit` | |
| `REST: 429 after limit with Retry-After` | N+1th request; header and body |
| `REST: window resets` | advance injected `now` |
| `REST: separate counters for /api and /mcp` | exhausting `/mcp` leaves `/api` usable |
| `REST: SSE connect is not counted` | `GET /api/events` x (limit+5) all 200 |
| `REST: OPTIONS preflight is not counted or limited` | |
| `REST: forbidden host/origin do not consume budget` | 403 first |
| `REST: RateLimit-* headers present and decreasing` | |
| `REST: limits disabled when 0` | |
| `MCP: oversize POST returns 413 JSON-RPC body` | and no side effects (task count unchanged) |
| `MCP: chunked oversize POST is rejected` | stream path through the SDK transport |
| `MCP: normal client works under default limits` | `Client` connect + `register_agent` + `create_task` |
| `MCP: 429 JSON-RPC body with Retry-After` | |
| `MCP: GET /mcp still returns 405 (counts toward limit)` | |
| `limiter map is bounded` | > 10 000 distinct IPs does not grow unbounded (inject key via a test-only `ipOf`) |
| `server startup fails on bad env` | `loadLimits` error surfaces from the `serve` path |

Manual checklist:
- [ ] `pnpm serve`; normal UI use and a Claude Code session show no 413/429.
- [ ] `AWM_RATE_LIMIT=5 pnpm serve`; hammer `curl localhost:4000/api/projects`, see 429 + `Retry-After`; the UI stays connected live via SSE (events still arrive).
- [ ] `AWM_MAX_BODY_BYTES=1000`; `create_task` with a long description from an agent returns a clear transport error; the UI shows the 413 message on a long note.
- [ ] `AWM_RATE_LIMIT=0 AWM_MAX_BODY_BYTES=0` restores unlimited behaviour.
- [ ] `AWM_RATE_LIMIT=abc pnpm serve` exits 1 with a readable message.

## 11. Implementation steps

| # | Step | Size |
|---|---|---|
| 1 | `http/limits.ts`: `LimitsConfig`, `DEFAULT_LIMITS`, `loadLimits` + unit tests | S |
| 2 | `createRateLimiter` (fixed window, IP extraction, sweep and cap, headers, exemptions) + tests | M |
| 3 | `createBodyLimit` (REST and MCP error shapes, method skip) + tests incl. chunked | M |
| 4 | Wire into `createApp` (`limits?: LimitsConfig` option, order per section 4), `startServer` option, `cli.ts` `serve` reads `loadLimits(process.env)` | S |
| 5 | MCP integration tests (oversize, chunked, 429, Client under defaults) | M |
| 6 | Docs: `docs/CONTRACT.md` (errors line + "Limits"), README (env vars list, Security notes line, project tree mention), `pnpm test` + `pnpm typecheck` | S |

Each step is one commit; steps 1-3 are independent of the app wiring.

## 12. Open questions

| # | Question | Proposed default |
|---|---|---|
| 1 | Default rate (per IP, per group per minute)? | 600/min; body 1 MiB |
| 2 | Enforce limits on loopback too, or only on non-loopback binds? | Enforce everywhere (a runaway local agent is the main real-world case), with generous defaults and `0` to disable |
| 3 | Trust `X-Forwarded-For` behind a proxy (`AWM_TRUST_PROXY=1`)? | No, ignore the header; add the opt-in when someone needs it |
| 4 | Rate-limit `/mcp` and `/api` with separate counters, or one shared per-IP budget? | Separate, so UI refetch bursts cannot starve agents |
| 5 | Count the SSE connect against the budget or cap concurrent SSE connections per IP? | Exempt and no cap now (follow-up if needed) |
| 6 | Add CLI flags (`--max-body`, `--rate-limit`) alongside env? | Env only for now (catalog says env) |
| 7 | Return HTTP 429/413 for MCP, or HTTP 200 with a JSON-RPC error? | Real HTTP status plus a JSON-RPC-shaped body (clients treat it as a transport error and honour `Retry-After`) |
| 8 | Include `RateLimit-*` headers on every response? | Yes (cheap, helps debugging); drop if undesired |
