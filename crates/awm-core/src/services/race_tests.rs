//! Concurrent writers (AWM-774): 50 clients on several `Db` handles of one database, as several server processes
//! would be. Exactly one wins, or the numbers are unique. On SQLite (a file) and, under
//! `node scripts/pg-test.mjs -- ...`, on PostgreSQL.

use crate::events::EventBus;
use crate::services::Services;
use crate::services::agents::{AgentsService, RegisterOptions};
use crate::services::context::{Actor, ServiceContext};
use crate::services::counters::CountersService;
use crate::services::leases::{AcquireOptions, LeasesService};
use crate::services::tasks::{CreateOpts, TasksService};
use awm_db::sqlx::postgres::PgPoolOptions;
use awm_db::{Db, Pool};
use awm_shared::model_d::ServerEvent;
use serde_json::json;
use std::collections::BTreeSet;
use std::sync::Arc;
use tokio::task::JoinSet;

const CLIENTS: usize = 50;
const HANDLES: usize = 5;

fn services(db: Db<ServerEvent>) -> Arc<Services> {
    Services::new(ServiceContext::new(db, EventBus::new())).start()
}

/// Runs `call` for every client at once, client `i` on handle `i % HANDLES`.
async fn all<T, F, Fut>(handles: &[Arc<Services>], call: F) -> Vec<T>
where
    T: Send + 'static,
    F: Fn(Arc<Services>, usize) -> Fut,
    Fut: Future<Output = T> + Send + 'static,
{
    let mut set = JoinSet::new();
    for i in 0..CLIENTS {
        set.spawn(call(handles[i % handles.len()].clone(), i));
    }
    set.join_all().await
}

async fn races(handles: Vec<Arc<Services>>) {
    // Registration creates the project on first use: one project, 50 agents.
    let agents = all(&handles, |s, i| async move {
        let input = json!({"name": format!("agent-{i}"), "project": "race"});
        let r = s
            .get::<AgentsService>()
            .register(
                serde_json::from_value(input).unwrap(),
                RegisterOptions::default(),
            )
            .await
            .unwrap();
        (i, r.agent.id, r.agent.project_id)
    })
    .await;
    let project = agents[0].2.clone();
    assert!(agents.iter().all(|a| a.2 == project), "one project");
    let mut ids = vec![String::new(); CLIENTS];
    for (i, id, _) in agents {
        ids[i] = id;
    }
    let ids = Arc::new(ids);

    let p = project.clone();
    let tasks = all(&handles, move |s, i| {
        let input = json!({"projectId": p, "title": format!("task {i}")});
        async move {
            s.get::<TasksService>()
                .create(
                    serde_json::from_value(input).unwrap(),
                    &Actor::default(),
                    CreateOpts::default(),
                )
                .await
                .unwrap()
                .task
        }
    })
    .await;
    let numbers: BTreeSet<_> = tasks.iter().map(|t| t.key.clone()).collect();
    assert_eq!(numbers.len(), CLIENTS, "task keys are unique: {numbers:?}");
    let task_ids = Arc::new(tasks.into_iter().map(|t| t.id).collect::<Vec<_>>());

    let (agents, task) = (ids.clone(), task_ids[0].clone());
    let claims = all(&handles, move |s, i| {
        let (agents, task) = (agents.clone(), task.clone());
        async move { s.get::<TasksService>().claim(&task, &agents[i]).await }
    })
    .await;
    assert_eq!(
        claims.iter().filter(|c| c.is_ok()).count(),
        1,
        "one claim wins"
    );

    // Not "merge-deploy": its holder reserves floor + 1 and supersedes whoever had it, by design.
    let agents = ids.clone();
    let leases = all(&handles, move |s, i| {
        let agents = agents.clone();
        async move {
            s.get::<LeasesService>()
                .acquire(
                    &agents[i],
                    serde_json::from_value(json!({"name": "build"})).unwrap(),
                    AcquireOptions::default(),
                )
                .await
                .unwrap()
                .acquired
        }
    })
    .await;
    assert_eq!(leases.iter().filter(|a| **a).count(), 1, "one holder");

    let (agents, tasks) = (ids.clone(), task_ids.clone());
    let reserved = all(&handles, move |s, i| {
        let (agent, task) = (agents[i].clone(), tasks[i].clone());
        async move {
            let input = json!({"counter": "migration", "taskId": task, "floor": "0100"});
            s.get::<CountersService>()
                .reserve(&Actor::agent(agent), serde_json::from_value(input).unwrap())
                .await
                .unwrap()
                .reservation
                .value
        }
    })
    .await;
    let unique: BTreeSet<_> = reserved.iter().cloned().collect();
    assert_eq!(
        unique.len(),
        CLIENTS,
        "reserved numbers are unique: {reserved:?}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_writers_on_sqlite() {
    let dir = std::env::temp_dir().join(format!("awm-race-{}", std::process::id()));
    let path = dir.join("awm.db");
    let first = Db::<ServerEvent>::open(&path).await.unwrap();
    first.migrate().await.unwrap();
    let mut handles = vec![services(first)];
    for _ in 1..HANDLES {
        handles.push(services(Db::open(&path).await.unwrap()));
    }
    races(handles).await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_writers_on_postgresql() {
    awm_db::pgtest::with_pg(|pool| async move {
        let database = (*pool.connect_options()).clone();
        Db::<ServerEvent>::from_pool(Pool::Pg(pool))
            .migrate()
            .await
            .unwrap();
        // A pool per handle: what one server process has.
        let handles = (0..HANDLES)
            .map(|_| {
                let pool = PgPoolOptions::new()
                    .max_connections(10)
                    .connect_lazy_with(database.clone());
                services(Db::from_pool(Pool::Pg(pool)))
            })
            .collect();
        races(handles).await;
    })
    .await;
}
