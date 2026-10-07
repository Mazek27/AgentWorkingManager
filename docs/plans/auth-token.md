# Plan: auth-token — optional bearer token for `/api` and `/mcp`

> **auth-token** [MCP-cfg] — Optional bearer token (`AWM_TOKEN` / `--token`) required for `/api` and `/mcp`
> when binding to a non-loopback host; `awm init` writes it into `.mcp.json` headers. Keep
> loopback usage token-free by default.

## 1. Problem

`awm serve --host <addr>` (`cli.ts` → `server.ts startServer`) exposes the whole board, including every mutation and `/mcp`, to anyone who can reach the port. README "Security notes" says there is "no authentication". The only guards are `http/csrf.ts` (`hostGuard` Host allowlist, `originGuard` for unsafe methods that carry `Origin`). Requests without `Origin` (curl, MCP clients) always pass. Also, `app.ts` adds nothing to the allowlist for a wildcard bind (`0.0.0.0` / `::`), so a LAN client that uses the machine's IP gets `403 Forbidden host`. As a result, `--host 0.0.0.0` today is both unprotected and unusable from the LAN.

## 2. Scope

**In**
- Token config: `awm serve --token <t>` / `AWM_TOKEN`, or the file `$AWM_HOME/token`. A token is generated and saved there when the bind is non-loopback and no token is set. `--no-auth` / `AWM_AUTH=off` turns this off explicitly (with a warning).
- An `authGuard` middleware on `/api/*` and `/mcp`. It accepts `Authorization: Bearer <token>`, or the `awm_token` cookie on `/api/*` only. Loopback peers are exempt unless `AWM_TOKEN_LOOPBACK=1`.
- `POST /api/auth {token}` sets an HttpOnly, SameSite=Strict cookie, because the browser's `EventSource` cannot send headers.
- Web: a `TokenGate` screen on 401 (paste the token, or open `/#token=<t>` for auto-login).
- Host allowlist: a wildcard bind adds the machine's interface IP literals (`os.networkInterfaces()`).
- `/.well-known/*` returns a JSON 404 instead of the SPA `index.html`, so that MCP OAuth discovery fails fast.
- `awm init`: `--token [value]`, `--token-env [VAR]` and `--no-token` control `mcpServers.awm.headers.Authorization`. Existing headers are kept when no flag is given.
- Plugin: `.mcp.json` gets the header `Bearer ${AWM_TOKEN:-}`. The `lib.mjs api()` call sends the token from `AWM_TOKEN` or `$AWM_HOME/token`. `session-start` shows a distinct 401 message.
- Docs: CONTRACT "Authentication" section, README CLI/env/security, plugin README.

**Out (non-goals)**
- OAuth / MCP authorization spec flows, multiple tokens, per-agent tokens, scopes/roles.
- TLS (use a reverse proxy; see the edge cases).
- Rate limiting and brute-force lockout (→ **rate-and-payload-limits**; a 256-bit token makes guessing impractical).
- Protecting static UI assets (they contain no data).
- Logout UI, a token-rotation command, and `awm token` CLI (see open questions).
- Templating the plugin MCP URL for remote servers (`AWM_URL` for `.mcp.json`).
- Linking `x-awm-agent-id` to the token. Attribution stays unauthenticated within a token holder.

## 3. Data model

| Item | Change |
|---|---|
| Tables / columns | **None**. Auth is transport config, not domain state. |
| Migration / backfill | None. |
| `shared/src/index.ts` | `AuthLoginInput = z.object({ token: z.string().min(1).max(512) })` and its type. |
| | `export const AUTH_COOKIE = 'awm_token';` (the server sets it; the web only needs the name for docs and tests) |
| Token file | `$AWM_HOME/token` (`AWM_HOME` defaults to `~/.awm`, the same dir as hook state and the DB default). Plain text, one line. Written with mode `0o600` (no-op on Windows). |
| Token format | Generated with `randomBytes(32).toString('base64url')` (43 chars). Supplied tokens must be ≥ 16 chars and match `^[\x21-\x7E]+$` (header-safe), or startup fails. |

## 4. Services

No domain services change. There are no activity rows and no bus events. Auth is not a board state change.

New server modules (non-domain):

| Module | Function | Behaviour |
|---|---|---|
| `src/auth/config.ts` | `resolveAuth(opts: { token?: string; noAuth?: boolean; hostname: string; home?: string }): AuthConfig` | Precedence: `--no-auth`/`AWM_AUTH=off` → `{ token: null }`. Next `--token`, then `AWM_TOKEN`, then the `$AWM_HOME/token` file. If none is set and the bind is non-loopback, generate a token and write the file (`source: 'generated'`). Loopback bind without a token → `{ token: null }`. Returns `{ token: string \| null, source: 'flag'\|'env'\|'file'\|'generated'\|'none'\|'disabled', requireLoopback: boolean }`. Bad format → throws (CLI exits 1). |
| | `awmHome(): string` | `process.env.AWM_HOME \|\| join(homedir(), '.awm')`. `db/index.ts defaultDbPath` is left unchanged. |
| `src/http/auth.ts` | `createAuthGuard(cfg: AuthConfig, opts?: { isLoopbackPeer?: (c) => boolean }): MiddlewareHandler` | No-op when `cfg.token === null`. Passes through: `OPTIONS`; `POST /api/auth`; a loopback peer when `!requireLoopback`. Otherwise reads `Authorization: Bearer <t>`, and on `/api/*` also the `awm_token` cookie. Compares with `timingSafeEqual` on the SHA-256 of both values. On failure → 401 `{ error: 'Unauthorized' }` + `WWW-Authenticate: Bearer realm="awm"`. |
| | `isLoopbackPeer(c)` (default) | Uses `getConnInfo(c).remote.address` from `@hono/node-server/conninfo`, and accepts `127.0.0.0/8`, `::1` and `::ffff:127.*`. A missing address (for example `app.request` in tests) → `false`, so the token is required. Tests inject their own function. |
| | `authRoutes(cfg)` | `POST /api/auth`. Validates `AuthLoginInput`. Wrong token or auth disabled → 401 / 404. Correct → 204 + `Set-Cookie: awm_token=<t>; HttpOnly; SameSite=Strict; Path=/api; Max-Age=2592000`. `Secure` is set only when the request URL is https. |

Wiring (`app.ts`): order is `hostGuard` → `cors` → `originGuard` → `authGuard` → routes. Because `originGuard` runs first, a cross-site `POST /api/auth` (login CSRF) is still blocked. `CreateAppOptions` += `auth: AuthConfig` and `extraHosts?: string[]`.

Host allowlist (`app.ts`): for a wildcard bind, add every `os.networkInterfaces()` address that is not internal (IPv6 bracketed, link-local `fe80::` skipped). IP literals cannot be used for DNS rebinding, so this is safe.

`server.ts`: `StartServerOptions` += `token?`, `noAuth?`. Calls `resolveAuth` and passes it to `createApp`. The startup log adds `auth: token required for non-loopback clients (source: <s>)` or `auth: off`. When `source === 'generated'`, it also prints the file path and `UI: http://<lan-ip>:<port>/#token=<t>` (see OQ3).

Concurrency: there is no DB access. The token is read once at startup, and rotation needs a restart.

## 5. MCP tools

| Tool | Change |
|---|---|
| all | **None.** No new tools, args or result shapes. `/mcp` simply returns HTTP 401 before JSON-RPC handling when the token is missing or wrong. |

The CLAUDE.md agent-protocol block (`cli/claude-md-block.ts`) and `MCP_INSTRUCTIONS` (`mcp/server.ts`): **no text change**. The token lives in `.mcp.json` headers and is invisible to the agent. `awm init` still re-applies the block as today.

## 6. REST & SSE

| Method | Path | Body | Returns | Auth |
|---|---|---|---|---|
| POST | `/api/auth` | `AuthLoginInput` | 204 + `Set-Cookie`; 401 on a wrong token; 404 when auth is off | exempt from `authGuard` (origin guard still applies) |
| * | `/api/*` (all existing) | unchanged | adds **401** `{error:'Unauthorized'}` | Bearer header **or** `awm_token` cookie |
| GET | `/api/events` (SSE) | — | adds 401 before the stream opens | cookie (EventSource sends it on same-origin requests); Bearer for non-browser clients |
| POST | `/mcp` | JSON-RPC | adds 401 (plain JSON `{error}`; no JSON-RPC envelope needed) | Bearer header only (no cookie) |
| GET | `/.well-known/*` | — | 404 JSON (`apiNotFound`) instead of SPA HTML | public |

- New `ServerEvent` types: **none**. Query invalidation mapping: **unchanged**.
- `x-awm-agent-id` attribution is unchanged and is evaluated only after auth passes.
- `isReserved` in `app.ts` gains `/.well-known`.

## 7. Claude Code plugin

| File | Change |
|---|---|
| `plugin/.mcp.json` | `mcpServers.awm.headers = { "Authorization": "Bearer ${AWM_TOKEN:-}" }`. Needs `/reload-plugins` or a new session. When unset, it expands to `Bearer ` → treated as no token → loopback exempt. **Verify** on current Claude Code that `${VAR:-}` with an empty default is accepted (impl step 7; fallback in OQ6). |
| `hooks/scripts/lib.mjs` | `authToken()`: `AWM_TOKEN`, else the trimmed `$AWM_HOME/token` if readable, else `''`. `api()` adds `authorization: Bearer <t>` when the token is non-empty. Hook scripts take effect immediately. |
| `hooks/scripts/session-start.mjs` | Distinguishes `ApiError.status === 401`, which prints one line: `AWM server at <url> requires a token — set AWM_TOKEN (see ~/.awm/token on the server).` Other errors keep the "not reachable" line. Protocol lines are unchanged. |
| `hooks/scripts/capture-state.mjs` | No change (no REST; `TASK_TOOLS` unchanged). |
| `todo-sync.mjs`, `stop-reminder.mjs`, `precompact-note.mjs` | No code change. They inherit the header via `api()`. |
| `hooks/hooks.json` | No change. |
| `skills/awm-start`, `skills/awm-plan` | No change. |
| `plugin/README.md` | Config table: `AWM_TOKEN` (used by both the MCP header and the hooks). Troubleshooting: "401 / needs authentication". |
| `plugin/test/hooks.test.mjs` | New cases (§10). Fake server records `authorization`. |
| Versions | Minor bump in `plugin/.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json` (coordinate the number with other plans in flight). |

## 8. Web UI

| Item | Change |
|---|---|
| `api/client.ts` | When `apiFetch` gets a 401, it dispatches `window` event `awm:unauthorized` before throwing `ApiError`. |
| `components/TokenGate.tsx` (new) | A full-page card: "This AWM server requires a token", a password input, a Submit button, and an error line. It posts `POST /api/auth`. On 204 it dispatches `awm:authorized` and calls `qc.invalidateQueries()`. |
| `App.tsx` | State `needsToken`, set on `awm:unauthorized` and cleared on `awm:authorized`. Renders `TokenGate` instead of the routes while it is set. On mount, if `location.hash` matches `#token=…`, it auto-submits and then strips the hash with `history.replaceState`. |
| `hooks/useLiveUpdates.ts` | Listens for `awm:authorized` and reconnects at once (resets the delay). `EventSource` cannot see a 401, but queries will raise the gate. |
| UX | Enter submits. Autofocus. The token never touches `localStorage` (HttpOnly cookie only). |

## 9. Status rules / edge cases

| Case | Behaviour |
|---|---|
| Task statuses / agentId=null UI changes / deletes | Unaffected. Auth runs before any route. |
| Agent disappears | n/a. |
| Loopback bind, no token | Same as today (no guard). |
| Loopback peer on a wildcard bind (Claude Code on the same machine, Vite proxy) | Exempt. The plugin and `awm init` setups work with no config. |
| Local reverse proxy or tunnel (ngrok, cloudflared, `tailscale serve`) | The peer is loopback, so the token is **bypassed**. The Host guard usually rejects the tunnel hostname, but proxies that rewrite Host do not get rejected. Document: set `AWM_TOKEN_LOOPBACK=1` behind such proxies. |
| DNS rebinding against a loopback peer | Still blocked by `hostGuard` (unchanged). Interface IPs added to the allowlist are literals. |
| Token rotated (file edited + restart) | Old cookies → 401 → TokenGate. MCP sessions → 401 → user updates `AWM_TOKEN` and runs `/mcp` reconnect. |
| Wrong or missing token in Claude Code | The 401 may make Claude Code try OAuth discovery. `/.well-known/*` now returns 404 JSON, so it fails fast and `/mcp` shows the server as failed / needs auth (see OQ4). |
| `--token` given on a loopback bind | Token configured, but loopback peers are exempt → no-op unless `AWM_TOKEN_LOOPBACK=1`. Log it. |
| Non-loopback bind upgrade (existing users of `--host <ip>`) | First start generates a token → remote clients get 401 until configured. Called out in the README upgrade note. Escape hatch: `--no-auth`. |
| `awm init` re-run without token flags | Keeps the existing `headers` (idempotent; does not strip auth). |
| `awm init --token <literal>` | Writes the secret into a possibly committed `.mcp.json`. Prints a warning and recommends `--token-env`. |
| CORS preflight `OPTIONS` | Exempt. The browser does not send credentials on preflight. |
| SSE stream already open when the token changes | Open streams are not re-checked. They end at the server restart that rotation requires anyway. |

## 10. Tests

**Server (vitest)**

| File | Case |
|---|---|
| `src/auth/config.test.ts` (new) | `resolveAuth: flag beats env beats file` |
| | `resolveAuth: generates and persists a token for a non-loopback bind without one` |
| | `resolveAuth: loopback bind without token -> none; --no-auth -> disabled` |
| | `resolveAuth: rejects short or non-printable tokens` |
| `src/http/auth.test.ts` (new; `createApp` with injected `isLoopbackPeer`) | `remote peer without token -> 401 with WWW-Authenticate on /api and /mcp` |
| | `remote peer with Bearer token -> 200 on /api/projects` |
| | `wrong token -> 401; comparison handles different lengths` |
| | `loopback peer is exempt; AWM_TOKEN_LOOPBACK requires it` |
| | `POST /api/auth sets HttpOnly SameSite=Strict cookie; wrong token -> 401` |
| | `cookie authenticates /api/events (SSE hello) but not /mcp` |
| | `POST /api/auth with foreign Origin -> 403 (origin guard first)` |
| | `OPTIONS preflight passes without token` |
| | `auth off -> no 401 anywhere; POST /api/auth -> 404` |
| | `GET /.well-known/oauth-protected-resource -> 404 JSON, not index.html` |
| `src/http/app.test.ts` | `wildcard bind allows interface IP Host header` (stub `networkInterfaces`) |
| `src/mcp/mcp.test.ts` | `MCP client with requestInit Authorization header lists tools on a token-protected server` |
| | `MCP client without header gets 401 (connect rejects)` |
| `src/cli/init.test.ts` | `init --token writes literal Authorization header` |
| | `init --token without value reads $AWM_HOME/token` |
| | `init --token-env writes Bearer ${AWM_TOKEN}` |
| | `re-running init without flags preserves headers; --no-token removes them` |

**Plugin (`plugin/test/hooks.test.mjs`)**
- `api() sends Authorization from AWM_TOKEN, then from $AWM_HOME/token, none when both absent`
- `session-start prints the token hint on 401 and the not-reachable line on network error`
- `.mcp.json declares the Authorization header with ${AWM_TOKEN:-}` (static JSON assertion)

**Manual UI checklist**
- [ ] `awm serve --host 0.0.0.0` with no token: the console shows the generated token, the file path and the `#token=` URL.
- [ ] Phone on LAN opens `http://<ip>:4000/#token=…`: logged in, the hash is removed, live updates work.
- [ ] Phone opens `http://<ip>:4000/` without a token: TokenGate appears. A wrong token shows an error, a right one loads the board.
- [ ] Restart with a new token: the open page falls back to TokenGate on the next query.
- [ ] Local `http://localhost:4000` and `pnpm dev` (:5173) work with no token.
- [ ] Claude Code on another machine with `awm init --url http://<ip>:4000/mcp --token-env` + `AWM_TOKEN` set: tools work. Unset: `/mcp` shows the failure.

## 11. Implementation steps

| # | Step | Size |
|---|---|---|
| 1 | shared: `AuthLoginInput`, `AUTH_COOKIE`; build shared | S |
| 2 | server: `auth/config.ts` (`resolveAuth`, `awmHome`, token file write/validate) + tests | S |
| 3 | server: `http/auth.ts` (`createAuthGuard`, `isLoopbackPeer`, `authRoutes`), `app.ts` wiring order, `/.well-known` reserved, interface-IP allowlist + tests | M |
| 4 | server: `server.ts` / `cli.ts` serve flags `--token`, `--no-auth`, env `AWM_TOKEN`, `AWM_AUTH`, `AWM_TOKEN_LOOPBACK`, startup log; MCP auth tests | S |
| 5 | cli: `awm init --token [value] \| --token-env [VAR] \| --no-token`, header preservation, warning + tests | S |
| 6 | plugin: `lib.mjs authToken()`, `session-start` 401 line, tests | S |
| 7 | plugin: `.mcp.json` header; verify the `${AWM_TOKEN:-}` expansion manually in Claude Code (fallback per OQ6); plugin README; version bump in both manifests | S |
| 8 | web: `apiFetch` 401 event, `TokenGate`, `App.tsx` gate + `#token=` auto-login, SSE reconnect on `awm:authorized` | M |
| 9 | docs: CONTRACT "Authentication" section (+ `POST /api/auth` row, 401/403 in Errors), README (CLI flags, env vars, security notes, upgrade note, init flags). `pnpm typecheck && pnpm test` | S |

## 12. Open questions

| # | Question | Proposed default |
|---|---|---|
| 1 | Exempt loopback peers when a token is configured? | Yes (keeps local plugin/init zero-config). `AWM_TOKEN_LOOPBACK=1` makes the token required everywhere. Document the reverse-proxy/tunnel bypass. |
| 2 | Non-loopback bind without a token: auto-generate, or refuse to start? | Auto-generate into `$AWM_HOME/token` and print it. `--no-auth` opts out explicitly, with a warning. |
| 3 | Print the token / `#token=` URL on startup? | Only when it was just generated. Otherwise print only the source and the file path. |
| 4 | Status code for a bad token on `/mcp`: 401 (spec-like; Claude Code may offer an OAuth "Authenticate") or 403 (plain failure)? | 401 + `WWW-Authenticate`, with `/.well-known/*` → 404 so discovery fails fast. Switch to 403 if Claude Code's UX proves confusing. |
| 5 | What should `awm init` write: a literal token or an env reference? | Both are offered. Docs recommend `--token-env` (no secret in a committed `.mcp.json`). Without flags, existing headers are kept. |
| 6 | Plugin `.mcp.json`: `${AWM_TOKEN:-}` env expansion, or a `headersHelper` script that reads `AWM_TOKEN` / `$AWM_HOME/token`? | Env expansion (no extra script). Fall back to `headersHelper` if an empty default is rejected or if zero-config strict mode is wanted. |
| 7 | Add extra allowed hostnames (e.g. `mybox.local`, Tailscale names) beyond interface IPs? | Not now. Follow-up: `AWM_ALLOWED_HOSTS` (comma list). |
| 8 | Cookie lifetime and content (raw token vs derived value) | 30 days, raw token, HttpOnly + SameSite=Strict + Path=/api. A rotation invalidates it. |
| 9 | Add `awm token [--rotate]` and a logout button? | No. Use `cat ~/.awm/token`. Rotate = edit/delete the file + restart. Logout = clear site cookies. |
| 10 | Template the plugin's MCP URL too (`${AWM_URL:-…}`) so the plugin works against a remote server? | Out of this plan. Remote setups use `awm init --url … --token-env`. |
