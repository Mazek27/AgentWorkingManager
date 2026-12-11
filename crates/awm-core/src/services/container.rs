//! The service container (what `services/index.ts` `createServices` builds), built so that porting tickets never edit
//! the same line: services are looked up by type and built lazily, there is no struct with one field per service.
//!
//! * A service is a type with `impl Service` (`fn build(svc: &Services) -> Self`). It takes what it needs with
//!   `svc.ctx()`, `svc.get::<Other>()` and `svc.config::<MyConfig>()`; the dependency order is whatever `build` calls.
//!   A cycle (A builds B builds A) deadlocks the first `get`: it cannot happen in Node either, where construction is
//!   ordered, so break it with a hook (`ActivityService::on_recorded`) as the Node code does.
//! * Callers (REST, MCP, jobs) ask `services.get::<TasksService>()`; they never see a field list.
//! * A service that only registers a hook with another one (webhook outbox, auto-watch, notification router on
//!   `activity.on_recorded`) would never be built by a lazy lookup: list it in `services::eager` (own block).
//! * Per-service settings and test clocks are plain structs injected with [`Services::with_config`]; a service reads
//!   them with `svc.config::<T>()` and gets `T::default()` when none was injected (Node `config.schedules` etc.).

use super::context::ServiceContext;
use std::any::{Any, TypeId};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

pub trait Service: Sized + Send + Sync + 'static {
    fn build(svc: &Services) -> Self;
}

type Cell = Arc<OnceLock<Arc<dyn Any + Send + Sync>>>;

pub struct Services {
    ctx: ServiceContext,
    configs: HashMap<TypeId, Arc<dyn Any + Send + Sync>>,
    cells: Mutex<HashMap<TypeId, Cell>>,
}

impl Services {
    pub fn new(ctx: ServiceContext) -> Self {
        Self {
            ctx,
            configs: HashMap::new(),
            cells: Mutex::new(HashMap::new()),
        }
    }

    /// Injects the settings struct of one service (before the first `get`).
    pub fn with_config<T: Send + Sync + 'static>(mut self, config: T) -> Self {
        self.configs.insert(TypeId::of::<T>(), Arc::new(config));
        self
    }

    /// `new` + `with_config`s are done: builds the eager services (`services::eager`) and shares the container.
    pub fn start(self) -> Arc<Self> {
        let svc = Arc::new(self);
        super::eager::eager(&svc);
        svc
    }

    pub fn ctx(&self) -> &ServiceContext {
        &self.ctx
    }

    /// The injected settings of type `T`, else `T::default()`.
    pub fn config<T: Default + Send + Sync + 'static>(&self) -> Arc<T> {
        match self.configs.get(&TypeId::of::<T>()) {
            Some(c) => c.clone().downcast::<T>().expect("config keyed by its type"),
            None => Arc::new(T::default()),
        }
    }

    /// The one instance of service `T`, built on first use.
    pub fn get<T: Service>(&self) -> Arc<T> {
        let cell = self
            .cells
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .entry(TypeId::of::<T>())
            .or_default()
            .clone();
        // The map lock is released before `build`, which may `get` other services.
        let any =
            cell.get_or_init(|| Arc::new(Arc::new(T::build(self))) as Arc<dyn Any + Send + Sync>);
        any.clone()
            .downcast::<Arc<T>>()
            .expect("cell keyed by its type")
            .as_ref()
            .clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::events::EventBus;
    use awm_db::Db;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static BUILT: AtomicUsize = AtomicUsize::new(0);

    struct Leaf;
    impl Service for Leaf {
        fn build(_: &Services) -> Self {
            BUILT.fetch_add(1, Ordering::SeqCst);
            Leaf
        }
    }
    struct Top {
        leaf: Arc<Leaf>,
        n: u32,
    }
    #[derive(Default)]
    struct TopConfig {
        n: u32,
    }
    impl Service for Top {
        fn build(svc: &Services) -> Self {
            Top {
                leaf: svc.get::<Leaf>(),
                n: svc.config::<TopConfig>().n,
            }
        }
    }

    async fn services() -> Services {
        Services::new(ServiceContext::new(
            Db::open(":memory:").await.unwrap(),
            EventBus::new(),
        ))
    }

    #[tokio::test]
    async fn builds_lazily_once_with_dependencies_and_config() {
        let svc = services().await.with_config(TopConfig { n: 7 });
        assert_eq!(BUILT.load(Ordering::SeqCst), 0);
        let (a, b) = (svc.get::<Top>(), svc.get::<Top>());
        assert!(Arc::ptr_eq(&a, &b) && Arc::ptr_eq(&a.leaf, &svc.get::<Leaf>()));
        assert_eq!((BUILT.load(Ordering::SeqCst), a.n), (1, 7));
    }

    #[tokio::test]
    async fn config_defaults_when_not_injected() {
        assert_eq!(services().await.config::<TopConfig>().n, 0);
    }
}
