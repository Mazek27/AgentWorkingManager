//! Ported from `documents.test.ts` ("documents service"). The cases that go through the tasks / subtasks / trash
//! services (`task list q`, `awm purge`, trashing through `subtasks.delete`) are covered at the row level here
//! (raw `UPDATE`s / `DELETE`s stand in for those services until they are ported).

use super::*;
use crate::events::EventBus;
use awm_db::Db;
use awm_shared::model_a::Status;
use awm_shared::model_d::ServerEventType;
use std::sync::{Arc, Mutex};

struct Fx {
    ctx: ServiceContext,
    svc: Arc<DocumentsService>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
    alice: Actor,
}

async fn exec(ctx: &ServiceContext, sql: &str) {
    awm_db::query(awm_db::sqlx::AssertSqlSafe(sql))
        .execute(ctx.db.pool())
        .await
        .unwrap();
}

async fn scalar(ctx: &ServiceContext, sql: &str) -> i64 {
    awm_db::query_scalar(awm_db::sqlx::AssertSqlSafe(sql))
        .fetch_one(ctx.db.pool())
        .await
        .unwrap()
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    let svc = Arc::new(DocumentsService::build(&Services::new(ctx.clone())));
    for sql in [
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p1', 'demo', 't', 't')",
        "INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES ('a1', 'alice', 'p1', 't', 't')",
        "INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES ('t1', 'p1', 'T', 't', 't'), ('t2', 'p1', 'Other', 't', 't')",
        "INSERT INTO subtasks (id, task_id, title, created_at, updated_at) VALUES ('sa', 't1', 'a', 't', 't'), ('sb', 't1', 'b', 't', 't'), ('sx', 't2', 'x', 't', 't')",
    ] {
        exec(&ctx, sql).await;
    }
    Fx {
        ctx,
        svc,
        events,
        alice: Actor::agent("a1"),
    }
}

fn doc(name: &str, content: &str, sub: Option<&str>) -> AttachDocumentInput {
    AttachDocumentInput {
        name: name.into(),
        content: content.into(),
        subtask_id: sub.map(Into::into),
    }
}

fn task_changed(task: &str) -> ServerEvent {
    let mut e = ServerEvent::new(ServerEventType::TaskChanged, "p1");
    e.task_id = Some(task.into());
    e.status = Some(Status::Todo);
    e
}

impl Fx {
    async fn attach(
        &self,
        task: &str,
        d: AttachDocumentInput,
        actor: &Actor,
    ) -> AttachDocumentResult {
        self.svc.attach(task, d, actor).await.unwrap()
    }
    async fn last_activity(&self, task: &str) -> (String, Option<String>, String) {
        awm_db::query_as(
            "SELECT type, agent_name, payload FROM activity WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
        )
        .bind(task)
        .fetch_one(self.ctx.db.pool())
        .await
        .unwrap()
    }
    async fn activity_count(&self, task: &str) -> i64 {
        scalar(
            &self.ctx,
            &format!("SELECT COUNT(*) FROM activity WHERE task_id = '{task}'"),
        )
        .await
    }
}

// Ported from documents.test.ts "first attach writes version 1 (size in UTF-8 bytes), records document.attached and emits task.changed"
#[tokio::test]
async fn first_attach_writes_version_one() {
    let f = fx().await;
    let meta = f
        .attach("t1", doc("spec.md", "# Spec ł", None), &f.alice)
        .await;
    assert_eq!(meta.meta.task_id, "t1");
    assert_eq!(meta.meta.subtask_id, None);
    assert_eq!(meta.meta.name, "spec.md");
    assert_eq!((meta.meta.size, meta.meta.version), (9, 1));
    assert_eq!(meta.meta.agent_name.as_deref(), Some("alice"));
    assert!(!meta.unchanged);
    let (t, agent, payload) = f.last_activity("t1").await;
    assert_eq!(
        (t.as_str(), agent.as_deref()),
        ("document.attached", Some("alice"))
    );
    assert_eq!(
        payload,
        format!(
            r#"{{"documentId":"{}","name":"spec.md","size":9,"version":1,"subtaskId":null}}"#,
            meta.meta.id
        )
    );
    assert!(f.events.lock().unwrap().contains(&task_changed("t1")));
    let detail = f.svc.for_detail("t1").await.unwrap();
    assert_eq!(detail.len(), 1);
    assert_eq!(
        (detail[0].id.as_str(), detail[0].version),
        (meta.meta.id.as_str(), 1)
    );
    assert_ne!(
        scalar(
            &f.ctx,
            "SELECT COUNT(*) FROM tasks WHERE id = 't1' AND updated_at <> 't'"
        )
        .await,
        0
    );
}

// Ported from documents.test.ts "re-attaching changed content makes a new version; identical content is unchanged (no write, no activity, no event)"
#[tokio::test]
async fn reattach_makes_versions_and_identical_is_unchanged() {
    let f = fx().await;
    let v1 = f.attach("t1", doc("spec.md", "one", None), &f.alice).await;
    let v2 = f
        .attach("t1", doc("spec.md", "two", None), &Actor::default())
        .await;
    assert_eq!(
        (v2.meta.id.clone(), v2.meta.version),
        (v1.meta.id.clone(), 2)
    );
    assert_eq!((v2.meta.agent_id, v2.unchanged), (None, false));
    let before = f.activity_count("t1").await;
    f.events.lock().unwrap().clear();
    let same = f
        .attach("t1", doc("spec.md", "two", None), &Actor::default())
        .await;
    assert_eq!(
        (same.meta.id.as_str(), same.meta.version, same.unchanged),
        (v1.meta.id.as_str(), 2, true)
    );
    assert_eq!(f.activity_count("t1").await, before);
    assert!(f.events.lock().unwrap().is_empty());
    let cur = f.svc.get(&v1.meta.id, None).await.unwrap();
    assert_eq!((cur.meta.version, cur.content.as_str()), (2, "two"));
    let old = f.svc.get(&v1.meta.id, Some(1)).await.unwrap();
    assert_eq!((old.meta.version, old.content.as_str()), (1, "one"));
    assert_eq!(old.meta.agent_name.as_deref(), Some("alice"));
    let versions = f.svc.versions(&v1.meta.id).await.unwrap();
    assert_eq!(
        versions
            .iter()
            .map(|v| (v.version, v.agent_name.clone()))
            .collect::<Vec<_>>(),
        vec![(2, None), (1, Some("alice".to_string()))]
    );
}

// Ported from documents.test.ts "keeps the newest ${DOCUMENT_VERSIONS_KEPT} previous versions"
#[tokio::test]
async fn keeps_the_newest_previous_versions() {
    let f = fx().await;
    let kept = DOCUMENT_VERSIONS_KEPT as i64;
    let mut id = String::new();
    for i in 1..=kept + 3 {
        id = f
            .attach(
                "t1",
                doc("log.md", &format!("v{i}"), None),
                &Actor::default(),
            )
            .await
            .meta
            .id;
    }
    assert_eq!(
        scalar(&f.ctx, "SELECT COUNT(*) FROM document_versions").await,
        kept
    );
    let versions: Vec<i64> = f
        .svc
        .versions(&id)
        .await
        .unwrap()
        .iter()
        .map(|v| v.version)
        .collect();
    assert_eq!(versions.len() as i64, kept + 1);
    assert_eq!(versions[0], kept + 3);
    assert_eq!(*versions.last().unwrap(), 3);
    let err = f.svc.get(&id, Some(2)).await.unwrap_err();
    assert!(
        err.to_string().starts_with("Document version not found"),
        "{err}"
    );
    assert_eq!(f.svc.get(&id, Some(3)).await.unwrap().content, "v3");
}

// Ported from documents.test.ts "the same name on the task and on a subtask are different documents; task-level ones list first"
#[tokio::test]
async fn same_name_on_task_and_subtask_are_different_documents() {
    let f = fx().await;
    let d = Actor::default();
    f.attach("t1", doc("z.md", "sub b", Some("sb")), &d).await;
    f.attach("t1", doc("spec.md", "task", None), &d).await;
    f.attach("t1", doc("spec.md", "sub a", Some("sa")), &d)
        .await;
    f.attach("t1", doc("a.md", "task a", None), &d).await;
    let all = f.svc.list("t1", None).await.unwrap();
    let head: Vec<_> = all
        .iter()
        .take(2)
        .map(|d| (d.subtask_id.clone(), d.name.as_str()))
        .collect();
    assert_eq!(head, vec![(None, "a.md"), (None, "spec.md")]);
    let mut subs: Vec<_> = all
        .iter()
        .skip(2)
        .map(|d| d.subtask_id.clone().unwrap())
        .collect();
    subs.sort();
    assert_eq!(subs, vec!["sa".to_string(), "sb".to_string()]);
    let one = f.svc.list("t1", Some("sa")).await.unwrap();
    assert_eq!(
        one.iter()
            .map(|d| (d.name.as_str(), d.version))
            .collect::<Vec<_>>(),
        vec![("spec.md", 1)]
    );
}

// Ported from documents.test.ts "NotFound for a foreign subtask and a deleted task; done and archived tasks accept documents"
#[tokio::test]
async fn not_found_for_foreign_subtask_and_deleted_task() {
    let f = fx().await;
    let d = Actor::default();
    let err = f
        .svc
        .attach("t1", doc("a.md", "x", Some("sx")), &d)
        .await
        .unwrap_err();
    assert!(err.to_string().starts_with("Subtask not found"), "{err}");
    exec(
        &f.ctx,
        "UPDATE tasks SET status = 'done', archived_at = 'x' WHERE id = 't1'",
    )
    .await;
    assert_eq!(
        f.attach("t1", doc("handoff.md", "done", None), &d)
            .await
            .meta
            .version,
        1
    );
    exec(&f.ctx, "UPDATE tasks SET deleted_at = 'x' WHERE id = 't2'").await;
    let err = f
        .svc
        .attach("t2", doc("a.md", "x", None), &d)
        .await
        .unwrap_err();
    assert_eq!(
        err.to_string(),
        "Task not found: t2 (deleted; restore_task to undo)"
    );
    assert!(matches!(
        f.svc.list("t2", None).await,
        Err(AwmError::NotFound(_))
    ));
    assert_eq!(
        f.svc.get("nope", None).await.unwrap_err().to_string(),
        "Document not found: nope"
    );
}

// Ported from documents.test.ts "a trashed subtask or deleted task hides its documents; restore shows them again"
#[tokio::test]
async fn trashed_subtask_or_task_hides_documents() {
    let f = fx().await;
    let d = Actor::default();
    let own = f.attach("t1", doc("spec.md", "x", None), &d).await.meta.id;
    let step = f
        .attach("t1", doc("step.md", "y", Some("sa")), &d)
        .await
        .meta
        .id;
    exec(
        &f.ctx,
        "UPDATE subtasks SET deleted_at = 'x' WHERE id = 'sa'",
    )
    .await;
    let ids: Vec<_> = f
        .svc
        .list("t1", None)
        .await
        .unwrap()
        .into_iter()
        .map(|d| d.id)
        .collect();
    assert_eq!(ids, vec![own.clone()]);
    let ids: Vec<_> = f
        .svc
        .for_detail("t1")
        .await
        .unwrap()
        .into_iter()
        .map(|d| d.id)
        .collect();
    assert_eq!(ids, vec![own.clone()]);
    assert!(matches!(
        f.svc.get(&step, None).await,
        Err(AwmError::NotFound(_))
    ));
    exec(
        &f.ctx,
        "UPDATE subtasks SET deleted_at = NULL WHERE id = 'sa'",
    )
    .await;
    assert_eq!(f.svc.list("t1", None).await.unwrap().len(), 2);
    exec(&f.ctx, "UPDATE tasks SET deleted_at = 'x' WHERE id = 't1'").await;
    let err = f.svc.get(&own, None).await.unwrap_err();
    assert!(err.to_string().starts_with("Document not found"), "{err}");
    assert_eq!(f.svc.for_detail("t1").await.unwrap().len(), 2);
    exec(&f.ctx, "UPDATE tasks SET deleted_at = NULL WHERE id = 't1'").await;
    assert_eq!(f.svc.get(&own, None).await.unwrap().content, "x");
}

// Ported from documents.test.ts "delete removes the document and its versions and records document.deleted"
#[tokio::test]
async fn delete_removes_document_and_versions() {
    let f = fx().await;
    let id = f
        .attach("t1", doc("spec.md", "one", None), &Actor::default())
        .await
        .meta
        .id;
    f.attach("t1", doc("spec.md", "two", None), &Actor::default())
        .await;
    f.events.lock().unwrap().clear();
    f.svc.delete(&id, &f.alice).await.unwrap();
    assert_eq!(
        scalar(&f.ctx, "SELECT COUNT(*) FROM task_documents").await,
        0
    );
    assert_eq!(
        scalar(&f.ctx, "SELECT COUNT(*) FROM document_versions").await,
        0
    );
    let (t, agent, payload) = f.last_activity("t1").await;
    assert_eq!(
        (t.as_str(), agent.as_deref()),
        ("document.deleted", Some("alice"))
    );
    assert_eq!(
        payload,
        format!(r#"{{"documentId":"{id}","name":"spec.md","subtaskId":null}}"#)
    );
    assert!(f.events.lock().unwrap().contains(&task_changed("t1")));
    assert!(matches!(
        f.svc.get(&id, None).await,
        Err(AwmError::NotFound(_))
    ));
    assert!(matches!(
        f.svc.delete(&id, &Actor::default()).await,
        Err(AwmError::NotFound(_))
    ));
}

// Ported from documents.test.ts "awm purge removes the documents and versions of purged tasks"
// (the trash service is not ported: deleting the task rows is what purge does to the documents)
#[tokio::test]
async fn purging_the_task_removes_documents_and_versions() {
    let f = fx().await;
    f.attach("t1", doc("spec.md", "one", None), &Actor::default())
        .await;
    f.attach("t1", doc("spec.md", "two", None), &Actor::default())
        .await;
    exec(&f.ctx, "DELETE FROM tasks WHERE id = 't1'").await;
    assert_eq!(
        scalar(&f.ctx, "SELECT COUNT(*) FROM task_documents").await,
        0
    );
    assert_eq!(
        scalar(&f.ctx, "SELECT COUNT(*) FROM document_versions").await,
        0
    );
}

// Ported from documents.test.ts "two connections attaching the same name serialize into versions (IMMEDIATE transaction)"
#[tokio::test]
async fn two_connections_serialize_into_versions() {
    let path = std::env::temp_dir().join(format!("awm-docs-{}.db", new_id()));
    let open = || async {
        let db = Db::<ServerEvent>::open(&path).await.unwrap();
        ServiceContext::new(db, EventBus::new())
    };
    let a = open().await;
    awm_db::migrations::run_migrations(a.db.sqlite_pool())
        .await
        .unwrap();
    let b = open().await;
    for sql in [
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p1', 'p', 't', 't')",
        "INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES ('t1', 'p1', 'T', 't', 't')",
    ] {
        exec(&a, sql).await;
    }
    let sa = DocumentsService::build(&Services::new(a));
    let sb = DocumentsService::build(&Services::new(b));
    let d = Actor::default();
    let first = sa
        .attach("t1", doc("spec.md", "from a", None), &d)
        .await
        .unwrap();
    let second = sb
        .attach("t1", doc("spec.md", "from b", None), &d)
        .await
        .unwrap();
    assert_eq!((first.meta.version, second.meta.version), (1, 2));
    assert_eq!(second.meta.id, first.meta.id);
    assert_eq!(
        sa.get(&first.meta.id, Some(1)).await.unwrap().content,
        "from a"
    );
    for ext in ["", "-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{}{ext}", path.display()));
    }
}
