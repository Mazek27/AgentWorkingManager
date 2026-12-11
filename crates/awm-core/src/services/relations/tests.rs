//! Ported from `relations.test.ts`. Task rows are plain INSERTs (the tasks service is ported separately); the
//! `close: true` cases register a stand-in close hook instead of `tasks.update`, and the clone case belongs to the
//! tasks service.

use super::*;
use crate::events::EventBus;
use crate::services::trash::{PurgeOptions, TrashService};
use awm_db::Db;
use awm_shared::model_d::ServerEventType;
use serde_json::json;

struct Fx {
    ctx: ServiceContext,
    svc: Arc<RelationsService>,
    services: Arc<Services>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
    actor: Actor,
}

async fn sql(ctx: &ServiceContext, q: &str) {
    awm_db::sqlx::query(awm_db::sqlx::AssertSqlSafe(q.to_string()))
        .execute(ctx.db.pool())
        .await
        .unwrap();
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.pool()).await.unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    sql(
        &ctx,
        "INSERT INTO projects (id, name, key, created_at, updated_at) VALUES ('p1', 'demo', 'DEMO', 't', 't'), ('p2', 'other', 'OTH', 't', 't')",
    )
    .await;
    sql(
        &ctx,
        "INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES ('ag', 'alice', 'p1', 't', 't')",
    )
    .await;
    let services = Services::new(ctx.clone()).start();
    let svc = services.get::<RelationsService>();
    let f = Fx {
        ctx,
        svc,
        services,
        events,
        actor: Actor::agent("ag"),
    };
    for (i, t) in ["A", "B", "C"].iter().enumerate() {
        f.mk("p1", &t.to_lowercase(), t, i as i64 + 1).await;
    }
    f.events.lock().unwrap().clear();
    f
}

impl Fx {
    async fn mk(&self, project: &str, id: &str, title: &str, number: i64) {
        sql(
            &self.ctx,
            &format!(
                "INSERT INTO tasks (id, project_id, title, number, created_at, updated_at) VALUES ('{id}', '{project}', '{title}', {number}, 't', '2000-01-01T00:00:00.000Z')"
            ),
        )
        .await;
    }

    async fn link(&self, task: &str, v: Value, actor: &Actor) -> Result<LinkTasksResult, AwmError> {
        self.svc
            .link(task, serde_json::from_value(v).unwrap(), actor)
            .await
    }

    async fn unlink(&self, task: &str, targets: &[&str]) -> Result<LinkTasksResult, AwmError> {
        self.svc
            .unlink(
                task,
                UnlinkTasksInput {
                    targets: targets.iter().map(|s| s.to_string()).collect(),
                },
                &Actor::default(),
            )
            .await
    }

    async fn sides(&self, task: &str) -> Vec<(String, TaskRelationSide)> {
        self.svc
            .refs(task)
            .await
            .unwrap()
            .into_iter()
            .map(|r| (r.id, r.relation))
            .collect()
    }

    async fn relation_activity(&self, task: &str) -> Vec<Value> {
        let rows: Vec<String> = awm_db::sqlx::query_scalar(
            "SELECT payload FROM activity WHERE task_id = ? AND type = 'task.relations_changed' ORDER BY created_at DESC, rowid DESC",
        )
        .bind(task)
        .fetch_all(self.ctx.db.pool())
        .await
        .unwrap();
        rows.iter()
            .map(|p| serde_json::from_str(p).unwrap())
            .collect()
    }

    async fn count(&self, q: &str) -> i64 {
        awm_db::sqlx::query_scalar(awm_db::sqlx::AssertSqlSafe(q.to_string()))
            .fetch_one(self.ctx.db.pool())
            .await
            .unwrap()
    }

    fn take_events(&self) -> Vec<ServerEvent> {
        std::mem::take(&mut *self.events.lock().unwrap())
    }

    fn changed(task: &str) -> ServerEvent {
        let mut e = ServerEvent::new(ServerEventType::TaskChanged, "p1");
        e.task_id = Some(task.into());
        e.status = Some(Status::Todo);
        e
    }
}

fn no() -> Actor {
    Actor::default()
}

fn ids(r: &LinkTasksResult) -> Vec<(String, TaskRelationSide)> {
    r.relations
        .iter()
        .map(|r| (r.id.clone(), r.relation))
        .collect()
}

fn s(id: &str, side: TaskRelationSide) -> (String, TaskRelationSide) {
    (id.to_string(), side)
}

use TaskRelationSide::{DuplicatedBy, Duplicates, Relates};

// Ported from relations.test.ts "relates is symmetric, duplicates is directed; both ends see it, in side order"
#[tokio::test]
async fn relates_is_symmetric_duplicates_is_directed_both_ends_see_it_in_side_order() {
    let f = fx().await;
    f.mk("p1", "d", "D", 4).await;
    f.mk("p1", "e", "E", 5).await;
    let res = f
        .link(
            "a",
            json!({"kind": "relates", "targets": ["b", "c", "b"]}),
            &no(),
        )
        .await
        .unwrap();
    assert_eq!(
        (res.task_id.as_str(), res.added, res.removed, res.closed),
        ("a", 2, 0, false)
    );
    assert_eq!(
        res.relations
            .iter()
            .map(|r| (r.id.as_str(), r.title.as_str()))
            .collect::<Vec<_>>(),
        vec![("b", "B"), ("c", "C")]
    );
    // The task key comes along.
    assert_eq!(res.relations[0].key.as_deref(), Some("DEMO-2"));
    assert_eq!(res.relations[1].key.as_deref(), Some("DEMO-3"));
    f.link("d", json!({"kind": "duplicates", "targets": ["a"]}), &no())
        .await
        .unwrap();
    f.link("a", json!({"kind": "duplicates", "targets": ["e"]}), &no())
        .await
        .unwrap();
    assert_eq!(
        f.sides("a").await,
        vec![
            s("b", Relates),
            s("c", Relates),
            s("e", Duplicates),
            s("d", DuplicatedBy)
        ]
    );
    assert_eq!(f.sides("b").await, vec![s("a", Relates)]);
    assert_eq!(f.sides("d").await, vec![s("a", Duplicates)]);
}

// Ported from relations.test.ts "records the row on the task and a mirror row on each target, bumps updatedAt and emits task.changed for both ends"
#[tokio::test]
async fn records_row_and_mirror_row_bumps_updated_at_and_emits_for_both_ends() {
    let f = fx().await;
    f.link(
        "a",
        json!({"kind": "duplicates", "targets": ["b"]}),
        &f.actor,
    )
    .await
    .unwrap();
    assert_eq!(
        f.relation_activity("a").await,
        vec![
            json!({"added": [{"taskId": "b", "title": "B", "relation": "duplicates"}], "removed": []})
        ]
    );
    let mirror = f.relation_activity("b").await;
    assert_eq!(
        mirror,
        vec![
            json!({"added": [{"taskId": "a", "title": "A", "relation": "duplicatedBy"}], "removed": [], "mirror": true})
        ]
    );
    // Key order of the stored JSON: added, removed, mirror.
    let raw: String = awm_db::sqlx::query_scalar(
        "SELECT payload FROM activity WHERE task_id = 'b' AND type = 'task.relations_changed'",
    )
    .fetch_one(f.ctx.db.pool())
    .await
    .unwrap();
    assert_eq!(
        raw,
        r#"{"added":[{"taskId":"a","title":"A","relation":"duplicatedBy"}],"removed":[],"mirror":true}"#
    );
    let agent: Option<String> = awm_db::sqlx::query_scalar(
        "SELECT agent_id FROM activity WHERE task_id = 'b' AND type = 'task.relations_changed'",
    )
    .fetch_one(f.ctx.db.pool())
    .await
    .unwrap();
    assert_eq!(agent.as_deref(), Some("ag"));
    assert_eq!(
        f.count("SELECT COUNT(*) FROM tasks WHERE id IN ('a','b') AND updated_at > '2001'")
            .await,
        2
    );
    let evs = f.take_events();
    assert!(evs.contains(&Fx::changed("a")));
    assert!(evs.contains(&Fx::changed("b")));
    assert_eq!(
        evs.iter()
            .filter(|e| e.r#type == ServerEventType::ActivityAdded)
            .count(),
        2
    );
}

// Ported from relations.test.ts "an identical relation is a no-op (relates from either side), writing nothing"
#[tokio::test]
async fn an_identical_relation_is_a_no_op_writing_nothing() {
    let f = fx().await;
    f.link("a", json!({"kind": "relates", "targets": ["b"]}), &no())
        .await
        .unwrap();
    f.take_events();
    let r = f
        .link("b", json!({"kind": "relates", "targets": ["a"]}), &no())
        .await
        .unwrap();
    assert_eq!((r.added, ids(&r)), (0, vec![s("a", Relates)]));
    assert_eq!(
        f.link("a", json!({"kind": "relates", "targets": ["b"]}), &no())
            .await
            .unwrap()
            .added,
        0
    );
    assert_eq!(f.take_events(), vec![]);
    assert_eq!(f.relation_activity("a").await.len(), 1);
}

// Ported from relations.test.ts "404 for unknown and deleted tasks, 409 for self and another project"
#[tokio::test]
async fn not_found_for_unknown_and_deleted_conflict_for_self_and_another_project() {
    let f = fx().await;
    f.mk("p2", "x", "X", 1).await;
    sql(&f.ctx, "UPDATE tasks SET deleted_at = 't' WHERE id = 'c'").await;
    let rel = |t: &[&str]| json!({"kind": "relates", "targets": t});
    let nf = |id: &str| AwmError::not_found("Task", id, None);
    let del = |id: &str| AwmError::not_found("Task", id, Some(DELETED_TASK_HINT));
    assert_eq!(
        f.link("nope", rel(&["b"]), &no()).await.unwrap_err(),
        nf("nope")
    );
    assert_eq!(
        f.link("a", rel(&["nope"]), &no()).await.unwrap_err(),
        nf("nope")
    );
    assert_eq!(f.link("a", rel(&["c"]), &no()).await.unwrap_err(), del("c"));
    assert_eq!(f.link("c", rel(&["a"]), &no()).await.unwrap_err(), del("c"));
    assert_eq!(
        f.link("a", rel(&["a"]), &no()).await.unwrap_err(),
        AwmError::Conflict("Task #a cannot be related to itself".into())
    );
    assert_eq!(
        f.link("a", rel(&["b", "x"]), &no()).await.unwrap_err(),
        AwmError::Conflict("Task #x belongs to another project".into())
    );
    // Nothing written by the failed calls (b came before the foreign target).
    assert_eq!(f.sides("a").await, vec![]);
}

// Ported from relations.test.ts "409 for a pair already related with another kind or direction"
#[tokio::test]
async fn conflict_for_a_pair_already_related_with_another_kind_or_direction() {
    let f = fx().await;
    f.link("a", json!({"kind": "relates", "targets": ["b"]}), &no())
        .await
        .unwrap();
    let dup = |t: &str| json!({"kind": "duplicates", "targets": [t]});
    assert_eq!(
        f.link("a", dup("b"), &no()).await.unwrap_err(),
        AwmError::Conflict(
            "#a and #b are already related (#a relates to #b); unlink_tasks first".into()
        )
    );
    f.link("c", dup("a"), &no()).await.unwrap();
    assert_eq!(
        f.link("a", dup("c"), &no()).await.unwrap_err(),
        AwmError::Conflict(
            "#a and #c are already related (#a is duplicated by #c); unlink_tasks first".into()
        )
    );
    assert_eq!(
        f.link("c", json!({"kind": "relates", "targets": ["a"]}), &no())
            .await
            .unwrap_err(),
        AwmError::Conflict(
            "#c and #a are already related (#c duplicates #a); unlink_tasks first".into()
        )
    );
}

// Ported from relations.test.ts "duplicates: one original per task, no cycles (hidden rows included)"
// (the zod LinkTasksInput checks are awm-shared's)
#[tokio::test]
async fn duplicates_one_original_per_task_no_cycles_hidden_rows_included() {
    let f = fx().await;
    f.mk("p1", "d", "D", 4).await;
    let dup = |t: &str| json!({"kind": "duplicates", "targets": [t]});
    f.link("a", dup("b"), &no()).await.unwrap();
    assert_eq!(
        f.link("a", dup("c"), &no()).await.unwrap_err(),
        AwmError::Conflict("Task #a is already a duplicate of #b".into())
    );
    f.link("b", dup("c"), &no()).await.unwrap();
    assert_eq!(
        f.link("c", dup("a"), &no()).await.unwrap_err(),
        AwmError::Conflict("Duplicate cycle: #c -> #a -> #b -> #c".into())
    );
    // A trashed middle link still counts.
    sql(&f.ctx, "UPDATE tasks SET deleted_at = 't' WHERE id = 'b'").await;
    let e = f.link("c", dup("a"), &no()).await.unwrap_err();
    assert!(e.message().starts_with("Duplicate cycle"), "{e:?}");
    assert_eq!(f.link("c", dup("d"), &no()).await.unwrap().added, 1);
}

// Ported from relations.test.ts "409 when an end would have more than 50 relations"
#[tokio::test]
async fn conflict_when_an_end_would_have_more_than_the_maximum() {
    let f = fx().await;
    let many: Vec<String> = (0..MAX_RELATIONS_PER_TASK)
        .map(|i| format!("t{i}"))
        .collect();
    for (i, id) in many.iter().enumerate() {
        f.mk("p1", id, id, 10 + i as i64).await;
    }
    for chunk in many.chunks(20) {
        f.link("a", json!({"kind": "relates", "targets": chunk}), &no())
            .await
            .unwrap();
    }
    assert_eq!(f.sides("a").await.len(), MAX_RELATIONS_PER_TASK);
    f.mk("p1", "extra", "extra", 99).await;
    assert_eq!(
        f.link("extra", json!({"kind": "relates", "targets": ["a"]}), &no())
            .await
            .unwrap_err(),
        AwmError::Conflict(format!(
            "Task #a can have at most {MAX_RELATIONS_PER_TASK} relations"
        ))
    );
}

/// Stand-in for `tasks.update(id, {status: 'done'})`: sets the status; fails when `fail` (a review gate).
fn close_hook(fail: bool) -> CloseTaskHook {
    Arc::new(move |tx, id, _actor| {
        let id = id.to_string();
        Box::pin(async move {
            if fail {
                return Err(AwmError::Conflict("review required".into()));
            }
            awm_db::sqlx::query("UPDATE tasks SET status = 'done' WHERE id = ?")
                .bind(&id)
                .execute(tx.conn())
                .await?;
            Ok(())
        })
    })
}

// Ported from relations.test.ts "close: true sets the duplicate to done; an already done task is not closed again"
#[tokio::test]
async fn close_true_sets_the_duplicate_to_done_once() {
    let f = fx().await;
    f.svc.set_close_hook(close_hook(false));
    let res = f
        .link(
            "a",
            json!({"kind": "duplicates", "targets": ["b"], "close": true}),
            &no(),
        )
        .await
        .unwrap();
    assert_eq!((res.added, res.closed), (1, true));
    let st: String = awm_db::sqlx::query_scalar("SELECT status FROM tasks WHERE id = 'a'")
        .fetch_one(f.ctx.db.pool())
        .await
        .unwrap();
    assert_eq!(st, "done");
    sql(&f.ctx, "UPDATE tasks SET status = 'done' WHERE id = 'c'").await;
    let res = f
        .link(
            "c",
            json!({"kind": "duplicates", "targets": ["b"], "close": true}),
            &no(),
        )
        .await
        .unwrap();
    assert_eq!((res.added, res.closed), (1, false));
}

// Ported from relations.test.ts "close: true by an agent in a review-gated project fails and rolls the link back"
// (the gate itself is the tasks service's; a failing hook stands in for it)
#[tokio::test]
async fn a_failing_close_rolls_the_link_back() {
    let f = fx().await;
    f.svc.set_close_hook(close_hook(true));
    let e = f
        .link(
            "a",
            json!({"kind": "duplicates", "targets": ["b"], "close": true}),
            &f.actor,
        )
        .await
        .unwrap_err();
    assert!(matches!(e, AwmError::Conflict(_)));
    assert_eq!(f.sides("a").await, vec![]);
    assert_eq!(f.relation_activity("a").await, Vec::<Value>::new());
    assert_eq!(
        f.count("SELECT COUNT(*) FROM tasks WHERE status = 'done'")
            .await,
        0
    );
}

// Ported from relations.test.ts "unlinks in either direction; a target without a relation is skipped; nothing changed writes nothing"
#[tokio::test]
async fn unlinks_in_either_direction_skips_unrelated_targets_and_writes_nothing_when_unchanged() {
    let f = fx().await;
    f.link("a", json!({"kind": "duplicates", "targets": ["b"]}), &no())
        .await
        .unwrap();
    f.link("c", json!({"kind": "relates", "targets": ["a"]}), &no())
        .await
        .unwrap();
    f.take_events();
    let res = f.unlink("b", &["a", "c", "b"]).await.unwrap();
    assert_eq!(
        (
            res.task_id.as_str(),
            res.relations.len(),
            res.added,
            res.removed,
            res.closed
        ),
        ("b", 0, 0, 1, false)
    );
    assert_eq!(
        f.relation_activity("b").await[0],
        json!({"added": [], "removed": [{"taskId": "a", "title": "A", "relation": "duplicatedBy"}]})
    );
    assert_eq!(
        f.relation_activity("a").await[0],
        json!({"added": [], "removed": [{"taskId": "b", "title": "B", "relation": "duplicates"}], "mirror": true})
    );
    assert_eq!(f.sides("a").await, vec![s("c", Relates)]);
    f.take_events();
    assert_eq!(f.unlink("b", &["c"]).await.unwrap().removed, 0);
    assert_eq!(f.take_events(), vec![]);
    assert_eq!(
        f.unlink("b", &["nope"]).await.unwrap_err(),
        AwmError::not_found("Task", "nope", None)
    );
}

// Ported from relations.test.ts "a trashed task hides its relations until restored; purge cascades"
#[tokio::test]
async fn a_trashed_task_hides_its_relations_until_restored_purge_cascades() {
    let f = fx().await;
    f.link(
        "a",
        json!({"kind": "relates", "targets": ["b", "c"]}),
        &no(),
    )
    .await
    .unwrap();
    sql(&f.ctx, "UPDATE tasks SET deleted_at = 't' WHERE id = 'b'").await;
    assert_eq!(f.sides("a").await, vec![s("c", Relates)]);
    let edges = f.svc.for_project("p1").await.unwrap();
    assert_eq!(
        edges
            .iter()
            .map(|e| e.related_task_id.as_str())
            .collect::<Vec<_>>(),
        vec!["c"]
    );
    sql(&f.ctx, "UPDATE tasks SET deleted_at = NULL WHERE id = 'b'").await;
    assert_eq!(f.sides("a").await, vec![s("b", Relates), s("c", Relates)]);
    sql(&f.ctx, "UPDATE tasks SET deleted_at = 't' WHERE id = 'b'").await;
    f.services
        .get::<TrashService>()
        .purge(PurgeOptions {
            project_id: Some("p1".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(f.count("SELECT COUNT(*) FROM task_relations").await, 1);
}

// Ported from relations.test.ts "forProject lists edges between live tasks, oldest first; 404 for an unknown project"
#[tokio::test]
async fn for_project_lists_edges_oldest_first_and_404s_for_an_unknown_project() {
    let f = fx().await;
    f.link("a", json!({"kind": "relates", "targets": ["b"]}), &no())
        .await
        .unwrap();
    f.link("c", json!({"kind": "duplicates", "targets": ["a"]}), &no())
        .await
        .unwrap();
    let edges = f.svc.for_project("p1").await.unwrap();
    assert_eq!(
        edges
            .iter()
            .map(|e| (e.task_id.as_str(), e.related_task_id.as_str(), e.kind))
            .collect::<Vec<_>>(),
        vec![
            ("a", "b", TaskRelationKind::Relates),
            ("c", "a", TaskRelationKind::Duplicates)
        ]
    );
    assert_eq!(
        f.svc.for_project("nope").await.unwrap_err(),
        AwmError::not_found("Project", "nope", None)
    );
}
