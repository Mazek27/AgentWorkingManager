# Porting a service to Rust (recipe)

Written with AWM-723 (container, actor, activity log, event bus). REST routes: see rust-http-routes.md. Read it, then copy the worked example: the activity
service, `crates/awm-core/src/services/activity.rs` (+ `activity/tests.rs`) and `crates/awm-db/src/repo/activity.rs`.
The Node file and its vitest cases are the specification; behaviour, messages, JSON shape and event order must match.

## 1. Where things live

| Node | Rust |
|---|---|
| `services/<name>.ts` | `crates/awm-core/src/services/<name>.rs` (snake_case; tests in `<name>/tests.rs`) |
| SQL inside it (drizzle) | `crates/awm-db/src/repo/<name>.rs`: the only place SQL is written (ADR-3, ADR-7) |
| `createXService(ctx, deps)` | `impl Service for XService { fn build(svc: &Services) -> Self }` |
| `ServiceContext` | `services::context::ServiceContext` (`db`, `bus`, `mutate`, `emit`, `subscribe`) |
| `Actor` | `services::context::Actor` (pass `&Actor`; `&Actor::default()` = the UI) |
| `runAsUser` / `currentUser` | `services::request_user::{run_as_user, current_user, human_user_columns}` |
| `events.ts` `EventBus` | `awm_core::events::EventBus` |
| `activity.record` | `ActivityService::record(tx, RecordActivityInput, RecordActivityOptions)` |
| `emitTaskChanged` / `mergeTaskChanged` | `services::task_events::{emit_task_changed, merge_task_changed, dedupe_events}` |

All 86 remaining Node service files already have an empty `services/<name>.rs` and `repo/<name>.rs` that are declared
in `services/mod.rs` / `repo/mod.rs`. **Adding a service never edits a shared file**: you fill your two files and
your tests. The only shared lines you may touch:

* `services/eager.rs`, one block, only if your service just registers a hook with another service
  (`activity.on_recorded`: webhook outbox, auto-watch, notification router) or a bus listener, so nothing would ever
  ask for it. Everything else is built lazily on the first `get`.
* `awm-shared`, `rows.rs` (generated): never by hand.
* A new mod that is not a Node service file (rare): add a block to `services/mod.rs` as `// --- name` + `pub mod name;`
  + a blank line, so neighbours' blocks stay untouched.

## 2. The container

`Services::new(ctx).with_config(MyConfig {..}).start()` (`services/container.rs`). There is no struct with one field per
service: callers ask `services.get::<TasksService>()` (an `Arc`, built once, on first use). Inside `build`, take
dependencies with `svc.get::<Other>()`, the context with `svc.ctx().clone()` and settings with
`svc.config::<MyConfig>()` (`T::default()` when nobody injected one; tests inject clocks the way Node tests pass
`config.sprints`). A dependency cycle deadlocks the first `get`: break it with a hook, as Node does.

A service is a cheap-clone handle (`#[derive(Clone)]`, shared state in `Arc`), because a `ctx.mutate` closure cannot
borrow `&self`: write `let this = self.clone(); ctx.mutate(|tx| Box::pin(async move { this.x(tx).await }))`.
Hook lists and caches are `Arc<Mutex<..>>` (never held across an `.await`).

## 3. A method end to end

```rust
pub async fn update(&self, id: &str, input: UpdateX, actor: &Actor) -> Result<X, AwmError> {
    let (this, id, actor) = (self.clone(), id.to_string(), actor.clone());
    self.ctx.mutate(|tx| Box::pin(async move {
        let row = repo::x::find(tx.conn(), &id).await?.ok_or_else(|| AwmError::not_found("X", &id, None))?; // 404
        repo::x::update(tx.conn(), &id, &input).await?;
        this.activity.record(tx, RecordActivityInput { agent_id: actor.agent_id.clone(), ..}, Default::default()).await?;
        emit_task_changed(tx, &row.project_id, &row.task_id, None, None).await?;   // or tx.emit(ServerEvent::new(..))
        Ok(to_x(row)?)
    })).await
}
```

* **Actor**: an explicit `&Actor` parameter on every call that writes, as Node (`isAgentActor` = `Actor::is_agent`;
  `via_mcp`, `replayed` keep their meaning). The human behind a request is NOT a parameter: it is the task-local
  `current_user()` (`human_user_columns(agent_id)` fills `user_id` / `user_name`, as `humanUserColumns`). It does not
  cross `tokio::spawn`; a spawned job that acts for the requester wraps itself in `run_as_user`.
* **Transactions**: every write is one `ctx.mutate` (`BEGIN IMMEDIATE`). A service method called from another
  service's transaction takes `tx: &mut Tx<ServerEvent>` instead of opening its own (the Node nested `mutate`); give
  such a method a public wrapper that opens the transaction when a caller needs it standalone. A step that may fail
  without failing the whole write runs in `tx.nested(..)` (savepoint: its writes, events and callbacks are dropped).
* **Events**: `tx.emit(event)` inside a transaction (published after the outermost commit, de-duplicated and merged in
  `dedupe_events`, the port of the batch loop of `createContext`); `ctx.emit` only outside one. Side effects outside
  the database (Web Push, mail kick) go in `tx.after_commit(..)`; they run after the events and are dropped on
  rollback. Build events with `ServerEvent::new(type, project_id)` and set the other fields (`..` struct update).
  `task.changed` carries the status after the change: use `emit_task_changed`.
* **Activity**: `activity.record(tx, ..)` in the same transaction; the payload is a `serde_json::Map` whose insertion
  order is the stored order (JSON-key order is part of the row, as `JSON.stringify`). `RecordActivityOptions::emit =
  false` for bulk paths that emit one project-level event.
* **Reads** that need no transaction use `ctx.db.pool().acquire()` and the same repo functions. In a `:memory:` test
  database (one connection) do not read through the pool while a `mutate` closure is running; use `tx.conn()`.
* **Errors**: return `AwmError` (messages byte-for-byte as Node: `AwmError::not_found("Task", id, hint)`,
  `InvalidInput`, `Conflict`, `Forbidden`, ...). `?` on a `sqlx::Error` gives `AwmError::Internal` (500, generic text).
  A hook or repo error rolls the transaction back.
* **Time and ids**: `crate::util::{now, new_id}` (ISO-8601 millisecond `Z` string, 12-char nanoid). **Date crate: use
  `chrono` in the service layer** (`awm-core`, `awm-db` already do; `Local` is needed for backups). `jiff` stays inside
  `awm-shared`, whose cron helpers need its bundled tz database; do not import it elsewhere, call the `awm-shared`
  helper (`helpers::cron::*`) instead. `awm-db` now takes `canonical_time_zone` and `derive_project_key` from
  `awm-shared`.
* **JS string semantics** that bite: `String.length` and `slice` count UTF-16 units (see `clip` in `activity.rs`),
  `JSON.stringify` order is insertion order (`serde_json` has `preserve_order`; `awm-shared` types keep `payload` as
  `BTreeMap`, so build rows from `Map`), `undefined` vs `null` (`skip_serializing_if` in `awm-shared`).

## 4. Repository functions (`awm-db/src/repo/<name>.rs`)

* `pub async fn name(conn: &mut SqliteConnection, ..) -> Result<T, sqlx::Error>`; return the row types of
  `awm_db::rows` (`ActivityRow`, ...), never `awm-shared` entities: the service converts (`to_activity`).
* One statement per function, static SQL strings; a dynamic `WHERE` picks between static strings (see
  `activity::list`) or uses `sqlx::AssertSqlSafe(format!(..))` over constants only, never over user input. Bind
  everything.
* Mark every SQLite-only construct with a `// -- dialect: sqlite (reason)` comment above the statement: `rowid`,
  FTS5, `json_extract` / `json_each`, `COLLATE NOCASE`, `strftime`, `INSERT OR ..`. The PostgreSQL stage greps for it
  (ADR-7); `rowid` as the tie-break of one millisecond is the example.
* No embeddings (ADR-8): skip every `embeddings` / `search_vec` branch of the Node file.

## 5. Tests: Node vitest case -> Rust test

Port the cases of `<name>.test.ts` and the cases of other test files that exercise the service (grep the test tree for
its methods: `services.test.ts`, `http/*.test.ts`), one Rust test per `it(...)`, same title in a comment
(`// Ported from x.test.ts "..."`). The fixture is `Db::open(":memory:")` + `awm_db::migrations::run_migrations(pool)`
+ `ServiceContext::new(db, EventBus::new())`, a subscriber collecting events, and plain `INSERT`s of the few parent
rows (see `activity/tests.rs` `fx()`; until the projects / agents / tasks services exist, raw SQL, afterwards their
service calls). Assert events with `==` against `ServerEvent::new(..)` values; assert the stored row, not only the
return value, when column order or JSON text matters. HTTP-level cases (status codes, query parsing) belong to the
route ticket; keep the service-level part. Run `node scripts/cargo.mjs test -p awm-core <filter>` (only your crate).

A database comparison (same calls on Node and Rust leave the same rows) is cheap once the parity suite can start the
Rust binary (`pnpm parity --target`); until then the stored-row assertions above stand in.

## 6. Checklist for a ticket

1. Read the Node file and every test that mentions it; list its public methods and the events and activity types each
   one emits (these are the contract, `docs/CONTRACT.md`).
2. `repo/<name>.rs` first (queries), then `services/<name>.rs`, then `<name>/tests.rs`.
3. Register nothing (section 1); `eager.rs` only for hook-only services.
4. `node scripts/cargo.mjs test -p awm-core`, `node scripts/cargo.mjs @lint`, `pnpm check`, `pnpm lint`.
5. Tick your lines in `rust-parity-checklist.md`.
