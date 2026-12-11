# Adding a REST route group in Rust (recipe)

Written with AWM-741 (HTTP app in `crates/awm-http`). The worked example is `crates/awm-http/src/routes/projects.rs`
(four routes end to end). The Node file `packages/server/src/http/routes/<group>.ts` and its tests are the
specification; status codes, JSON shape, error texts and header behaviour must match.

## 1. One file per group, nothing shared

`crates/awm-http/src/routes/mod.rs` already declares every group (`pub mod tasks;` ...) and merges
`<group>::routes()` in alphabetical order. Each group file is a stub `pub fn routes() -> Router<Arc<AppState>>`.
A route ticket therefore edits ONLY its own `routes/<group>.rs` (and its tests), never `mod.rs`, `lib.rs` or a
neighbour's file, so parallel tickets never touch the same lines. A group that needs a new shared helper puts it in
its own file first and asks for a move later.

Paths are absolute (`/api/tasks/{id}`, axum 0.8 syntax), because the groups are merged flat.

## 2. The middleware is already there

Order (outermost first, same as `app.ts`): request id, access log, client IP, Host guard, security headers, CORS,
Origin guard, rate limit, body limit, auth guard, agent credentials, project access guard, wrong-method -> 404, routes,
static UI fallback. A handler never re-checks any of it. What it can rely on:

- Authenticated caller: `current_user()` (task-local `RequestUser`), `auth::can_manage_users()`, `viewer_forbidden`.
- Acting agent: the `ActingAgent(actor)` extractor (verifies `X-AWM-Agent` against the presented credential).
- Project scoping: `project_access_guard` answers 404/403/409 for `/api/projects/{id}/...` and task/agent paths.
- Client IP and proxy facts: `Extension<ClientInfo>`; `AppState` holds `services`, `auth`, `limits`, flags.

## 3. Handler pattern

```rust
async fn create(State(app): State<Arc<AppState>>, ActingAgent(actor): ActingAgent, req: Request)
    -> Result<(StatusCode, Json<Thing>), ApiError> {
    let input: CreateThingInput = parse_body(req, validate_create_thing_input).await?;   // 415 / 400 / 422 like Node
    Ok((StatusCode::CREATED, Json(app.services.get::<ThingsService>().create(input, &actor).await?)))
}
```

- Services: `app.services.get::<T>()`. Domain errors (`AwmError`) convert with `?` into `ApiError` (404/409/502/503).
- Query strings: `parse_query::<T>(req.uri().query())`. Do not hold `&Request` across an `.await` (the body is not
  `Sync`); take owned pieces first.
- Errors you build yourself: `json_error(status, msg)` or `errors::not_found()`.
- Validate with the `validate_*` functions of `awm-shared` (the single source of truth, as zod is in Node).
  Known gap: a validation failure is returned as ONE issue (`custom`, empty path) where Node returns the full zod issue
  list in `details`; the status and `error` text match. Closing it means exposing issues from `awm-shared`.
- `Activity.payload` is a `serde_json::Map` (`preserve_order`), so stored key order survives into REST output like Node.

## 4. Proving a group

1. Build: `node scripts/cargo.mjs build -p awm-cli`.
2. `node scripts/parity.mjs --target $PWD/target/debug/awm <file filter>` runs the Node parity scenarios against the
   Rust binary (throwaway port and temp DB). Goldens are recorded from Node only (`--record`), never to make Rust pass.
3. In-crate: add tests to `crates/awm-http/src/tests.rs` style (`tower::ServiceExt::oneshot` against `router(state)`;
   insert `ConnectInfo<SocketAddr>` by hand) in a file of your own (`routes/<group>/tests.rs`).
4. `node scripts/cargo.mjs test -p awm-http`, `node scripts/cargo.mjs @lint`, `pnpm check`, `pnpm lint`.
5. Tick your lines in `rust-parity-checklist.md`.

## 5. Not in `awm-http` yet (other tickets)

`/api/ws`, `/metrics` body (`/mcp` is `crates/awm-http/src/mcp/`, recipe `docs/plans/rust-mcp-tools.md`), `/api/health/details`, `/api/meta`, `AWM_TRUST_PROXY` `subnet` keyword, `Range`
requests on static files, `authLogLines` (startup auth log lines), dev CORS origins (Rust behaves like
`NODE_ENV=production`).
