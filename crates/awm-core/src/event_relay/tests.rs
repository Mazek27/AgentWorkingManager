//! Ported from `event-relay.test.ts` and `event-relay.integration.test.ts`. The "two processes" are two `Db` handles
//! (own pools) on one file database; the Node-shaped rows are the exact text `insertServerEvent` writes
//! (`JSON.stringify(event)`, `new Date(ms).toISOString()`), so a row written by Node is read as Node writes it.

use super::*;
use awm_shared::model_d::ServerEventType;
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU32, Ordering};

struct TempDir(PathBuf);

impl TempDir {
    fn new() -> Self {
        static N: AtomicU32 = AtomicU32::new(0);
        let p = std::env::temp_dir().join(format!(
            "awm-relay-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&p);
        std::fs::create_dir_all(&p).unwrap();
        Self(p)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

type Seen = Arc<Mutex<Vec<ServerEvent>>>;

fn ev(t: ServerEventType, task: &str) -> ServerEvent {
    ServerEvent {
        task_id: Some(task.into()),
        ..ServerEvent::new(t, "p1")
    }
}

async fn open(path: &std::path::Path) -> Db<ServerEvent> {
    let db = Db::<ServerEvent>::open(path).await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    db
}

async fn mem() -> Db<ServerEvent> {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    db
}

fn relayed_on(bus: &EventBus) -> Seen {
    let seen: Seen = Arc::default();
    let s = seen.clone();
    bus.subscribe(move |e| s.lock().unwrap().push(e.clone()), true);
    seen
}

async fn raw_insert(db: &Db<ServerEvent>, origin: &str, payload: &str, created_at: &str) {
    awm_db::query(
        "INSERT INTO server_events (project_id, origin, payload, created_at) VALUES (NULL, ?, ?, ?)",
    )
    .bind(origin)
    .bind(payload)
    .bind(created_at)
    .execute(db.pool())
    .await
    .unwrap();
}

async fn count(db: &Db<ServerEvent>) -> i64 {
    awm_db::query_scalar("SELECT count(*) FROM server_events")
        .fetch_one(db.pool())
        .await
        .unwrap()
}

fn opts(origin: &str) -> EventRelayOptions {
    EventRelayOptions {
        poll: Duration::from_secs(3600),
        ..EventRelayOptions::new(origin)
    }
}

// Ported from event-relay.test.ts "eventRelayEnabled is on unless AWM_EVENT_RELAY is off"
#[test]
fn enabled_unless_off() {
    assert!(event_relay_enabled(None));
    assert!(event_relay_enabled(Some("on")));
    assert!(!event_relay_enabled(Some(" OFF ")));
}

// Ported from "outbox emit inserts a row with origin, project and payload"
#[tokio::test]
async fn emit_inserts_a_row_with_origin_project_and_payload() {
    let db = mem().await;
    let bus = EventBus::new();
    let outbox = attach_outbox(&bus, &db, "host:1:abc");
    let e = ev(ServerEventType::TaskChanged, "t1");
    bus.emit(&e);
    outbox.flush().await;
    let rows: Vec<(Option<String>, String, String, String)> =
        awm_db::query_as("SELECT project_id, origin, payload, created_at FROM server_events")
            .fetch_all(db.pool())
            .await
            .unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].0.as_deref(), Some("p1"));
    assert_eq!(rows[0].1, "host:1:abc");
    assert_eq!(serde_json::from_str::<ServerEvent>(&rows[0].2).unwrap(), e);
    assert!(DateTime::parse_from_rfc3339(&rows[0].3).is_ok());
}

// Ported from "detach stops inserting"
#[tokio::test]
async fn detach_stops_inserting() {
    let db = mem().await;
    let bus = EventBus::new();
    let outbox = attach_outbox(&bus, &db, "o");
    outbox.detach();
    bus.emit(&ev(ServerEventType::TaskChanged, "t1"));
    outbox.flush().await;
    assert_eq!(count(&db).await, 0);
}

// Ported from "a failing outbox does not throw and listeners still run" (a closed pool is the failing database)
#[tokio::test]
async fn a_failing_outbox_does_not_stop_listeners() {
    let db = mem().await;
    let bus = EventBus::new();
    let seen: Seen = Arc::default();
    let s = seen.clone();
    bus.subscribe(move |e| s.lock().unwrap().push(e.clone()), false);
    let outbox = attach_outbox(&bus, &db, "o");
    db.pool().close().await;
    bus.emit(&ev(ServerEventType::TaskChanged, "t1"));
    outbox.flush().await;
    assert_eq!(seen.lock().unwrap().len(), 1);
}

// Ported from "startEventRelay starts at max(seq), relays other origins once, skips its own rows and never re-inserts"
#[tokio::test]
async fn relays_other_origins_once_and_never_reinserts() {
    let dir = TempDir::new();
    let path = dir.0.join("awm.db");
    let (mine, other) = (open(&path).await, open(&path).await);
    let e1 = ev(ServerEventType::TaskChanged, "t1");
    let e2 = ev(ServerEventType::TaskChanged, "t2");
    insert_server_event(&other, &e1, "other", 1).await.unwrap(); // history before start: not replayed
    let bus = EventBus::new();
    let outbox = attach_outbox(&bus, &mine, "self");
    let seen = relayed_on(&bus);
    let relay = start_event_relay(&bus, &mine, opts("self")).await;
    assert_eq!(relay.poll().await, 0);
    insert_server_event(&other, &e2, "other", 2).await.unwrap();
    insert_server_event(&other, &e1, "self", 3).await.unwrap();
    assert_eq!(relay.poll().await, 1);
    assert_eq!(*seen.lock().unwrap(), vec![e2]);
    assert_eq!(relay.poll().await, 0);
    outbox.flush().await;
    assert_eq!(count(&mine).await, 3);
}

// Ported from "skips invalid payloads without throwing"
#[tokio::test]
async fn skips_invalid_payloads() {
    let dir = TempDir::new();
    let path = dir.0.join("awm.db");
    let (mine, other) = (open(&path).await, open(&path).await);
    let bus = EventBus::new();
    let seen = relayed_on(&bus);
    let relay = start_event_relay(&bus, &mine, opts("self")).await;
    raw_insert(&other, "other", "{not json", "2026-01-01T00:00:00.000Z").await;
    raw_insert(
        &other,
        "other",
        r#"{"type":"nope"}"#,
        "2026-01-01T00:00:00.000Z",
    )
    .await;
    let e2 = ev(ServerEventType::TaskChanged, "t2");
    insert_server_event(&other, &e2, "other", 1).await.unwrap();
    assert_eq!(relay.poll().await, 1);
    assert_eq!(*seen.lock().unwrap(), vec![e2]);
}

// Ported from "prunes rows past the retention only when leader, at most once per pruneEveryMs"
#[tokio::test]
async fn prunes_only_when_leader_at_most_once_per_interval() {
    let db = mem().await;
    let t0 = DateTime::parse_from_rfc3339("2026-01-01T00:00:00Z")
        .unwrap()
        .timestamp_millis();
    let e = ev(ServerEventType::TaskChanged, "t1");
    insert_server_event(&db, &e, "o", t0 - 6 * 60_000)
        .await
        .unwrap();
    insert_server_event(&db, &e, "o", t0 - 60_000)
        .await
        .unwrap();
    let leader = Arc::new(Mutex::new(false));
    let now = Arc::new(Mutex::new(t0));
    let (l, n) = (leader.clone(), now.clone());
    let relay = start_event_relay(
        &EventBus::new(),
        &db,
        EventRelayOptions {
            is_leader: Some(Arc::new(move || *l.lock().unwrap())),
            now: Arc::new(move || *n.lock().unwrap()),
            ..opts("self")
        },
    )
    .await;
    relay.poll().await;
    assert_eq!(count(&db).await, 2);
    *leader.lock().unwrap() = true;
    relay.poll().await;
    assert_eq!(count(&db).await, 1);
    insert_server_event(&db, &e, "o", t0 - 10 * 60_000)
        .await
        .unwrap();
    *now.lock().unwrap() = t0 + 30_000;
    relay.poll().await; // within prune_every_ms: no prune
    assert_eq!(count(&db).await, 2);
    *now.lock().unwrap() = t0 + 60_000;
    relay.poll().await; // cutoff t0 - 4 min: the 10-min-old row goes, the 1-min-old one stays
    assert_eq!(count(&db).await, 1);
}

// Ported from "pruneServerEvents returns the number of deleted rows"
#[tokio::test]
async fn prune_returns_the_number_deleted() {
    let db = mem().await;
    let t0 = 1_800_000_000_000;
    let e = ev(ServerEventType::TaskChanged, "t1");
    insert_server_event(&db, &e, "o", t0 - 6 * 60_000)
        .await
        .unwrap();
    insert_server_event(&db, &e, "o", t0).await.unwrap();
    assert_eq!(prune_server_events(&db, 5 * 60_000, t0).await.unwrap(), 1);
}

/// Waits for `cond` with a generous bound, so the result does not depend on how long a loaded host takes.
async fn wait_until(cond: impl Fn() -> bool) {
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    while !cond() {
        assert!(
            std::time::Instant::now() < deadline,
            "condition not reached in 30 s"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

// Ported from "stop() clears the timer"
#[tokio::test]
async fn stop_ends_the_timer() {
    let dir = TempDir::new();
    let path = dir.0.join("awm.db");
    let (mine, other) = (open(&path).await, open(&path).await);
    let bus = EventBus::new();
    let seen = relayed_on(&bus);
    let mut relay = start_event_relay(
        &bus,
        &mine,
        EventRelayOptions {
            poll: Duration::from_millis(20),
            ..opts("self")
        },
    )
    .await;
    let e = ev(ServerEventType::TaskChanged, "t1");
    insert_server_event(&other, &e, "other", 1).await.unwrap();
    wait_until(|| seen.lock().unwrap().len() == 1).await;
    let timer = relay.task.as_ref().unwrap().abort_handle();
    relay.stop();
    wait_until(|| timer.is_finished()).await; // a finished timer cannot poll again
    insert_server_event(&other, &e, "other", 2).await.unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(seen.lock().unwrap().len(), 1);
}

// Ported from event-relay.integration.test.ts "a REST write on A reaches B exactly once ..." and "a CLI-style
// writer": one outbox row per emit, the other process sees it once, relayed events are not written again.
#[tokio::test]
async fn emit_on_a_reaches_b_once_with_one_row() {
    let dir = TempDir::new();
    let path = dir.0.join("awm.db");
    let (a, b) = (open(&path).await, open(&path).await);
    let (bus_a, bus_b) = (EventBus::new(), EventBus::new());
    let out_a = attach_outbox(&bus_a, &a, "a");
    let out_b = attach_outbox(&bus_b, &b, "b");
    let (on_a, on_b) = (relayed_on(&bus_a), relayed_on(&bus_b));
    let mut opts_a = opts("a");
    opts_a.poll = Duration::from_millis(20);
    let _ra = start_event_relay(&bus_a, &a, opts_a).await;
    let mut opts_b = opts("b");
    opts_b.poll = Duration::from_millis(20);
    let _rb = start_event_relay(&bus_b, &b, opts_b).await;
    let e = ev(ServerEventType::TaskChanged, "t1");
    bus_a.emit(&e);
    out_a.flush().await;
    tokio::time::sleep(Duration::from_millis(300)).await; // several polls: a re-relay would show up
    out_b.flush().await;
    assert_eq!(*on_a.lock().unwrap(), vec![e.clone()]);
    assert_eq!(*on_b.lock().unwrap(), vec![e]);
    assert_eq!(count(&a).await, 1);
}

// AWM-748: Node and Rust on one database (ADR-6).
mod interop {
    use super::*;

    /// A row exactly as the Node `insertServerEvent` writes it: `JSON.stringify(event)` (key order of the
    /// emitting code, `undefined` fields absent) and `new Date(ms).toISOString()`.
    const NODE_PAYLOAD: &str = r#"{"type":"task.changed","projectId":"p1","taskId":"t9","status":"in_progress","from":"todo"}"#;
    const NODE_STAMP: &str = "2026-12-11T16:59:50.838Z";

    #[tokio::test]
    async fn a_row_written_by_node_is_delivered_by_rust() {
        let dir = TempDir::new();
        let path = dir.0.join("awm.db");
        let (rust, node) = (open(&path).await, open(&path).await);
        let bus = EventBus::new();
        let seen = relayed_on(&bus);
        let relay = start_event_relay(&bus, &rust, opts("rust:1")).await;
        // Node also writes `project_id` and an origin of the form `host:pid:random` (`processHolderId`).
        awm_db::query(
            "INSERT INTO server_events (project_id, origin, payload, created_at) VALUES ('p1', 'box:4242:k3Jd9sLq', ?, ?)",
        )
        .bind(NODE_PAYLOAD)
        .bind(NODE_STAMP)
        .execute(node.pool())
        .await
        .unwrap();
        assert_eq!(relay.poll().await, 1);
        let got = seen.lock().unwrap().clone();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].r#type, ServerEventType::TaskChanged);
        assert_eq!(got[0].task_id.as_deref(), Some("t9"));
        assert_eq!(got[0].status, Some(awm_shared::model_a::Status::InProgress));
    }

    #[tokio::test]
    async fn a_row_written_by_rust_has_the_shape_node_reads() {
        let db = mem().await;
        let e = ServerEvent {
            status: Some(awm_shared::model_a::Status::InProgress),
            from: Some(awm_shared::model_a::Status::Todo),
            ..ev(ServerEventType::TaskChanged, "t9")
        };
        // 2026-12-11T16:59:50.838Z
        insert_server_event(&db, &e, "box:4242:k3Jd9sLq", 1_797_008_390_838)
            .await
            .unwrap();
        let (project, origin, payload, stamp): (Option<String>, String, String, String) =
            awm_db::query_as("SELECT project_id, origin, payload, created_at FROM server_events")
                .fetch_one(db.pool())
                .await
                .unwrap();
        assert_eq!(project.as_deref(), Some("p1"));
        assert_eq!(origin, "box:4242:k3Jd9sLq");
        // camelCase keys, absent optionals (Node's `ServerEventSchema` rejects `null` for them), no extras.
        assert_eq!(
            payload,
            r#"{"type":"task.changed","projectId":"p1","taskId":"t9","status":"in_progress","from":"todo"}"#
        );
        assert_eq!(stamp, NODE_STAMP);
    }
}

// AWM-776: the relay on PostgreSQL. The "two processes" are two pools and two buses on one database.
mod pg {
    use super::*;
    use awm_db::pgtest::with_pg;
    use awm_db::sqlx::{self, postgres::PgPoolOptions};

    /// Another process on the database of `pool`.
    fn process(pool: &PgPool) -> PgPool {
        PgPoolOptions::new()
            .max_connections(8)
            .connect_lazy_with((*pool.connect_options()).clone())
    }

    async fn migrate(pool: &PgPool) {
        awm_db::migrations::pg::run_migrations(pool).await.unwrap();
    }

    fn numbered(seen: &Seen) -> Vec<String> {
        let mut ids: Vec<String> = seen
            .lock()
            .unwrap()
            .iter()
            .map(|e| e.task_id.clone().unwrap())
            .collect();
        ids.sort();
        ids
    }

    /// Backends whose last statement was the relay's LISTEN.
    async fn listeners(pool: &PgPool) -> Vec<i32> {
        sqlx::query_scalar(
            "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND query LIKE 'LISTEN %'",
        )
        .fetch_all(pool)
        .await
        .unwrap()
    }

    // `opts` polls once an hour, so everything after the first event can only arrive through NOTIFY; the first one
    // is written while the relay may not listen yet.
    #[tokio::test]
    async fn pg_notify_delivers_to_the_other_process_exactly_once() {
        with_pg(|a| async move {
            migrate(&a).await;
            let b = process(&a);
            let (bus_a, bus_b) = (EventBus::new(), EventBus::new());
            let out_a = attach_outbox(&bus_a, &a, "a");
            let out_b = attach_outbox(&bus_b, &b, "b");
            insert_server_event(&a, &ev(ServerEventType::TaskChanged, "old"), "x", 1)
                .await
                .unwrap(); // history before start: not replayed
            let (on_a, on_b) = (relayed_on(&bus_a), relayed_on(&bus_b));
            let _ra = start_event_relay(&bus_a, &a, opts("a")).await;
            let _rb = start_event_relay(&bus_b, &b, opts("b")).await;
            let e: Vec<ServerEvent> = (0..4)
                .map(|i| ev(ServerEventType::TaskChanged, &format!("t{i}")))
                .collect();
            for n in 1..=3 {
                bus_a.emit(&e[n - 1]);
                wait_until(|| on_b.lock().unwrap().len() == n).await;
            }
            bus_b.emit(&e[3]);
            // `on_a` also has the three local emits of `bus_a`.
            wait_until(|| on_a.lock().unwrap().len() == 4).await;
            tokio::time::sleep(Duration::from_millis(300)).await; // a second delivery would show up
            out_a.flush().await;
            out_b.flush().await;
            assert_eq!(*on_a.lock().unwrap(), e);
            assert_eq!(*on_b.lock().unwrap(), e);
            assert_eq!(pg_repo::max_seq(&a).await.unwrap(), 5); // nothing was written again
        })
        .await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn pg_concurrent_writers_lose_nothing() {
        with_pg(|a| async move {
            migrate(&a).await;
            let b = process(&a);
            let bus = EventBus::new();
            let seen = relayed_on(&bus);
            let _relay = start_event_relay(&bus, &process(&a), opts("reader")).await;
            let writers: Vec<_> = (0..12)
                .map(|w| {
                    let pool = if w % 2 == 0 { a.clone() } else { b.clone() };
                    tokio::spawn(async move {
                        for i in 0..50 {
                            let e = ev(ServerEventType::TaskChanged, &format!("{w:02}-{i:02}"));
                            insert_server_event(&pool, &e, &format!("w{w}"), 1)
                                .await
                                .unwrap();
                        }
                    })
                })
                .collect();
            for w in writers {
                w.await.unwrap();
            }
            wait_until(|| seen.lock().unwrap().len() >= 600).await;
            tokio::time::sleep(Duration::from_millis(300)).await;
            let want: Vec<String> = (0..12)
                .flat_map(|w| (0..50).map(move |i| format!("{w:02}-{i:02}")))
                .collect();
            assert_eq!(numbered(&seen), want);
        })
        .await;
    }

    #[tokio::test]
    async fn pg_a_killed_listener_reconnects_and_catches_up() {
        with_pg(|a| async move {
            migrate(&a).await;
            let bus = EventBus::new();
            let seen = relayed_on(&bus);
            let _relay = start_event_relay(&bus, &process(&a), opts("reader")).await;
            let write = async |id: &str| {
                insert_server_event(&a, &ev(ServerEventType::TaskChanged, id), "w", 1)
                    .await
                    .unwrap();
            };
            write("t1").await;
            wait_until(|| seen.lock().unwrap().len() == 1).await;
            let old = listeners(&a).await;
            assert_eq!(old.len(), 1);
            sqlx::query("SELECT pg_terminate_backend($1, 5000)")
                .bind(old[0])
                .execute(&a)
                .await
                .unwrap();
            assert!(listeners(&a).await.is_empty());
            write("t2").await; // nobody listens
            wait_until(|| seen.lock().unwrap().len() == 2).await;
            let deadline = std::time::Instant::now() + Duration::from_secs(30);
            while listeners(&a).await.is_empty() {
                assert!(std::time::Instant::now() < deadline, "no new listener");
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            write("t3").await;
            wait_until(|| seen.lock().unwrap().len() == 3).await;
            tokio::time::sleep(Duration::from_millis(300)).await;
            assert_eq!(numbered(&seen), ["t1", "t2", "t3"]);
        })
        .await;
    }

    #[tokio::test]
    async fn pg_the_poll_finds_rows_without_notify_and_the_leader_prunes() {
        with_pg(|a| async move {
            migrate(&a).await;
            let bus = EventBus::new();
            let seen = relayed_on(&bus);
            let relay = start_event_relay(
                &bus,
                &a,
                EventRelayOptions {
                    poll: Duration::from_millis(20),
                    ..opts("self")
                },
            )
            .await;
            sqlx::query(
                r#"INSERT INTO server_events (origin, payload, created_at) VALUES
                   ('other', '{"type":"nope"}', '2026-01-01T00:00:00.000Z'),
                   ('other', '{"type":"task.changed","projectId":"p1","taskId":"t1"}', '2026-01-01T00:00:00.000Z')"#,
            )
            .execute(&a)
            .await
            .unwrap();
            wait_until(|| seen.lock().unwrap().len() == 1).await;
            drop(relay);
            let leader = start_event_relay(
                &bus,
                &a,
                EventRelayOptions {
                    is_leader: Some(Arc::new(|| true)),
                    ..opts("self")
                },
            )
            .await;
            leader.poll().await;
            assert!(pg_repo::after(&a, 0, 10).await.unwrap().is_empty());
            assert_eq!(numbered(&seen), ["t1"]);
        })
        .await;
    }
}

/// Blocking waits of one process are woken by writes of another through the relay alone: every wait's own re-check
/// is set far beyond the test's time limit, so only the relayed event can end it.
#[tokio::test]
async fn blocking_waits_are_woken_by_another_process() {
    use crate::services::Services;
    use crate::services::agents::{AgentsService, RegisterOptions};
    use crate::services::context::{Actor, ServiceContext};
    use crate::services::leases::{AcquireOptions, LeasesConfig, LeasesService};
    use crate::services::questions::QuestionsService;
    use crate::services::tasks::{CreateOpts, TasksService};
    use serde_json::{Value, from_value};

    const NEVER: Duration = Duration::from_secs(3600);
    let dir = TempDir::new();
    let file = dir.0.join("awm.db");
    let process = async |origin: &str| {
        let db = open(&file).await;
        let bus = EventBus::new();
        let outbox = attach_outbox(&bus, &db, origin);
        let mut o = EventRelayOptions::new(origin);
        o.poll = Duration::from_millis(20);
        let relay = start_event_relay(&bus, &db, o).await;
        let services = Services::new(ServiceContext::new(db, bus.clone()))
            .with_config(LeasesConfig {
                now: None,
                poll_ms: Some(NEVER.as_millis() as u64),
            })
            .start();
        (services, bus, outbox, relay)
    };
    let (a, _bus_a, _out_a, _relay_a) = process("a").await;
    let (b, bus_b, _out_b, _relay_b) = process("b").await;

    let register = async |name: &str| {
        a.get::<AgentsService>()
            .register(
                from_value(json!({"name": name, "project": "demo"})).unwrap(),
                RegisterOptions::default(),
            )
            .await
            .unwrap()
    };
    let (alice, bob) = (register("alice").await, register("bob").await);
    let actor = Actor::agent(alice.agent.id.clone());
    let task = a
        .get::<TasksService>()
        .create(
            from_value(json!({"projectId": alice.project.id, "title": "T"})).unwrap(),
            &actor,
            CreateOpts::default(),
        )
        .await
        .unwrap();
    let task: Value = serde_json::to_value(task).unwrap();
    let task_id = task["id"].as_str().unwrap().to_string();
    let question = a
        .get::<QuestionsService>()
        .ask(
            &task_id,
            from_value(json!({"question": "go?"})).unwrap(),
            &actor,
        )
        .await
        .unwrap()
        .question;
    let lease = || from_value(json!({"name": "merge-deploy"})).unwrap();
    a.get::<LeasesService>()
        .acquire(&alice.agent.id, lease(), AcquireOptions::default())
        .await
        .unwrap();
    let since = a
        .get::<TasksService>()
        .statuses(std::slice::from_ref(&task_id))
        .await
        .unwrap()[0]
        .updated_at
        .clone();

    // The waits, all in process b.
    let listeners = bus_b.listener_count();
    let (svc, id) = (b.get::<QuestionsService>(), question.id.clone());
    let answer = tokio::spawn(async move {
        svc.wait_for_answer(&id, NEVER, std::future::pending(), NEVER)
            .await
    });
    let (svc, ids, s) = (b.get::<TasksService>(), vec![task_id], since);
    let change = tokio::spawn(async move {
        svc.wait_for_change(&ids, &s, NEVER, std::future::pending(), NEVER)
            .await
    });
    let (svc, id) = (b.get::<LeasesService>(), bob.agent.id.clone());
    let acquire = tokio::spawn(async move {
        let input = from_value(json!({"name": "merge-deploy", "wait": true, "timeoutSec": 50}));
        svc.acquire(&id, input.unwrap(), AcquireOptions::default())
            .await
    });
    while bus_b.listener_count() < listeners + 3 {
        tokio::task::yield_now().await;
    }
    // Past their first read, so only an event can wake them; also a later millisecond than `since`.
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(!answer.is_finished() && !change.is_finished() && !acquire.is_finished());

    // The writes, all in process a.
    a.get::<TasksService>()
        .answer_question(
            &question.id,
            from_value(json!({"answer": "yes"})).unwrap(),
            &Actor::default(),
            false,
        )
        .await
        .unwrap();
    a.get::<LeasesService>()
        .release(
            &alice.agent.id,
            from_value(json!({"name": "merge-deploy"})).unwrap(),
        )
        .await
        .unwrap();

    let limit = Duration::from_secs(10);
    let r = tokio::time::timeout(limit, answer).await;
    let r = r.expect("wait_for_answer not woken").unwrap().unwrap();
    assert_eq!(r.question.answer.as_deref(), Some("yes"));
    let r = tokio::time::timeout(limit, change).await;
    let (_, timed_out) = r.expect("wait_for_change not woken").unwrap().unwrap();
    assert!(!timed_out);
    let r = tokio::time::timeout(limit, acquire).await;
    assert!(
        r.expect("lease acquire not woken")
            .unwrap()
            .unwrap()
            .acquired
    );
}
