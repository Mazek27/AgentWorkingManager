# ADR: Rust server rewrite - stack, workspace, contract, cutover, database (AWM-714, epic AWM-713)

Status: accepted for planning (2026-12-11). Specification of the rewrite: `docs/CONTRACT.md` and the Node server at protocol 52.
Evidence labels: **[ran]** = built and executed in a spike during this ticket; **[docs]** = read in crate metadata, source or documentation on 2026-12-11; **[code]** = read in this repository. Spike code lives in the scratch area, not in the repository; the commands are given so a spike can be repeated.

## 0. Owner decisions (fixed, not reopened here)

1. **Database: PostgreSQL only.** SQLite support is removed after the data move (AWM-778); no second dialect in the end state.
2. **Order:** the database changes **after** the switch to Rust (milestone "Rust server 10"), not during the rewrite. Until then the Rust server runs on the same SQLite file as the Node server.
3. **Cutover:** one blue/green switch from the Node image to the Rust image (stage 9, AWM-769), not route by route behind Caddy.
4. **`awm` binary:** shipped as GitHub Releases files for Linux and Windows (AWM-767).

## 1. Decision summary

| Topic | Decision |
|---|---|
| Runtime / HTTP / WebSocket | tokio 1.54 + axum 0.8.9 (`ws` feature), tower-http for static files, compression, limits |
| MCP | rmcp 3.13.0, **stateless** streamable HTTP (`NeverSessionManager`, JSON responses), tools registered from the exported zod JSON Schemas |
| SQL layer | **sqlx 0.9.1** (`sqlite` now, `postgres` already in the build), SQLite loaded through `sqlite3_auto_extension` with `sqlite-vec` 0.1.9 |
| Serialisation / CLI / logs | serde 1.0 + serde_json, clap 4.6 (derive, env), tracing 0.1 + tracing-subscriber 0.3 (json) |
| Integrations | lettre 0.11.26 (SMTP), web-push-native 0.6.0 (Web Push), reqwest 0.13 (GitHub, webhooks, embeddings) |
| Contract with the web UI | `@awm/shared` (zod) **stays the source of truth**; JSON Schema is exported from it and Rust is checked against it (drift check), see 5 |
| Layout | Cargo workspace `crates/awm-*`, one binary `awm` (crate `awm-cli`), see 3 |
| Cutover | side by side on the same SQLite file, one blue/green switch; requirements in 6 |
| Database | PostgreSQL after the Rust cutover; plan in 7 |

## 2. Stack: what each choice rests on

### 2.1 axum + tokio (HTTP, WebSocket)
- axum 0.8.9 and tokio 1.54.1 resolved and ran in the MCP spike and in the libraries spike (`Cargo.lock`) **[ran]**. axum with the `ws` feature compiled; WebSocket close codes and subprotocol `awm.v1` are not yet exercised (AWM-747 verifies; axum 0.8.9 with `ws` is the candidate, not yet checked for subprotocol handling).
- axum serves ordinary routes and the MCP service in one `Router` (`/api/health` next to `/mcp`) **[ran]**.

### 2.2 rmcp (MCP, `/mcp`)
Spike: a throwaway axum server with rmcp 3.13.0 (`server`, `macros`, `transport-streamable-http-server`), axum 0.8.9, tokio 1.54.1, schemars 1.2.3, built with rustc 1.99.1 in `awm-rust:dev` and run on the host; driven by the repo's `@modelcontextprotocol/sdk` 1.32.1 client (`StreamableHTTPClientTransport`) **[ran]**.

- Verified end to end with the SDK client: `initialize`, custom `instructions`, `tools/list`, a tool call that returns JSON as both `content[0].text` and `structuredContent` (same shape as the Node `ok()`), `isError` results for domain errors and for bad arguments, a resource (`awm://guide`), `notifications/tools/list_changed`.
- Negotiation: the SDK negotiated `2025-11-25`; rmcp's latest is `2026-07-28` and it negotiated down **[ran]**.
- **Stateless mode matches Node.** The Node server is stateless (`sessionIdGenerator: undefined`, `enableJsonResponse: true`, a fresh server per POST, caller identity through AsyncLocalStorage; `packages/server/src/mcp/index.ts`) **[code]**. rmcp equivalent: `StreamableHttpService::new(.., Arc::new(NeverSessionManager::default()), cfg.with_legacy_session_mode(false).with_json_response(true))`; initialize answers `application/json`, GET/DELETE answer 405 like Node **[ran]**. Stateful sessions (`LocalSessionManager`, `Mcp-Session-Id`, resume, DELETE, 404 for an unknown id) also work **[ran]** but are not needed.
- Plugin entry `plugin/.mcp.json` is `{"type":"http","url":"${AWM_MCP_URL:-http://127.0.0.1:4000/mcp}","headers":{"Authorization":"Bearer ${AWM_TOKEN:-}"}}`; a curl `initialize` with those headers and `accept: application/json, text/event-stream` returned 200 with instructions on both endpoints **[ran]**. A nested Claude Code session was not started (optional); the plugin entry is plain HTTP + bearer header, which the spike exercised.
- Caller identity per request: `Extension<http::request::Parts>` in a tool handler reads headers; an axum auth layer can put the resolved actor into `parts.extensions` **[ran]**.
- Mounting: `Router::new().route("/api/health", get(..)).route_service("/mcp", StreamableHttpService::new(..))` **[ran]**.
- **Registering 74 tools:** the `#[tool]` macro needs a Rust struct per input and derives the schema with schemars (2020-12, `Option<u32>` becomes `["integer","null"]` + `format`), which will not equal the zod output **[ran]**. `ToolRoute::new_dyn(Tool::new(name, description, schema_json), handler)` takes the JSON Schema exported from zod unchanged and keeps `tools/list` stable (protocol fingerprints in `packages/server/src/protocol.test.ts`) **[ran]**. Decision: **dynamic registration from exported schemas; one serde input struct per tool for validation.**
- **Gaps found, with consequences:**
  1. Routes registered with `new_dyn` do **not** validate against their `inputSchema` (`add_note` without `note` returned ok) **[ran]**. Every handler deserialises its arguments into its serde struct and returns an `isError` result on failure; AWM-749 adds a test that sends each tool a bad argument.
  2. serde error texts differ from zod's `isError` texts **[ran]**. Error wording is part of parity tests only where an agent-visible message is specified in CONTRACT.
  3. The default `allowed_hosts` accepts loopback only **[docs: rmcp `streamable_http_server/tower.rs`, `Default`]**, not tested against a LAN Host header: the server sets it from `AWM_ALLOWED_HOSTS` (the Node server already has that variable) or disables rmcp's check and keeps its own host check in axum.
  4. Cancellation on client disconnect (the Node `AbortSignal` that ends `wait_for_answer`) maps to rmcp's `ctx.ct` token **[docs]**, not tested: AWM-751 verifies.
- Risk: rmcp moves fast (3.x already implements spec 2026-07-28, which removes sessions); pin the exact version and treat upgrades as tickets.

### 2.3 SQL layer: sqlx 0.9.1
Spike on a copy of the 2026-12-11 03:00 backup (`awm-20261211-030017.db`, 335 MB, copied out of the container's backup directory, gunzipped in the scratch area; the live file and volume were not opened) **[ran]**.

Versions that built and ran: rusqlite 0.43.0 (`bundled`, libsqlite3-sys 0.40.0 = SQLite 3.54.1), sqlite-vec 0.1.9 (`vec_version()` = v0.1.9), deadpool-sqlite 0.15.0, sqlx 0.9.1 (`sqlite`, `postgres`, `runtime-tokio`, `migrate`, `macros`). Node side: better-sqlite3 12.11.1 = SQLite 3.53.2, sqlite-vec 0.1.9 **[ran]**.

- Open and read: pragmas read back WAL, synchronous 1 (NORMAL), foreign_keys 1, busy_timeout 5000, page_size 4096; `quick_check` ok (1.4 s), `integrity_check` ok (2.2 s); real rows read from tasks (5163), activity (125042), search_docs (41990) **[ran]**.
- FTS5 is compiled into the bundled build; a query shaped like `services/search.ts` (highlight, snippet, bm25 weights 5/1, prefix MATCH) returned the same top 5 with the same bm25 values as Node **[ran]**.
- sqlite-vec: same extension version on both sides, so no on-disk difference. A vec0 KNN on `search_vec` (float[1024], cosine; query = a stored vector) returned the same 10 doc ids and distances as Node to 9 decimals; 109 ms (Rust) vs 123 ms (Node) per KNN **[ran]**. Loading: `sqlite3_auto_extension(sqlite_vec::sqlite3_vec_init)` once, before the first connection; the crate links the extension statically, no `.so` and no `load_extension`. The same call also covers sqlx connections **[ran]**.
- sqlx specifics: pragmas through `SqliteConnectOptions`, the same FTS5 and vec0 queries gave identical results, `conn.begin_with("BEGIN IMMEDIATE")` works (equivalent of better-sqlite3 `.immediate()`) **[ran]**. sqlx 0.9 rejects SQL built at runtime unless wrapped in `AssertSqlSafe`; AWM builds SQL fragments in `search.ts`, so a small number of call sites will use it **[ran]**. The `sqlite-load-extension` feature only loads shared libraries, so static `auto_extension` is used instead **[docs]**.

**Why sqlx and not rusqlite.** One driver, one pool and one migration tool serve SQLite now and PostgreSQL later (decision 0.1/0.2), so the database switch changes the SQL text and a pool type, not the data-access architecture. rusqlite is synchronous and would need deadpool-sqlite now and a second driver (tokio-postgres or sqlx) later, with every query written twice **[docs]**. sea-orm 2.0.4 sits on sqlx ^0.9 and adds an ORM layer that FTS5, vec0 and raw `bm25`/`snippet` would bypass anyway; diesel 2.4.1 is synchronous (needs a blocking pool) and needs libpq or diesel-async for PostgreSQL **[docs]**. Rejected: both add weight without removing the raw SQL.

**Concurrency model** (benchmark on the copy, 16 cores, 64 concurrent tasks, 8 s, 90% reads / 10% `BEGIN IMMEDIATE` inserts) **[ran]**:

| mode | runtime threads | ops/s | tick-late p99 | tick-late max | SQLITE_BUSY |
|---|---|---|---|---|---|
| sync rusqlite called directly in tasks | 4 | 237 | 642 ms | 642 ms | 0 |
| deadpool-sqlite `interact` (spawn_blocking) | 4 | 242 | 5.2 ms | 10.9 ms | 0 |
| pool for reads + one writer thread | 4 | 246 | 4.9 ms | 12.2 ms | 0 |
| sync direct | 8 | 352 | 107 ms | 747 ms | 0 |
| pool / spawn_blocking | 8 | 369 | 4.3 ms | 22 ms | 0 |
| pool while a Node process writes the same file | 8 | 353 | 4.1 ms | 13 ms | 0 |

(tick-late = how late a 1 ms ticker task fires: the runtime stall.) Throughput is the same; synchronous calls on the async runtime stall every handler and the WebSocket for up to 0.75 s. A single writer thread did not help (WAL + `BEGIN IMMEDIATE`). **Rule: no database call on an async worker thread.** sqlx-sqlite runs each connection on its own worker thread, which gives the pooled behaviour; the ported services keep `BEGIN IMMEDIATE` for every mutation (Node `ctx.mutate` = `.transaction(fn).immediate()`, nested calls = savepoints **[code]**).

**Shared file with the Node process** (both loop `BEGIN IMMEDIATE`, insert, touch 20 task rows, commit for 10 s) **[ran]**: Node 4632 commits, Rust 6865 commits, 0 errors either side; Rust transaction p50 0.5 ms, p99 4 ms, max 531 ms, Node max 1132 ms (SQLite busy-handler backoff, not fair under full write load; `busy_timeout` 5000 ms leaves margin). Node (3.53.2) opened the file written by 3.54.1: `quick_check` ok, all rows present.

Risks recorded from the spike:
1. SQLite 3.54.1 (Rust) vs 3.53.2 (Node): file format compatible, both directions checked; pin `libsqlite3-sys` so the bundled SQLite does not change silently while two servers share a file.
2. The bundled build differs from Node's compile options: DQS (double-quoted string literals) is accepted by Rust but rejected by Node, THREADSAFE 1 vs 2. Write SQL that passes with DQS off; ported SQL is run against both.
3. Version coupling: rusqlite (if used in tests), sqlx and any pool crate must agree on `libsqlite3-sys`; sqlx-sqlite 0.9.1 requires `<0.41`. Upgrade them together.
4. `sqlite3_auto_extension` is `unsafe` and process-wide; run it once at startup before any connection.
5. vec0 KNN over ~32k vectors is ~110 ms of CPU: always off the async threads (the sqlx worker thread is fine).

### 2.4 Other crates
Libraries spike: one Cargo project with the whole set, `cargo run --release` against a fake SMTP server and a Node-generated VAPID key **[ran]**. Versions in the lock file: axum 0.8.9, tokio 1.54.1, hyper 1.13.1, http 1.6.0, serde 1.0.230, clap 4.6.10, lettre 0.11.26, web-push-native 0.6.0 (jwt-simple 0.15.3, p256 0.14.0), reqwest 0.13.5 (rustls 0.23.48), tracing 0.1.44, tracing-subscriber 0.3.23, croner 5.0.2, nanoid 0.5.0, jsonschema 0.65.0, sha2 0.11.3, hmac 0.13.0.

| Area (Node today) | Rust choice | Evidence |
|---|---|---|
| SMTP (`nodemailer`, `AWM_SMTP_URL`) | lettre 0.11.26, features `smtp-transport`, `tokio1`, `tokio1-rustls-tls`, `builder`, `pool`, `ring`, `webpki-roots` | sent a message through `AsyncSmtpTransport::from_url("smtp://...")`, server answered 250 **[ran]**; TLS/STARTTLS and auth against a real relay: AWM-757 |
| Web Push (`web-push`, `push/vapid.ts`) | web-push-native 0.6.0 (RFC 8030 + VAPID RFC 8292; builds an `http::Request`, sending is ours) | VAPID key generated by Node `web-push` was loaded by `ES256KeyPair::from_bytes`, the derived public key equals Node's, a push request was built (aes128gcm, VAPID `Authorization`, TTL) and decrypted back **[ran]**. `vapid.json` of the board therefore keeps working. Sending through our own reqwest client lets the SSRF guard (DNS lookup that refuses private addresses, CONTRACT "Webhooks") apply as today. Alternative `web-push` 0.11.0 was last released 2025-02-22 and pulls jwt-simple + chrono **[docs]** |
| HTTP clients (GitHub, webhooks, embeddings, mail relays) | reqwest 0.13.5 (rustls, gzip) with a custom resolver for the private-address guard | built **[ran]**; resolver guard: AWM-759 |
| Cron (`packages/shared/src/cron.ts`) | croner 5.0.2, or a port of `cron.ts` if exact semantics differ | `"*/15 3 * * 1-5"` parsed, next occurrence computed **[ran]**; semantic parity with `cron.ts` is a test in AWM-718/732 |
| Ids (`nanoid`) | nanoid 0.5.0 | **[ran]** |
| Hashing (`createHash`, `createHmac`, `timingSafeEqual`, `randomBytes`) | sha2, hmac, subtle/`rand`; all uses in `packages/server/src` are sha256, hmac-sha256 and random bytes **[code]** | built **[ran]** |
| Backups (`gzip`) | flate2 1.1.11 | candidate: version read from crates.io on 2026-12-11, not built (AWM-755) |
| Logs (`log.ts`, `AWM_LOG_FORMAT`, `AWM_LOG_LEVEL`) | tracing + tracing-subscriber (`json`, `env-filter`) | built **[ran]** |
| Logs, as built in AWM-717 | hand-written logger in `awm-core::log` (serde_json, same record shape and field order as `log.ts`); `tracing` is not used because its JSON layer cannot produce `{time, level, subsystem, msg, ...fields}` | **[ran]** unit tests |
| CLI (commander) | clap 4.6 derive + env | built **[ran]** |
| TLS (`AWM_TLS_CERT/KEY`) | axum-server 0.9.2 + rustls 0.23.48 | candidate: versions from crates.io, not built; AWM-754 verifies |
| Static UI + SPA fallback | tower-http 0.7.1 `ServeDir` | candidate: version from crates.io, not built; AWM-741 verifies |
| Metrics (`metrics/registry.ts`) | hand-written text exposition (the registry is small) | **[code]** |

Every area of `rust-parity-checklist.md` has a crate: REST, WebSocket, MCP, CLI (clap), env (std + clap `env`), files (std), jobs (tokio tasks), mail, push, GitHub, webhooks, embeddings (reqwest to the LLM), backups (sqlx + flate2). The checklist's sandboxed worker (AWM-766) uses `std::process`/`tokio::process`; no extra crate.

## 3. Workspace layout and what each crate replaces

`Cargo.toml` at the repository root with `[workspace] members = ["crates/*"]`, one `[workspace.dependencies]` table holding the versions above; the toolchain is that of `awm-rust:dev` (1.99.1) and the Cargo `rust-version` the minimum that sqlx 0.9 needs (1.94). No crate depends on a crate below it in the table.

| Crate | Replaces (Node) | Contents |
|---|---|---|
| `awm-shared` | `packages/shared` | entity and request/response types (serde), limits, pure helpers (cron, repoUrl, pathPatterns, notify, taskKey), activity kinds, `ServerEvent` |
| `awm-db` | `packages/server/src/db` | pool and pragmas, `sqlite3_auto_extension`, migrations (`_migrations`), vec / FTS helpers, maintenance, backup / restore. Holds the only dialect-specific SQL (see 7) |
| `awm-core` | `packages/server/src/services`, `events.ts`, `event-relay.ts`, `leader.ts`, `errors.ts`, `log.ts` | services (every state change, activity log, bus), outbox relay, leases / leader, domain errors |
| `awm-integrations` | `mail/`, `push/`, `github/`, webhook dispatcher, embeddings client | lettre, web-push-native, reqwest clients |
| `awm-jobs` | `scheduler.ts`, sweepers, backup scheduler, embeddings worker | the 27 background loops of checklist section 6 |
| `awm-http` | `app.ts`, `http/`, `auth/`, `metrics/`, `ws.ts` | axum REST, WebSocket, auth, rate limits, static UI |
| `awm-mcp` | `packages/server/src/mcp` | rmcp service, 74 tools, resources, instructions |
| `awm-cli` | `cli.ts`, `cli/`, `worker/` | binary `awm` (clap): `serve`, `backup`, `init`, `task`, `user`, worker; wires the crates above |

Each ticket of the epic owns one of these crates; `awm-shared` is ported first (AWM-718), the skeleton, error type, config and logging in `awm-core`/`awm-cli` (AWM-717). Test layout: unit tests next to the code; the black-box parity suite (AWM-716) starts a binary and runs the same scenarios against Node and Rust.

## 4. Transaction and connection model

- One `SqlitePool` per process (read connections, several; the writer is whichever connection takes `BEGIN IMMEDIATE` - SQLite serialises writers, a dedicated writer thread was slower **[ran]**).
- Per connection: `journal_mode=WAL`, `synchronous=NORMAL`, `foreign_keys=ON`, `busy_timeout=5000`, as the Node server **[code, ran]**.
- Every mutation runs in `BEGIN IMMEDIATE`; nested service calls use savepoints (`Transaction::begin` on a transaction). Bus events are emitted after commit, plus the outbox insert inside the same transaction as today **[code]**.
- No database call from a blocking context holding an async lock; no `block_on` in handlers. The vec0 KNN and FTS queries run like any other query on a pool connection.
- PostgreSQL later: same shape with `PgPool`, `BEGIN` + row-level locks replace `BEGIN IMMEDIATE` (7).

## 5. How `@awm/shared` stays the web contract

Facts **[ran]**/**[code]**: `packages/shared/src/index.ts` is 9129 lines with 443 `z.object` and about 375 exported `*Schema`s; the web imports `@awm/shared` in 692 places and calls `parse`/`safeParse` 87 times; it uses refinements, defaults and transforms. With zod 4.6.7 `z.toJSONSchema` converts **379 of 395** exported schemas (482 KB of JSON Schema); the 16 failures are schemas with transforms or custom types (`ProjectSchema`, `TaskFilterSchema`, `TaskListQuerySchema`, `NotificationSettingsSchema`, ...), which need `io: 'input'`/`unrepresentable: 'any'` or an explicit hand-written schema entry. `z.fromJSONSchema` also exists in this zod.

Options:
1. Generate zod (TypeScript) from Rust (schemars/utoipa -> JSON Schema -> zod). Rejected: the zod file carries transforms, refinements, limits and defaults that the web depends on and that JSON Schema cannot express; a generator would lose them or the web would rewrite 692 imports. It would also bind the web to the Rust build before cutover.
2. **Keep zod as source of truth, export JSON Schema, drift-check Rust (chosen).**
   - A script (`scripts/export-contract.mjs`) writes `crates/awm-shared/contract/*.json` from `@awm/shared` (`z.toJSONSchema`, output mode for responses, input mode for requests); the generated files are committed so the Rust side builds without Node.
   - Rust DTOs are written by hand with serde (types are small and reviewed together with the service port); `deny_unknown_fields` is not used on responses.
   - Drift check, run by `pnpm check` and the parity suite: (a) the committed JSON equals a fresh export (a changed zod schema fails until the file is regenerated, which makes the Rust owner look at it); (b) every REST/MCP/WebSocket response of the parity scenarios is validated against its exported schema with the `jsonschema` crate (0.65.0 loaded a zod-exported `Task` schema and rejected an invalid instance with 21 errors **[ran]**); (c) tool `inputSchema`s for `tools/list` are the exported ones (2.2).
   - After the Rust cutover and the end of the Node server, zod is still the web contract; moving the contract to Rust-first is a separate decision for a later epic, not part of this rewrite.

## 6. Cutover: side by side on the same schema, one blue/green switch

Mechanics today **[code]**: `scripts/deploy.mjs` builds, backs up, starts the idle colour, waits for health, makes sure the proxy runs, then drains the old one; the image healthcheck runs `node` inside the container against `/api/health`; the server answers 503 `draining` after SIGTERM (`lifecycle.ts`). Migrations are expand/contract so old and new run on one DB. The leader lease is a `leases` row (`leader`, ttl 15 s, renew 5 s, holder = host:pid:random), the event relay is the `server_events` outbox (poll 500 ms, rows tagged with `origin`, pruned by the leader after 5 min), migrations are an ordered list in `db/migrations.ts` (91 entries, 11 with a `run` callback) applied under `BEGIN IMMEDIATE` with a re-check, and unknown ids are skipped **[code]**.

Requirements this puts on the Rust server:

1. **Same schema, same file.** The Rust binary opens the Node database as is. Its migration list is a port of `migrations.ts` with identical ids; the 11 migrations with `run` callbacks are ported as Rust functions. `pnpm check` gains a comparison of the Node and Rust id lists until stage 9. A migration is added to **both** lists in the same PR while both servers are alive. Rust applies migrations the same way (`BEGIN IMMEDIATE`, re-check, record id) and skips unknown ids, so a rollback to the Node image works (CONTRACT "Migrations: expand/contract").
2. **Event relay interoperates in both directions.** Rust writes `server_events` rows with the same columns, `payload` = the JSON of `ServerEventSchema`, `origin` any unique string, ISO-8601 `created_at`; it relays rows of other origins to its WebSocket clients and Node does the same for Rust rows. The parity suite runs one scenario with a Node and a Rust process on one database and checks that an event emitted on one side reaches a WebSocket client of the other. The 28 bus event types are byte-compatible JSON.
3. **Leader lease interoperates.** Same table, row name `leader`, same ISO-8601 UTC `expires_at` strings, the same single-statement upsert (`ON CONFLICT ... WHERE holder = excluded.holder OR expires_at <= ?`), same ttl/renew values, same `seedDue`/`claimDue` rows for run-at-most-once-per-interval jobs. At the switch either process may lead; every leader-only loop (embeddings, schedules, sweepers, backups) must be idempotent across a leader change, which Node already guarantees (due times stored in `leases`). Holder ids from Rust use the same `host:pid:random` form.
4. **Health and drain.** `GET /api/health` returns the same JSON (`status`, `name`, `protocolVersion`, ...) and 503 `draining` after SIGTERM, with the same `AWM_DRAIN_DELAY_MS` / `AWM_DRAIN_TIMEOUT_MS`. The Rust image has no Node, so its healthcheck is an `awm health` subcommand and `docker-compose.yml` / `deploy.mjs` change in stage 9 only (the deploy script health-checks through the proxy; no change to the Caddy layout).
5. **Protocol 52 and instructions are identical** (MCP instructions, CLAUDE.md block text, plugin `protocolLines`); a protocol bump during the rewrite is made in the Node server and ported, never only in Rust.
6. **Backups and volume.** Rust reads `AWM_DB_PATH`/`AWM_HOME`, the existing `vapid.json`, `token`, and the `backups/` directory; a pre-switch backup (deploy.mjs already makes one) is the rollback point. Writing a backup must use the SQLite online backup (`VACUUM INTO` or the backup API; `rusqlite`'s backup feature was not tested, sqlx runs `VACUUM INTO` as plain SQL, AWM-722 verifies).
7. **Rollback.** `awm:previous` keeps the Node image; because no schema change is made by the Rust build that Node cannot read, switching back needs no data step. Schema changes of the rewrite stay additive until the PostgreSQL move.
8. **No Rust on the live board before stage 9** (AWM-770); before that, the Rust binary runs only against copies in tests and against a throwaway stack with `deploy.mjs -p <project>` + `AWM_PORT` + `AWM_VOLUME`.

## 7. Database: PostgreSQL after the Rust cutover (milestone "Rust server 10")

Decided: PostgreSQL only, switched after the Rust cutover, SQLite removed after the data move (AWM-778). Consequences written down here:

- **Driver:** sqlx with `postgres` is already in the build (2.3). `PgPool` replaces `SqlitePool`; `sqlx::migrate!` or the existing id-list runner is used with a PostgreSQL migration set that starts from the SQLite schema as it is at the switch.
- **What must be rewritten** (SQLite-specific SQL, to be kept in `awm-db` behind repository functions so services never contain dialect SQL): FTS5 `MATCH` / `bm25` / `snippet` / `highlight` -> a `tsvector` column with a GIN index, `ts_rank`, `ts_headline`; vec0 KNN -> `pgvector` (crate pgvector 0.4.2 **[docs]**) with an HNSW or ivfflat cosine index; `?` placeholders -> `$n` (whether SQLite accepts `$n` positionally through sqlx was not tested and is not assumed); `BEGIN IMMEDIATE` -> `BEGIN` plus `SELECT ... FOR UPDATE` / advisory locks where the code relies on the single-writer property; `INSERT OR IGNORE` -> `ON CONFLICT DO NOTHING`; ISO-8601 text timestamps -> `timestamptz` (or kept as text first, decided with the schema); `PRAGMA`s, `VACUUM`, `PRAGMA foreign_key_check` and the online backup in `maintenance.ts` -> `pg_dump`-based or managed backups.
- **Rule for the rewrite stages (AWM-719..761):** write portable SQL where it costs nothing (explicit columns, `ON CONFLICT`, no SQLite functions outside FTS/vec), and mark every SQLite-only statement with a `-- dialect: sqlite` comment so the later port can list them with grep. No dual-dialect abstraction is built now.
- **Leader lease and relay on PostgreSQL:** keep the table-based lease and outbox first (works unchanged); `LISTEN/NOTIFY` replaces polling only if measured needed.
- **Data move:** `awm migrate-db` (AWM-778): reads the SQLite file read-only, creates the PostgreSQL schema, copies tables in dependency order, rebuilds search documents and embeddings (vectors can be copied), then compares row counts and checksums; the server is stopped for it (planned stop/start deploy, noted in the PR).
- **SQLite removal:** after the move the `sqlite` feature, `sqlite-vec`, the SQLite migration list, the `awm backup` file format (`awm-*.db.gz`) and the SQLite pragmas are deleted; backup/restore become PostgreSQL based.
- **`awm init` and a single-machine install then need a PostgreSQL server.** `AWM_DB_PATH` is replaced by `AWM_DATABASE_URL` (`postgres://...`). `awm serve` without it fails with an explanation. `awm init` offers (a) a connection URL, (b) a `docker compose` snippet with a `postgres` + pgvector service and a volume, and does not install PostgreSQL itself. This raises the cost of a one-binary quick start; it follows the owner's decision. **Open question for the owner, not blocking this ADR:** whether a bundled/embedded PostgreSQL for `awm serve --local` is wanted, or whether Docker/system PostgreSQL is accepted for single-machine installs.

## 8. Open risks (carried into the tickets)

| Risk | Where it lands |
|---|---|
| rmcp releases a new spec generation every few months (3.x implements 2026-07-28, sessions removed) | pin the version; AWM-749 |
| `new_dyn` tools are not schema-validated; serde error wording differs from zod | AWM-749 tests every tool with a bad argument; agent-visible error texts compared in parity |
| `allowed_hosts` default is loopback only | AWM-749/754: set from `AWM_ALLOWED_HOSTS` |
| MCP cancellation on disconnect not tested | AWM-751 |
| 16 of 395 zod schemas do not export to JSON Schema | export script handles them with `io`/overrides, listed in AWM-716 |
| Two bundled SQLite versions on one file; DQS and THREADSAFE differ | pin `libsqlite3-sys`; run ported SQL against both; AWM-719 |
| sqlx 0.9 `AssertSqlSafe` for runtime-built SQL | confined to `awm-db` search code; AWM-736 |
| busy-handler tail latency (about 1 s) with two writers during the switch window | acceptable; keep `busy_timeout` 5000; the window is the drain period |
| Web Push, SMTP TLS/auth and the SSRF resolver were verified only in part (request building and plain SMTP) | AWM-757, 758, 759 verify against real endpoints before stage 9 |
| No C compiler on the build host | all builds run in `awm-rust:dev` (Docker) until AWM-717 adds the script; release binaries (AWM-767) are built in CI-like release jobs, not on this host |
| PostgreSQL requirement for single-machine installs | question in 7 |

## 9. Reproducing the spikes

Scratch directory (not committed): `/tmp/claude-1000/-home-mazek27-AgentWorkingManager/45705573-7bdc-4bc9-987e-00bcc9102372/scratchpad/spike/` with `mcp/` (rmcp server), `client.mjs` (SDK client, `node client.mjs http://127.0.0.1:4791/mcp`), `db-rs/` (rusqlite/sqlx benchmark and probes, `node/knn.cjs`, `node/writer.cjs`), `libs/` (SMTP, Web Push, cron, JSON Schema check, `gen.mjs` creates the VAPID key and the zod export), `db/` (backup copy). Build command used everywhere: `docker run --rm --user $(id -u):$(id -g) -e CARGO_HOME=/cargo -e HOME=/tmp -v $HOME/.cargo-docker:/cargo -v "$PWD":/w -w /w --network host awm-rust:dev cargo <build|run --release>`.
