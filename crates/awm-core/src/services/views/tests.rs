//! Ported from `views.test.ts`.

use super::*;
use crate::services::agents::{AgentsService, RegisterOptions};
use awm_db::Db;
use awm_shared::model_a::{Agent, Project};
use std::sync::Mutex;

struct Fx {
    svc: Arc<ViewsService>,
    services: Arc<Services>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.sqlite_pool())
        .await
        .unwrap();
    let ctx = ServiceContext::new(db, crate::events::EventBus::new());
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    let services = Services::new(ctx).start();
    Fx {
        svc: services.get::<ViewsService>(),
        services,
        events,
    }
}

fn ui() -> Actor {
    Actor::default()
}

fn create(name: &str, tab: &str, query: Value, is_default: Option<bool>) -> CreateViewInput {
    let mut v = json!({"name": name, "tab": tab, "query": query});
    if let Some(d) = is_default {
        v["isDefault"] = json!(d);
    }
    serde_json::from_value(v).unwrap()
}

fn update(v: Value) -> UpdateViewInput {
    serde_json::from_value(v).unwrap()
}

impl Fx {
    async fn register(&self, name: &str, project: &str) -> (Agent, Project) {
        let r = self
            .services
            .get::<AgentsService>()
            .register(
                serde_json::from_value(json!({"name": name, "project": project})).unwrap(),
                RegisterOptions::default(),
            )
            .await
            .unwrap();
        self.events.lock().unwrap().clear();
        (r.agent, r.project)
    }

    fn changed(&self) -> usize {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|e| e.r#type == ServerEventType::ViewChanged)
            .count()
    }

    fn clear(&self) {
        self.events.lock().unwrap().clear();
    }

    /// `(type, task id, payload)` of the project's `view.*` rows, newest first.
    async fn activity(&self, project: &str) -> Vec<(String, Option<String>, Value)> {
        self.services
            .get::<ActivityService>()
            .list_for_project(project, 50, None)
            .await
            .unwrap()
            .into_iter()
            .map(|a| {
                (
                    serde_json::to_value(a.activity_type)
                        .unwrap()
                        .as_str()
                        .unwrap()
                        .to_string(),
                    a.task_id,
                    Value::Object(a.payload),
                )
            })
            .filter(|(t, _, _)| t.starts_with("view."))
            .collect()
    }

    async fn defaults(&self, project: &str) -> Vec<String> {
        self.svc
            .list(project)
            .await
            .unwrap()
            .into_iter()
            .filter(|v| v.is_default)
            .map(|v| v.name)
            .collect()
    }
}

// Ported from views.test.ts "creates views listed by name; names unique case-insensitively; activity + view.changed"
#[tokio::test]
async fn creates_views_listed_by_name_unique_case_insensitively() {
    let f = fx().await;
    let (agent, project) = f.register("alice", "demo").await;
    let actor = Actor::agent(&agent.id);
    let b = f
        .svc
        .create(
            &project.id,
            create(
                "bugs",
                "list",
                json!({"priority": "p0,p1", "sort": "priority"}),
                None,
            ),
            &actor,
        )
        .await
        .unwrap();
    assert_eq!(b.project_id, project.id);
    assert_eq!(b.name, "bugs");
    assert_eq!(b.tab, ViewTab::List);
    assert_eq!(b.query["priority"], "p0,p1");
    assert_eq!(b.query["sort"], "priority");
    assert!(!b.is_default);
    f.svc
        .create(
            &project.id,
            create("Alpha", "board", json!({}), None),
            &ui(),
        )
        .await
        .unwrap();
    let names: Vec<String> = f
        .svc
        .list(&project.id)
        .await
        .unwrap()
        .into_iter()
        .map(|v| v.name)
        .collect();
    assert_eq!(names, vec!["Alpha", "bugs"]);
    let err = f
        .svc
        .create(&project.id, create("BUGS", "board", json!({}), None), &ui())
        .await
        .unwrap_err();
    assert_eq!(
        err,
        AwmError::Conflict("View name already exists: BUGS".into())
    );
    assert_eq!(f.changed(), 2);
    assert!(f.activity(&project.id).await.contains(&(
        "view.created".to_string(),
        None,
        json!({"name": "bugs", "tab": "list", "isDefault": false})
    )));
    assert!(matches!(
        f.svc.list("nope").await,
        Err(AwmError::NotFound(_))
    ));
    assert!(matches!(
        f.svc
            .create("nope", create("x", "board", json!({}), None), &ui())
            .await,
        Err(AwmError::NotFound(_))
    ));
}

// Ported from views.test.ts "caps views per project"
#[tokio::test]
async fn caps_views_per_project() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    for i in 0..MAX_VIEWS_PER_PROJECT {
        f.svc
            .create(
                &project.id,
                create(&format!("v{i}"), "board", json!({}), None),
                &ui(),
            )
            .await
            .unwrap();
    }
    let err = f
        .svc
        .create(
            &project.id,
            create("one more", "board", json!({}), None),
            &ui(),
        )
        .await
        .unwrap_err();
    assert_eq!(
        err,
        AwmError::Conflict(format!(
            "Too many views in the project (max {MAX_VIEWS_PER_PROJECT})"
        ))
    );
}

// Ported from views.test.ts "keeps at most one default per project (create and update clear the old one)"
#[tokio::test]
async fn keeps_at_most_one_default_per_project() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    let a = f
        .svc
        .create(
            &project.id,
            create("a", "board", json!({}), Some(true)),
            &ui(),
        )
        .await
        .unwrap();
    let b = f
        .svc
        .create(
            &project.id,
            create("b", "board", json!({}), Some(true)),
            &ui(),
        )
        .await
        .unwrap();
    assert_eq!(f.defaults(&project.id).await, vec!["b"]);
    f.svc
        .update(
            &project.id,
            &a.id,
            update(json!({"isDefault": true})),
            &ui(),
        )
        .await
        .unwrap();
    assert_eq!(f.defaults(&project.id).await, vec!["a"]);
    f.svc
        .update(
            &project.id,
            &a.id,
            update(json!({"isDefault": false})),
            &ui(),
        )
        .await
        .unwrap();
    assert!(f.defaults(&project.id).await.is_empty());
    let (_, other) = f.register("bob", "other").await;
    f.svc
        .create(&other.id, create("a", "list", json!({}), Some(true)), &ui())
        .await
        .unwrap();
    f.svc
        .update(
            &project.id,
            &b.id,
            update(json!({"isDefault": true})),
            &ui(),
        )
        .await
        .unwrap();
    assert_eq!(f.defaults(&project.id).await, vec!["b"]);
    assert_eq!(f.defaults(&other.id).await, vec!["a"]);
}

// Ported from views.test.ts "updates name / tab / query / isDefault with a diff; a no-op writes nothing"
#[tokio::test]
async fn updates_with_a_diff_and_a_no_op_writes_nothing() {
    let f = fx().await;
    let (agent, project) = f.register("alice", "demo").await;
    let actor = Actor::agent(&agent.id);
    let v = f
        .svc
        .create(
            &project.id,
            create("a", "board", json!({"q": "x", "agent": "me"}), None),
            &ui(),
        )
        .await
        .unwrap();
    let taken = f
        .svc
        .create(&project.id, create("b", "board", json!({}), None), &ui())
        .await
        .unwrap();
    f.clear();
    let before = f.activity(&project.id).await.len();
    let same = f
        .svc
        .update(
            &project.id,
            &v.id,
            update(json!({"name": "a", "tab": "board", "query": {"agent": "me", "q": "x"}, "isDefault": false})),
            &actor,
        )
        .await
        .unwrap();
    assert_eq!(same, v);
    assert_eq!(f.changed(), 0);
    assert_eq!(f.activity(&project.id).await.len(), before);

    let up = f
        .svc
        .update(
            &project.id,
            &v.id,
            update(json!({"name": "A2", "tab": "list", "query": {"q": "y"}, "isDefault": true})),
            &actor,
        )
        .await
        .unwrap();
    assert_eq!(
        (
            up.name.as_str(),
            up.tab,
            up.query["q"].as_str(),
            up.is_default
        ),
        ("A2", ViewTab::List, "y", true)
    );
    assert!(f.activity(&project.id).await.contains(&(
        "view.updated".to_string(),
        None,
        json!({"name": "A2", "changed": ["name", "tab", "query", "isDefault"]})
    )));
    assert_eq!(f.changed(), 1);
    let err = f
        .svc
        .update(
            &project.id,
            &v.id,
            update(json!({"name": taken.name.to_uppercase()})),
            &ui(),
        )
        .await
        .unwrap_err();
    assert!(matches!(err, AwmError::Conflict(_)));
    // renaming to its own name in another case is allowed
    let r = f
        .svc
        .update(&project.id, &v.id, update(json!({"name": "a2"})), &ui())
        .await
        .unwrap();
    assert_eq!(r.name, "a2");
}

// Ported from views.test.ts "deletes with activity; another project's or unknown view is NotFound"
#[tokio::test]
async fn deletes_with_activity_and_other_projects_or_unknown_views_are_not_found() {
    let f = fx().await;
    let (agent, project) = f.register("alice", "demo").await;
    let actor = Actor::agent(&agent.id);
    let (_, other) = f.register("bob", "other").await;
    let v = f
        .svc
        .create(&project.id, create("a", "board", json!({}), None), &ui())
        .await
        .unwrap();
    assert!(matches!(
        f.svc
            .update(&other.id, &v.id, update(json!({"name": "z"})), &ui())
            .await,
        Err(AwmError::NotFound(_))
    ));
    assert!(matches!(
        f.svc.delete(&other.id, &v.id, &ui()).await,
        Err(AwmError::NotFound(_))
    ));
    assert!(matches!(
        f.svc.delete(&project.id, "nope", &ui()).await,
        Err(AwmError::NotFound(_))
    ));
    f.clear();
    f.svc.delete(&project.id, &v.id, &actor).await.unwrap();
    assert!(f.svc.list(&project.id).await.unwrap().is_empty());
    assert_eq!(f.changed(), 1);
    assert!(f.activity(&project.id).await.contains(&(
        "view.deleted".to_string(),
        None,
        json!({"name": "a"})
    )));
}
