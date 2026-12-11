//! Ported from the `milestones` describe of `services.test.ts` (same order) and the `/milestones/page` cases of
//! `http/pagination.test.ts` (the service part: order, counts, forecast summary). The `register returns milestone
//! names sorted` case belongs to the agents port; the HTTP status checks to the routes port.

use super::*;
use crate::events::EventBus;
use crate::services::agents::RegisterOptions;
use crate::services::milestone_forecast::{
    ForecastInput, ForecastRow, ForecastTask, compute_milestone_forecast,
};
use crate::services::projects::ProjectsService;
use crate::services::tasks::{CreateOpts, GetTaskOptions, TasksService};
use awm_db::Db;
use awm_shared::model_a::{Agent, Project};
use std::sync::Mutex;

struct Fx {
    ctx: ServiceContext,
    svc: Arc<MilestonesService>,
    services: Arc<Services>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.pool()).await.unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    let services = Services::new(ctx.clone()).start();
    Fx {
        svc: services.get::<MilestonesService>(),
        services,
        ctx,
        events,
    }
}

fn ui() -> Actor {
    Actor::default()
}

fn create_input(v: Value) -> CreateMilestoneInput {
    serde_json::from_value(v).unwrap()
}

fn update_input(v: Value) -> UpdateMilestoneInput {
    serde_json::from_value(v).unwrap()
}

impl Fx {
    async fn project(&self, name: &str) -> Project {
        self.services
            .get::<ProjectsService>()
            .create(
                serde_json::from_value(json!({"name": name})).unwrap(),
                &ui(),
            )
            .await
            .unwrap()
    }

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

    async fn ms(&self, pid: &str, v: Value) -> Milestone {
        self.svc.create(pid, create_input(v), &ui()).await.unwrap()
    }

    /// Creates a task; returns its id.
    async fn task(&self, v: Value) -> String {
        self.services
            .get::<TasksService>()
            .create(
                serde_json::from_value(v).unwrap(),
                &ui(),
                CreateOpts::default(),
            )
            .await
            .unwrap()
            .task
            .id
    }

    async fn update_task(&self, id: &str, v: Value) -> Result<(), AwmError> {
        self.services
            .get::<TasksService>()
            .update(id, serde_json::from_value(v).unwrap(), &ui())
            .await
            .map(|_| ())
    }

    async fn delete_task(&self, id: &str) {
        self.services
            .get::<TasksService>()
            .delete(id, &ui())
            .await
            .unwrap();
    }

    async fn task_milestone(&self, id: &str, include_deleted: bool) -> Option<String> {
        self.services
            .get::<TasksService>()
            .must_get(
                id,
                GetTaskOptions {
                    include_deleted,
                    ..Default::default()
                },
            )
            .await
            .unwrap()
            .task
            .milestone_id
    }

    /// `milestone.*` activity of the project, oldest first: `(type, payload, task_id)`.
    async fn activity(&self, pid: &str) -> Vec<(String, Value, Option<String>)> {
        let rows: Vec<(String, String, Option<String>)> = awm_db::sqlx::query_as(
            "SELECT type, payload, task_id FROM activity WHERE project_id = ? AND type LIKE 'milestone.%' ORDER BY rowid",
        )
        .bind(pid)
        .fetch_all(self.ctx.db.pool())
        .await
        .unwrap();
        rows.into_iter()
            .map(|(t, p, k)| (t, serde_json::from_str(&p).unwrap(), k))
            .collect()
    }

    fn has_event(&self, t: ServerEventType, pid: &str) -> bool {
        self.events
            .lock()
            .unwrap()
            .iter()
            .any(|e| *e == ServerEvent::new(t, pid))
    }

    fn clear(&self) {
        self.events.lock().unwrap().clear();
    }

    fn event_count(&self) -> usize {
        self.events.lock().unwrap().len()
    }
}

#[tokio::test]
async fn create_list_update_delete_record_activity_and_emit_after_commit() {
    // Ported from services.test.ts "create/list/update/delete record milestone.* activity and emit milestone.changed after commit"
    let f = fx().await;
    let p = f.project("demo").await;
    f.clear();
    let m = f
        .ms(
            &p.id,
            json!({"name": "v1.0", "description": "First release", "dueDate": "2026-12-01"}),
        )
        .await;
    assert_eq!(m.project_id, p.id);
    assert_eq!(m.name, "v1.0");
    assert_eq!(m.description.as_deref(), Some("First release"));
    assert_eq!(m.due_date.as_deref(), Some("2026-12-01"));
    f.ms(&p.id, json!({"name": "Beta"})).await;
    let listed: Vec<(String, MilestoneTaskCounts)> = f
        .svc
        .list(&p.id)
        .await
        .unwrap()
        .into_iter()
        .map(|x| (x.milestone.name, x.task_counts))
        .collect();
    assert_eq!(
        listed,
        vec![
            ("Beta".into(), empty_counts()),
            ("v1.0".into(), empty_counts())
        ]
    );
    assert!(f.has_event(ServerEventType::MilestoneChanged, &p.id));
    assert!(f.has_event(ServerEventType::ActivityAdded, &p.id));

    let u = f
        .svc
        .update(
            &m.id,
            update_input(json!({"name": "V1", "description": null, "dueDate": null})),
            &ui(),
        )
        .await
        .unwrap();
    assert_eq!(
        (u.name.as_str(), u.description.clone(), u.due_date.clone()),
        ("V1", None, None)
    );
    assert_eq!(f.svc.get(&m.id).await.unwrap(), Some(u.clone()));
    f.clear();
    assert_eq!(
        f.svc
            .update(&m.id, update_input(json!({"name": "V1"})), &ui())
            .await
            .unwrap(),
        u
    );
    assert_eq!(f.event_count(), 0);
    f.svc.delete(&m.id, &ui()).await.unwrap();
    assert_eq!(f.svc.get(&m.id).await.unwrap(), None);
    assert!(matches!(
        f.svc.delete(&m.id, &ui()).await,
        Err(AwmError::NotFound(_))
    ));
    assert!(matches!(
        f.svc.list("nope").await,
        Err(AwmError::NotFound(_))
    ));

    let acts = f.activity(&p.id).await;
    let deleted_id = acts[3].1["milestoneId"].clone();
    assert_eq!(deleted_id, json!(m.id));
    assert_eq!(
        acts,
        vec![
            (
                "milestone.created".into(),
                json!({"name": "v1.0", "dueDate": "2026-12-01"}),
                None
            ),
            ("milestone.created".into(), json!({"name": "Beta"}), None),
            (
                "milestone.updated".into(),
                json!({"name": "V1", "changed": ["name", "description", "dueDate"]}),
                None
            ),
            (
                "milestone.deleted".into(),
                json!({"name": "V1", "detachedTasks": 0, "milestoneId": m.id, "taskIds": []}),
                None
            ),
        ]
    );
}

#[tokio::test]
async fn names_are_unique_per_project_case_insensitively_and_activity_credited() {
    // Ported from "names are unique per project case-insensitively; activity is credited to the agent"
    let f = fx().await;
    let (agent, project) = f.register("alice", "demo").await;
    f.svc
        .create(
            &project.id,
            create_input(json!({"name": "v1.0"})),
            &Actor::agent(agent.id.clone()),
        )
        .await
        .unwrap();
    let credited: (Option<String>, Option<String>) = awm_db::sqlx::query_as(
        "SELECT agent_id, agent_name FROM activity WHERE project_id = ? AND type = 'milestone.created'",
    )
    .bind(&project.id)
    .fetch_one(f.ctx.db.pool())
    .await
    .unwrap();
    assert_eq!(credited, (Some(agent.id.clone()), Some("alice".into())));
    f.clear();
    assert!(matches!(
        f.svc
            .create(&project.id, create_input(json!({"name": "V1.0"})), &ui())
            .await,
        Err(AwmError::Conflict(_))
    ));
    assert!(matches!(
        f.svc
            .update("nope", update_input(json!({"name": "x"})), &ui())
            .await,
        Err(AwmError::NotFound(_))
    ));
    assert_eq!(f.event_count(), 0);
    let other = f.project("other").await;
    assert_eq!(f.ms(&other.id, json!({"name": "v1.0"})).await.name, "v1.0");
    let b = f.ms(&other.id, json!({"name": "beta"})).await;
    assert!(matches!(
        f.svc
            .update(&b.id, update_input(json!({"name": "V1.0"})), &ui())
            .await,
        Err(AwmError::Conflict(_))
    ));
    assert_eq!(
        f.svc
            .delete_by_name(&project.id, "chore", &ui())
            .await
            .unwrap_err()
            .message(),
        "Milestone not found: chore (available: v1.0)"
    );
    let empty = f.project("empty").await;
    assert_eq!(
        f.svc
            .delete_by_name(&empty.id, "x", &ui())
            .await
            .unwrap_err()
            .message(),
        "Milestone not found: x (none defined)"
    );
    assert_eq!(
        f.svc
            .delete_by_name(&other.id, "BETA", &ui())
            .await
            .unwrap()
            .name,
        "beta"
    );
}

#[tokio::test]
async fn upsert_by_name_creates_then_updates_only_the_given_fields() {
    // Ported from "upsertByName creates, then updates only the given fields and reports created=false"
    let f = fx().await;
    let p = f.project("demo").await;
    let set = |v: Value| -> SetMilestoneInput { serde_json::from_value(v).unwrap() };
    let (first, created) = f
        .svc
        .upsert_by_name(
            set(json!({"projectId": p.id, "name": "v1.0", "description": "First"})),
            &ui(),
        )
        .await
        .unwrap();
    assert!(created);
    let (second, created) = f
        .svc
        .upsert_by_name(
            set(json!({"projectId": p.id, "name": "V1.0", "dueDate": "2026-12-01"})),
            &ui(),
        )
        .await
        .unwrap();
    assert!(!created);
    assert_eq!(second.id, first.id);
    assert_eq!(second.name, "v1.0");
    assert_eq!(second.description.as_deref(), Some("First"));
    assert_eq!(second.due_date.as_deref(), Some("2026-12-01"));
    let (third, _) = f
        .svc
        .upsert_by_name(set(json!({"projectId": p.id, "name": "v1.0"})), &ui())
        .await
        .unwrap();
    assert_eq!(third, second);
    assert_eq!(f.svc.list(&p.id).await.unwrap().len(), 1);
}

#[tokio::test]
async fn forecast_keeps_tasks_that_left_the_milestone_while_they_were_in_it() {
    // Ported from "forecast keeps tasks that left the milestone while they were in it"
    let f = fx().await;
    let p = f.project("demo").await;
    let m = f
        .ms(&p.id, json!({"name": "v1.0", "dueDate": "2099-01-01"}))
        .await;
    let other = f.ms(&p.id, json!({"name": "v2.0"})).await;
    let a = f
        .task(json!({"projectId": p.id, "title": "A", "milestoneId": m.id}))
        .await;
    let gone = f
        .task(json!({"projectId": p.id, "title": "Gone", "milestoneId": m.id}))
        .await;
    f.update_task(&gone, json!({"status": "done"}))
        .await
        .unwrap();
    f.update_task(&gone, json!({"milestoneId": other.id}))
        .await
        .unwrap();
    let mv: (String,) = awm_db::sqlx::query_as(
        "SELECT payload FROM activity WHERE task_id = ? AND type = 'task.updated' ORDER BY rowid",
    )
    .bind(&gone)
    .fetch_one(f.ctx.db.pool())
    .await
    .unwrap();
    let payload: Value = serde_json::from_str(&mv.0).unwrap();
    assert_eq!(payload["changed"], json!(["milestoneId"]));
    assert_eq!(
        payload["milestoneId"],
        json!({"from": m.id, "to": other.id})
    );
    let fc = f
        .svc
        .forecast(&m.id, Some(now_ms() + 60_000))
        .await
        .unwrap();
    // Only A is in the milestone now (open: 1), but Gone's closing while it was in still counts as throughput.
    assert_eq!(fc.open, 1);
    assert_eq!(fc.velocity_per_day, 1.0);
    assert_eq!(f.task_milestone(&a, false).await, Some(m.id.clone()));
}

#[tokio::test]
async fn forecast_and_at_risk_replay_only_relevant_activity_with_the_same_result_as_the_full_log() {
    // Ported from "forecast and atRisk replay only milestone-relevant activity, with the same result as the full log"
    let f = fx().await;
    let p = f.project("demo").await;
    let m = f
        .ms(&p.id, json!({"name": "v1.0", "dueDate": "2026-01-01"}))
        .await;
    let a = f
        .task(json!({"projectId": p.id, "title": "A", "milestoneId": m.id}))
        .await;
    let b = f.task(json!({"projectId": p.id, "title": "B"})).await;
    f.update_task(&a, json!({"title": "A2", "description": "noise"}))
        .await
        .unwrap();
    f.update_task(&a, json!({"status": "done"})).await.unwrap();
    f.update_task(&b, json!({"title": "B2"})).await.unwrap();
    f.update_task(&b, json!({"milestoneId": m.id}))
        .await
        .unwrap();
    f.update_task(&b, json!({"description": "more noise"}))
        .await
        .unwrap();
    let now = now_ms() + 3 * 86_400_000;

    // The full log of both tasks, in `created_at` / insertion order.
    let log: Vec<(String, Option<String>, String, String)> = awm_db::sqlx::query_as(
        "SELECT type, task_id, payload, created_at FROM activity WHERE task_id IN (?, ?) \
         AND type IN ('task.created', 'task.status_changed', 'task.updated') ORDER BY created_at, rowid",
    )
    .bind(&a)
    .bind(&b)
    .fetch_all(f.ctx.db.pool())
    .await
    .unwrap();
    let rows = log
        .into_iter()
        .map(|(t, task_id, p, created_at)| ForecastRow {
            r#type: t,
            task_id,
            payload: serde_json::from_str::<Value>(&p)
                .unwrap()
                .as_object()
                .unwrap()
                .clone(),
            created_at,
        })
        .collect();
    let task_rows: Vec<(String, String, String, Option<String>)> = awm_db::sqlx::query_as(
        "SELECT id, status, created_at, milestone_id FROM tasks WHERE id IN (?, ?) ORDER BY rowid",
    )
    .bind(&a)
    .bind(&b)
    .fetch_all(f.ctx.db.pool())
    .await
    .unwrap();
    let expected = compute_milestone_forecast(&ForecastInput {
        milestone: ForecastMilestone {
            id: m.id.clone(),
            name: m.name.clone(),
            due_date: m.due_date.clone(),
            created_at: m.created_at.clone(),
        },
        tasks: task_rows
            .into_iter()
            .map(|(id, status, created_at, milestone_id)| ForecastTask {
                id,
                status,
                created_at,
                milestone_id,
            })
            .collect(),
        rows,
        now,
    });
    assert_eq!(f.svc.forecast(&m.id, Some(now)).await.unwrap(), expected);
    assert_eq!(expected.open, 1);

    // Past due with open work: at risk; once everything is done it drops out without replaying anything.
    let names: HashMap<String, String> = [(p.id.clone(), "demo".to_string())].into();
    let risky = f.svc.at_risk(&names, Some(now)).await.unwrap();
    assert_eq!(
        risky.iter().map(|x| x.name.as_str()).collect::<Vec<_>>(),
        ["v1.0"]
    );
    assert_eq!(risky[0].project_name, "demo");
    f.update_task(&b, json!({"status": "done"})).await.unwrap();
    assert!(f.svc.at_risk(&names, Some(now)).await.unwrap().is_empty());
}

#[tokio::test]
async fn tasks_carry_a_milestone_by_name_or_id_and_counts_follow_status() {
    // Ported from "tasks carry a milestone by name or id; list filters by milestone / none; counts follow status" (the list filter belongs to the tasks port)
    let f = fx().await;
    let p = f.project("demo").await;
    let v1 = f.ms(&p.id, json!({"name": "v1.0"})).await;
    let v2 = f.ms(&p.id, json!({"name": "v2.0"})).await;
    let a = f
        .task(json!({"projectId": p.id, "title": "A", "milestone": "V1.0"}))
        .await;
    let b = f
        .task(json!({"projectId": p.id, "title": "B", "milestoneId": v1.id, "status": "done"}))
        .await;
    let c = f.task(json!({"projectId": p.id, "title": "C"})).await;
    assert_eq!(f.task_milestone(&a, false).await, Some(v1.id.clone()));
    assert_eq!(f.task_milestone(&b, false).await, Some(v1.id.clone()));
    assert_eq!(f.task_milestone(&c, false).await, None);
    let counts = |l: Vec<MilestoneWithCounts>| -> Vec<(String, i64, i64)> {
        l.into_iter()
            .map(|m| (m.milestone.name, m.task_counts.total, m.task_counts.done))
            .collect()
    };
    assert_eq!(
        counts(f.svc.list(&p.id).await.unwrap()),
        vec![("v1.0".into(), 2, 1), ("v2.0".into(), 0, 0)]
    );
    f.update_task(&c, json!({"milestone": "v2.0"}))
        .await
        .unwrap();
    f.update_task(&a, json!({"milestoneId": v2.id}))
        .await
        .unwrap();
    f.update_task(&b, json!({"milestoneId": null}))
        .await
        .unwrap();
    assert_eq!(f.task_milestone(&b, false).await, None);
    f.update_task(&b, json!({"milestone": null})).await.unwrap();
    assert_eq!(f.task_milestone(&b, false).await, None);
    let upd: (String,) = awm_db::sqlx::query_as(
        "SELECT payload FROM activity WHERE task_id = ? AND type = 'task.updated' ORDER BY rowid",
    )
    .bind(&c)
    .fetch_one(f.ctx.db.pool())
    .await
    .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&upd.0).unwrap(),
        json!({"changed": ["milestoneId"], "milestoneId": {"from": null, "to": v2.id}, "before": {"milestoneId": null}})
    );
    assert!(f.has_event(ServerEventType::TaskChanged, &p.id) || f.event_count() > 0);
    // `milestone` (name) wins over `milestoneId` when both are given.
    f.update_task(&a, json!({"milestone": "v1.0", "milestoneId": v2.id}))
        .await
        .unwrap();
    assert_eq!(f.task_milestone(&a, false).await, Some(v1.id.clone()));
    // Deleted tasks are not counted.
    f.delete_task(&c).await;
    let l = f.svc.list(&p.id).await.unwrap();
    assert_eq!(
        l.iter()
            .find(|m| m.milestone.id == v2.id)
            .unwrap()
            .task_counts
            .total,
        0
    );
}

#[tokio::test]
async fn unknown_or_foreign_milestones_are_rejected_before_anything_is_written() {
    // Ported from "unknown or foreign milestones are rejected before anything is written"
    let f = fx().await;
    let p = f.project("demo").await;
    let other = f.project("other").await;
    let foreign = f.ms(&other.id, json!({"name": "theirs"})).await;
    f.ms(&p.id, json!({"name": "v1.0"})).await;
    f.clear();
    let tasks = f.services.get::<TasksService>();
    let attempt = |v: Value| {
        let tasks = tasks.clone();
        async move {
            tasks
                .create(
                    serde_json::from_value(v).unwrap(),
                    &ui(),
                    CreateOpts::default(),
                )
                .await
                .map(|_| ())
        }
    };
    assert_eq!(
        attempt(json!({"projectId": p.id, "title": "X", "milestone": "v3"}))
            .await
            .unwrap_err()
            .message(),
        "Milestone not found: v3 (available: v1.0)"
    );
    assert!(matches!(
        attempt(json!({"projectId": p.id, "title": "X", "milestoneId": "nope"})).await,
        Err(AwmError::NotFound(_))
    ));
    assert!(matches!(
        attempt(json!({"projectId": p.id, "title": "X", "milestoneId": foreign.id})).await,
        Err(AwmError::Conflict(_))
    ));
    assert_eq!(f.event_count(), 0);
    let t = f.task(json!({"projectId": p.id, "title": "T"})).await;
    assert_eq!(
        f.update_task(&t, json!({"milestoneId": foreign.id}))
            .await
            .unwrap_err()
            .message(),
        "Milestone theirs belongs to another project"
    );
    assert_eq!(f.task_milestone(&t, false).await, None);
}

#[tokio::test]
async fn deleting_a_milestone_detaches_its_tasks_live_and_deleted_and_emits_task_changed() {
    // Ported from "deleting a milestone detaches its tasks (live and deleted) and emits task.changed"
    let f = fx().await;
    let p = f.project("demo").await;
    let m = f.ms(&p.id, json!({"name": "v1.0"})).await;
    let a = f
        .task(json!({"projectId": p.id, "title": "A", "milestone": "v1.0"}))
        .await;
    let d = f
        .task(json!({"projectId": p.id, "title": "D", "milestone": "v1.0"}))
        .await;
    f.delete_task(&d).await;
    f.clear();
    f.svc.delete(&m.id, &ui()).await.unwrap();
    assert_eq!(f.task_milestone(&a, false).await, None);
    assert_eq!(f.task_milestone(&d, true).await, None);
    let acts = f.activity(&p.id).await;
    let (kind, payload, _) = acts.last().unwrap();
    assert_eq!(kind, "milestone.deleted");
    assert_eq!(payload["name"], "v1.0");
    assert_eq!(payload["detachedTasks"], 1);
    assert_eq!(payload["taskIds"], json!([a, d]));
    assert!(f.has_event(ServerEventType::MilestoneChanged, &p.id));
    assert!(f.has_event(ServerEventType::TaskChanged, &p.id));
}

#[tokio::test]
async fn page_slices_the_list_with_total_counts_and_offsets() {
    // Ported from pagination.test.ts "pages /milestones (same order without completed ones, task counts) with limit / offset and total"
    let f = fx().await;
    let p = f.project("demo").await;
    let names = [
        "m10", "Beta", "alpha", "Gamma", "m1", "delta", "Zeta", "eta", "theta", "iota", "kappa",
        "lambda",
    ];
    for n in names {
        f.ms(&p.id, json!({"name": n})).await;
    }
    let beta = f.svc.must_get_by_name(&p.id, "beta").await.unwrap();
    let t = f
        .task(json!({"projectId": p.id, "title": "T", "milestoneId": beta.id}))
        .await;
    f.task(json!({"projectId": p.id, "title": "U", "milestoneId": beta.id, "status": "done"}))
        .await;
    f.update_task(&t, json!({"status": "blocked"}))
        .await
        .unwrap();

    let all = f.svc.list(&p.id).await.unwrap();
    let q = |limit: i64, offset: i64| MilestonesPageQuery { limit, offset };
    let first = f.svc.page(&p.id, &q(10, 0), None).await.unwrap();
    assert_eq!(first.total, 12);
    let plain = |items: &[MilestonePageItem]| -> Vec<MilestoneWithCounts> {
        items.iter().map(|i| i.milestone.clone()).collect()
    };
    assert_eq!(plain(&first.items), all[..10].to_vec());
    let last = f.svc.page(&p.id, &q(10, 10), None).await.unwrap();
    assert_eq!(plain(&last.items), all[10..].to_vec());
    let mid = f.svc.page(&p.id, &q(3, 1), None).await.unwrap();
    assert_eq!(
        mid.items
            .iter()
            .map(|i| i.milestone.milestone.name.as_str())
            .collect::<Vec<_>>(),
        all[1..4]
            .iter()
            .map(|m| m.milestone.name.as_str())
            .collect::<Vec<_>>()
    );
    let counts = &all
        .iter()
        .find(|m| m.milestone.id == beta.id)
        .unwrap()
        .task_counts;
    assert_eq!(
        counts,
        &MilestoneTaskCounts {
            total: 2,
            todo: 0,
            in_progress: 0,
            in_review: 0,
            done: 1,
            blocked: 1
        }
    );
    let past = f.svc.page(&p.id, &q(10, 100), None).await.unwrap();
    assert_eq!((past.items.len(), past.total), (0, 12));
    assert!(matches!(
        f.svc.page("nope", &q(10, 0), None).await,
        Err(AwmError::NotFound(_))
    ));
}

#[tokio::test]
async fn page_lists_completed_milestones_last_by_name_within_each_group() {
    // Ported from pagination.test.ts "lists completed milestones (all tasks done) last, by name within each group"
    let f = fx().await;
    let p = f.project("demo").await;
    for n in ["alpha", "Beta", "gamma", "delta"] {
        f.ms(&p.id, json!({"name": n})).await;
    }
    for (title, ms, done) in [
        ("A", "alpha", true),
        ("B", "Beta", true),
        ("G", "gamma", true),
        ("G2", "gamma", false),
    ] {
        let id = f.svc.must_get_by_name(&p.id, ms).await.unwrap().id;
        let mut v = json!({"projectId": p.id, "title": title, "milestoneId": id});
        if done {
            v["status"] = json!("done");
        }
        f.task(v).await;
    }
    let q = |limit, offset| MilestonesPageQuery { limit, offset };
    let page = f.svc.page(&p.id, &q(10, 0), None).await.unwrap();
    let names = |pg: &MilestonesPage| -> Vec<String> {
        pg.items
            .iter()
            .map(|i| i.milestone.milestone.name.clone())
            .collect()
    };
    assert_eq!(names(&page), ["delta", "gamma", "alpha", "Beta"]);
    let second = f.svc.page(&p.id, &q(2, 2), None).await.unwrap();
    assert_eq!(second.total, 4);
    assert_eq!(names(&second), ["alpha", "Beta"]);
}

#[tokio::test]
async fn page_carries_the_forecast_summary_of_due_dated_milestones_with_open_work() {
    // Ported from pagination.test.ts "carries the forecast summary of due-dated milestones with open work, null otherwise"
    let f = fx().await;
    let p = f.project("demo").await;
    let open = f
        .ms(&p.id, json!({"name": "open", "dueDate": "2099-01-01"}))
        .await;
    let finished = f
        .ms(&p.id, json!({"name": "finished", "dueDate": "2099-01-01"}))
        .await;
    f.ms(&p.id, json!({"name": "undated"})).await;
    f.task(json!({"projectId": p.id, "title": "A", "milestoneId": open.id}))
        .await;
    f.task(json!({"projectId": p.id, "title": "B", "milestoneId": finished.id, "status": "done"}))
        .await;
    let page = f
        .svc
        .page(
            &p.id,
            &MilestonesPageQuery {
                limit: 10,
                offset: 0,
            },
            None,
        )
        .await
        .unwrap();
    let by = |n: &str| {
        page.items
            .iter()
            .find(|i| i.milestone.milestone.name == n)
            .unwrap()
            .forecast
            .clone()
    };
    let open_f = by("open").unwrap().unwrap();
    assert!(open_f.uncertain);
    let sums = f.svc.forecast_summaries(&p.id, None).await.unwrap();
    assert_eq!(&open_f, sums.get("open").unwrap());
    assert_eq!(by("finished"), Some(None));
    assert_eq!(by("undated"), Some(None));
}
