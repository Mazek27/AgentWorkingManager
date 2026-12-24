//! Ported from `app-types.test.ts` (`app types service`). The `effective app type` cases need task reads of the
//! inherited type (task lists, milestones, templates, clone) and belong to those ports; milestones are raw SQL here.

use super::*;
use crate::events::EventBus;
use crate::services::agents::RegisterOptions;
use crate::services::tasks::TasksService;
use awm_db::Db;
use awm_shared::model_a::{Agent, LabelColor, Project, validate_new_app_type_name};
use awm_shared::model_b::TaskDetail;
use std::sync::Mutex;

struct Fx {
    ctx: ServiceContext,
    svc: Arc<AppTypesService>,
    services: Arc<Services>,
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
    let services = Services::new(ctx.clone()).start();
    Fx {
        svc: services.get::<AppTypesService>(),
        services,
        ctx,
        events,
    }
}

fn ui() -> Actor {
    Actor::default()
}

fn ty(name: &str, color: Option<&str>) -> CreateAppTypeInput {
    serde_json::from_value(match color {
        Some(c) => json!({"name": name, "color": c}),
        None => json!({"name": name}),
    })
    .unwrap()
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
        self.clear();
        (r.agent, r.project)
    }

    fn clear(&self) {
        self.events.lock().unwrap().clear();
    }

    fn events(&self) -> Vec<ServerEvent> {
        self.events.lock().unwrap().clone()
    }

    fn has(&self, t: ServerEventType, project: &str) -> bool {
        self.events()
            .contains(&ServerEvent::new(t, project.to_string()))
    }

    async fn sql(&self, q: &str) {
        awm_db::query(awm_db::sqlx::AssertSqlSafe(q))
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    async fn task(&self, v: Value) -> Result<TaskDetail, AwmError> {
        self.services
            .get::<TasksService>()
            .create(
                serde_json::from_value(v).unwrap(),
                &ui(),
                Default::default(),
            )
            .await
    }

    async fn type_activity(&self, project: &str) -> Vec<(String, Value)> {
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
                    Value::Object(a.payload),
                )
            })
            .filter(|(t, _)| t.starts_with("app_type."))
            .collect()
    }

    async fn app_type_id_of(&self, table: &str, id: &str) -> Option<String> {
        awm_db::query_scalar(awm_db::sqlx::AssertSqlSafe(format!(
            "SELECT app_type_id FROM {table} WHERE id = ?"
        )))
        .bind(id)
        .fetch_one(self.ctx.db.pool())
        .await
        .unwrap()
    }
}

// Ported from app-types.test.ts "creates with the first unused colour, unique case-insensitively, lists with direct counts"
#[tokio::test]
async fn creates_with_the_first_unused_colour_and_lists_with_direct_counts() {
    let f = fx().await;
    let (agent, project) = f.register("alice", "demo").await;
    let ui_t = f
        .svc
        .create(&project.id, ty("UI", None), &Actor::agent(&agent.id))
        .await
        .unwrap();
    let server = f
        .svc
        .create(&project.id, ty("Server", Some("blue")), &ui())
        .await
        .unwrap();
    assert_eq!(
        [ui_t.color, server.color],
        [LabelColor::Gray, LabelColor::Blue]
    );
    let err = f
        .svc
        .create(&project.id, ty("ui", None), &ui())
        .await
        .unwrap_err();
    assert_eq!(
        err,
        AwmError::Conflict("App type name already exists: ui".into())
    );
    f.task(json!({"projectId": project.id, "title": "T", "appType": "ui"}))
        .await
        .unwrap();
    f.sql(&format!(
        "INSERT INTO milestones (id, project_id, name, app_type_id, created_at, updated_at) VALUES ('m1', '{}', 'M1', '{}', 't', 't')",
        project.id, server.id
    ))
    .await;
    let listed: Vec<(String, i64, i64)> = f
        .svc
        .list(&project.id)
        .await
        .unwrap()
        .into_iter()
        .map(|t| (t.name, t.task_count, t.milestone_count))
        .collect();
    assert_eq!(listed, vec![("Server".into(), 0, 1), ("UI".into(), 1, 0)]);
    assert!(f.type_activity(&project.id).await.contains(&(
        "app_type.created".to_string(),
        json!({"name": "UI", "color": "gray"})
    )));
    assert!(f.has(ServerEventType::AppTypeChanged, &project.id));
    assert!(validate_new_app_type_name("None").is_err());
}

// Ported from app-types.test.ts "caps a project at 30 app types"
#[tokio::test]
async fn caps_a_project_at_the_app_type_maximum() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    for i in 0..MAX_APP_TYPES_PER_PROJECT {
        f.svc
            .create(&project.id, ty(&format!("t{i}"), None), &ui())
            .await
            .unwrap();
    }
    assert!(matches!(
        f.svc.create(&project.id, ty("one more", None), &ui()).await,
        Err(AwmError::Conflict(_))
    ));
}

// Ported from app-types.test.ts "update diffs name / colour (no-op writes nothing); upsertByName keeps the colour; delete detaches"
#[tokio::test]
async fn update_diffs_upsert_keeps_the_colour_and_delete_detaches() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    let ui_t = f
        .svc
        .create(&project.id, ty("UI", Some("red")), &ui())
        .await
        .unwrap();
    let t = f
        .task(json!({"projectId": project.id, "title": "T", "appTypeId": ui_t.id}))
        .await
        .unwrap();
    f.sql(&format!(
        "INSERT INTO milestones (id, project_id, name, app_type_id, created_at, updated_at) VALUES ('m1', '{}', 'M', '{}', 't', 't')",
        project.id, ui_t.id
    ))
    .await;
    f.clear();
    let same = f
        .svc
        .update(
            &ui_t.id,
            serde_json::from_value(json!({"name": "UI", "color": "red"})).unwrap(),
            &ui(),
        )
        .await
        .unwrap();
    assert_eq!(same, ui_t);
    assert!(f.events().is_empty());
    f.svc
        .update(
            &ui_t.id,
            serde_json::from_value(json!({"name": "Web"})).unwrap(),
            &ui(),
        )
        .await
        .unwrap();
    assert!(f.has(ServerEventType::AppTypeChanged, &project.id));
    assert!(f.has(ServerEventType::TaskChanged, &project.id));
    let set = |v: Value| serde_json::from_value::<SetAppTypeInput>(v).unwrap();
    let (app_type, created) = f
        .svc
        .upsert_by_name(set(json!({"projectId": project.id, "name": "web"})), &ui())
        .await
        .unwrap();
    assert_eq!(
        (app_type.name.as_str(), app_type.color, created),
        ("Web", LabelColor::Red, false)
    );
    let (_, created) = f
        .svc
        .upsert_by_name(set(json!({"projectId": project.id, "name": "CLI"})), &ui())
        .await
        .unwrap();
    assert!(created);
    f.clear();
    f.svc
        .delete_by_name(&project.id, "WEB", &ui())
        .await
        .unwrap();
    assert_eq!(f.app_type_id_of("tasks", &t.task.id).await, None);
    assert_eq!(f.app_type_id_of("milestones", "m1").await, None);
    assert_eq!(
        f.type_activity(&project.id).await[0],
        (
            "app_type.deleted".to_string(),
            json!({"name": "Web", "appTypeId": ui_t.id, "detachedTasks": 1, "detachedMilestones": 1})
        )
    );
    assert!(f.has(ServerEventType::MilestoneChanged, &project.id));
    assert!(f.has(ServerEventType::TaskChanged, &project.id));
    let err = f
        .svc
        .delete_by_name(&project.id, "nope", &ui())
        .await
        .unwrap_err();
    assert_eq!(err.message(), "App type not found: nope (available: CLI)");
}

// Ported from app-types.test.ts "unknown name / id and another project type fail on tasks"
#[tokio::test]
async fn unknown_name_id_and_another_project_type_fail_on_tasks() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    let (_, other) = f.register("bob", "other").await;
    let foreign = f.svc.create(&other.id, ty("X", None), &ui()).await.unwrap();
    assert!(matches!(
        f.task(json!({"projectId": project.id, "title": "T", "appType": "nope"}))
            .await,
        Err(AwmError::NotFound(_))
    ));
    assert!(matches!(
        f.task(json!({"projectId": project.id, "title": "T", "appTypeId": foreign.id}))
            .await,
        Err(AwmError::Conflict(_))
    ));
}

// Not in app-types.test.ts: resolve_ref as the tasks / milestones services call it.
#[tokio::test]
async fn resolve_ref_name_wins_and_null_clears() {
    let f = fx().await;
    let (_, project) = f.register("alice", "demo").await;
    let a = f
        .svc
        .create(&project.id, ty("A", None), &ui())
        .await
        .unwrap();
    let b = f
        .svc
        .create(&project.id, ty("B", None), &ui())
        .await
        .unwrap();
    let r = |n: Option<Option<&'static str>>, i: Option<Option<&'static str>>| {
        let (svc, pid) = (f.svc.clone(), project.id.clone());
        async move { svc.resolve_ref(&pid, n, i).await }
    };
    assert_eq!(r(None, None).await.unwrap(), None);
    assert_eq!(r(Some(None), None).await.unwrap(), Some(None));
    assert_eq!(r(None, Some(None)).await.unwrap(), Some(None));
    assert_eq!(
        r(Some(Some("a")), None).await.unwrap(),
        Some(Some(a.id.clone()))
    );
    let bid: &'static str = Box::leak(b.id.clone().into_boxed_str());
    // `appType` (name) wins over `appTypeId`
    assert_eq!(
        r(Some(Some("A")), Some(Some(bid))).await.unwrap(),
        Some(Some(a.id.clone()))
    );
    assert_eq!(f.svc.names_of(&project.id).await.unwrap(), vec!["A", "B"]);
}
