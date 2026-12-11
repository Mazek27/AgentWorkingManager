//! Cross-process event relay (`packages/server/src/event-relay.ts`). Events written by another server process on the
//! same database (the other deploy colour, the CLI) reach this process's bus through the `server_events` table. The
//! table and the row format are shared with the Node server (ADR-6: both run on one database during the cutover):
//! `payload` is the JSON of a `ServerEvent`, `origin` an opaque per-process string, `created_at` ISO-8601 with
//! milliseconds.
//!
//! shortcut: the poll runs one indexed `SELECT ... WHERE seq > ?` per tick instead of Node's `PRAGMA data_version`
//! gate (that value is per connection and would pin a pool connection); upgrade if the 500 ms query shows up.

use crate::events::EventBus;
use crate::log::logger;
use crate::util::iso;
use awm_db::{Db, repo::server_events as repo};
use awm_shared::model_d::ServerEvent;
use chrono::{DateTime, Utc};
use serde_json::json;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;

/// `AWM_EVENT_RELAY=off` disables the outbox and the relay; anything else (or unset) keeps it on.
pub fn event_relay_enabled(value: Option<&str>) -> bool {
    value.unwrap_or("").trim().to_lowercase() != "off"
}

fn at(ms: i64) -> String {
    iso(DateTime::<Utc>::from_timestamp_millis(ms).unwrap_or_default())
}

/// Inserts one outbox row for `event`, tagged with the emitting process `origin`.
pub async fn insert_server_event(
    db: &Db<ServerEvent>,
    event: &ServerEvent,
    origin: &str,
    now_ms: i64,
) -> Result<(), awm_db::sqlx::Error> {
    let payload =
        serde_json::to_string(event).map_err(|e| awm_db::sqlx::Error::Encode(Box::new(e)))?;
    let mut conn = db.pool().acquire().await?;
    repo::insert(
        &mut conn,
        Some(event.project_id.as_str()),
        origin,
        &payload,
        &at(now_ms),
    )
    .await
}

/// Deletes outbox rows older than `retention_ms`; returns the number removed.
pub async fn prune_server_events(
    db: &Db<ServerEvent>,
    retention_ms: i64,
    now_ms: i64,
) -> Result<u64, awm_db::sqlx::Error> {
    let mut conn = db.pool().acquire().await?;
    repo::prune(&mut conn, &at(now_ms - retention_ms)).await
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
pub fn attach_outbox(bus: &EventBus, db: &Db<ServerEvent>, origin: &str) -> Outbox {
    let (tx, mut rx) = mpsc::unbounded_channel::<Msg>();
    let (db, origin) = (db.clone(), origin.to_string());
    tokio::spawn(async move {
        while let Some(msg) = rx.recv().await {
            match msg {
                Msg::Event(e) => {
                    if let Err(err) =
                        insert_server_event(&db, &e, &origin, Utc::now().timestamp_millis()).await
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
    /// Poll interval (default 500 ms).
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

struct State {
    last_seen: i64,
    last_prune: Option<i64>,
}

struct Inner {
    bus: EventBus,
    db: Db<ServerEvent>,
    opts: EventRelayOptions,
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
        let relayed = match self.relay_new().await {
            Ok(n) => n,
            Err(err) => {
                log.error("event relay poll failed", json!({"err": err.to_string()}));
                0
            }
        };
        let t = (self.opts.now)();
        let due = self.opts.is_leader.as_ref().is_some_and(|f| f())
            && self
                .state
                .lock()
                .unwrap()
                .last_prune
                .is_none_or(|p| t - p >= self.opts.prune_every_ms);
        if due {
            self.state.lock().unwrap().last_prune = Some(t);
            if let Err(err) = prune_server_events(&self.db, self.opts.retention_ms, t).await {
                log.error("event relay prune failed", json!({"err": err.to_string()}));
            }
        }
        relayed
    }

    async fn relay_new(&self) -> Result<usize, awm_db::sqlx::Error> {
        let log = logger("server");
        let mut relayed = 0;
        loop {
            let last = self.state.lock().unwrap().last_seen;
            let rows = {
                let mut conn = self.db.pool().acquire().await?;
                repo::after(&mut conn, last, RELAY_BATCH).await?
            };
            for row in &rows {
                self.state.lock().unwrap().last_seen = row.seq;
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
}

/// Polls `server_events` for rows written by other processes and hands them to `bus.relay`, so relayed listeners
/// (WebSocket hub, caches) see them; relayed events never reach the outbox again. Starts at the current max seq (no
/// history replay). Needs a tokio runtime.
pub async fn start_event_relay(
    bus: &EventBus,
    db: &Db<ServerEvent>,
    opts: EventRelayOptions,
) -> EventRelay {
    let head = async {
        let mut conn = db.pool().acquire().await?;
        repo::max_seq(&mut conn).await
    };
    let last_seen = head.await.unwrap_or_else(|err| {
        logger("server").error(
            "event relay: reading the outbox head failed",
            json!({"err": err.to_string()}),
        );
        0
    });
    let poll = opts.poll;
    let inner = Arc::new(Inner {
        bus: bus.clone(),
        db: db.clone(),
        opts,
        state: Mutex::new(State {
            last_seen,
            last_prune: None,
        }),
    });
    let i = inner.clone();
    let task = tokio::spawn(async move {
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
