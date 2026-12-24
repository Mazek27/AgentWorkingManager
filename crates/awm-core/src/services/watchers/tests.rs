//! Ported from `watchers.test.ts` ("watchers"). The tasks / questions / users / trash services are not ported: the
//! tasks and users are plain rows, the auto-watch triggers are recorded through `ActivityService::record`. The
//! `ctx.afterCommit` case belongs to the context (`context.rs`), the purge case to the trash service.

use super::*;
use crate::events::EventBus;
use crate::services::activity::{RecordActivityInput, RecordActivityOptions};
use crate::services::request_user::{RequestUser, run_as_user};
use awm_db::Db;
use awm_shared::model_d::UserRole;
use serde_json::Map;
use std::sync::Mutex;

struct Fx {
    ctx: ServiceContext,
    svc: Arc<WatchersService>,
    activity: Arc<ActivityService>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
}

async fn exec(ctx: &ServiceContext, sql: &str) {
    awm_db::query(awm_db::sqlx::AssertSqlSafe(sql))
        .execute(ctx.db.pool())
        .await
        .unwrap();
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    for sql in [
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p1', 'one', 't', 't')",
        "INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES ('a1', 'bot', 'p1', 't', 't')",
        "INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES ('t1', 'p1', 't', 't', 't')",
        "INSERT INTO users (id, name, token_hash, role, created_at) VALUES ('ola', 'Ola', 'h1', 'member', 't'), ('bo', 'Bo', 'h2', 'member', 't')",
    ] {
        exec(&ctx, sql).await;
    }
    let services = Services::new(ctx.clone()).start();
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    Fx {
        svc: services.get::<WatchersService>(),
        activity: services.get::<ActivityService>(),
        ctx,
        events,
    }
}

fn user(id: &str, name: &str) -> Option<RequestUser> {
    Some(RequestUser {
        id: id.into(),
        name: name.into(),
        role: UserRole::Member,
        project_scope: None,
    })
}

fn ola() -> Option<RequestUser> {
    user("ola", "Ola")
}
fn bo() -> Option<RequestUser> {
    user("bo", "Bo")
}

fn changed_event() -> ServerEvent {
    let mut e = ServerEvent::new(ServerEventType::WatchersChanged, "p1");
    e.task_id = Some("t1".into());
    e
}

impl Fx {
    async fn record(&self, t: ActivityType, task: &str, user: Option<RequestUser>, payload: Value) {
        let mut input = RecordActivityInput::new(
            "p1",
            t,
            payload.as_object().cloned().unwrap_or_else(Map::new),
        );
        input.task_id = Some(task.into());
        // The user is the request's (`human_user_columns`); no agent.
        let (activity, ctx) = (self.activity.clone(), self.ctx.clone());
        run_as_user(user, async move {
            ctx.mutate(|tx| {
                Box::pin(async move {
                    activity
                        .record(tx, input, RecordActivityOptions::default())
                        .await
                })
            })
            .await
            .unwrap();
        })
        .await;
    }

    async fn ids(&self, task: &str) -> Vec<String> {
        let mut v = self.svc.active_watcher_ids(task).await.unwrap();
        v.sort();
        v
    }
}

// Ported from watchers.test.ts "watch / unwatch for the signed-in user, with count, watching and watchers.changed"
#[tokio::test]
async fn watch_and_unwatch_for_the_signed_in_user() {
    let f = fx().await;
    assert_eq!(
        f.svc.list("t1").await.unwrap(),
        TaskWatchers {
            watchers: vec![],
            count: 0,
            watching: false
        }
    );

    let watched = run_as_user(ola(), f.svc.watch("t1")).await.unwrap();
    assert_eq!((watched.count, watched.watching), (1, true));
    assert_eq!(
        (
            watched.watchers[0].user_id.as_str(),
            watched.watchers[0].user_name.as_str(),
            watched.watchers[0].source
        ),
        ("ola", "Ola", WatchSource::Manual)
    );
    assert!(f.events.lock().unwrap().contains(&changed_event()));
    run_as_user(bo(), f.svc.watch("t1")).await.unwrap();
    let as_bo = run_as_user(bo(), f.svc.list("t1")).await.unwrap();
    assert_eq!((as_bo.count, as_bo.watching), (2, true));
    assert_eq!(f.ids("t1").await, ["bo", "ola"]);

    let after = run_as_user(ola(), f.svc.unwatch("t1")).await.unwrap();
    assert_eq!((after.count, after.watching), (1, false));
    assert_eq!(f.ids("t1").await, ["bo"]);
    // Watching again clears the unwatch.
    assert_eq!(
        run_as_user(ola(), f.svc.watch("t1")).await.unwrap().count,
        2
    );
    // Watching writes no activity.
    let n: i64 = awm_db::query_scalar("SELECT count(*) FROM activity")
        .fetch_one(f.ctx.db.pool())
        .await
        .unwrap();
    assert_eq!(n, 0);
}

// Ported from watchers.test.ts "anonymous requests get 409, unknown or trashed tasks 404"
#[tokio::test]
async fn anonymous_gets_409_unknown_or_trashed_tasks_404() {
    let f = fx().await;
    assert!(matches!(
        f.svc.watch("t1").await,
        Err(AwmError::Conflict(_))
    ));
    assert_eq!(
        f.svc.unwatch("t1").await.unwrap_err().message(),
        "Watching needs a signed-in user"
    );
    assert!(matches!(
        run_as_user(ola(), f.svc.watch("nope")).await,
        Err(AwmError::NotFound(_))
    ));
    exec(&f.ctx, "UPDATE tasks SET deleted_at = 't' WHERE id = 't1'").await;
    assert!(matches!(f.svc.list("t1").await, Err(AwmError::NotFound(_))));
}

// Ported from watchers.test.ts "auto-watch: user creator, answerer and question toUser; agents never; an Unwatch is remembered"
#[tokio::test]
async fn auto_watch_creator_answerer_asked_user_agents_never_unwatch_remembered() {
    let f = fx().await;
    // A task created by a user: the creator watches (a GitHub import does not).
    f.record(ActivityType::TaskCreated, "t1", ola(), json!({}))
        .await;
    let w = f.svc.list("t1").await.unwrap().watchers;
    assert_eq!(
        (w[0].user_id.as_str(), w[0].source),
        ("ola", WatchSource::Creator)
    );
    assert!(f.events.lock().unwrap().contains(&changed_event()));

    exec(
        &f.ctx,
        "INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES ('t2', 'p1', 'agent', 't', 't'), ('t3', 'p1', 'import', 't', 't')",
    )
    .await;
    // Created by an agent (no request user): nobody watches.
    f.record(ActivityType::TaskCreated, "t2", None, json!({}))
        .await;
    assert_eq!(f.svc.list("t2").await.unwrap().count, 0);
    f.record(
        ActivityType::TaskCreated,
        "t3",
        ola(),
        json!({"externalRef": "gh#1"}),
    )
    .await;
    assert_eq!(f.svc.list("t3").await.unwrap().count, 0);

    // A question addressed to Bo, answered by Ola.
    f.record(
        ActivityType::QuestionAsked,
        "t2",
        None,
        json!({"toUserId": "bo"}),
    )
    .await;
    let w = f.svc.list("t2").await.unwrap().watchers;
    assert_eq!(
        (w[0].user_id.as_str(), w[0].source),
        ("bo", WatchSource::Asked)
    );
    f.record(ActivityType::QuestionAnswered, "t2", ola(), json!({}))
        .await;
    assert_eq!(f.ids("t2").await, ["bo", "ola"]);

    // Ola unwatches; a later auto-watch trigger does not re-add her.
    run_as_user(ola(), f.svc.unwatch("t2")).await.unwrap();
    f.record(ActivityType::QuestionAnswered, "t2", ola(), json!({}))
        .await;
    assert_eq!(f.ids("t2").await, ["bo"]);
}

// Ported from watchers.test.ts "deactivated users are not listed; purging the task removes its watchers" (the purge
// half belongs to the trash service)
#[tokio::test]
async fn deactivated_users_are_not_listed_or_auto_watched() {
    let f = fx().await;
    run_as_user(ola(), f.svc.watch("t1")).await.unwrap();
    run_as_user(bo(), f.svc.watch("t1")).await.unwrap();
    exec(
        &f.ctx,
        "UPDATE users SET deactivated_at = 't' WHERE id = 'bo'",
    )
    .await;
    assert_eq!(f.ids("t1").await, ["ola"]);
    // Auto-watch ignores a deactivated user.
    f.record(
        ActivityType::QuestionAsked,
        "t1",
        None,
        json!({"toUserId": "bo"}),
    )
    .await;
    assert_eq!(f.ids("t1").await, ["ola"]);
}
