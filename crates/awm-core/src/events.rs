//! In-process event bus (`packages/server/src/events.ts`): synchronous fan-out of [`ServerEvent`]s that feeds the
//! WebSocket hub. Events reach it only after a commit (`services::context`), already de-duplicated.

use crate::log::logger;
use awm_shared::model_d::ServerEvent;
use serde_json::json;
use std::collections::BTreeMap;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::{Arc, Mutex, MutexGuard};

pub type EventListener = Arc<dyn Fn(&ServerEvent) + Send + Sync>;
/// Records a local event for other processes (the cross-process relay, AWM-748).
pub type EventOutbox = Arc<dyn Fn(&ServerEvent) + Send + Sync>;

#[derive(Default)]
struct Inner {
    next: u64,
    /// Local emits only.
    listeners: BTreeMap<u64, EventListener>,
    /// Local emits and events relayed from other processes.
    relayed: BTreeMap<u64, EventListener>,
    outbox: Option<EventOutbox>,
}

/// Cloning shares the bus.
#[derive(Clone, Default)]
pub struct EventBus(Arc<Mutex<Inner>>);

/// Returned by [`EventBus::subscribe`]; [`Subscription::unsubscribe`] removes the listener. Dropping it keeps the
/// listener (as the Node `() => void` return value, which nobody has to call).
pub struct Subscription {
    bus: EventBus,
    id: u64,
}

impl Subscription {
    pub fn unsubscribe(self) {
        let mut g = self.bus.lock();
        g.listeners.remove(&self.id);
        g.relayed.remove(&self.id);
    }
}

impl EventBus {
    pub fn new() -> Self {
        Self::default()
    }

    // A listener that panicked while the lock was held cannot poison it: listeners run after the lock is released.
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Local emit: every listener, then the outbox (which records it for other processes).
    pub fn emit(&self, event: &ServerEvent) {
        let (listeners, outbox) = {
            let g = self.lock();
            let all: Vec<_> = g
                .listeners
                .values()
                .chain(g.relayed.values())
                .cloned()
                .collect();
            (all, g.outbox.clone())
        };
        deliver(&listeners, event);
        if let Some(out) = outbox
            && catch_unwind(AssertUnwindSafe(|| out(event))).is_err()
        {
            logger("server").warn("event outbox failed", json!({}));
        }
    }

    /// An event that originated in another process: only `relayed` listeners see it, never the outbox.
    pub fn relay(&self, event: &ServerEvent) {
        let listeners: Vec<_> = self.lock().relayed.values().cloned().collect();
        deliver(&listeners, event);
    }

    /// Sink called after the listeners on every `emit`; `None` removes it.
    pub fn set_outbox(&self, sink: Option<EventOutbox>) {
        self.lock().outbox = sink;
    }

    /// `relayed`: also receive events relayed from other processes (the WebSocket hub does).
    pub fn subscribe(
        &self,
        listener: impl Fn(&ServerEvent) + Send + Sync + 'static,
        relayed: bool,
    ) -> Subscription {
        let mut g = self.lock();
        g.next += 1;
        let id = g.next;
        let set = if relayed {
            &mut g.relayed
        } else {
            &mut g.listeners
        };
        set.insert(id, Arc::new(listener));
        Subscription {
            bus: self.clone(),
            id,
        }
    }

    pub fn listener_count(&self) -> usize {
        let g = self.lock();
        g.listeners.len() + g.relayed.len()
    }
}

/// A failing listener is logged and never stops the others or reaches the emitter.
fn deliver(listeners: &[EventListener], event: &ServerEvent) {
    for l in listeners {
        if catch_unwind(AssertUnwindSafe(|| l(event))).is_err() {
            logger("server").error("event listener failed", json!({}));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use awm_shared::model_d::ServerEventType;
    use std::sync::atomic::{AtomicUsize, Ordering};

    pub(crate) fn ev(t: ServerEventType) -> ServerEvent {
        ServerEvent::new(t, "p")
    }

    fn collect(bus: &EventBus, relayed: bool) -> Arc<Mutex<Vec<ServerEventType>>> {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let s = seen.clone();
        bus.subscribe(move |e| s.lock().unwrap().push(e.r#type), relayed);
        seen
    }

    #[test]
    fn emit_reaches_local_and_relayed_listeners_and_the_outbox() {
        let bus = EventBus::new();
        let (local, relayed) = (collect(&bus, false), collect(&bus, true));
        let out = Arc::new(AtomicUsize::new(0));
        let o = out.clone();
        bus.set_outbox(Some(Arc::new(move |_| {
            o.fetch_add(1, Ordering::SeqCst);
        })));
        bus.emit(&ev(ServerEventType::TaskChanged));
        assert_eq!(
            (local.lock().unwrap().len(), relayed.lock().unwrap().len()),
            (1, 1)
        );
        assert_eq!(out.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn relay_skips_local_listeners_and_the_outbox() {
        let bus = EventBus::new();
        let (local, relayed) = (collect(&bus, false), collect(&bus, true));
        let out = Arc::new(AtomicUsize::new(0));
        let o = out.clone();
        bus.set_outbox(Some(Arc::new(move |_| {
            o.fetch_add(1, Ordering::SeqCst);
        })));
        bus.relay(&ev(ServerEventType::TaskChanged));
        assert_eq!(
            (local.lock().unwrap().len(), relayed.lock().unwrap().len()),
            (0, 1)
        );
        assert_eq!(out.load(Ordering::SeqCst), 0);
        bus.set_outbox(None);
        bus.emit(&ev(ServerEventType::TaskChanged));
        assert_eq!(out.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn a_failing_listener_or_outbox_does_not_stop_the_rest() {
        let bus = EventBus::new();
        bus.subscribe(|_| panic!("boom"), false);
        let seen = collect(&bus, false);
        bus.set_outbox(Some(Arc::new(|_| panic!("boom"))));
        bus.emit(&ev(ServerEventType::AgentChanged));
        assert_eq!(seen.lock().unwrap().len(), 1);
    }

    #[test]
    fn unsubscribe_removes_the_listener() {
        let bus = EventBus::new();
        let n = Arc::new(AtomicUsize::new(0));
        let c = n.clone();
        let sub = bus.subscribe(
            move |_| {
                c.fetch_add(1, Ordering::SeqCst);
            },
            true,
        );
        assert_eq!(bus.listener_count(), 1);
        bus.emit(&ev(ServerEventType::AgentChanged));
        sub.unsubscribe();
        bus.emit(&ev(ServerEventType::AgentChanged));
        assert_eq!((n.load(Ordering::SeqCst), bus.listener_count()), (1, 0));
    }
}
