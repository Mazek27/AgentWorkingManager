//! Ported from `templates.test.ts`, the `templates` cases of `services.test.ts`, the template cases of
//! `labels.test.ts` / `app-types.test.ts` and `http/app.test.ts` ("task templates over REST", service part). Labels
//! and app types are plain INSERTs (their services are not ported). The `tasks.create` with template cases belong to
//! the tasks tests (`tasks/tests.rs`).

use super::*;
use crate::events::EventBus;
use awm_db::Db;
use awm_shared::model_a::{Estimate, EstimateSize, Priority, SubtaskModel};
use serde_json::json;
use std::sync::Mutex;

struct Fx {
    ctx: ServiceContext,
    svc: Arc<TemplatesService>,
    activity: Arc<ActivityService>,
    events: Arc<Mutex<Vec<ServerEvent>>>,
}

const P: &str = "p1";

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
    let fx = Fx {
        svc: services.get::<TemplatesService>(),
        activity: services.get::<ActivityService>(),
        ctx,
        events,
    };
    fx.sql("INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p1', 'demo', 't', 't'), ('p2', 'other', 't', 't')").await;
    fx.sql("INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES ('a1', 'alice', 'p1', 't', 't')")
        .await;
    fx.events.lock().unwrap().clear();
    fx
}

fn actor() -> Actor {
    Actor::agent("a1")
}

fn none() -> Actor {
    Actor::default()
}

fn ci(v: Value) -> CreateTemplateInput {
    serde_json::from_value(v).unwrap()
}

fn ui(v: Value) -> UpdateTemplateInput {
    serde_json::from_value(v).unwrap()
}

fn set(v: Value) -> SetTemplateInput {
    let mut v = v;
    if v.get("projectId").is_none() {
        v["projectId"] = json!(P);
    }
    serde_json::from_value(v).unwrap()
}

impl Fx {
    async fn sql(&self, sql: &str) {
        awm_db::query(awm_db::sqlx::AssertSqlSafe(sql.to_string()))
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    async fn label(&self, id: &str, name: &str) {
        self.sql(&format!("INSERT INTO labels (id, project_id, name, color, created_at, updated_at) VALUES ('{id}', 'p1', '{name}', 'gray', 't', 't')")).await;
    }

    async fn app_type(&self, id: &str, name: &str) {
        self.sql(&format!("INSERT INTO app_types (id, project_id, name, color, created_at, updated_at) VALUES ('{id}', 'p1', '{name}', 'gray', 't', 't')")).await;
    }

    async fn create(&self, v: Value) -> TaskTemplate {
        self.svc.create(P, ci(v), &actor()).await.unwrap()
    }

    async fn update(&self, id: &str, v: Value) -> TaskTemplate {
        self.svc.update(id, ui(v), &actor()).await.unwrap()
    }

    async fn upsert(&self, v: Value) -> (TaskTemplate, bool) {
        self.svc.upsert_by_name(set(v), &actor()).await.unwrap()
    }

    /// `template.*` activity of the project, newest first, as `(type, payload)`.
    async fn tpl_activity(&self) -> Vec<(String, Value)> {
        self.activity
            .list_for_project(P, 50, None)
            .await
            .unwrap()
            .into_iter()
            .map(|a| (serde_json::to_value(a.activity_type).unwrap(), a.payload))
            .map(|(t, p)| (t.as_str().unwrap().to_string(), Value::Object(p)))
            .filter(|(t, _)| t.starts_with("template."))
            .collect()
    }

    fn event_types(&self) -> Vec<ServerEventType> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .map(|e| e.r#type)
            .collect()
    }

    fn clear(&self) {
        self.events.lock().unwrap().clear();
    }

    async fn steps_col(&self, id: &str) -> String {
        awm_db::query_scalar("SELECT steps FROM task_templates WHERE id = ?")
            .bind(id)
            .fetch_one(self.ctx.db.pool())
            .await
            .unwrap()
    }
}

fn steps3() -> Vec<&'static str> {
    vec!["Run tests", "Update docs", "Typecheck"]
}

fn count(types: &[ServerEventType], t: ServerEventType) -> usize {
    types.iter().filter(|x| **x == t).count()
}

// --- templates.test.ts: template task fields

// Ported from templates.test.ts "create stores all fields; defaults are null / []"
#[tokio::test]
async fn create_stores_all_fields_defaults_are_null_and_empty() {
    let fx = fx().await;
    let full = fx.create(json!({"name": "full", "subtasks": ["a"], "taskDescription": "Body", "criteria": ["c1", "c2"], "priority": "p1", "estimate": "M"})).await;
    assert_eq!(full.task_description.as_deref(), Some("Body"));
    assert_eq!(full.criteria, ["c1", "c2"]);
    assert_eq!(full.priority, Some(Priority::P1));
    assert_eq!(full.estimate, Some(Estimate::Size(EstimateSize::M)));
    let bare = fx.create(json!({"name": "bare", "subtasks": ["a"]})).await;
    assert_eq!(bare.task_description, None);
    assert!(bare.criteria.is_empty());
    assert_eq!((bare.priority, bare.estimate), (None, None));
    assert_eq!(fx.svc.must_get(&full.id).await.unwrap(), full);
    let listed = fx.svc.list(P).await.unwrap();
    assert_eq!(
        listed.iter().find(|t| t.name == "full").unwrap().criteria,
        ["c1", "c2"]
    );
}

// Ported from templates.test.ts "update sets each field and lists it in changed; numeric estimate works"
#[tokio::test]
async fn update_sets_each_field_and_lists_it_in_changed() {
    let fx = fx().await;
    let t = fx.create(json!({"name": "t", "subtasks": ["a"]})).await;
    let u = fx
        .update(
            &t.id,
            json!({"taskDescription": "D", "criteria": ["x"], "priority": "p0", "estimate": 90}),
        )
        .await;
    assert_eq!(u.task_description.as_deref(), Some("D"));
    assert_eq!(u.criteria, ["x"]);
    assert_eq!(u.priority, Some(Priority::P0));
    assert_eq!(u.estimate, Some(Estimate::Minutes(90)));
    let last = &fx.tpl_activity().await[0];
    assert_eq!(last.0, "template.updated");
    assert_eq!(
        last.1,
        json!({"name": "t", "changed": ["taskDescription", "criteria", "priority", "estimate"]})
    );
}

// Ported from templates.test.ts "null clears taskDescription / priority / estimate; criteria [] clears; omitted keeps"
#[tokio::test]
async fn null_clears_fields_empty_criteria_clears_omitted_keeps() {
    let fx = fx().await;
    let t = fx.create(json!({"name": "t", "subtasks": ["a"], "taskDescription": "D", "criteria": ["x", "y"], "priority": "p2", "estimate": "S"})).await;
    let kept = fx.update(&t.id, json!({"description": "only this"})).await;
    assert_eq!(kept.task_description.as_deref(), Some("D"));
    assert_eq!(kept.criteria, ["x", "y"]);
    assert_eq!(kept.priority, Some(Priority::P2));
    assert_eq!(kept.estimate, Some(Estimate::Size(EstimateSize::S)));
    let cleared = fx
        .update(
            &t.id,
            json!({"taskDescription": null, "criteria": [], "priority": null, "estimate": null}),
        )
        .await;
    assert_eq!(cleared.task_description, None);
    assert!(cleared.criteria.is_empty());
    assert_eq!((cleared.priority, cleared.estimate), (None, None));
}

// Ported from templates.test.ts "criteria replace is order-sensitive"
#[tokio::test]
async fn criteria_replace_is_order_sensitive() {
    let fx = fx().await;
    let t = fx
        .create(json!({"name": "t", "subtasks": ["a"], "criteria": ["x", "y"]}))
        .await;
    assert_eq!(
        fx.update(&t.id, json!({"criteria": ["y", "x"]}))
            .await
            .criteria,
        ["y", "x"]
    );
}

// Ported from templates.test.ts "a no-op update records no activity and emits nothing"
#[tokio::test]
async fn noop_update_records_no_activity_and_emits_nothing() {
    let fx = fx().await;
    let t = fx.create(json!({"name": "t", "subtasks": ["a"], "taskDescription": "D", "criteria": ["x"], "priority": "p1", "estimate": "M"})).await;
    let before = fx.tpl_activity().await.len();
    fx.clear();
    fx.update(
        &t.id,
        json!({"taskDescription": "D", "criteria": ["x"], "priority": "p1", "estimate": "M"}),
    )
    .await;
    assert_eq!(fx.tpl_activity().await.len(), before);
    assert_eq!(
        count(&fx.event_types(), ServerEventType::TemplateChanged),
        0
    );
}

// Ported from templates.test.ts "upsertByName: omitted keeps, null clears, new template treats null as unset"
#[tokio::test]
async fn upsert_by_name_omitted_keeps_null_clears_new_treats_null_as_unset() {
    let fx = fx().await;
    let (made, created) = fx.upsert(json!({"name": "u", "subtasks": ["a"], "taskDescription": null, "priority": null, "estimate": "L", "criteria": ["c"]})).await;
    assert!(created);
    assert_eq!(made.task_description, None);
    assert_eq!(made.priority, None);
    assert_eq!(made.estimate, Some(Estimate::Size(EstimateSize::L)));
    assert_eq!(made.criteria, ["c"]);
    fx.update(&made.id, json!({"taskDescription": "D", "priority": "p3"}))
        .await;

    let (kept, created) = fx.upsert(json!({"name": "U", "subtasks": ["b"]})).await;
    assert!(!created);
    assert_eq!(kept.subtasks, ["b"]);
    assert_eq!(kept.task_description.as_deref(), Some("D"));
    assert_eq!(kept.priority, Some(Priority::P3));
    assert_eq!(kept.estimate, Some(Estimate::Size(EstimateSize::L)));
    assert_eq!(kept.criteria, ["c"]);

    let (cleared, _) = fx.upsert(json!({"name": "u", "subtasks": ["b"], "taskDescription": null, "priority": null, "estimate": null, "criteria": []})).await;
    assert_eq!(cleared.task_description, None);
    assert_eq!((cleared.priority, cleared.estimate), (None, None));
    assert!(cleared.criteria.is_empty());
}

// --- templates.test.ts: template steps (estimate and model)

// Ported from templates.test.ts "rich steps round-trip; string steps get null estimate / model; subtasks = titles"
#[tokio::test]
async fn rich_steps_round_trip() {
    let fx = fx().await;
    let t = fx.create(json!({"name": "s", "subtasks": ["Plan", {"title": "Build", "estimate": "M", "model": "sonnet"}, {"title": "Check", "estimate": 30}]})).await;
    let steps = json!([
        {"title": "Plan", "estimate": null, "model": null},
        {"title": "Build", "estimate": "M", "model": "sonnet"},
        {"title": "Check", "estimate": 30, "model": null},
    ]);
    assert_eq!(t.subtasks, ["Plan", "Build", "Check"]);
    assert_eq!(serde_json::to_value(&t.steps).unwrap(), steps);
    assert_eq!(fx.svc.must_get(&t.id).await.unwrap(), t);
    // Byte for byte as Node's JSON.stringify of the same objects.
    assert_eq!(
        fx.steps_col(&t.id).await,
        r#"[{"title":"Plan","estimate":null,"model":null},{"title":"Build","estimate":"M","model":"sonnet"},{"title":"Check","estimate":30,"model":null}]"#
    );
    // A stored step round-trips as input (null estimate / model accepted): no change.
    let before = fx.tpl_activity().await.len();
    fx.update(&t.id, json!({"subtasks": steps})).await;
    assert_eq!(fx.tpl_activity().await.len(), before);
}

// Ported from templates.test.ts "a model-only (or estimate-only) update is a change; activity lists subtasks"
#[tokio::test]
async fn model_only_update_is_a_change() {
    let fx = fx().await;
    let t = fx
        .create(json!({"name": "s", "subtasks": ["a", "b"]}))
        .await;
    fx.clear();
    let u = fx
        .update(
            &t.id,
            json!({"subtasks": ["a", {"title": "b", "model": "opus"}]}),
        )
        .await;
    assert_eq!(
        u.steps[1],
        TemplateStep {
            title: "b".into(),
            estimate: None,
            model: Some(SubtaskModel::Opus)
        }
    );
    assert_eq!(
        fx.tpl_activity().await[0],
        (
            "template.updated".into(),
            json!({"name": "s", "changed": ["subtasks"]})
        )
    );
    assert_eq!(
        count(&fx.event_types(), ServerEventType::TemplateChanged),
        1
    );
    let e = fx
        .update(
            &t.id,
            json!({"subtasks": ["a", {"title": "b", "model": "opus", "estimate": "S"}]}),
        )
        .await;
    assert_eq!(
        e.steps[1],
        TemplateStep {
            title: "b".into(),
            estimate: Some(Estimate::Size(EstimateSize::S)),
            model: Some(SubtaskModel::Opus)
        }
    );
    // Back to plain strings clears them.
    let back = fx.update(&t.id, json!({"subtasks": ["a", "b"]})).await;
    assert_eq!(
        back.steps[1],
        TemplateStep {
            title: "b".into(),
            estimate: None,
            model: None
        }
    );
}

// Ported from templates.test.ts "create and update write the steps column (the titles are derived)"
#[tokio::test]
async fn create_and_update_write_the_steps_column() {
    let fx = fx().await;
    let t = fx
        .create(json!({"name": "s", "subtasks": ["A", {"title": "B", "model": "opus"}]}))
        .await;
    let col: Value = serde_json::from_str(&fx.steps_col(&t.id).await).unwrap();
    assert_eq!(
        col,
        json!([{"title": "A", "estimate": null, "model": null}, {"title": "B", "estimate": null, "model": "opus"}])
    );
    assert_eq!(
        fx.tpl_activity().await.last().unwrap(),
        &(
            "template.created".to_string(),
            json!({"name": "s", "stepCount": 2})
        )
    );
    let u = fx
        .update(
            &t.id,
            json!({"subtasks": [{"title": "C", "estimate": "S"}]}),
        )
        .await;
    let col: Value = serde_json::from_str(&fx.steps_col(&t.id).await).unwrap();
    assert_eq!(col, json!([{"title": "C", "estimate": "S", "model": null}]));
    assert_eq!(u.subtasks, ["C"]);
}

// Ported from templates.test.ts "a template created without steps stores an empty array"
#[tokio::test]
async fn template_without_steps_stores_empty_array() {
    let fx = fx().await;
    let t = fx.create(json!({"name": "e", "subtasks": []})).await;
    assert!(t.steps.is_empty());
    assert!(t.subtasks.is_empty());
    assert_eq!(fx.steps_col(&t.id).await, "[]");
}

// Ported from templates.test.ts "upsertByName stores rich steps"
#[tokio::test]
async fn upsert_by_name_stores_rich_steps() {
    let fx = fx().await;
    let (t, _) = fx
        .upsert(
            json!({"name": "u", "subtasks": [{"title": "x", "estimate": "XL", "model": "haiku"}]}),
        )
        .await;
    assert_eq!(
        t.steps,
        [TemplateStep {
            title: "x".into(),
            estimate: Some(Estimate::Size(EstimateSize::Xl)),
            model: Some(SubtaskModel::Haiku)
        }]
    );
}

// --- templates.test.ts: params and verification

// Ported from templates.test.ts "roundtrips params and verification through create, update, list"
#[tokio::test]
async fn roundtrips_params_and_verification() {
    let fx = fx().await;
    let params = json!([
        {"name": "service", "description": "Service name", "required": true},
        {"name": "env", "default": "prod", "required": false},
    ]);
    let t = fx.create(json!({"name": "deploy", "subtasks": ["Deploy {{service}}"], "params": params, "verification": ["Health check ok"]})).await;
    assert_eq!(serde_json::to_value(&t.params).unwrap(), params);
    assert_eq!(t.verification, ["Health check ok"]);
    let listed = fx.svc.list(P).await.unwrap();
    assert_eq!(listed[0].verification, ["Health check ok"]);
    assert_eq!(serde_json::to_value(&listed[0].params).unwrap(), params);
    let bare = fx.create(json!({"name": "bare", "subtasks": ["a"]})).await;
    assert!(bare.params.is_empty() && bare.verification.is_empty());
    let upd = fx
        .update(&t.id, json!({"params": [], "verification": ["x", "y"]}))
        .await;
    assert!(upd.params.is_empty());
    assert_eq!(upd.verification, ["x", "y"]);
}

// --- templates.test.ts: applyTemplateParams

fn base() -> TaskTemplate {
    serde_json::from_value(json!({
        "id": "t", "projectId": P, "name": "release", "description": null,
        "subtasks": ["Tag {{version}} on {{ branch }}"],
        "steps": [{"title": "Tag {{version}} on {{ branch }}", "estimate": "S", "model": "opus"}],
        "labels": [],
        "taskDescription": "Release {{version}} ({{unknown}})",
        "criteria": ["Changelog has {{version}}"],
        "params": [
            {"name": "version", "description": "Release version", "required": true},
            {"name": "branch", "default": "main", "required": false},
        ],
        "verification": ["{{version}} is live"],
        "priority": null, "estimate": null, "createdAt": "t", "updatedAt": "t",
    }))
    .unwrap()
}

fn vals(v: Value) -> BTreeMap<String, Value> {
    serde_json::from_value(v).unwrap()
}

// Ported from templates.test.ts "substitutes values and defaults (with optional inner whitespace); unknown placeholders and keys stay / are ignored"
#[test]
fn apply_substitutes_values_and_defaults() {
    let out = apply_template_params(
        &base(),
        Some(&vals(json!({"version": "1.2.0", "extra": "x"}))),
    )
    .unwrap();
    assert_eq!(
        out.steps,
        [TemplateStep {
            title: "Tag 1.2.0 on main".into(),
            estimate: Some(Estimate::Size(EstimateSize::S)),
            model: Some(SubtaskModel::Opus)
        }]
    );
    assert_eq!(
        out.task_description.as_deref(),
        Some("Release 1.2.0 ({{unknown}})")
    );
    assert_eq!(out.criteria, ["Changelog has 1.2.0"]);
    assert_eq!(out.verify_steps, ["Verify: 1.2.0 is live"]);
    let o2 = apply_template_params(
        &base(),
        Some(&vals(json!({"version": "v2", "branch": "rel"}))),
    )
    .unwrap();
    assert_eq!(o2.steps[0].title, "Tag v2 on rel");
}

// Ported from templates.test.ts "a missing (or blank) required param fails with a message listing the params"
#[test]
fn apply_missing_required_param_lists_the_params() {
    let msg = "Template \"release\" is missing required parameter(s): version. Parameters: version (required) - Release version; branch (default \"main\")";
    for v in [
        None,
        Some(vals(json!({}))),
        Some(vals(json!({"version": "   "}))),
    ] {
        let e = apply_template_params(&base(), v.as_ref()).unwrap_err();
        assert!(matches!(e, AwmError::InvalidInput(_)));
        assert_eq!(e.message(), msg);
    }
}

// Ported from templates.test.ts "an optional param without value or default leaves its placeholder; no params = texts unchanged"
#[test]
fn apply_optional_param_without_value_leaves_placeholder() {
    let mut t = base();
    t.params = vec![TemplateParam {
        name: "version".into(),
        description: None,
        default: None,
        required: false,
    }];
    assert_eq!(
        apply_template_params(&t, None).unwrap().steps[0].title,
        "Tag {{version}} on {{ branch }}"
    );
    let mut t = base();
    t.params = vec![];
    let out = apply_template_params(&t, Some(&vals(json!({"version": "1"})))).unwrap();
    assert_eq!(out.criteria, ["Changelog has {{version}}"]);
}

// Ported from templates.test.ts "a substituted step title over 300 chars (or Verify: over 300) is an InvalidInputError"
#[test]
fn apply_over_long_results_are_invalid_input() {
    let e = apply_template_params(&base(), Some(&vals(json!({"version": "x".repeat(300)}))))
        .unwrap_err();
    assert!(matches!(e, AwmError::InvalidInput(_)));
    assert!(e.message().contains("a step title is 3") && e.message().contains(" chars after"));
    let mut t = base();
    t.steps = vec![];
    t.criteria = vec![];
    t.verification = vec!["{{version}}".into()];
    let e =
        apply_template_params(&t, Some(&vals(json!({"version": "x".repeat(295)})))).unwrap_err();
    assert!(e.message().contains("a verification step is 303 chars"));
}

// Additional: the placeholder grammar matches the Node regex (`{{{x}}` substitutes the inner pair).
#[test]
fn apply_placeholder_grammar_matches_the_regex() {
    let mut t = base();
    t.steps = vec![TemplateStep {
        title: "{{{version}} {{ version }} {{ve rsion}} {{1x}} {{version".into(),
        estimate: None,
        model: None,
    }];
    let out = apply_template_params(&t, Some(&vals(json!({"version": "V"})))).unwrap();
    assert_eq!(out.steps[0].title, "{V V {{ve rsion}} {{1x}} {{version");
}

// --- services.test.ts: templates

// Ported from services.test.ts "create/list/update/delete record template.* activity and emit template.changed after commit"
#[tokio::test]
async fn crud_records_activity_and_emits_after_commit() {
    let fx = fx().await;
    fx.clear();
    let steps = steps3();
    let t = fx
        .svc
        .create(
            P,
            ci(json!({"name": "feature", "description": "Feature work", "subtasks": steps})),
            &none(),
        )
        .await
        .unwrap();
    assert_eq!(t.project_id, P);
    assert_eq!(t.description.as_deref(), Some("Feature work"));
    assert_eq!(t.subtasks, steps);
    fx.svc
        .create(
            P,
            ci(json!({"name": "Bugfix", "subtasks": ["Add a failing test"]})),
            &none(),
        )
        .await
        .unwrap();
    let names: Vec<String> = fx
        .svc
        .list(P)
        .await
        .unwrap()
        .into_iter()
        .map(|x| x.name)
        .collect();
    assert_eq!(names, ["Bugfix", "feature"]);
    let ev = fx.events.lock().unwrap().clone();
    assert!(ev.contains(&ServerEvent::new(ServerEventType::TemplateChanged, P)));
    assert!(
        ev.iter()
            .any(|e| e.r#type == ServerEventType::ActivityAdded)
    );

    let mut all = vec!["Implement"];
    all.extend(steps.iter());
    let u = fx
        .svc
        .update(
            &t.id,
            ui(json!({"name": "Feature", "description": null, "subtasks": all})),
            &none(),
        )
        .await
        .unwrap();
    assert_eq!(u.name, "Feature");
    assert_eq!(u.description, None);
    assert_eq!(u.subtasks, all);
    assert_eq!(fx.svc.get(&t.id).await.unwrap(), Some(u));
    fx.svc.delete(&t.id, &none()).await.unwrap();
    assert_eq!(fx.svc.get(&t.id).await.unwrap(), None);
    assert!(matches!(
        fx.svc.delete(&t.id, &none()).await,
        Err(AwmError::NotFound(_))
    ));
    assert!(matches!(
        fx.svc.list("nope").await,
        Err(AwmError::NotFound(_))
    ));

    let mut got = fx.tpl_activity().await;
    got.reverse();
    assert_eq!(
        got,
        vec![
            (
                "template.created".to_string(),
                json!({"name": "feature", "stepCount": 3})
            ),
            (
                "template.created".to_string(),
                json!({"name": "Bugfix", "stepCount": 1})
            ),
            (
                "template.updated".to_string(),
                json!({"name": "Feature", "changed": ["name", "description", "subtasks"]})
            ),
            ("template.deleted".to_string(), json!({"name": "Feature"})),
        ]
    );
    let acts = fx.activity.list_for_project(P, 50, None).await.unwrap();
    assert!(
        acts.iter()
            .filter(|a| serde_json::to_value(a.activity_type)
                .unwrap()
                .as_str()
                .unwrap()
                .starts_with("template."))
            .all(|a| a.task_id.is_none())
    );
}

// Ported from services.test.ts "a failed mutation emits nothing; activity is credited to the agent"
#[tokio::test]
async fn failed_mutation_emits_nothing_activity_credited_to_agent() {
    let fx = fx().await;
    let steps = steps3();
    let t = fx
        .svc
        .create(
            P,
            ci(json!({"name": "feature", "subtasks": steps})),
            &actor(),
        )
        .await
        .unwrap();
    let acts = fx.activity.list_for_project(P, 50, None).await.unwrap();
    let last = acts
        .iter()
        .find(|a| serde_json::to_value(a.activity_type).unwrap() == "template.created")
        .unwrap();
    assert_eq!(last.agent_id.as_deref(), Some("a1"));
    assert_eq!(last.agent_name.as_deref(), Some("alice"));
    fx.clear();
    assert!(matches!(
        fx.svc
            .create(
                P,
                ci(json!({"name": "FEATURE", "subtasks": steps})),
                &none()
            )
            .await,
        Err(AwmError::Conflict(_))
    ));
    assert!(matches!(
        fx.svc
            .update("nope", ui(json!({"name": "x"})), &none())
            .await,
        Err(AwmError::NotFound(_))
    ));
    assert!(fx.events.lock().unwrap().is_empty());
    assert_eq!(fx.svc.must_get(&t.id).await.unwrap().name, "feature");
}

// Ported from services.test.ts "names are unique per project case-insensitively (ConflictError); same name allowed in another project"
#[tokio::test]
async fn names_unique_per_project_case_insensitively() {
    let fx = fx().await;
    let steps = steps3();
    fx.create(json!({"name": "Feature", "subtasks": steps}))
        .await;
    let b = fx
        .create(json!({"name": "bugfix", "subtasks": steps}))
        .await;
    let e = fx
        .svc
        .create(
            P,
            ci(json!({"name": "feature", "subtasks": steps})),
            &none(),
        )
        .await
        .unwrap_err();
    assert!(matches!(e, AwmError::Conflict(_)));
    assert!(e.message().contains("already exists: feature"));
    assert!(matches!(
        fx.svc
            .update(&b.id, ui(json!({"name": "FEATURE"})), &none())
            .await,
        Err(AwmError::Conflict(_))
    ));
    let q = fx
        .svc
        .create(
            "p2",
            ci(json!({"name": "feature", "subtasks": steps})),
            &none(),
        )
        .await
        .unwrap();
    assert_eq!(q.project_id, "p2");
    assert_eq!(
        fx.svc
            .get_by_name(P, "FEATURE")
            .await
            .unwrap()
            .unwrap()
            .name,
        "Feature"
    );
    // Changing only the case of its own name is a rename, not a conflict.
    assert_eq!(
        fx.update(&b.id, json!({"name": "Bugfix"})).await.name,
        "Bugfix"
    );
}

// Ported from services.test.ts "update with no changes writes no activity and emits nothing"
#[tokio::test]
async fn update_with_no_changes_writes_nothing() {
    let fx = fx().await;
    let steps = steps3();
    let t = fx
        .svc
        .create(
            P,
            ci(json!({"name": "feature", "description": "d", "subtasks": steps})),
            &none(),
        )
        .await
        .unwrap();
    fx.clear();
    let before = fx.tpl_activity().await.len();
    assert_eq!(
        fx.svc
            .update(
                &t.id,
                ui(json!({"name": "feature", "description": "d", "subtasks": steps})),
                &none()
            )
            .await
            .unwrap(),
        t
    );
    assert_eq!(
        fx.svc.update(&t.id, ui(json!({})), &none()).await.unwrap(),
        t
    );
    assert_eq!(fx.tpl_activity().await.len(), before);
    assert!(fx.events.lock().unwrap().is_empty());
}

// Ported from services.test.ts "upsertByName creates, then replaces steps/description and reports created=false"
#[tokio::test]
async fn upsert_by_name_creates_then_replaces() {
    let fx = fx().await;
    let steps = steps3();
    let (first, created) = fx
        .svc
        .upsert_by_name(
            set(json!({"name": "Feature", "description": "v1", "subtasks": steps})),
            &none(),
        )
        .await
        .unwrap();
    assert!(created);
    assert_eq!(
        (first.name.as_str(), first.description.as_deref()),
        ("Feature", Some("v1"))
    );
    assert_eq!(first.subtasks, steps);
    let (kept, created) = fx
        .svc
        .upsert_by_name(
            set(json!({"name": "feature", "subtasks": ["Only step"]})),
            &none(),
        )
        .await
        .unwrap();
    assert!(!created);
    assert_eq!(kept.id, first.id);
    assert_eq!(kept.name, "Feature");
    assert_eq!(kept.description.as_deref(), Some("v1"));
    assert_eq!(kept.subtasks, ["Only step"]);
    let (cleared, _) = fx
        .svc
        .upsert_by_name(
            set(json!({"name": "FEATURE", "description": null, "subtasks": ["Only step"]})),
            &none(),
        )
        .await
        .unwrap();
    assert_eq!(cleared.description, None);
    assert_eq!(fx.svc.list(P).await.unwrap().len(), 1);
    let payloads: Vec<Value> = fx.tpl_activity().await.into_iter().map(|a| a.1).collect();
    assert_eq!(
        payloads,
        vec![
            json!({"name": "Feature", "changed": ["description"]}),
            json!({"name": "Feature", "changed": ["subtasks"]}),
            json!({"name": "Feature", "stepCount": 3}),
        ]
    );
    assert!(matches!(
        fx.svc
            .upsert_by_name(
                set(json!({"projectId": "nope", "name": "x", "subtasks": ["a"]})),
                &none()
            )
            .await,
        Err(AwmError::NotFound(_))
    ));
}

// Ported from services.test.ts "deleteByName removes by case-insensitive name; unknown name lists the available ones"
#[tokio::test]
async fn delete_by_name_removes_case_insensitively_and_lists_available() {
    let fx = fx().await;
    let steps = steps3();
    let e = fx
        .svc
        .delete_by_name(P, "feature", &none())
        .await
        .unwrap_err();
    assert_eq!(e.message(), "Template not found: feature (none defined)");
    fx.create(json!({"name": "feature", "subtasks": steps}))
        .await;
    fx.create(json!({"name": "bugfix", "subtasks": steps}))
        .await;
    let e = fx
        .svc
        .delete_by_name(P, "chore", &none())
        .await
        .unwrap_err();
    assert_eq!(
        e.message(),
        "Template not found: chore (available: bugfix, feature)"
    );
    assert_eq!(
        fx.svc
            .delete_by_name(P, "BUGFIX", &none())
            .await
            .unwrap()
            .name,
        "bugfix"
    );
    let names: Vec<String> = fx
        .svc
        .list(P)
        .await
        .unwrap()
        .into_iter()
        .map(|t| t.name)
        .collect();
    assert_eq!(names, ["feature"]);
}

// Ported from app.test.ts "templates CRUD: 201, 409 duplicate, ..." (service part: trimmed lookup, messages, 404s)
#[tokio::test]
async fn crud_error_messages_and_unknown_project() {
    let fx = fx().await;
    let a = fx
        .create(json!({"name": "FEATURE", "subtasks": ["x"]}))
        .await;
    let e = fx
        .svc
        .create(
            P,
            ci(json!({"name": "FEATURE", "subtasks": ["x"]})),
            &none(),
        )
        .await
        .unwrap_err();
    assert_eq!(e.message(), "Template name already exists: FEATURE");
    assert!(matches!(
        fx.svc
            .create("nope", ci(json!({"name": "x", "subtasks": ["a"]})), &none())
            .await,
        Err(AwmError::NotFound(_))
    ));
    assert_eq!(
        fx.svc
            .get_by_name(P, "  feature ")
            .await
            .unwrap()
            .unwrap()
            .id,
        a.id
    );
    assert_eq!(
        fx.svc.must_get("nope").await.unwrap_err().message(),
        "Template not found: nope"
    );
}

// --- for_task / must_get_by_name

// Ported from services.test.ts "tasks.create with unknown template throws NotFoundError listing available names" (service part)
#[tokio::test]
async fn for_task_unknown_template_lists_available_names() {
    let fx = fx().await;
    fx.create(json!({"name": "feature", "subtasks": steps3()}))
        .await;
    let e = fx.svc.for_task(P, "feat").await.unwrap_err();
    assert_eq!(e.message(), "Template not found: feat (available: feature)");
    let e = fx.svc.must_get_by_name(P, "feat").await.unwrap_err();
    assert!(matches!(e, AwmError::NotFound(_)));
    let ok = fx.svc.for_task(P, "Feature").await.unwrap();
    assert_eq!(ok.template.name, "feature");
    assert!(ok.label_ids.is_empty());
    assert_eq!(ok.app_type_id, None);
}

// --- labels.test.ts: template labels

// Ported from labels.test.ts "returns template labels sorted by name"
#[tokio::test]
async fn template_labels_sorted_by_name() {
    let fx = fx().await;
    for (id, n) in [("l1", "ui"), ("l2", "Bug"), ("l3", "api")] {
        fx.label(id, n).await;
    }
    let tpl = fx
        .create(json!({"name": "feature", "subtasks": ["Build"], "labels": ["ui", "bug", "api"]}))
        .await;
    assert_eq!(tpl.labels, ["api", "Bug", "ui"]);
    assert_eq!(
        fx.svc.list(P).await.unwrap()[0].labels,
        ["api", "Bug", "ui"]
    );
}

// Ported from labels.test.ts "validates names on save, exposes names, ... and survives renames" (templates part)
#[tokio::test]
async fn template_labels_validate_dedupe_and_survive_renames() {
    let fx = fx().await;
    let e = fx
        .svc
        .create(
            P,
            ci(json!({"name": "bugfix", "subtasks": ["Fix"], "labels": ["bug"]})),
            &none(),
        )
        .await
        .unwrap_err();
    assert_eq!(e.message(), "Label not found: bug (none defined)");
    fx.label("l1", "bug").await;
    fx.label("l2", "urgent").await;
    let tpl = fx
        .create(json!({"name": "bugfix", "subtasks": ["Fix"], "labels": ["BUG", "bug"]}))
        .await;
    assert_eq!(tpl.labels, ["bug"]);
    assert!(
        serde_json::to_value(&tpl)
            .unwrap()
            .get("labelIds")
            .is_none()
    );
    let ft = fx.svc.for_task(P, "bugfix").await.unwrap();
    assert_eq!(ft.label_ids, ["l1"]);
    fx.sql("UPDATE labels SET name = 'Defect' WHERE id = 'l1'")
        .await;
    assert_eq!(fx.svc.list(P).await.unwrap()[0].labels, ["Defect"]);
    assert_eq!(
        fx.svc.for_task(P, "bugfix").await.unwrap().template.labels,
        ["Defect"]
    );
}

// Ported from labels.test.ts "update replaces template labels (changed includes labels); deleted labels are skipped silently"
#[tokio::test]
async fn update_replaces_template_labels_deleted_labels_are_skipped() {
    let fx = fx().await;
    fx.label("l1", "bug").await;
    fx.label("l2", "ui").await;
    let tpl = fx
        .create(json!({"name": "feature", "subtasks": ["Build"], "labels": ["bug"]}))
        .await;
    assert_eq!(
        fx.update(&tpl.id, json!({"labels": ["bug"]})).await.labels,
        ["bug"]
    );
    let updated = fx.update(&tpl.id, json!({"labels": ["ui", "bug"]})).await;
    assert_eq!(updated.labels, ["bug", "ui"]);
    let upd: Vec<Value> = fx
        .tpl_activity()
        .await
        .into_iter()
        .filter(|a| a.0 == "template.updated")
        .map(|a| a.1)
        .collect();
    assert_eq!(upd, vec![json!({"name": "feature", "changed": ["labels"]})]);
    fx.sql("DELETE FROM labels WHERE id = 'l2'").await;
    assert_eq!(fx.svc.must_get(&tpl.id).await.unwrap().labels, ["bug"]);
    assert_eq!(
        fx.svc.for_task(P, "feature").await.unwrap().label_ids,
        ["l1"]
    );
    assert!(
        fx.update(&tpl.id, json!({"labels": []}))
            .await
            .labels
            .is_empty()
    );
    let (t, created) = fx
        .upsert(json!({"name": "FEATURE", "subtasks": ["Build"], "labels": ["bug"]}))
        .await;
    assert!(!created);
    assert_eq!(t.labels, ["bug"]);
}

// --- app-types.test.ts: template app type

// Ported from app-types.test.ts "clone keeps the own type; a template type applies unless an explicit one is given" (templates part)
#[tokio::test]
async fn template_app_type() {
    let fx = fx().await;
    fx.app_type("at1", "UI").await;
    fx.app_type("at2", "Server").await;
    let tpl = fx
        .create(json!({"name": "tpl", "subtasks": ["s"], "appType": "server"}))
        .await;
    assert_eq!(tpl.app_type.as_deref(), Some("Server"));
    assert_eq!(
        fx.svc
            .for_task(P, "tpl")
            .await
            .unwrap()
            .app_type_id
            .as_deref(),
        Some("at2")
    );
    let e = fx
        .svc
        .create(
            P,
            ci(json!({"name": "x", "subtasks": ["s"], "appType": "nope"})),
            &none(),
        )
        .await
        .unwrap_err();
    assert_eq!(
        e.message(),
        "App type not found: nope (available: Server, UI)"
    );
    assert_eq!(
        fx.update(&tpl.id, json!({"appType": "UI"}))
            .await
            .app_type
            .as_deref(),
        Some("UI")
    );
    assert_eq!(
        fx.update(&tpl.id, json!({"appType": null})).await.app_type,
        None
    );
}
