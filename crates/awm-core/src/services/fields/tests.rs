//! Ported from `fields.test.ts`. Task rows and value rows are plain INSERTs (the task value service is separate), as
//! `setValue` does in the Node test.

use super::*;
use crate::events::EventBus;
use awm_db::Db;
use serde_json::json;
use std::sync::{Arc, Mutex};

struct Fx {
    ctx: ServiceContext,
    svc: Arc<FieldsService>,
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
        svc: services.get::<FieldsService>(),
        activity: services.get::<ActivityService>(),
        ctx,
        events,
    };
    fx.sql(
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p1', 'demo', 't', 't')",
    )
    .await;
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

fn create_in(v: Value) -> CreateFieldInput {
    serde_json::from_value(v).unwrap()
}

fn text(name: &str) -> CreateFieldInput {
    create_in(json!({"name": name, "type": "text"}))
}

fn choice(name: &str, opts: &[&str]) -> CreateFieldInput {
    create_in(json!({
        "name": name, "type": "choice",
        "options": opts.iter().map(|o| json!({"name": o})).collect::<Vec<_>>(),
    }))
}

fn upd(v: Value) -> UpdateFieldInput {
    serde_json::from_value(v).unwrap()
}

fn define(v: Value) -> DefineFieldInput {
    let mut v = v;
    v["projectId"] = json!(P);
    serde_json::from_value(v).unwrap()
}

impl Fx {
    async fn sql(&self, sql: &str) {
        awm_db::query(awm_db::sqlx::AssertSqlSafe(sql.to_string()))
            .execute(self.ctx.db.pool())
            .await
            .unwrap();
    }

    async fn task(&self, id: &str) {
        self.sql(&format!(
            "INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES ('{id}', 'p1', '{id}', 't', 't')"
        ))
        .await;
    }

    async fn delete_task(&self, id: &str) {
        self.sql(&format!(
            "UPDATE tasks SET deleted_at = 'x' WHERE id = '{id}'"
        ))
        .await;
    }

    async fn set_value(
        &self,
        task: &str,
        field: &str,
        text: Option<&str>,
        json: Option<Vec<&str>>,
    ) {
        let j = json.map(|j| serde_json::to_string(&j).unwrap());
        awm_db::query(
            "INSERT INTO task_field_values (task_id, field_id, value_text, value_json, updated_at) VALUES (?, ?, ?, ?, '2026-01-01T00:00:00.000Z')",
        )
        .bind(task)
        .bind(field)
        .bind(text)
        .bind(j)
        .execute(self.ctx.db.pool())
        .await
        .unwrap();
    }

    async fn value_rows(&self, field: &str) -> Vec<(String, Option<String>, Option<String>)> {
        awm_db::query_as(
            "SELECT task_id, value_text, value_json FROM task_field_values WHERE field_id = ? ORDER BY task_id",
        )
        .bind(field)
        .fetch_all(self.ctx.db.pool())
        .await
        .unwrap()
    }

    async fn create(&self, input: CreateFieldInput) -> CustomField {
        self.svc.create(P, input, &actor()).await.unwrap()
    }

    async fn update(&self, id: &str, v: Value) -> CustomField {
        self.svc.update(id, upd(v), &actor()).await.unwrap()
    }

    fn types(&self) -> Vec<ServerEventType> {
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

    /// `field.*` activity of the project, newest first, as `(type, payload)`.
    async fn field_activity(&self) -> Vec<(String, Value)> {
        self.activity
            .list_for_project(P, 50, None)
            .await
            .unwrap()
            .into_iter()
            .map(|a| (serde_json::to_value(a.activity_type).unwrap(), a.payload))
            .map(|(t, p)| (t.as_str().unwrap().to_string(), Value::Object(p)))
            .filter(|(t, _)| t.starts_with("field."))
            .collect()
    }

    async fn clauses(&self, v: Value) -> Result<Vec<FieldFilterClause>, AwmError> {
        self.svc
            .filter_clauses_by_name(P, v.as_object().unwrap())
            .await
    }
}

fn names(fields: &[CustomField]) -> Vec<&str> {
    fields.iter().map(|f| f.name.as_str()).collect()
}

fn count(types: &[ServerEventType], t: ServerEventType) -> usize {
    types.iter().filter(|x| **x == t).count()
}

// Ported from fields.test.ts "create: defaults, option ids and colours, position, activity and event"
#[tokio::test]
async fn create_defaults_option_ids_and_colours_position_activity_and_event() {
    let fx = fx().await;
    let a = fx.create(text("Notes")).await;
    let mut inp = choice("Severity", &["low", "high"]);
    inp.on_card = Some(true);
    inp.required = Some(true);
    let b = fx.create(inp).await;
    assert_eq!([a.position, b.position], [1, 2]);
    assert!(a.options.is_empty());
    assert!(!a.on_card && !a.in_list && !a.filterable && !a.required);
    assert_eq!(a.archived_at, None);
    assert_eq!(
        b.options
            .iter()
            .map(|o| o.name.as_str())
            .collect::<Vec<_>>(),
        ["low", "high"]
    );
    assert_ne!(b.options[0].id, b.options[1].id);
    assert_ne!(b.options[0].color, b.options[1].color);
    assert!(b.on_card && b.required);
    assert_eq!(count(&fx.types(), ServerEventType::FieldChanged), 2);
    let act = fx.field_activity().await;
    assert_eq!(
        act.iter().map(|x| x.0.as_str()).collect::<Vec<_>>(),
        ["field.created", "field.created"]
    );
    assert_eq!(
        act[0].1,
        json!({"fieldId": b.id, "name": "Severity", "type": "choice"})
    );
}

// Ported from fields.test.ts "create: duplicate name (any case) and the cap are conflicts"
#[tokio::test]
async fn create_duplicate_name_any_case_and_the_cap_are_conflicts() {
    let fx = fx().await;
    fx.create(text("Area")).await;
    let dup = fx
        .svc
        .create(
            P,
            create_in(json!({"name": "AREA", "type": "number"})),
            &none(),
        )
        .await;
    assert!(matches!(dup, Err(AwmError::Conflict(_))));
    for i in 1..MAX_FIELDS_PER_PROJECT {
        fx.create(text(&format!("F{i}"))).await;
    }
    let err = fx.svc.create(P, text("Extra"), &none()).await.unwrap_err();
    assert!(
        err.message().contains("Too many fields"),
        "{}",
        err.message()
    );
    let err = fx.svc.create("nope", text("X"), &none()).await.unwrap_err();
    assert!(matches!(err, AwmError::NotFound(_)));
}

// Ported from fields.test.ts "getByName is case-insensitive; mustGetByName lists the available names"
#[tokio::test]
async fn get_by_name_is_case_insensitive_must_get_by_name_lists_available_names() {
    let fx = fx().await;
    fx.create(text("Area")).await;
    assert_eq!(
        fx.svc.get_by_name(P, "aREa").await.unwrap().unwrap().name,
        "Area"
    );
    let err = fx.svc.must_get_by_name(P, "zzz").await.unwrap_err();
    assert!(matches!(err, AwmError::NotFound(_)));
    assert_eq!(err.message(), "Field not found: zzz (available: Area)");
}

// Ported from fields.test.ts "update: a no-op writes nothing; rename and flags are recorded"
#[tokio::test]
async fn update_noop_writes_nothing_rename_and_flags_are_recorded() {
    let fx = fx().await;
    let f = fx.create(text("Area")).await;
    fx.clear();
    let before = fx.field_activity().await.len();
    let same = fx
        .update(
            &f.id,
            json!({"name": "Area", "onCard": false, "position": 1}),
        )
        .await;
    assert_eq!(same, f);
    assert!(fx.events.lock().unwrap().is_empty());
    assert_eq!(fx.field_activity().await.len(), before);
    let u = fx
        .update(&f.id, json!({"name": "Zone", "inList": true}))
        .await;
    assert_eq!((u.name.as_str(), u.in_list), ("Zone", true));
    assert_eq!(
        fx.field_activity().await[0],
        (
            "field.updated".to_string(),
            json!({"fieldId": f.id, "name": "Zone", "changed": ["name", "inList"]})
        )
    );
    assert!(fx.types().contains(&ServerEventType::FieldChanged));
    assert!(!fx.types().contains(&ServerEventType::TaskChanged));
    fx.create(text("Other")).await;
    let err = fx
        .svc
        .update(&f.id, upd(json!({"name": "other"})), &none())
        .await
        .unwrap_err();
    assert!(matches!(err, AwmError::Conflict(_)));
}

// Ported from fields.test.ts "update: options keep / rename / add; removal clears values and reports detachedTasks"
#[tokio::test]
async fn update_options_keep_rename_add_removal_clears_values_and_reports_detached_tasks() {
    let fx = fx().await;
    let single = fx.create(choice("Sev", &["low", "mid", "high"])).await;
    let multi = fx
        .create(create_in(json!({
            "name": "Areas", "type": "multi_choice", "options": [{"name": "a"}, {"name": "b"}]
        })))
        .await;
    let (low, high) = (single.options[0].clone(), single.options[2].clone());
    let (a, b) = (multi.options[0].clone(), multi.options[1].clone());
    for t in ["t1", "t2", "t3"] {
        fx.task(t).await;
    }
    fx.set_value("t1", &single.id, Some(&high.id), None).await;
    fx.set_value("t2", &single.id, Some(&low.id), None).await;
    fx.set_value("t1", &multi.id, None, Some(vec![&a.id, &b.id]))
        .await;
    fx.set_value("t2", &multi.id, None, Some(vec![&b.id])).await;
    fx.set_value("t3", &multi.id, None, Some(vec![&a.id])).await;
    fx.delete_task("t3").await;
    fx.clear();

    let u = fx
        .update(
            &single.id,
            json!({"options": [{"id": low.id, "name": "LOW"}, {"name": "urgent"}]}),
        )
        .await;
    assert_eq!(
        u.options
            .iter()
            .map(|o| o.name.as_str())
            .collect::<Vec<_>>(),
        ["LOW", "urgent"]
    );
    assert_eq!(u.options[0].id, low.id);
    let rows = fx.value_rows(&single.id).await;
    assert_eq!(
        rows.iter().map(|r| r.0.as_str()).collect::<Vec<_>>(),
        ["t2"]
    );
    assert_eq!(
        fx.field_activity().await[0],
        (
            "field.updated".to_string(),
            // Undo data for time travel: the replaced stored value of every task that lost one.
            json!({
                "fieldId": single.id, "name": "Sev", "changed": ["options"],
                "removedOptions": ["mid", "high"], "detachedTasks": 1,
                "before": {"values": {"t1": high.id}},
            })
        )
    );
    // key order is part of the stored row
    let stored: String = awm_db::query_scalar(
        "SELECT payload FROM activity WHERE type = 'field.updated' ORDER BY created_at DESC, rowid DESC LIMIT 1",
    )
    .fetch_one(fx.ctx.db.pool())
    .await
    .unwrap();
    assert_eq!(
        stored,
        format!(
            r#"{{"fieldId":"{}","name":"Sev","changed":["options"],"removedOptions":["mid","high"],"detachedTasks":1,"before":{{"values":{{"t1":"{}"}}}}}}"#,
            single.id, high.id
        )
    );
    let t = fx.types();
    assert!(
        t.contains(&ServerEventType::FieldChanged) && t.contains(&ServerEventType::TaskChanged)
    );

    fx.update(&multi.id, json!({"options": [{"id": a.id, "name": "a"}]}))
        .await;
    let act = fx.field_activity().await;
    assert_eq!(act[0].1["fieldId"], json!(multi.id));
    assert_eq!(
        act[0].1["before"],
        json!({"values": {"t1": [a.id, b.id], "t2": [b.id]}})
    );
    let rows = fx.value_rows(&multi.id).await;
    assert_eq!(rows.len(), 2);
    for r in rows {
        assert_eq!(
            serde_json::from_str::<Vec<String>>(&r.2.unwrap()).unwrap(),
            vec![a.id.clone()]
        );
    }
    let swapped = fx
        .update(&multi.id, json!({"options": [{"name": "c"}]}))
        .await;
    assert!(fx.value_rows(&multi.id).await.is_empty());
    assert_eq!(
        swapped
            .options
            .iter()
            .map(|o| o.name.as_str())
            .collect::<Vec<_>>(),
        ["c"]
    );
    let err = fx
        .svc
        .update(
            &multi.id,
            upd(json!({"options": [{"id": "bogus", "name": "x"}]})),
            &none(),
        )
        .await
        .unwrap_err();
    assert!(matches!(err, AwmError::NotFound(_)));
    let txt = fx.create(text("Txt")).await;
    let err = fx
        .svc
        .update(&txt.id, upd(json!({"options": [{"name": "x"}]})), &none())
        .await
        .unwrap_err();
    assert!(matches!(err, AwmError::Conflict(_)));
}

// Ported from fields.test.ts "list: counts live tasks per field and option; archived only with includeArchived"
#[tokio::test]
async fn list_counts_live_tasks_per_field_and_option_archived_only_with_include_archived() {
    let fx = fx().await;
    let sev = fx.create(choice("Sev", &["low", "high"])).await;
    let txt = fx.create(text("Txt")).await;
    fx.task("t1").await;
    fx.task("t2").await;
    let low = sev.options[0].id.clone();
    fx.set_value("t1", &sev.id, Some(&low), None).await;
    fx.set_value("t2", &sev.id, Some(&low), None).await;
    fx.set_value("t2", &txt.id, Some("hello"), None).await;
    fx.delete_task("t2").await;
    let rows = fx.svc.list(P, false).await.unwrap();
    assert_eq!(
        rows.iter()
            .map(|r| (r.field.name.as_str(), r.task_count))
            .collect::<Vec<_>>(),
        [("Sev", 1), ("Txt", 0)]
    );
    assert_eq!(rows[0].option_counts, BTreeMap::from([(low.clone(), 1)]));
    assert!(rows[1].option_counts.is_empty());
    fx.update(&txt.id, json!({"archived": true})).await;
    let names_of =
        |r: &[CustomFieldWithCount]| r.iter().map(|x| x.field.name.clone()).collect::<Vec<_>>();
    assert_eq!(names_of(&fx.svc.list(P, false).await.unwrap()), ["Sev"]);
    assert_eq!(
        names_of(&fx.svc.list(P, true).await.unwrap()),
        ["Sev", "Txt"]
    );
    assert_eq!(names(&fx.svc.live_of(P).await.unwrap()), ["Sev"]);
    assert!(matches!(
        fx.svc.list("nope", false).await,
        Err(AwmError::NotFound(_))
    ));
}

// Ported from fields.test.ts "archive / unarchive keeps values and emits task.changed when values exist"
#[tokio::test]
async fn archive_unarchive_keeps_values_and_emits_task_changed_when_values_exist() {
    let fx = fx().await;
    let f = fx.create(text("Txt")).await;
    fx.task("t").await;
    fx.set_value("t", &f.id, Some("hi"), None).await;
    fx.clear();
    let a = fx.update(&f.id, json!({"archived": true})).await;
    assert!(a.archived_at.is_some());
    let t = fx.types();
    assert!(
        t.contains(&ServerEventType::FieldChanged) && t.contains(&ServerEventType::TaskChanged)
    );
    assert_eq!(
        fx.field_activity().await[0],
        (
            "field.updated".to_string(),
            json!({"fieldId": f.id, "name": "Txt", "changed": ["archived"], "archived": true})
        )
    );
    assert_eq!(fx.value_rows(&f.id).await.len(), 1);
    assert_eq!(
        fx.update(&f.id, json!({"archived": false}))
            .await
            .archived_at,
        None
    );
    assert_eq!(fx.field_activity().await[0].1["archived"], json!(false));
}

// Ported from fields.test.ts "position moves and renumbers 1..n"
#[tokio::test]
async fn position_moves_and_renumbers() {
    let fx = fx().await;
    fx.create(text("A")).await;
    fx.create(text("B")).await;
    let c = fx.create(text("C")).await;
    let order = |v: Vec<CustomFieldWithCount>| {
        v.into_iter()
            .map(|f| (f.field.name, f.field.position))
            .collect::<Vec<_>>()
    };
    let s = |n: &str, p: i64| (n.to_string(), p);
    fx.update(&c.id, json!({"position": 1})).await;
    assert_eq!(
        order(fx.svc.list(P, false).await.unwrap()),
        [s("C", 1), s("A", 2), s("B", 3)]
    );
    fx.update(&c.id, json!({"position": 99})).await;
    assert_eq!(
        order(fx.svc.list(P, false).await.unwrap()),
        [s("A", 1), s("B", 2), s("C", 3)]
    );
    assert_eq!(
        fx.field_activity().await[0].1["changed"],
        json!(["position"])
    );
}

// Ported from fields.test.ts "delete: refused unless archived; cascades values; records valueCount"
#[tokio::test]
async fn delete_refused_unless_archived_cascades_values_records_value_count() {
    let fx = fx().await;
    let f = fx.create(text("Txt")).await;
    let g = fx.create(text("Other")).await;
    fx.task("t").await;
    fx.set_value("t", &f.id, Some("hi"), None).await;
    let err = fx.svc.delete(&f.id, &actor()).await.unwrap_err();
    assert!(matches!(err, AwmError::Conflict(_)));
    assert!(err.message().contains("Archive the field first"));
    fx.update(&f.id, json!({"archived": true})).await;
    fx.clear();
    fx.svc.delete(&f.id, &actor()).await.unwrap();
    assert!(fx.svc.get(&f.id).await.unwrap().is_none());
    assert!(fx.value_rows(&f.id).await.is_empty());
    assert_eq!(fx.svc.get(&g.id).await.unwrap().unwrap().position, 1);
    let t = fx.types();
    assert!(
        t.contains(&ServerEventType::FieldChanged) && t.contains(&ServerEventType::TaskChanged)
    );
    assert_eq!(
        fx.field_activity().await[0],
        (
            "field.deleted".to_string(),
            json!({"fieldId": f.id, "name": "Txt", "type": "text", "valueCount": 1})
        )
    );
    assert!(matches!(
        fx.svc.delete(&f.id, &none()).await,
        Err(AwmError::NotFound(_))
    ));
}

// Ported from fields.test.ts "defineByName: creates, adds options only, rejects type changes and missing type"
#[tokio::test]
async fn define_by_name_creates_adds_options_only_rejects_type_changes_and_missing_type() {
    let fx = fx().await;
    let (made, created) = fx
        .svc
        .define_by_name(
            define(json!({"name": "Sev", "type": "choice", "options": ["low", "high"], "required": true})),
            &actor(),
        )
        .await
        .unwrap();
    assert!(created);
    assert!(made.required);
    let (again, created) = fx
        .svc
        .define_by_name(
            define(json!({"name": "sev", "options": ["HIGH", "crit"], "onCard": true})),
            &actor(),
        )
        .await
        .unwrap();
    assert!(!created);
    assert_eq!(
        again
            .options
            .iter()
            .map(|o| o.name.as_str())
            .collect::<Vec<_>>(),
        ["low", "high", "crit"]
    );
    assert_eq!(again.options[0].id, made.options[0].id);
    assert!(again.on_card && again.required);
    let conflict = |r: Result<(CustomField, bool), AwmError>, msg: &str| {
        let e = r.unwrap_err();
        assert!(matches!(e, AwmError::Conflict(_)));
        assert!(e.message().contains(msg), "{}", e.message());
    };
    conflict(
        fx.svc
            .define_by_name(define(json!({"name": "Sev", "type": "text"})), &none())
            .await,
        "cannot change",
    );
    conflict(
        fx.svc
            .define_by_name(define(json!({"name": "New"})), &none())
            .await,
        "type is required",
    );
    conflict(
        fx.svc
            .define_by_name(define(json!({"name": "C2", "type": "choice"})), &none())
            .await,
        "give at least one option",
    );
    conflict(
        fx.svc
            .define_by_name(
                define(json!({"name": "T2", "type": "text", "options": ["x"]})),
                &none(),
            )
            .await,
        "it has no options",
    );
    let (archived, _) = fx
        .svc
        .define_by_name(define(json!({"name": "Sev", "archived": true})), &none())
        .await
        .unwrap();
    assert!(archived.archived_at.is_some());
}

// Ported from fields.test.ts "filterClausesByName: names and option names to clauses, with type errors"
#[tokio::test]
async fn filter_clauses_by_name_names_and_option_names_to_clauses_with_type_errors() {
    let fx = fx().await;
    let area = fx.create(choice("Area", &["web", "api"])).await;
    let tags = fx
        .create(create_in(json!({
            "name": "Tags", "type": "multi_choice", "options": [{"name": "a"}, {"name": "b"}]
        })))
        .await;
    let done = fx
        .create(create_in(json!({"name": "Done", "type": "boolean"})))
        .await;
    let pts = fx
        .create(create_in(json!({"name": "Points", "type": "number"})))
        .await;
    let due = fx
        .create(create_in(json!({"name": "Due", "type": "date"})))
        .await;
    let note = fx.create(text("Note")).await;
    let ids = |f: &CustomField| f.options.iter().map(|o| o.id.clone()).collect::<Vec<_>>();
    let got = fx
        .clauses(json!({
            "area": ["WEB", "api"], "TAGS": "B", "done": "False", "Points": 3,
            "due": "2026-01-01", "Note": "ANY"
        }))
        .await
        .unwrap();
    assert_eq!(
        got,
        vec![
            FieldFilterClause::In {
                field_id: area.id.clone(),
                values: ids(&area)
            },
            FieldFilterClause::In {
                field_id: tags.id.clone(),
                values: vec![ids(&tags)[1].clone()]
            },
            FieldFilterClause::Bool {
                field_id: done.id.clone(),
                bool: false
            },
            FieldFilterClause::Range {
                field_id: pts.id.clone(),
                min: Some("3".into()),
                max: Some("3".into())
            },
            FieldFilterClause::Range {
                field_id: due.id.clone(),
                min: Some("2026-01-01".into()),
                max: Some("2026-01-01".into())
            },
            FieldFilterClause::Any {
                field_id: note.id.clone()
            },
        ]
    );
    assert_eq!(
        fx.clauses(json!({"Points": "..5", "Due": "2026-01-01.."}))
            .await
            .unwrap(),
        vec![
            FieldFilterClause::Range {
                field_id: pts.id.clone(),
                min: None,
                max: Some("5".into())
            },
            FieldFilterClause::Range {
                field_id: due.id.clone(),
                min: Some("2026-01-01".into()),
                max: None
            },
        ]
    );
    assert_eq!(
        fx.clauses(json!({"Done": true, "Area": "None"}))
            .await
            .unwrap(),
        vec![
            FieldFilterClause::Bool {
                field_id: done.id.clone(),
                bool: true
            },
            FieldFilterClause::None {
                field_id: area.id.clone()
            },
        ]
    );
    let err = |v: Value| async { fx.clauses(v).await.unwrap_err() };
    let e = err(json!({"Nope": "any"})).await;
    assert!(matches!(e, AwmError::NotFound(_)));
    assert!(
        e.message()
            .starts_with("Field not found: Nope (available: Area")
    );
    let e = err(json!({"Area": "zzz"})).await;
    assert!(matches!(e, AwmError::NotFound(_)));
    assert_eq!(
        e.message(),
        "Field Area: unknown option \"zzz\" (options: web, api)"
    );
    assert!(matches!(
        err(json!({"Note": "x"})).await,
        AwmError::InvalidInput(_)
    ));
    assert!(
        err(json!({"Done": "maybe"}))
            .await
            .message()
            .contains("Done (boolean)")
    );
    assert!(matches!(
        err(json!({"Points": "abc"})).await,
        AwmError::InvalidInput(_)
    ));
    assert!(
        err(json!({"Points": ".."}))
            .await
            .message()
            .contains("Points")
    );
    assert!(
        err(json!({"Due": "2026-13-99.."}))
            .await
            .message()
            .contains("not a date")
    );
    assert!(
        err(json!({"Points": true}))
            .await
            .message()
            .contains("Points (number)")
    );
    fx.update(&area.id, json!({"archived": true})).await;
    assert_eq!(fx.clauses(json!({"Area": "web"})).await.unwrap().len(), 1);
}

// The in-transaction reads other services use (tasks resolves field values inside its own transaction).
#[tokio::test]
async fn in_transaction_reads_see_uncommitted_writes() {
    let fx = fx().await;
    let svc = fx.svc.clone();
    let (all, live, one) = fx
        .ctx
        .mutate(|tx| {
            Box::pin(async move {
                let f = svc.create_in(tx, P, &text("A"), &Actor::default()).await?;
                let all = FieldsService::all_of_in(tx.conn(), P).await?;
                let live = FieldsService::live_of_in(tx.conn(), P).await?;
                let one = FieldsService::get_in(tx.conn(), &f.id).await?;
                Ok((all, live, one))
            })
        })
        .await
        .unwrap();
    assert_eq!((all.len(), live.len(), one.is_some()), (1, 1, true));
}
