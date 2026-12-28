//! Golden: the Node import of `golden/record-project-import.mjs`. Every case runs through the Rust service on a board
//! seeded the same way (agent `importer`, label `backend` blue, milestone `v1.0`), and the result, the written rows and
//! the event types must equal what the Node service produced, after the same id / timestamp normalisation.

use super::*;
use awm_db::sqlx::AssertSqlSafe;
use regex::Regex;
use serde_json::Map;
use std::collections::HashSet;
use std::sync::{Arc, Mutex};

const TABLES: [&str; 16] = [
    "app_types",
    "milestones",
    "labels",
    "sprints",
    "custom_fields",
    "tasks",
    "subtasks",
    "task_labels",
    "task_dependencies",
    "task_relations",
    "task_comments",
    "task_criteria",
    "note_entries",
    "task_documents",
    "task_field_values",
    "activity",
];
const SUBSTRING_COLS: [&str; 8] = [
    "summary",
    "dod_check",
    "gate_check",
    "payload",
    "options",
    "value_text",
    "value_json",
    "completed_stats",
];
const EMBEDDED: &str = r#""(id|agentId)":"([A-Za-z0-9_-]{12})""#;
const ISO: &str = r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z";

type Dumped = Vec<(Vec<String>, Vec<Vec<Value>>)>;

/// `(columns, rows)` of every table, in insertion order. JSON columns as text, booleans as 0 / 1, like the recording.
async fn dump(ctx: &ServiceContext) -> Dumped {
    let pool = ctx.db.pool();
    let mut out = Vec::new();
    let with_rowid: Vec<String> = awm_db::query_scalar(
        "SELECT table_name::text FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'rowid'",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    for t in TABLES {
        let cols: Vec<String> = awm_db::query_scalar(
            "SELECT column_name::text FROM information_schema.columns WHERE table_schema = 'public' \
             AND table_name = ? AND column_name <> 'rowid' ORDER BY ordinal_position",
        )
        .bind(t)
        .fetch_all(pool)
        .await
        .unwrap();
        // An archived field is written twice, which moves its row; the other tables without a rowid are only inserted into.
        let order = match t {
            "custom_fields" => "position",
            _ if with_rowid.iter().any(|x| x == t) => "rowid",
            _ => "ctid",
        };
        let q = format!("SELECT to_jsonb(x)::text FROM {t} x ORDER BY {order}");
        let rows: Vec<String> = awm_db::query_scalar(AssertSqlSafe(q))
            .fetch_all(pool)
            .await
            .unwrap();
        let rows = rows
            .iter()
            .map(|r| {
                let mut row: Map<String, Value> = serde_json::from_str(r).unwrap();
                cols.iter()
                    .map(|c| match row.remove(c).unwrap() {
                        Value::Bool(b) => json!(i64::from(b)),
                        v @ (Value::Array(_) | Value::Object(_)) => json!(v.to_string()),
                        v => v,
                    })
                    .collect()
            })
            .collect();
        out.push((cols, rows));
    }
    out
}

/// The JSON texts of a row as values: `jsonb` does not keep the order of object keys.
fn parsed(mut row: Value) -> Value {
    for c in SUBSTRING_COLS {
        if let Some(Value::String(s)) = row.get(c)
            && let Ok(v) = serde_json::from_str::<Value>(s)
        {
            row[c] = v;
        }
    }
    row
}

/// Floats with an integral value are integers (JS has one number type).
fn canon(v: Value) -> Value {
    match v {
        Value::Number(n) => match n.as_f64() {
            Some(f) if n.is_f64() && f.fract() == 0.0 && f.abs() < 9e15 => json!(f as i64),
            _ => Value::Number(n),
        },
        Value::Array(a) => Value::Array(a.into_iter().map(canon).collect()),
        Value::Object(m) => Value::Object(m.into_iter().map(|(k, v)| (k, canon(v))).collect()),
        v => v,
    }
}

fn leaf(v: &Value, f: &dyn Fn(&str) -> String) -> Value {
    match v {
        Value::String(s) => Value::String(f(s)),
        Value::Array(a) => Value::Array(a.iter().map(|x| leaf(x, f)).collect()),
        Value::Object(m) => Value::Object(m.iter().map(|(k, x)| (k.clone(), leaf(x, f))).collect()),
        v => v.clone(),
    }
}

/// Paths where two values differ (so a failure names the field, not the whole object).
fn diff(path: &str, a: &Value, b: &Value, out: &mut Vec<String>) {
    match (a, b) {
        (Value::Object(x), Value::Object(y)) => {
            for k in x.keys().chain(y.keys().filter(|k| !x.contains_key(*k))) {
                diff(
                    &format!("{path}.{k}"),
                    x.get(k).unwrap_or(&Value::Null),
                    y.get(k).unwrap_or(&Value::Null),
                    out,
                );
            }
        }
        (Value::Array(x), Value::Array(y)) if x.len() == y.len() => {
            for (i, (p, q)) in x.iter().zip(y).enumerate() {
                diff(&format!("{path}[{i}]"), p, q, out);
            }
        }
        _ if a != b => out.push(format!("{path}: rust {a} / node {b}")),
        _ => {}
    }
}

fn is_id(c: &str) -> bool {
    c == "id" || c.ends_with("_id")
}

/// The port of `normalise` of the recorder: ids -> `#<n>` by first appearance, timestamps -> `T` unless the file has them.
fn normalise(dumped: &Dumped, result: &Value, keep: &HashSet<String>) -> (Value, Value) {
    let iso = Regex::new(ISO).unwrap();
    let mut ids: Vec<(String, String)> = Vec::new();
    fn note(ids: &mut Vec<(String, String)>, v: &str) {
        if !v.is_empty() && !ids.iter().any(|(k, _)| k == v) {
            let n = ids.len() + 1;
            ids.push((v.to_string(), format!("#{n}")));
        }
    }
    for (cols, rows) in dumped {
        for r in rows {
            for (c, v) in cols.iter().zip(r) {
                let Value::String(s) = v else { continue };
                if is_id(c) {
                    note(&mut ids, s);
                }
                if c == "options" {
                    for o in serde_json::from_str::<Vec<Value>>(s).unwrap() {
                        if let Some(id) = o["id"].as_str() {
                            note(&mut ids, id);
                        }
                    }
                }
            }
        }
    }
    // The importer defaults dates to today (+13 days for a sprint end): pinned like the recorder does, in UTC like the importer.
    let day = |n: i64| {
        (chrono::Utc::now() + chrono::Duration::days(n))
            .format("%Y-%m-%d")
            .to_string()
    };
    let time = |s: &str| {
        let s = iso
            .replace_all(s, |m: &regex::Captures| {
                if keep.contains(&m[0]) {
                    m[0].to_string()
                } else {
                    "T".to_string()
                }
            })
            .into_owned();
        [0, 13, 14, 27]
            .iter()
            .fold(s, |r, n| r.replace(&day(*n), &format!("D{n}")))
    };
    let embedded = Regex::new(EMBEDDED).unwrap();
    let mut tables = Map::new();
    for (t, (cols, rows)) in TABLES.iter().zip(dumped) {
        let mut out_rows: Vec<Value> = Vec::new();
        for r in rows {
            let mut m = Map::new();
            for (c, v) in cols.iter().zip(r) {
                let v = match v {
                    Value::String(s) => match ids.iter().find(|(k, _)| k == s) {
                        Some((_, n)) if is_id(c) => Value::String(n.clone()),
                        _ => {
                            let mut s = s.clone();
                            if SUBSTRING_COLS.contains(&c.as_str()) {
                                for (k, n) in &ids {
                                    s = s.replace(k.as_str(), n);
                                }
                                let mut out = String::new();
                                let mut last = 0;
                                for cap in embedded.captures_iter(&s.clone()) {
                                    let whole = cap.get(0).unwrap();
                                    note(&mut ids, &cap[2]);
                                    let n =
                                        ids.iter().find(|(k, _)| k == &cap[2]).unwrap().1.clone();
                                    out.push_str(&s[last..whole.start()]);
                                    out.push_str(&format!("\"{}\":\"{n}\"", &cap[1]));
                                    last = whole.end();
                                }
                                out.push_str(&s[last..]);
                                s = out;
                            }
                            Value::String(time(&s))
                        }
                    },
                    v => v.clone(),
                };
                m.insert(c.clone(), v);
            }
            out_rows.push(canon(Value::Object(m)));
        }
        tables.insert(t.to_string(), Value::Array(out_rows));
    }
    let lookup = |s: &str| ids.iter().find(|(k, _)| k == s).map(|(_, n)| n.clone());
    let res = leaf(result, &|s| lookup(s).unwrap_or_else(|| time(s)));
    (Value::Object(tables), canon(res))
}

#[tokio::test]
async fn matches_the_node_import() {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/golden/project-import/cases.json"
    );
    let cases: Vec<Value> = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    assert!(!cases.is_empty());
    let iso = Regex::new(ISO).unwrap();
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let content = case["content"].as_str().unwrap().to_string();
        let (ctx, svc) = open().await;
        let reg = svc
            .get::<AgentsService>()
            .register(
                serde_json::from_value(json!({"name": "importer", "project": "target"})).unwrap(),
                Default::default(),
            )
            .await
            .unwrap();
        let actor = Actor::agent(reg.agent.id.clone());
        let pid = reg.project.id.clone();
        svc.get::<crate::services::labels::LabelsService>()
            .create(
                &pid,
                serde_json::from_value(json!({"name": "backend", "color": "blue"})).unwrap(),
                &Actor::default(),
            )
            .await
            .unwrap();
        svc.get::<crate::services::milestones::MilestonesService>()
            .create(
                &pid,
                serde_json::from_value(json!({"name": "v1.0", "description": "old"})).unwrap(),
                &Actor::default(),
            )
            .await
            .unwrap();
        let events: Arc<Mutex<Vec<String>>> = Arc::default();
        let sink = events.clone();
        let _sub = ctx.subscribe(move |e| {
            let t = serde_json::to_value(e.r#type).unwrap();
            sink.lock().unwrap().push(t.as_str().unwrap().to_string());
        });
        let request: ImportRequest = serde_json::from_value(json!({
            "source": case["source"], "content": content,
            "dryRun": case["dryRun"], "options": case["options"],
        }))
        .unwrap();
        let out = svc
            .get::<ProjectImportService>()
            .run(&pid, &request, &actor)
            .await;
        let (result, error) = match out {
            Ok(r) => (serde_json::to_value(r).unwrap(), Value::Null),
            Err(e) => (Value::Null, json!(e.to_string())),
        };
        let keep: HashSet<String> = iso
            .find_iter(&content)
            .map(|m| m.as_str().to_string())
            .collect();
        let (tables, result) = normalise(&dump(&ctx).await, &result, &keep);
        if case["error"].is_null() {
            assert!(error.is_null(), "{name}: unexpected error {error}");
        } else {
            assert_eq!(error, case["error"]["message"], "{name}: error");
        }
        let mut d = Vec::new();
        diff("result", &result, &canon(case["result"].clone()), &mut d);
        assert!(d.is_empty(), "{name}: {}", d.join("\n"));
        for t in TABLES {
            // Deviation: the field values of one task are written in sorted key order (the Rust
            // `CreateTaskFields.fields` is a BTreeMap), Node writes them in file order: compare as sets.
            let sorted = |v: &Value| {
                let mut a: Vec<Value> = v.as_array().unwrap().iter().cloned().map(parsed).collect();
                if t == "task_field_values" {
                    a.sort_by_key(|x| x.to_string());
                }
                a
            };
            assert_eq!(
                sorted(&tables[t]),
                sorted(&canon(case["tables"][t].clone())),
                "{name}: table {t}"
            );
        }
        let mut got = events.lock().unwrap().clone();
        got.sort();
        got.dedup();
        let mut want: Vec<String> = case["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_string())
            .collect();
        want.sort();
        want.dedup();
        assert_eq!(got, want, "{name}: events");
    }
}
