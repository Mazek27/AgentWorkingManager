//! Cross-process event relay (`packages/server/src/event-relay.ts`). Events written by another server process on the
//! same database (the other deploy colour, the CLI) reach this process's bus through the `server_events` table. The
//! table and the row format are shared with the Node server (ADR-6: both run on one database during the cutover):
//! `payload` is the JSON of a `ServerEvent`, `origin` an opaque per-process string, `created_at` ISO-8601 with
//! milliseconds.
//!
//! On PostgreSQL ([`EventStore::Pg`]) every insert sends a `NOTIFY` that wakes the relay at once; the poll stays as the
//! fallback for a lost listener connection. The relay holds one connection of the pool for its `LISTEN`.
//!
//! shortcut: the poll runs one indexed `SELECT ... WHERE seq > ?` per tick instead of Node's `PRAGMA data_version`
//! gate (that value is per connection and would pin a pool connection); upgrade if the 500 ms query shows up.

use crate::events::EventBus;
use crate::log::logger;
use crate::util::iso;
use awm_db::repo::{pg_server_events as pg_repo, server_events as repo};
use awm_db::sqlx::{PgPool, postgres::PgListener};
use awm_db::{Db, rows::ServerEventsRow};
use awm_shared::model_d::ServerEvent;
use chrono::{DateTime, Utc};
use serde_json::json;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{Mutex, mpsc, oneshot};
use tokio::task::JoinHandle;

/// `AWM_EVENT_RELAY=off` disables the outbox and the relay; anything else (or unset) keeps it on.
pub fn event_relay_enabled(value: Option<&str>) -> bool {
    value.unwrap_or("").trim().to_lowercase() != "off"
}

fn at(ms: i64) -> String {
    iso(DateTime::<Utc>::from_timestamp_millis(ms).unwrap_or_default())
}

type R<T> = Result<T, awm_db::sqlx::Error>;

/// The database that holds `server_events`; made from a `&Db<ServerEvent>` (either dialect) or a `&PgPool`.
#[derive(Clone)]
pub enum EventStore {
    Sqlite(Db<ServerEvent>),
    Pg(PgPool),
}

impl From<&Db<ServerEvent>> for EventStore {
    fn from(db: &Db<ServerEvent>) -> Self {
        match db.pool().pg() {
            Some(pool) => Self::Pg(pool.clone()),
            None => Self::Sqlite(db.clone()),
        }
    }
}

impl From<&PgPool> for EventStore {
    fn from(pool: &PgPool) -> Self {
        Self::Pg(pool.clone())
    }
}

impl EventStore {
    async fn max_seq(&self) -> R<i64> {
        match self {
            Self::Sqlite(db) => repo::max_seq(&mut db.pool().acquire().await?).await,
            Self::Pg(pool) => pg_repo::max_seq(pool).await,
        }
    }

    async fn after(&self, seq: i64, limit: i64) -> R<Vec<ServerEventsRow>> {
        match self {
            Self::Sqlite(db) => repo::after(&mut db.pool().acquire().await?, seq, limit).await,
            Self::Pg(pool) => pg_repo::after(pool, seq, limit).await,
        }
    }
}

/// Inserts one outbox row for `event`, tagged with the emitting process `origin`.
pub async fn insert_server_event(
    store: impl Into<EventStore>,
    event: &ServerEvent,
    origin: &str,
    now_ms: i64,
) -> R<()> {
    let payload =
        serde_json::to_string(event).map_err(|e| awm_db::sqlx::Error::Encode(Box::new(e)))?;
    let (project, at) = (Some(event.project_id.as_str()), at(now_ms));
    match store.into() {
        EventStore::Sqlite(db) => {
            let mut conn = db.pool().acquire().await?;
            repo::insert(&mut conn, project, origin, &payload, &at).await
        }
        EventStore::Pg(pool) => pg_repo::insert(&pool, project, origin, &payload, &at).await,
    }
}

/// Deletes outbox rows older than `retention_ms`; returns the number removed.
pub async fn prune_server_events(
    store: impl Into<EventStore>,
    retention_ms: i64,
    now_ms: i64,
) -> R<u64> {
    let cutoff = at(now_ms - retention_ms);
    match store.into() {
        EventStore::Sqlite(db) => repo::prune(&mut db.pool().acquire().await?, &cutoff).await,
        EventStore::Pg(pool) => pg_repo::prune(&pool, &cutoff).await,
    }
}

enum Msg {
    Event(Box<ServerEvent>),
    Flush(oneshot::Sender<()>),
}

/// The outbox of one bus: every `bus.emit` is queued and written, in order, by a background task.
pub struct Outbox {
    bus: EventBus,
    tx: mpsc::UnboundedSender<Msg>,
}

impl Outbox {
    /// Resolves once every event emitted so far is written (a CLI calls it before exiting).
    pub async fn flush(&self) {
        let (tx, rx) = oneshot::channel();
        if self.tx.send(Msg::Flush(tx)).is_ok() {
            let _ = rx.await;
        }
    }

    /// Stops recording new emits; the ones already queued are still written.
    pub fn detach(&self) {
        self.bus.set_outbox(None);
    }
}

/// Makes every `bus.emit` insert an outbox row tagged `origin` (the Node `attachOutbox`). Needs a tokio runtime.
pub fn attach_outbox(bus: &EventBus, store: impl Into<EventStore>, origin: &str) -> Outbox {
    let (tx, mut rx) = mpsc::unbounded_channel::<Msg>();
    let (store, origin) = (store.into(), origin.to_string());
    tokio::spawn(async move {
        while let Some(msg) = rx.recv().await {
            match msg {
                Msg::Event(e) => {
                    if let Err(err) = insert_server_event(
                        store.clone(),
                        &e,
                        &origin,
                        Utc::now().timestamp_millis(),
                    )
                    .await
                    {
                        logger("server")
                            .error("event outbox failed", json!({"err": err.to_string()}));
                    }
                }
                Msg::Flush(done) => {
                    let _ = done.send(());
                }
            }
        }
    });
    let sender = tx.clone();
    bus.set_outbox(Some(Arc::new(move |e| {
        let _ = sender.send(Msg::Event(Box::new(e.clone())));
    })));
    Outbox {
        bus: bus.clone(),
        tx,
    }
}

pub struct EventRelayOptions {
    /// This process's outbox origin: its own rows are skipped (they were already delivered locally).
    pub origin: String,
    /// Poll interval (default 500 ms); on PostgreSQL only the fallback for a missed `NOTIFY`, so it may be longer.
    pub poll: Duration,
    /// True while this process holds the leader lease: only the leader prunes.
    pub is_leader: Option<Arc<dyn Fn() -> bool + Send + Sync>>,
    /// Least time between prunes in ms (default 60 s).
    pub prune_every_ms: i64,
    /// Outbox rows older than this are pruned (default 5 min).
    pub retention_ms: i64,
    /// Clock in epoch ms (tests).
    pub now: Arc<dyn Fn() -> i64 + Send + Sync>,
}

impl EventRelayOptions {
    pub fn new(origin: impl Into<String>) -> Self {
        Self {
            origin: origin.into(),
            poll: Duration::from_millis(500),
            is_leader: None,
            prune_every_ms: 60_000,
            retention_ms: 5 * 60_000,
            now: Arc::new(|| Utc::now().timestamp_millis()),
        }
    }
}

const RELAY_BATCH: i64 = 500;
/// Wait before the next `LISTEN` attempt after the listener connection was lost or could not be opened.
const LISTEN_RETRY: Duration = Duration::from_secs(1);

struct State {
    last_seen: i64,
    last_prune: Option<i64>,
}

struct Inner {
    bus: EventBus,
    store: EventStore,
    opts: EventRelayOptions,
    /// Locked for a whole tick, so that two ticks at once cannot relay the same rows twice.
    state: Mutex<State>,
}

pub struct EventRelay {
    inner: Arc<Inner>,
    task: Option<JoinHandle<()>>,
}

impl EventRelay {
    /// One tick: relays new rows from other origins and prunes when leader; returns how many were relayed.
    /// Never fails: errors are logged.
    pub async fn poll(&self) -> usize {
        self.inner.poll().await
    }

    pub fn stop(&mut self) {
        if let Some(t) = self.task.take() {
            t.abort();
        }
    }
}

impl Drop for EventRelay {
    fn drop(&mut self) {
        self.stop();
    }
}

impl Inner {
    async fn poll(&self) -> usize {
        let log = logger("server");
        let mut state = self.state.lock().await;
        let relayed = match self.relay_new(&mut state).await {
            Ok(n) => n,
            Err(err) => {
                log.error("event relay poll failed", json!({"err": err.to_string()}));
                0
            }
        };
        let t = (self.opts.now)();
        let due = self.opts.is_leader.as_ref().is_some_and(|f| f())
            && state
                .last_prune
                .is_none_or(|p| t - p >= self.opts.prune_every_ms);
        if due {
            state.last_prune = Some(t);
            if let Err(err) =
                prune_server_events(self.store.clone(), self.opts.retention_ms, t).await
            {
                log.error("event relay prune failed", json!({"err": err.to_string()}));
            }
        }
        relayed
    }

    async fn relay_new(&self, state: &mut State) -> R<usize> {
        let log = logger("server");
        let mut relayed = 0;
        loop {
            let rows = self.store.after(state.last_seen, RELAY_BATCH).await?;
            for row in &rows {
                state.last_seen = row.seq;
                if row.origin == self.opts.origin {
                    continue;
                }
                match serde_json::from_str::<ServerEvent>(&row.payload) {
                    Ok(e) => {
                        self.bus.relay(&e);
                        relayed += 1;
                    }
                    Err(err) => log.warn(
                        "event relay: skipping an invalid outbox row",
                        json!({"seq": row.seq, "err": err.to_string()}),
                    ),
                }
            }
            if (rows.len() as i64) < RELAY_BATCH {
                return Ok(relayed);
            }
        }
    }

    /// The PostgreSQL loop: LISTEN, then a tick (so nothing written before the LISTEN is missed), then a tick per
    /// notification or poll interval. A lost listener is replaced by a new one after `LISTEN_RETRY`.
    async fn run_pg(&self, pool: &PgPool) {
        let log = logger("server");
        loop {
            let err = match listen(pool).await {
                Ok(mut listener) => loop {
                    self.poll().await;
                    if let Err(err) = self.wait(&mut listener).await {
                        break err;
                    }
                },
                Err(err) => err.to_string(),
            };
            log.warn(
                "event relay: no LISTEN connection, retrying",
                json!({"err": err}),
            );
            self.poll().await;
            tokio::time::sleep(LISTEN_RETRY).await;
        }
    }

    /// Returns when a row this relay has not read yet was announced or the poll interval is over; `Err` when the
    /// listener connection is gone.
    async fn wait(&self, listener: &mut PgListener) -> Result<(), String> {
        let last_seen = self.state.lock().await.last_seen;
        let news = async {
            loop {
                match listener.try_recv().await {
                    // One tick reads every row there is: the notifications of those rows need no tick of their own.
                    Ok(Some(n)) if n.payload().parse().is_ok_and(|seq: i64| seq <= last_seen) => {}
                    Ok(Some(_)) => return Ok(()),
                    Ok(None) => return Err("connection lost".to_string()),
                    Err(err) => return Err(err.to_string()),
                }
            }
        };
        tokio::time::timeout(self.opts.poll, news)
            .await
            .unwrap_or(Ok(()))
    }
}

async fn listen(pool: &PgPool) -> R<PgListener> {
    let mut listener = PgListener::connect_with(pool).await?;
    // `run_pg` reconnects: sqlx's own reconnect retries without a pause while the server is down.
    listener.eager_reconnect(false);
    listener.listen(pg_repo::CHANNEL).await?;
    Ok(listener)
}

/// Reads `server_events` (every `opts.poll`, on PostgreSQL also at each `NOTIFY`) for rows written by other processes
/// and hands them to `bus.relay`, so relayed listeners (WebSocket hub, caches) see them; relayed events never reach the
/// outbox again. Starts at the current max seq (no history replay). Needs a tokio runtime.
pub async fn start_event_relay(
    bus: &EventBus,
    store: impl Into<EventStore>,
    opts: EventRelayOptions,
) -> EventRelay {
    let store = store.into();
    let last_seen = store.max_seq().await.unwrap_or_else(|err| {
        logger("server").error(
            "event relay: reading the outbox head failed",
            json!({"err": err.to_string()}),
        );
        0
    });
    let poll = opts.poll;
    let inner = Arc::new(Inner {
        bus: bus.clone(),
        store,
        opts,
        state: Mutex::new(State {
            last_seen,
            last_prune: None,
        }),
    });
    let i = inner.clone();
    let task = tokio::spawn(async move {
        if let EventStore::Pg(pool) = &i.store {
            i.run_pg(pool).await;
        }
        loop {
            tokio::time::sleep(poll).await;
            i.poll().await;
        }
    });
    EventRelay {
        inner,
        task: Some(task),
    }
}

#[cfg(test)]
mod tests;
