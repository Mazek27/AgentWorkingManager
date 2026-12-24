//! Fixtures of the tests: services over an in-memory or a temp-file database (temp directories only, never the live
//! database), a temp directory removed on drop, and a few raw-SQL helpers.

use awm_core::events::EventBus;
use awm_core::metrics::AppMetrics;
use awm_core::services::Services;
use awm_core::services::agents::{AgentsService, RegisterOptions};
use awm_core::services::context::ServiceContext;
use awm_db::Db;
use awm_shared::model_d::ServerEvent;
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};

pub struct TempDir(PathBuf);

impl TempDir {
    pub fn new(tag: &str) -> Self {
        static N: AtomicU32 = AtomicU32::new(0);
        let p = std::env::temp_dir().join(format!(
            "awm-jobs-{tag}-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&p);
        std::fs::create_dir_all(&p).unwrap();
        Self(p)
    }
    pub fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub struct Fx {
    pub services: Arc<Services>,
    pub db: Db<ServerEvent>,
    pub metrics: Arc<AppMetrics>,
}

pub async fn fx_at(path: &str, build: impl FnOnce(Services) -> Services) -> Fx {
    let db = Db::<ServerEvent>::open(path).await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let services = build(Services::new(ServiceContext::new(
        db.clone(),
        EventBus::new(),
    )))
    .start();
    Fx {
        services,
        db,
        metrics: Arc::new(AppMetrics::new()),
    }
}

pub async fn fx() -> Fx {
    fx_at(":memory:", |s| s).await
}

impl Fx {
    pub async fn sql(&self, q: &str) {
        awm_db::query(awm_db::sqlx::AssertSqlSafe(q.to_string()))
            .execute(self.db.pool())
            .await
            .unwrap();
    }

    pub async fn count(&self, q: &str) -> i64 {
        awm_db::query_scalar::<_, i64>(awm_db::sqlx::AssertSqlSafe(q.to_string()))
            .fetch_one(self.db.pool())
            .await
            .unwrap()
    }

    /// Registers `name` in `project`; returns `(agent id, project id)`.
    pub async fn register(&self, name: &str, project: &str) -> (String, String) {
        let r = self
            .services
            .get::<AgentsService>()
            .register(
                serde_json::from_value(json!({"name": name, "project": project})).unwrap(),
                RegisterOptions::default(),
            )
            .await
            .unwrap();
        (r.agent.id, r.project.id)
    }
}
