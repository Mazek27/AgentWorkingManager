//! The context every service holds (`services/context.ts`): the database, the event bus and the transaction helpers.

use super::task_events::dedupe_events;
use crate::errors::AwmError;
use crate::events::{EventBus, Subscription};
use crate::log::logger;
use awm_db::{BoxFut, Db, Tx};
use awm_shared::model_d::ServerEvent;
use serde_json::json;
use std::panic::{AssertUnwindSafe, catch_unwind};

/// Who performed a mutation. The default (no agent id) is the UI (REST). `via_mcp` marks an MCP call: always an agent,
/// even when it omitted its agent id (the review gate must not take it for the human). `replayed`: a write replayed
/// from the plugin's hook outbox (`x-awm-original-timestamp` header): attributed to the agent, but task and subtask
/// writes do not refresh its liveness (CONTRACT "Original timestamp (hook outbox)"). Passed as `&Actor` to every
/// service call that writes; the Node `Actor | undefined` is `&Actor::default()`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Actor {
    pub agent_id: Option<String>,
    pub via_mcp: bool,
    pub replayed: bool,
    /// A REST request that names an agent the server does not know: attributed to the UI, but not a person for the
    /// marker label rule (CONTRACT "Workers").
    pub agent_request: bool,
}

impl Actor {
    pub fn agent(id: impl Into<String>) -> Self {
        Self {
            agent_id: Some(id.into()),
            ..Self::default()
        }
    }

    /// True for an agent: a known agent id (MCP or `x-awm-agent-id`), or any MCP call.
    pub fn is_agent(&self) -> bool {
        self.agent_id.is_some() || self.via_mcp
    }
}

#[derive(Clone)]
pub struct ServiceContext {
    pub db: Db<ServerEvent>,
    pub bus: EventBus,
}

impl ServiceContext {
    /// Connects `db` to `bus`: the events of every committed transaction are de-duplicated
    /// ([`dedupe_events`]) and published in order, before its `after_commit` callbacks run.
    pub fn new(db: Db<ServerEvent>, bus: EventBus) -> Self {
        let sink_bus = bus.clone();
        let db = db.with_sink(move |events| {
            for e in dedupe_events(events) {
                sink_bus.emit(&e);
            }
        });
        Self { db, bus }
    }

    /// Runs `f` in a write transaction (`Db::mutate`). Inside it, queue events with `tx.emit` and side effects with
    /// `tx.after_commit`; a nested unit that may fail on its own runs in `tx.nested` (a savepoint). Write
    /// `ctx.mutate(|tx| Box::pin(async move { ... })).await`.
    pub async fn mutate<T, F>(&self, f: F) -> Result<T, AwmError>
    where
        F: for<'a> FnOnce(&'a mut Tx<ServerEvent>) -> BoxFut<'a, Result<T, AwmError>>,
    {
        self.db.mutate(f).await
    }

    /// Publishes at once; for a code path that is not in a transaction (inside one use `tx.emit`).
    pub fn emit(&self, event: &ServerEvent) {
        self.bus.emit(event);
    }

    /// Listens to published (committed) events, relayed ones included; returns the handle to unsubscribe.
    pub fn subscribe(
        &self,
        listener: impl Fn(&ServerEvent) + Send + Sync + 'static,
    ) -> Subscription {
        self.bus.subscribe(listener, true)
    }

    /// Runs `f` now (no transaction); a panic is logged and never reaches the caller.
    pub fn after_commit(&self, f: impl FnOnce()) {
        if catch_unwind(AssertUnwindSafe(f)).is_err() {
            logger("server").error("afterCommit callback failed", json!({}));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use awm_shared::model_d::ServerEventType;
    use std::sync::{Arc, Mutex};

    async fn ctx() -> (ServiceContext, Arc<Mutex<Vec<String>>>) {
        let ctx = ServiceContext::new(awm_db::pgtest::test_db().await, EventBus::new());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let s = seen.clone();
        ctx.subscribe(move |e| {
            s.lock()
                .unwrap()
                .push(format!("{:?}:{}", e.r#type, e.project_id))
        });
        (ctx, seen)
    }

    // Ported from context.ts behaviour (mutate / emit / afterCommit) and the task-events.test.ts transaction case.
    #[tokio::test]
    async fn events_publish_after_commit_deduplicated_then_callbacks_run() {
        let (ctx, seen) = ctx().await;
        let (s2, s3) = (seen.clone(), seen.clone());
        ctx.mutate(|tx| {
            Box::pin(async move {
                tx.emit(ServerEvent::new(ServerEventType::AgentChanged, "p"));
                tx.emit(ServerEvent::new(ServerEventType::AgentChanged, "p"));
                tx.after_commit(move || s2.lock().unwrap().push("after".into()));
                assert!(
                    s3.lock().unwrap().is_empty(),
                    "nothing published inside the transaction"
                );
                Ok(())
            })
        })
        .await
        .unwrap();
        assert_eq!(*seen.lock().unwrap(), ["AgentChanged:p", "after"]);
    }

    #[tokio::test]
    async fn a_failed_transaction_drops_events_and_callbacks_and_a_savepoint_only_its_own() {
        let (ctx, seen) = ctx().await;
        let s = seen.clone();
        let r: Result<(), AwmError> = ctx
            .mutate(|tx| {
                Box::pin(async move {
                    tx.emit(ServerEvent::new(ServerEventType::AgentChanged, "p"));
                    tx.after_commit(move || s.lock().unwrap().push("after".into()));
                    Err(AwmError::Conflict("no".into()))
                })
            })
            .await;
        assert_eq!(r, Err(AwmError::Conflict("no".into())));
        assert!(seen.lock().unwrap().is_empty());

        ctx.mutate(|tx| {
            Box::pin(async move {
                tx.emit(ServerEvent::new(ServerEventType::ProjectChanged, "p"));
                let inner: Result<(), AwmError> = tx
                    .nested(|tx| {
                        Box::pin(async move {
                            tx.emit(ServerEvent::new(ServerEventType::AgentChanged, "p"));
                            Err(AwmError::Conflict("inner".into()))
                        })
                    })
                    .await;
                assert!(inner.is_err());
                Ok(())
            })
        })
        .await
        .unwrap();
        assert_eq!(*seen.lock().unwrap(), ["ProjectChanged:p"]);
    }

    #[test]
    fn actor_flags() {
        assert!(!Actor::default().is_agent());
        assert!(Actor::agent("a").is_agent());
        assert!(
            Actor {
                via_mcp: true,
                ..Actor::default()
            }
            .is_agent()
        );
    }
}
