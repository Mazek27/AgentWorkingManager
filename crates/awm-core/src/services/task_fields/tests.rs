//! Ported from `task-fields.test.ts`. The cases that write through `tasks.create` / `update` / `bulk` / `clone`, the
//! fields service, search, changelog and the paged list (`sort`, index payload) belong to those services' tickets;
//! here: the value functions they call (parse / decode / resolve / required / plan / apply / copy / diff payload /
//! named values), the `fields` filter and the `q` / sort SQL against real rows.

use super::*;
use crate::events::EventBus;
use crate::services::context::ServiceContext;
use awm_db::Db;
use awm_db::repo::task_fields::CursorValue;
use awm_shared::model_a::{FieldOption, LabelColor};
use awm_shared::model_d::ServerEvent;
use serde_json::json;

fn opt(id: &str, name: &str) -> FieldOption {
    FieldOption {
        id: id.into(),
        name: name.into(),
        color: LabelColor::Gray,
    }
}

fn field(id: &str, name: &str, t: FieldType, options: &[(&str, &str)]) -> CustomField {
    CustomField {
        id: id.into(),
        project_id: "p1".into(),
        name: name.into(),
        on_card: false,
        in_list: false,
        filterable: true,
        required: false,
        position: 1,
        archived_at: None,
        created_at: "t".into(),
        updated_at: "t".into(),
        field_type: t,
        options: options.iter().map(|(i, n)| opt(i, n)).collect(),
    }
}

/// One field of each type, like `defineAll`.
struct Fields {
    notes: CustomField,
    points: CustomField,
    due: CustomField,
    severity: CustomField,
    area: CustomField,
    flag: CustomField,
}

fn all_fields() -> Fields {
    let mut notes = field("f_notes", "Notes", FieldType::Text, &[]);
    notes.in_list = true;
    let mut severity = field(
        "f_sev",
        "Severity",
        FieldType::Choice,
        &[("o_low", "low"), ("o_high", "high")],
    );
    severity.on_card = true;
    Fields {
        notes,
        points: field("f_pts", "Points", FieldType::Number, &[]),
        due: field("f_due", "Due", FieldType::Date, &[]),
        severity,
        area: field(
            "f_area",
            "Area",
            FieldType::MultiChoice,
            &[("o_api", "api"), ("o_web", "web"), ("o_db", "db")],
        ),
        flag: field("f_flag", "Flag", FieldType::Boolean, &[]),
    }
}

impl Fields {
    fn list(&self) -> Vec<CustomField> {
        [
            &self.notes,
            &self.points,
            &self.due,
            &self.severity,
            &self.area,
            &self.flag,
        ]
        .into_iter()
        .cloned()
        .collect()
    }
}

fn map(v: Value) -> BTreeMap<String, Value> {
    serde_json::from_value(v).unwrap()
}

fn text(s: &str) -> FieldValue {
    FieldValue::Text(s.into())
}

fn list(items: &[&str]) -> FieldValue {
    FieldValue::List(items.iter().map(|s| s.to_string()).collect())
}

// ---------------------------------------------------------------------------
// parse / decode / encode (pure)
// ---------------------------------------------------------------------------

// Ported from task-fields.test.ts "create with values by id and by name (option names any case); `fields` wins per field; task.created payload" (the resolution part)
#[test]
fn resolves_values_by_id_and_by_name_and_fields_win_per_field() {
    let f = all_fields();
    let cat = FieldCatalog(f.list());
    let r = resolve_field_input(
        &cat,
        "p1",
        Some(&map(
            json!({"f_pts": "12", "f_sev": "o_low", "f_flag": true}),
        )),
        Some(&map(
            json!({"severity": "HIGH", "area": ["WEB", "api", "web"], "Due": "2030-02-28"}),
        )),
    )
    .unwrap()
    .unwrap();
    let get = |id: &str| r.get(id).unwrap().value.clone();
    assert_eq!(get("f_pts"), Some(FieldValue::Number(12.0)));
    assert_eq!(
        get("f_sev"),
        Some(text("o_high")),
        "`fields` wins over `fieldValues`"
    );
    // Multi-choice: ids deduplicated, in option order.
    assert_eq!(get("f_area"), Some(list(&["o_api", "o_web"])));
    assert_eq!(get("f_due"), Some(text("2030-02-28")));
    assert_eq!(get("f_flag"), Some(FieldValue::Boolean(true)));
    // The `fieldValues` entry stays at its place, the later `fields` value replaces it. (The inputs are BTreeMaps in
    // `awm-shared`, so the order inside each input is by key, not the JSON order of the request.)
    assert_eq!(
        r.iter().map(|x| x.field.id.as_str()).collect::<Vec<_>>(),
        ["f_flag", "f_pts", "f_sev", "f_due", "f_area"]
    );
    assert_eq!(resolve_field_input(&cat, "p1", None, None).unwrap(), None);
}

// Ported from task-fields.test.ts "update MERGES: only named fields change, null / "" / [] clear" (the clearing part)
#[test]
fn null_blank_and_empty_list_clear() {
    let f = all_fields();
    let def = def_of(&f.area);
    for raw in [json!(null), json!(""), json!("  "), json!([])] {
        assert_eq!(
            parse_field_value(&def, &raw, By::Name),
            ParseFieldValueResult::Ok { value: None }
        );
    }
}

// Ported from task-fields.test.ts "errors: unknown field / option 404, other project 409, archived 409, invalid value 400; nothing written"
#[test]
fn errors_carry_the_node_messages() {
    let f = all_fields();
    let mut archived = field("f_old", "Old", FieldType::Text, &[]);
    archived.archived_at = Some("t".into());
    let mut foreign = field("f_foreign", "Foreign", FieldType::Text, &[]);
    foreign.project_id = "p2".into();
    let mut all = f.list();
    all.push(archived);
    all.push(foreign);
    let cat = FieldCatalog(all);
    let by_id = |v: Value| resolve_field_input(&cat, "p1", Some(&map(v)), None);
    let by_name = |v: Value| resolve_field_input(&cat, "p1", None, Some(&map(v)));

    let AwmError::NotFound(m) = by_id(json!({"nope": "x"})).unwrap_err() else {
        panic!("404 expected")
    };
    assert!(m.starts_with("Field not found: nope (available: f_notes (Notes), f_pts (Points)"));
    let AwmError::NotFound(m) = by_name(json!({"nope": "x"})).unwrap_err() else {
        panic!("404 expected")
    };
    assert!(m.starts_with("Field not found: nope (available: Notes, Points"));
    assert_eq!(
        by_id(json!({"f_foreign": "x"})).unwrap_err(),
        AwmError::Conflict("Field Foreign belongs to another project".into())
    );
    assert_eq!(
        by_id(json!({"f_old": "x"})).unwrap_err(),
        AwmError::Conflict("Field Old is archived".into())
    );
    assert_eq!(
        by_name(json!({"Points": "many"})).unwrap_err(),
        AwmError::InvalidInput("Field Points (number): expected a number".into())
    );
    assert_eq!(
        by_name(json!({"Due": "2030-02-30"})).unwrap_err(),
        AwmError::InvalidInput("Field Due (date): expected a date YYYY-MM-DD".into())
    );
    assert_eq!(
        by_name(json!({"Flag": "yes"})).unwrap_err(),
        AwmError::InvalidInput("Field Flag (boolean): expected true or false".into())
    );
    assert_eq!(
        by_name(json!({"Area": "api"})).unwrap_err(),
        AwmError::InvalidInput(
            "Field Area (multi_choice): expected a list of options (at most 20)".into()
        )
    );
    let AwmError::NotFound(m) = by_name(json!({"Severity": "mid"})).unwrap_err() else {
        panic!("404 expected")
    };
    assert_eq!(
        m,
        "Field Severity: unknown option \"mid\" (options: low, high)"
    );
    let AwmError::NotFound(m) = by_id(json!({"f_sev": "low"})).unwrap_err() else {
        panic!("404 expected")
    };
    assert_eq!(
        m,
        "Field Severity: unknown option \"low\" (options: o_low (low), o_high (high))"
    );
    // A long text is invalid.
    assert_eq!(
        by_name(json!({"Notes": "x".repeat(2001)})).unwrap_err(),
        AwmError::InvalidInput("Field Notes (text): expected text (1-2000 characters)".into())
    );
}

#[test]
fn numbers_accept_numeric_strings_like_js() {
    assert_eq!(js_number(" -1.5 "), Some(-1.5));
    assert_eq!(js_number("1e3"), Some(1000.0));
    assert_eq!(js_number("0x10"), Some(16.0));
    assert_eq!(js_number(""), None);
    assert_eq!(js_number("inf"), None);
    assert_eq!(js_number("nan"), None);
    assert_eq!(js_number("12px"), None);
    assert!(
        is_field_date("2030-02-28") && !is_field_date("2030-02-30") && !is_field_date("2030-2-3")
    );
}

#[test]
fn decode_and_encode_round_trip_every_type() {
    let cases = [
        (FieldType::Text, text("hello")),
        (FieldType::Number, FieldValue::Number(2.5)),
        (FieldType::Date, text("2030-01-02")),
        (FieldType::Choice, text("o_low")),
        (FieldType::MultiChoice, list(&["o_api", "o_db"])),
        (FieldType::Boolean, FieldValue::Boolean(false)),
    ];
    for (t, v) in cases {
        let cols = encode_field_value(t, &v);
        let set = [
            cols.value_text.is_some(),
            cols.value_num.is_some(),
            cols.value_json.is_some(),
        ];
        assert_eq!(
            set.iter().filter(|b| **b).count(),
            1,
            "{t:?}: exactly one column"
        );
        assert_eq!(decode_field_value(t, &cols), Some(v));
    }
    assert_eq!(
        decode_field_value(FieldType::Text, &ValueCols::default()),
        None
    );
    // An empty stored list reads as no value.
    let empty = ValueCols {
        value_json: Some("[]".into()),
        ..Default::default()
    };
    assert_eq!(decode_field_value(FieldType::MultiChoice, &empty), None);
    assert!(same_field_value(Some(&list(&["a"])), Some(&list(&["a"]))));
    assert!(!same_field_value(Some(&list(&["a"])), Some(&list(&["b"]))));
    assert!(same_field_value(None, None));
}

// Ported from task-fields.test.ts "create / createMany 409 listing the missing fields (type and options); schedule runs and imports are exempt" (the message)
#[test]
fn required_fields_message_lists_type_and_options() {
    let f = all_fields();
    let mut sev = f.severity.clone();
    sev.required = true;
    let mut due = f.due.clone();
    due.required = true;
    let mut area = f.area.clone();
    area.required = false;
    let live = vec![f.notes.clone(), sev.clone(), due.clone(), area];
    assert_eq!(
        assert_required_fields(&live, None, "").unwrap_err(),
        AwmError::Conflict(
            "Required fields missing: Severity (choice: low, high), Due (date)".into()
        )
    );
    let cat = FieldCatalog(live.clone());
    let one = resolve_field_input(&cat, "p1", None, Some(&map(json!({"Severity": "low"}))))
        .unwrap()
        .unwrap();
    assert_eq!(
        assert_required_fields(&live, Some(&one), "#2: ").unwrap_err(),
        AwmError::Conflict("#2: Required fields missing: Due (date)".into())
    );
    let both = resolve_field_input(
        &cat,
        "p1",
        None,
        Some(&map(json!({"Severity": "low", "Due": "2030-01-01"}))),
    )
    .unwrap()
    .unwrap();
    assert!(assert_required_fields(&live, Some(&both), "").is_ok());
}

// Ported from task-fields.test.ts "changelog entries carry live field values in portable form" (named values)
#[test]
fn named_values_use_names_in_field_order_and_skip_empty() {
    let f = all_fields();
    let mut values = BTreeMap::new();
    values.insert("f_sev".to_string(), text("o_high"));
    values.insert("f_area".to_string(), list(&["o_web", "gone"]));
    values.insert("f_pts".to_string(), FieldValue::Number(3.0));
    values.insert("f_flag".to_string(), FieldValue::Boolean(false));
    let named = named_field_values(&f.list(), Some(&values));
    assert_eq!(
        serde_json::to_string(&named).unwrap(),
        r#"{"Points":3,"Severity":"high","Area":["web"],"Flag":false}"#
    );
    // A choice whose option is gone and a list with no known option are left out.
    values.insert("f_sev".to_string(), text("gone"));
    values.insert("f_area".to_string(), list(&["gone"]));
    let named = named_field_values(&f.list(), Some(&values));
    assert_eq!(named.keys().collect::<Vec<_>>(), ["Points", "Flag"]);
    assert!(named_field_values(&f.list(), None).is_empty());
}

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------

struct Fx {
    ctx: ServiceContext,
}

async fn exec(ctx: &ServiceContext, sql: &str) {
    awm_db::query(awm_db::sqlx::AssertSqlSafe(sql))
        .execute(ctx.db.pool())
        .await
        .unwrap();
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    db.migrate().await.unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    for sql in [
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p1', 'one', 't', 't')",
        "INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES ('t1', 'p1', 'one', 't', 't'), ('t2', 'p1', 'two', 't', 't'), ('t3', 'p1', 'three', 't', 't')",
    ] {
        exec(&ctx, sql).await;
    }
    // The six fields (options as stored: a JSON list).
    for f in all_fields().list() {
        let opts = serde_json::to_string(&f.options).unwrap();
        awm_db::query(
            "INSERT INTO custom_fields (id, project_id, name, type, options, on_card, in_list, filterable, required, position, created_at, updated_at) \
             VALUES (?, 'p1', ?, ?, ?::jsonb, ?, ?, TRUE, FALSE, ?, 't', 't')",
        )
        .bind(&f.id)
        .bind(&f.name)
        .bind(type_str(f.field_type))
        .bind(opts)
        .bind(f.on_card)
        .bind(f.in_list)
        .bind(f.position)
        .execute(ctx.db.pool())
        .await
        .unwrap();
    }
    Fx { ctx }
}

impl Fx {
    async fn conn(&self) -> awm_db::Conn {
        self.ctx.db.pool().acquire().await.unwrap()
    }

    async fn rows(&self, task: &str) -> Vec<(String, Option<String>, Option<f64>, Option<String>)> {
        awm_db::query_as(
            "SELECT field_id, value_text, value_num, value_json::text FROM task_field_values WHERE task_id = ? ORDER BY field_id",
        )
        .bind(task)
        .fetch_all(self.ctx.db.pool())
        .await
        .unwrap()
    }

    /// Writes `values` (by field id) of a task through plan + apply.
    async fn put(&self, task: &str, input: Value) -> Vec<FieldChange> {
        let f = all_fields();
        let cat = FieldCatalog(f.list());
        let resolved = resolve_field_input(&cat, "p1", Some(&map(input)), None)
            .unwrap()
            .unwrap();
        let mut c = self.conn().await;
        let changes = plan_field_changes(&mut c, task, &resolved, false)
            .await
            .unwrap();
        apply_field_changes(&mut c, task, &changes, "ts")
            .await
            .unwrap();
        changes
    }

    /// Ids of the tasks matching `frag`, sorted.
    async fn matching(&self, frag: &SqlFrag) -> Vec<String> {
        let sql = format!("SELECT id FROM tasks WHERE {} ORDER BY id", frag.sql);
        let mut q = awm_db::query_scalar::<_, String>(awm_db::sqlx::AssertSqlSafe(sql));
        for b in &frag.binds {
            q = match b {
                Bind::Text(s) => q.bind(s.clone()),
                Bind::Num(n) => q.bind(*n),
            };
        }
        q.fetch_all(self.ctx.db.pool()).await.unwrap()
    }
}

// Ported from task-fields.test.ts "update MERGES: only named fields change, null / "" / [] clear; activity diff and undo data; no-op writes nothing"
#[tokio::test]
async fn plan_and_apply_merge_diff_and_skip_no_ops() {
    let f = fx().await;
    let all = all_fields();
    let changes = f
        .put(
            "t1",
            json!({"f_pts": 3, "f_sev": "o_low", "f_area": ["o_web"], "f_flag": true, "f_notes": "n"}),
        )
        .await;
    assert_eq!(changes.len(), 5);
    assert_eq!(f.rows("t1").await.len(), 5);
    // A second call with one changed and one equal value: only the changed field is a change, others untouched.
    let changes = f.put("t1", json!({"f_pts": 5, "f_sev": "o_low"})).await;
    assert_eq!(changes.len(), 1);
    assert_eq!(
        (
            changes[0].field.id.as_str(),
            changes[0].from.clone(),
            changes[0].to.clone()
        ),
        (
            "f_pts",
            Some(FieldValue::Number(3.0)),
            Some(FieldValue::Number(5.0))
        )
    );
    assert_eq!(f.rows("t1").await.len(), 5);
    // The `task.updated` `fields` payload: display form (option names), null = unset.
    let changes = f
        .put(
            "t1",
            json!({"f_sev": "o_high", "f_area": null, "f_due": "2030-05-06"}),
        )
        .await;
    assert_eq!(
        serde_json::to_string(&field_diff_payload(&changes)).unwrap(),
        r#"{"Area":{"from":["web"],"to":null},"Due":{"from":null,"to":"2030-05-06"},"Severity":{"from":"low","to":"high"}}"#
    );
    // Cleared fields lose their row.
    assert!(f.rows("t1").await.iter().all(|r| r.0 != all.area.id));
    // No-op: nothing planned.
    assert!(
        f.put("t1", json!({"f_sev": "o_high", "f_area": []}))
            .await
            .is_empty()
    );
}

// Ported from task-fields.test.ts "update / bulk: clearing a set required value is 409; other changes and fields made required later are fine"
#[tokio::test]
async fn clearing_a_set_required_value_is_a_conflict() {
    let f = fx().await;
    f.put("t1", json!({"f_sev": "o_low"})).await;
    let mut sev = all_fields().severity;
    sev.required = true;
    let cat = FieldCatalog(vec![sev]);
    let clear = resolve_field_input(&cat, "p1", Some(&map(json!({"f_sev": null}))), None)
        .unwrap()
        .unwrap();
    let mut c = f.conn().await;
    assert_eq!(
        plan_field_changes(&mut c, "t1", &clear, true)
            .await
            .unwrap_err(),
        AwmError::Conflict("Field Severity is required; it cannot be cleared".into())
    );
    // Clearing a value that is not set is no change, so no conflict; and without the flag it is allowed.
    assert!(
        plan_field_changes(&mut c, "t2", &clear, true)
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        plan_field_changes(&mut c, "t1", &clear, false)
            .await
            .unwrap()
            .len(),
        1
    );
}

// Ported from task-fields.test.ts "clone copies every value (archived fields included), without the required check"
#[tokio::test]
async fn copy_copies_every_value_row_archived_fields_included() {
    let f = fx().await;
    f.put(
        "t1",
        json!({"f_pts": 3, "f_area": ["o_api", "o_db"], "f_notes": "kept"}),
    )
    .await;
    exec(
        &f.ctx,
        "UPDATE custom_fields SET archived_at = 't' WHERE id = 'f_notes'",
    )
    .await;
    let mut c = f.conn().await;
    copy_field_values(&mut c, "t1", "t3", "later")
        .await
        .unwrap();
    drop(c);
    let (a, b) = (f.rows("t1").await, f.rows("t3").await);
    assert_eq!(a, b);
    assert_eq!(b.len(), 3);
    let stamp: String = awm_db::query_scalar(
        "SELECT DISTINCT updated_at FROM task_field_values WHERE task_id = 't3'",
    )
    .fetch_one(f.ctx.db.pool())
    .await
    .unwrap();
    assert_eq!(stamp, "later");
}

// Ported from task-fields.test.ts "lists carry only onCard / inList live fields, the detail every live field"
#[tokio::test]
async fn values_by_task_modes() {
    let f = fx().await;
    f.put(
        "t1",
        json!({"f_notes": "n", "f_pts": 1, "f_due": "2030-01-01", "f_sev": "o_low", "f_area": ["o_web"], "f_flag": true}),
    )
    .await;
    f.put("t2", json!({"f_pts": 2})).await;
    exec(
        &f.ctx,
        "UPDATE custom_fields SET archived_at = 't' WHERE id = 'f_due'",
    )
    .await;
    let scope = SqlFrag::and_all(vec![SqlFrag {
        sql: "tasks.project_id = ?".into(),
        binds: vec![Bind::Text("p1".into())],
    }])
    .unwrap();
    let mut c = f.conn().await;
    let ids = |m: &HashMap<String, BTreeMap<String, FieldValue>>, t: &str| -> Vec<String> {
        m.get(t)
            .map(|r| r.keys().cloned().collect())
            .unwrap_or_default()
    };
    let all = field_values_by_task(&mut c, &scope, ValuesMode::All)
        .await
        .unwrap();
    assert_eq!(
        ids(&all, "t1"),
        ["f_area", "f_flag", "f_notes", "f_pts", "f_sev"],
        "archived fields are not read"
    );
    let list = field_values_by_task(&mut c, &scope, ValuesMode::List)
        .await
        .unwrap();
    // Notes (inList), Severity (onCard) and every choice / boolean field; no Points / Due, no multi-choice Area.
    assert_eq!(ids(&list, "t1"), ["f_flag", "f_notes", "f_sev"]);
    assert!(!list.contains_key("t2"));
    let group = field_values_by_task(&mut c, &scope, ValuesMode::Group)
        .await
        .unwrap();
    assert_eq!(ids(&group, "t1"), ["f_flag", "f_sev"]);
    assert_eq!(all["t1"]["f_pts"], FieldValue::Number(1.0));
    assert_eq!(all["t1"]["f_flag"], FieldValue::Boolean(true));
}

fn clause(raw: Value) -> FieldFilterClause {
    serde_json::from_value(raw).unwrap()
}

// Ported from task-fields.test.ts "filters every type: none / any / options / bool (false matches unset) / ranges; unknown field; invalid expr 400"
#[tokio::test]
async fn filters_every_type() {
    let f = fx().await;
    let defs = all_fields().list();
    f.put(
        "t1",
        json!({"f_sev": "o_low", "f_area": ["o_api", "o_web"], "f_flag": true, "f_pts": 5, "f_due": "2030-03-01"}),
    )
    .await;
    f.put(
        "t2",
        json!({"f_sev": "o_high", "f_area": ["o_db"], "f_flag": false, "f_pts": 15, "f_due": "2030-06-01"}),
    )
    .await;
    let run = |c: Value| {
        let frag = field_filter_match(&[clause(c)], &defs).unwrap().unwrap();
        let f = &f;
        async move { f.matching(&frag).await }
    };
    assert_eq!(run(json!({"op": "none", "fieldId": "f_sev"})).await, ["t3"]);
    assert_eq!(
        run(json!({"op": "any", "fieldId": "f_sev"})).await,
        ["t1", "t2"]
    );
    assert_eq!(
        run(json!({"op": "in", "fieldId": "f_sev", "values": ["o_low", "o_x"]})).await,
        ["t1"]
    );
    assert_eq!(
        run(json!({"op": "in", "fieldId": "f_area", "values": ["o_web", "o_db"]})).await,
        ["t1", "t2"]
    );
    assert_eq!(
        run(json!({"op": "bool", "fieldId": "f_flag", "bool": true})).await,
        ["t1"]
    );
    // `false` also matches tasks without a value.
    assert_eq!(
        run(json!({"op": "bool", "fieldId": "f_flag", "bool": false})).await,
        ["t2", "t3"]
    );
    assert_eq!(
        run(json!({"op": "range", "fieldId": "f_pts", "min": "6"})).await,
        ["t2"]
    );
    assert_eq!(
        run(json!({"op": "range", "fieldId": "f_pts", "min": "5", "max": "15"})).await,
        ["t1", "t2"]
    );
    assert_eq!(
        run(json!({"op": "range", "fieldId": "f_due", "max": "2030-04-01"})).await,
        ["t1"]
    );
    // Several clauses are ANDed.
    let both = field_filter_match(
        &[
            clause(json!({"op": "any", "fieldId": "f_sev"})),
            clause(json!({"op": "bool", "fieldId": "f_flag", "bool": true})),
        ],
        &defs,
    )
    .unwrap()
    .unwrap();
    assert_eq!(f.matching(&both).await, ["t1"]);
    assert_eq!(field_filter_match(&[], &defs).unwrap(), None);
    // An unknown field matches nothing.
    assert!(
        run(json!({"op": "any", "fieldId": "nope"}))
            .await
            .is_empty()
    );

    let invalid = |c: Value| field_filter_match(&[clause(c)], &defs).unwrap_err();
    assert_eq!(
        invalid(json!({"op": "in", "fieldId": "f_pts", "values": ["x"]})),
        AwmError::InvalidInput(
            "fields filter on Points (number): option ids is not valid for this type".into()
        )
    );
    assert_eq!(
        invalid(json!({"op": "bool", "fieldId": "f_pts", "bool": true})),
        AwmError::InvalidInput(
            "fields filter on Points (number): true is not valid for this type".into()
        )
    );
    assert_eq!(
        invalid(json!({"op": "range", "fieldId": "f_sev", "min": "1"})),
        AwmError::InvalidInput(
            "fields filter on Severity (choice): a range is not valid for this type".into()
        )
    );
    assert_eq!(
        invalid(json!({"op": "range", "fieldId": "f_pts", "min": "abc"})),
        AwmError::InvalidInput("fields filter on Points (number): \"abc\" is not a number".into())
    );
    assert_eq!(
        invalid(json!({"op": "range", "fieldId": "f_due", "min": "2030-13-01"})),
        AwmError::InvalidInput(
            "fields filter on Due (date): \"2030-13-01\" is not a date YYYY-MM-DD".into()
        )
    );
}

// Ported from task-fields.test.ts "q matches values of live text fields only"
#[tokio::test]
async fn q_matches_values_of_live_text_fields_only() {
    let f = fx().await;
    f.put(
        "t1",
        json!({"f_notes": "Needs 100% review", "f_sev": "o_low"}),
    )
    .await;
    f.put("t2", json!({"f_notes": "plain"})).await;
    let frag = text_field_term_match("%needs%");
    assert_eq!(f.matching(&frag).await, ["t1"]);
    // Escaped wildcard: `100\%` matches the literal percent sign only.
    assert_eq!(f.matching(&text_field_term_match("%100\\%%")).await, ["t1"]);
    assert!(
        f.matching(&text_field_term_match("%o\\_low%"))
            .await
            .is_empty(),
        "choice values are not text"
    );
    exec(
        &f.ctx,
        "UPDATE custom_fields SET archived_at = 't' WHERE id = 'f_notes'",
    )
    .await;
    assert!(f.matching(&frag).await.is_empty());
}

// Ported from task-fields.test.ts "orders per type ascending, values first (text NOCASE, choice by option order, false < true), then board order" (the key expression)
#[tokio::test]
async fn sort_keys_order_per_type() {
    let f = fx().await;
    let all = all_fields();
    f.put("t1", json!({"f_notes": "banana", "f_sev": "o_high", "f_pts": 10, "f_flag": true, "f_due": "2030-02-01"})).await;
    f.put("t2", json!({"f_notes": "Apple", "f_sev": "o_low", "f_pts": 9, "f_flag": false, "f_due": "2030-01-01"})).await;
    // t3 has no values: NULL keys sort first ascending in SQLite, the list ticket puts them last.
    let order = |fld: &CustomField| {
        let key = field_sort_key(fld);
        let f = &f;
        async move {
            // The product's text key: `lower(expr)` orders as the NOCASE column does, on both databases.
            let k = if key.collate {
                format!("lower({})", key.expr.sql)
            } else {
                key.expr.sql.clone()
            };
            let sql = format!("SELECT id FROM tasks WHERE {k} IS NOT NULL ORDER BY {k}, id");
            let mut q = awm_db::query_scalar::<_, String>(awm_db::sqlx::AssertSqlSafe(sql));
            for _ in 0..2 {
                for b in &key.expr.binds {
                    q = match b {
                        Bind::Text(s) => q.bind(s.clone()),
                        Bind::Num(n) => q.bind(*n),
                    };
                }
            }
            (
                q.fetch_all(f.ctx.db.pool()).await.unwrap(),
                key.cursor_value,
                key.collate,
            )
        }
    };
    assert_eq!(
        order(&all.notes).await,
        (
            vec!["t2".to_string(), "t1".to_string()],
            CursorValue::Text,
            true
        )
    );
    assert_eq!(
        order(&all.points).await,
        (
            vec!["t2".to_string(), "t1".to_string()],
            CursorValue::Number,
            false
        )
    );
    assert_eq!(order(&all.due).await.0, ["t2", "t1"]);
    assert_eq!(order(&all.due).await.1, CursorValue::Text);
    // Choice: by option position (low = 0, high = 1).
    assert_eq!(
        order(&all.severity).await,
        (
            vec!["t2".to_string(), "t1".to_string()],
            CursorValue::Number,
            false
        )
    );
    // false < true.
    assert_eq!(order(&all.flag).await.0, ["t2", "t1"]);
    // A choice field without options has a NULL key.
    let none = field_sort_key(&field("f_x", "X", FieldType::Choice, &[]));
    assert_eq!(none.expr.sql, "NULL");
}
