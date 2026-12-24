//! Ported from `services.test.ts` ("activity.added hints"), `http/pagination.test.ts` ("activity cursors") and
//! `backup-activity.test.ts` ("recordInAllProjects"); the hook cases cover `onRecorded`.

use super::*;
use crate::events::EventBus;
use crate::services::request_user::{RequestUser, run_as_user};
use awm_db::Db;
use awm_shared::model_d::UserRole;
use serde_json::json;

struct Fx {
    ctx: ServiceContext,
    svc: Arc<ActivityService>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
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
    let svc = Arc::new(ActivityService::build(&Services::new(ctx.clone())));
    for sql in [
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p1', 'one', 't', 't'), ('p2', 'two', 't', 't')",
        "INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES ('a1', 'alice', 'p1', 't', 't')",
        "INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES ('t1', 'p1', 'Fix login', 't', 't'), ('t2', 'p2', 'Other', 't', 't')",
        "INSERT INTO subtasks (id, task_id, title, created_at, updated_at) VALUES ('s1', 't1', 'Step one', 't', 't')",
    ] {
        awm_db::query(awm_db::sqlx::AssertSqlSafe(sql))
            .execute(ctx.db.pool())
            .await
            .unwrap();
    }
    Fx { ctx, svc, events }
}

fn payload(v: Value) -> Map<String, Value> {
    v.as_object().unwrap().clone()
}

impl Fx {
    async fn record(
        &self,
        input: RecordActivityInput,
        opts: RecordActivityOptions,
    ) -> Result<Activity, AwmError> {
        let svc = self.svc.clone();
        self.ctx
            .mutate(|tx| Box::pin(async move { svc.record(tx, input, opts).await }))
            .await
    }

    fn added(&self) -> Vec<ServerEvent> {
        let mut g = self.events.lock().unwrap();
        let out = g
            .iter()
            .filter(|e| e.r#type == ServerEventType::ActivityAdded)
            .cloned()
            .collect();
        g.clear();
        out
    }
}

fn input(
    t: ActivityType,
    task: Option<&str>,
    agent: Option<&str>,
    p: Value,
) -> RecordActivityInput {
    RecordActivityInput {
        task_id: task.map(Into::into),
        agent_id: agent.map(Into::into),
        ..RecordActivityInput::new("p1", t, payload(p))
    }
}

fn at(s: &str) -> ActivityType {
    serde_json::from_value(json!(s)).unwrap()
}

#[tokio::test]
async fn task_status_changed_by_an_agent_carries_the_hint() {
    let f = fx().await;
    let row = f
        .record(
            input(
                at("task.status_changed"),
                Some("t1"),
                Some("a1"),
                json!({"from": "todo", "to": "blocked"}),
            ),
            Default::default(),
        )
        .await
        .unwrap();
    assert_eq!(row.agent_name.as_deref(), Some("alice"));
    let mut want = ServerEvent::new(ServerEventType::ActivityAdded, "p1");
    want.task_id = Some("t1".into());
    want.activity = Some(ActivityHint {
        id: row.id,
        r#type: at("task.status_changed"),
        from: Some(Status::Todo),
        status: Some(Status::Blocked),
        title: Some("Fix login".into()),
        subtask_title: None,
        question: None,
        agent_name: Some("alice".into()),
        is_new: None,
        comment: None,
        mentioned_user_ids: None,
        provisional: None,
    });
    assert_eq!(f.added(), vec![want]);
}

#[tokio::test]
async fn subtask_hint_has_the_subtask_title_and_the_event_the_subtask_id() {
    let f = fx().await;
    let mut i = input(
        at("subtask.status_changed"),
        Some("t1"),
        Some("a1"),
        json!({"to": "blocked"}),
    );
    i.subtask_id = Some("s1".into());
    f.record(i, Default::default()).await.unwrap();
    let e = &f.added()[0];
    let hint = e.activity.as_ref().unwrap();
    assert_eq!(
        (
            e.subtask_id.as_deref(),
            hint.subtask_title.as_deref(),
            hint.title.as_deref()
        ),
        (Some("s1"), Some("Step one"), Some("Fix login"))
    );
}

#[tokio::test]
async fn agent_registered_hint_has_is_new_and_no_task() {
    let f = fx().await;
    for is_new in [true, false] {
        f.record(
            input(at("agent.registered"), None, Some("a1"), json!({})),
            RecordActivityOptions {
                emit: true,
                is_new: Some(is_new),
            },
        )
        .await
        .unwrap();
        let e = &f.added()[0];
        assert_eq!(e.task_id, None);
        assert_eq!(e.activity.as_ref().unwrap().is_new, Some(is_new));
    }
}

#[tokio::test]
async fn question_text_is_clipped_to_the_hint_limit_and_titles_too() {
    let f = fx().await;
    f.record(
        input(
            at("question.asked"),
            Some("t1"),
            Some("a1"),
            json!({"question": "x".repeat(300)}),
        ),
        Default::default(),
    )
    .await
    .unwrap();
    let q = f.added()[0].activity.clone().unwrap().question.unwrap();
    assert_eq!(q.chars().count(), ACTIVITY_HINT_TEXT_MAX);
    assert!(q.ends_with('…'));
    assert_eq!(clip("short", 120), "short");
    // length counts UTF-16 units: an astral character is 2
    assert_eq!(clip("ab\u{1F600}cd", 4), "ab…");
}

#[tokio::test]
async fn a_ui_change_has_agent_name_null_and_other_types_have_no_hint() {
    let f = fx().await;
    f.record(
        input(
            at("task.status_changed"),
            Some("t1"),
            None,
            json!({"to": "done"}),
        ),
        Default::default(),
    )
    .await
    .unwrap();
    assert_eq!(f.added()[0].activity.as_ref().unwrap().agent_name, None);
    f.record(
        input(at("task.updated"), Some("t1"), Some("a1"), json!({})),
        Default::default(),
    )
    .await
    .unwrap();
    assert_eq!(f.added()[0].activity, None);
}

#[tokio::test]
async fn comment_mentioned_hint_lists_user_mentions() {
    let f = fx().await;
    let p = json!({"excerpt": "hi", "mentions": [{"kind": "user", "id": "u1"}, {"kind": "agent", "id": "a1"}, {"kind": "user"}]});
    f.record(
        input(at("comment.mentioned"), Some("t1"), None, p),
        Default::default(),
    )
    .await
    .unwrap();
    let hint = f.added()[0].activity.clone().unwrap();
    assert_eq!(
        (hint.comment.as_deref(), hint.mentioned_user_ids),
        (Some("hi"), Some(vec!["u1".to_string()]))
    );
}

#[tokio::test]
async fn emit_false_inserts_without_an_event_and_the_human_is_the_request_user() {
    let f = fx().await;
    let user = RequestUser {
        id: "u1".into(),
        name: "Karl".into(),
        role: UserRole::Member,
        project_scope: None,
    };
    let row = run_as_user(
        Some(user),
        f.record(
            input(at("task.updated"), Some("t1"), None, json!({})),
            RecordActivityOptions {
                emit: false,
                is_new: None,
            },
        ),
    )
    .await
    .unwrap();
    assert_eq!(
        (row.user_id.as_deref(), row.user_name.as_deref()),
        (Some("u1"), Some("Karl"))
    );
    assert!(f.events.lock().unwrap().is_empty());
    let agent_row = f
        .record(
            input(at("task.updated"), Some("t1"), Some("a1"), json!({})),
            Default::default(),
        )
        .await
        .unwrap();
    assert_eq!(agent_row.user_id, None);
}

#[tokio::test]
async fn payload_keeps_its_insertion_order_in_the_row() {
    let f = fx().await;
    let mut p = Map::new();
    p.insert("zeta".into(), json!(1));
    p.insert("alpha".into(), json!({"b": 2, "a": 1}));
    f.record(
        RecordActivityInput::new("p1", at("task.updated"), p),
        Default::default(),
    )
    .await
    .unwrap();
    let stored: String = awm_db::query_scalar("SELECT payload FROM activity")
        .fetch_one(f.ctx.db.pool())
        .await
        .unwrap();
    assert_eq!(stored, r#"{"zeta":1,"alpha":{"b":2,"a":1}}"#);
}

// "GET /api/projects/:id/activity?before= pages strictly older entries; 400 for an unknown / foreign id"
#[tokio::test]
async fn before_pages_strictly_older_rows_with_ties_broken_by_insertion() {
    let f = fx().await;
    for i in 0..5 {
        let mut x = input(at("task.updated"), Some("t1"), None, json!({"i": i}));
        x.created_at = Some(
            if i < 4 {
                "2026-05-01T00:00:00.000Z"
            } else {
                "2026-05-02T00:00:00.000Z"
            }
            .into(),
        );
        f.record(x, Default::default()).await.unwrap();
    }
    f.record(
        RecordActivityInput::new("p2", at("task.updated"), Map::new()),
        Default::default(),
    )
    .await
    .unwrap();
    let full = f.svc.list_for_project("p1", 500, None).await.unwrap();
    assert_eq!(
        full.iter()
            .map(|a| a.payload["i"].as_i64().unwrap())
            .collect::<Vec<_>>(),
        [4, 3, 2, 1, 0]
    );

    let (mut seen, mut before): (Vec<String>, Option<String>) = (vec![], None);
    loop {
        let page = f
            .svc
            .list_for_project("p1", 2, before.as_deref())
            .await
            .unwrap();
        seen.extend(page.iter().map(|a| a.id.clone()));
        if page.len() < 2 {
            break;
        }
        before = Some(page.last().unwrap().id.clone());
    }
    assert_eq!(seen, full.iter().map(|a| a.id.clone()).collect::<Vec<_>>());

    let foreign = f.svc.list_for_project("p2", 5, None).await.unwrap()[0]
        .id
        .clone();
    for id in ["nope".to_string(), foreign] {
        let err = f
            .svc
            .list_for_project("p1", 50, Some(&id))
            .await
            .unwrap_err();
        assert_eq!(
            err,
            AwmError::InvalidInput(format!("Unknown activity id for before: {id}"))
        );
        assert_eq!(err.status(), 400);
    }
    assert!(
        f.svc
            .list_for_project("p1", 50, Some(&full.last().unwrap().id))
            .await
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn list_for_task_includes_subtask_rows() {
    let f = fx().await;
    let mut sub = input(at("subtask.updated"), Some("t1"), None, json!({}));
    sub.subtask_id = Some("s1".into());
    f.record(sub, Default::default()).await.unwrap();
    f.record(
        input(at("task.updated"), Some("t2"), None, json!({})),
        Default::default(),
    )
    .await
    .unwrap();
    let rows = f.svc.list_for_task("t1", 50, None).await.unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].subtask_id.as_deref(), Some("s1"));
}

// "recordInAllProjects: writes one system row per project in one go and emits per project after commit"
#[tokio::test]
async fn record_in_all_projects_writes_one_row_per_project_and_one_event_each() {
    let f = fx().await;
    let p = payload(json!({"file": "awm.db"}));
    assert_eq!(
        f.svc
            .record_in_all_projects(at("backup.completed"), p.clone())
            .await
            .unwrap(),
        2
    );
    for project in ["p1", "p2"] {
        let rows = f.svc.list_for_project(project, 50, None).await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(
            (rows[0].task_id.clone(), rows[0].agent_id.clone()),
            (None, None)
        );
        assert_eq!(
            rows[0].payload.iter().collect::<Vec<_>>(),
            p.iter().collect::<Vec<_>>()
        );
    }
    let added = f.added();
    assert!(
        added
            .iter()
            .all(|e| e.activity.is_none() && e.task_id.is_none())
    );
    let mut projects: Vec<_> = added.into_iter().map(|e| e.project_id).collect();
    projects.sort();
    assert_eq!(projects, ["p1", "p2"]);
}

#[test]
fn without_undo_data_strips_only_the_undo_keys() {
    let p = payload(json!({"a": 1, "before": {}, "positions": [], "notesVersionId": "v", "b": 2}));
    assert_eq!(without_undo_data(&p), payload(json!({"a": 1, "b": 2})));
}

#[tokio::test]
async fn hooks_run_in_order_in_the_transaction_and_an_error_rolls_the_write_back() {
    let f = fx().await;
    let order = Arc::new(Mutex::new(Vec::<String>::new()));
    for name in ["first", "second"] {
        let order = order.clone();
        f.svc.on_recorded(Arc::new(move |_tx, row, _opts| {
            let (order, id) = (order.clone(), row.id.clone());
            Box::pin(async move {
                order
                    .lock()
                    .unwrap()
                    .push(format!("{name}:{}", !id.is_empty()));
                Ok(())
            })
        }));
    }
    f.record(
        input(at("task.updated"), Some("t1"), None, json!({})),
        Default::default(),
    )
    .await
    .unwrap();
    assert_eq!(*order.lock().unwrap(), ["first:true", "second:true"]);

    f.svc.on_recorded(Arc::new(|_tx, _row, _opts| {
        Box::pin(async { Err(AwmError::Conflict("hook".into())) })
    }));
    f.added();
    let err = f
        .record(
            input(at("task.updated"), Some("t1"), None, json!({})),
            Default::default(),
        )
        .await
        .unwrap_err();
    assert_eq!(err, AwmError::Conflict("hook".into()));
    assert_eq!(
        f.svc.list_for_task("t1", 50, None).await.unwrap().len(),
        1,
        "the failed write left no row"
    );
    assert!(f.added().is_empty(), "and no event");
}
