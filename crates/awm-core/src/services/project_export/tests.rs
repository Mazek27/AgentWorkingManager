//! Ported from `services/project-export.test.ts` (plus `export-schema.test.ts`, which is a test of the `awm-shared`
//! schemas). The Node tests build their board through the services; here the fixture is the Node-recorded seed
//! `golden/project-export/seed.json` (the rows `record-project-export.mjs` dumped after building a board with the
//! Node services) and small raw-SQL boards. The byte-for-byte proof is `matches_the_node_goldens`: every export
//! variant the recorder wrote must be reproduced exactly.

use super::json::{js_number_string, to_pretty};
use super::*;
use crate::events::EventBus;
use crate::services::csv::{parse_csv, unguard_cell};
use awm_db::Db;
use awm_shared::model_d::ServerEvent;
use std::path::PathBuf;

const GOLDEN: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/golden/project-export");

fn golden_text(name: &str) -> String {
    std::fs::read_to_string(PathBuf::from(GOLDEN).join(name))
        .unwrap_or_else(|e| panic!("{name}: {e}"))
}

fn golden_json(name: &str) -> Value {
    serde_json::from_str(&golden_text(name)).unwrap()
}

struct Fx {
    svc: ProjectExportService,
    /// `ids` of the seed: `project` (the full board), `big` (405 tasks), `empty`.
    ids: Value,
}

async fn exec(ctx: &ServiceContext, sql: &str) {
    awm_db::query(awm_db::sqlx::AssertSqlSafe(sql.to_string()))
        .execute(ctx.db.pool())
        .await
        .unwrap_or_else(|e| panic!("{sql}: {e}"));
}

/// An empty migrated database and the export service on it.
async fn open() -> (ServiceContext, ProjectExportService) {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    db.migrate().await.unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    // The seed is not in foreign key order.
    let off = if crate::on_pg() {
        "DO $$ DECLARE t text; BEGIN FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' \
         LOOP EXECUTE format('ALTER TABLE %I DISABLE TRIGGER ALL', t); END LOOP; END $$"
    } else {
        "PRAGMA foreign_keys = OFF"
    };
    exec(&ctx, off).await;
    let mut svc = ProjectExportService::build(&Services::new(ctx.clone()));
    svc.generator_version = golden_json("meta.json")["serverVersion"]
        .as_str()
        .unwrap()
        .to_string();
    (ctx, svc)
}

/// Inserts the recorded rows verbatim, table by table in the recorded (rowid) order.
async fn seeded() -> Fx {
    let (ctx, svc) = open().await;
    let seed = golden_json("seed.json");
    for table in seed["tables"].as_array().unwrap() {
        let name = table["name"].as_str().unwrap();
        for row in table["rows"].as_array().unwrap() {
            let row = row.as_object().unwrap();
            let cols: Vec<&str> = row.keys().map(String::as_str).collect();
            // PostgreSQL gets quoted literals, which take the type of their column; bound text does not.
            let values: Vec<String> = row
                .values()
                .map(|v| match v {
                    _ if !crate::on_pg() => "?".to_string(),
                    Value::Null => "NULL".to_string(),
                    Value::String(s) => format!("'{}'", s.replace('\'', "''")),
                    other => format!("'{}'", other.to_string().replace('\'', "''")),
                })
                .collect();
            let sql = format!(
                "INSERT INTO {name} ({}) VALUES ({})",
                cols.join(", "),
                values.join(", ")
            );
            let mut q = awm_db::query(awm_db::sqlx::AssertSqlSafe(sql));
            for v in row.values().filter(|_| !crate::on_pg()) {
                q = match v {
                    Value::Null => q.bind(None::<String>),
                    Value::String(s) => q.bind(s.clone()),
                    Value::Bool(b) => q.bind(i64::from(*b)),
                    Value::Number(n) => match n.as_i64() {
                        Some(i) => q.bind(i),
                        None => q.bind(n.as_f64().unwrap()),
                    },
                    other => q.bind(other.to_string()),
                };
            }
            q.execute(ctx.db.pool())
                .await
                .unwrap_or_else(|e| panic!("insert into {name}: {e}"));
        }
    }
    Fx {
        svc,
        ids: seed["ids"].clone(),
    }
}

fn opts(scope: ExportScope, include_archived: bool, documents: bool) -> ProjectExportOptions {
    ProjectExportOptions {
        scope,
        include_archived,
        documents,
    }
}

impl Fx {
    fn main(&self) -> &str {
        self.ids["project"].as_str().unwrap()
    }

    async fn render(
        &self,
        project: &str,
        format: ExportTaskFormat,
        o: &ProjectExportOptions,
    ) -> String {
        self.svc
            .render(project, format, o, Some(1_767_323_045_678))
            .await
            .unwrap()
    }

    async fn json(&self, project: &str, o: &ProjectExportOptions) -> Value {
        serde_json::from_str(&self.render(project, ExportTaskFormat::Json, o).await).unwrap()
    }

    async fn main_json(&self) -> Value {
        self.json(self.main(), &ProjectExportOptions::default())
            .await
    }

    async fn csv(&self, project: &str, o: &ProjectExportOptions) -> Vec<Vec<String>> {
        parse_csv(
            &self.render(project, ExportTaskFormat::Csv, o).await,
            Some(CsvDelimiter::Comma),
        )
    }
}

fn task<'a>(env: &'a Value, title: &str) -> &'a Value {
    env["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["title"] == title)
        .unwrap_or_else(|| panic!("no task {title}"))
}

fn titles(env: &Value) -> Vec<String> {
    let mut t: Vec<String> = env["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["title"].as_str().unwrap().to_string())
        .collect();
    t.sort();
    t
}

fn keys(v: &Value) -> Vec<String> {
    v.as_object().unwrap().keys().cloned().collect()
}

/// A CSV cell read the way the importer reads it (nanoid ids may start with `-`, which the guard prefixes with `'`).
fn col(row: &[String], name: &str) -> String {
    let i = EXPORT_CSV_COLUMNS.iter().position(|c| *c == name).unwrap();
    unguard_cell(row.get(i).map_or("", String::as_str))
}

fn assert_same(name: &str, got: &str, want: &str) {
    if got == want {
        return;
    }
    let at = got
        .bytes()
        .zip(want.bytes())
        .position(|(a, b)| a != b)
        .unwrap_or(got.len().min(want.len()));
    let from = at.saturating_sub(80);
    let cut = |s: &str| {
        String::from_utf8_lossy(&s.as_bytes()[from.min(s.len())..(at + 80).min(s.len())])
            .to_string()
    };
    panic!(
        "{name}: differs from the Node golden at byte {at} (got {} bytes, want {})\n got: {:?}\nwant: {:?}",
        got.len(),
        want.len(),
        cut(got),
        cut(want)
    );
}

// ---------------------------------------------------------------------------
// The proof: byte-for-byte equal to Node
// ---------------------------------------------------------------------------

#[tokio::test]
async fn matches_the_node_goldens() {
    let fx = seeded().await;
    let meta = golden_json("meta.json");
    let now = meta["nowMs"].as_i64().unwrap();
    let mut n = 0;
    for (name, c) in meta["cases"].as_object().unwrap() {
        let project = match c["project"].as_str().unwrap() {
            "main" => fx.ids["project"].as_str().unwrap(),
            "big" => fx.ids["big"].as_str().unwrap(),
            _ => fx.ids["empty"].as_str().unwrap(),
        };
        let o = ProjectExportOptions {
            scope: serde_json::from_value(c["opts"]["scope"].clone()).unwrap_or_default(),
            include_archived: c["opts"]["includeArchived"].as_bool().unwrap_or(true),
            documents: c["opts"]["documents"].as_bool().unwrap_or(false),
        };
        let format = if c["format"] == "csv" {
            ExportTaskFormat::Csv
        } else {
            ExportTaskFormat::Json
        };
        let got = fx.svc.render(project, format, &o, Some(now)).await.unwrap();
        assert_same(name, &got, &golden_text(c["file"].as_str().unwrap()));
        n += 1;
    }
    assert_eq!(n, 10);
}

#[tokio::test]
async fn csv_with_every_delimiter_matches_node() {
    let fx = seeded().await;
    let comma = fx
        .render(
            fx.main(),
            ExportTaskFormat::Csv,
            &ProjectExportOptions::default(),
        )
        .await;
    let rows = parse_csv(&comma, Some(CsvDelimiter::Comma));
    assert_same(
        "csv-all.semicolon.csv",
        &stringify_csv(&rows, CsvDelimiter::Semicolon),
        &golden_text("csv-all.semicolon.csv"),
    );
    assert_same(
        "csv-all.tab.csv",
        &stringify_csv(&rows, CsvDelimiter::Tab),
        &golden_text("csv-all.tab.csv"),
    );
}

// ---------------------------------------------------------------------------
// Ported cases
// ---------------------------------------------------------------------------

// Ported from project-export.test.ts "exports the envelope with counts, labels, milestones and generator"
#[tokio::test]
async fn exports_the_envelope() {
    let fx = seeded().await;
    let env = fx.main_json().await;
    assert_eq!(env["format"], "awm-export");
    assert_eq!(env["version"], 1);
    assert_eq!(env["generator"]["name"], "awm");
    assert!(env["generator"]["protocolVersion"].as_i64().unwrap() > 0);
    assert_eq!(env["project"]["id"], fx.ids["project"]);
    assert_eq!(env["project"]["name"], "demo");
    assert_eq!(env["scope"], "all");
    assert_eq!(env["includeArchived"], true);
    assert_eq!(env["counts"], json!({"tasks": 9, "subtasks": 5}));
    let labels: Vec<&str> = env["labels"]
        .as_array()
        .unwrap()
        .iter()
        .map(|l| l["name"].as_str().unwrap())
        .collect();
    assert_eq!(labels, ["a,b;\"c\"", "bug", "ui"]);
    assert_eq!(env["milestones"][0]["name"], "v1");
    assert_eq!(env["milestones"][0]["dueDate"], "2026-12-01");
    assert_eq!(env["milestones"][0]["appType"], "Web");
    assert_eq!(
        env["milestones"][1],
        json!({"name": "Zażółć 日本語", "description": null, "dueDate": null})
    );
    assert_eq!(env["appTypes"].as_array().unwrap().len(), 2);
    assert_eq!(env["tasks"].as_array().unwrap().len(), 9);
}

// Ported from project-export.test.ts "applies scope and the archived flag; the trash is never exported"
#[tokio::test]
async fn applies_scope_and_archived_flag_and_skips_the_trash() {
    let fx = seeded().await;
    let all = fx.main_json().await;
    assert!(!titles(&all).contains(&"D trashed".to_string()));
    assert_eq!(task(&all, "C archived")["archived"], true);
    let open = fx
        .json(fx.main(), &opts(ExportScope::Open, true, false))
        .await;
    assert!(
        titles(&open)
            .iter()
            .all(|t| t != "A open" && t != "B done" && t != "C archived")
    );
    assert_eq!(open["tasks"].as_array().unwrap().len(), 6);
    let done = fx
        .json(fx.main(), &opts(ExportScope::Done, true, false))
        .await;
    assert_eq!(titles(&done), ["A open", "B done", "C archived"]);
    let live = fx
        .json(fx.main(), &opts(ExportScope::All, false, false))
        .await;
    assert_eq!(live["includeArchived"], false);
    assert!(!titles(&live).contains(&"C archived".to_string()));
    assert_eq!(live["tasks"].as_array().unwrap().len(), 8);
}

// Ported from project-export.test.ts "drops blockedBy edges that leave the scope and keeps the ones inside"
#[tokio::test]
async fn drops_blocked_by_edges_that_leave_the_scope() {
    let (ctx, svc) = open().await;
    exec(
        &ctx,
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p', 'p', 't', 't')",
    )
    .await;
    exec(&ctx, "INSERT INTO tasks (id, project_id, title, status, position, created_at, updated_at) VALUES \
        ('x', 'p', 'X', 'todo', 1, 't', 't'), ('y', 'p', 'Y', 'done', 2, 't', 't')").await;
    exec(&ctx, "INSERT INTO task_dependencies (task_id, depends_on_task_id, created_at) VALUES ('x', 'y', 't')").await;
    let get = |o: ProjectExportOptions| {
        let svc = svc.clone();
        async move {
            let s = svc
                .render("p", ExportTaskFormat::Json, &o, Some(0))
                .await
                .unwrap();
            serde_json::from_str::<Value>(&s).unwrap()
        }
    };
    assert_eq!(
        task(&get(ProjectExportOptions::default()).await, "X")["blockedBy"],
        json!(["y"])
    );
    assert_eq!(
        task(&get(opts(ExportScope::Open, true, false)).await, "X")["blockedBy"],
        json!([])
    );
}

// Ported from project-export.test.ts "exports labels, milestone, estimate, subtasks, notes, note entries, links, handoff and completedAt"
#[tokio::test]
async fn exports_the_task_detail() {
    let fx = seeded().await;
    let env = fx.main_json().await;
    let a = task(&env, "A open");
    assert_eq!(a["priority"], "p2");
    assert_eq!(a["estimate"], "M");
    assert_eq!(a["archived"], false);
    assert_eq!(a["labels"], json!(["a,b;\"c\"", "bug", "ui"]));
    assert_eq!(a["milestone"], "v1");
    assert_eq!(
        a["summary"],
        json!({"changed": "did it, \"really\"", "remaining": "nothing\nelse"})
    );
    assert_eq!(a["links"]["files"], json!(["a.ts", "b;c.ts"]));
    assert_eq!(a["links"]["prs"], json!(["https://github.com/o/r/pull/1"]));
    assert!(a["completedAt"].is_string());
    assert_eq!(task(&env, "C archived")["estimate"], 45);
    let subs = a["subtasks"].as_array().unwrap();
    assert_eq!(
        subs[0],
        json!({"title": "one", "status": "done", "estimate": "S", "model": "sonnet", "notes": "sub notes",
               "files": ["src/x.ts"], "commits": ["abcdef1"]})
    );
    assert_eq!(subs[1]["status"], "in_progress");
    assert_eq!(subs[1]["estimate"], Value::Null);
    assert_eq!(subs[1]["model"], Value::Null);
    let entries = a["noteEntries"].as_array().unwrap();
    let entry = |body: &str| entries.iter().find(|e| e["body"] == body).unwrap();
    assert_eq!(entry("task entry")["author"], "alice");
    assert!(entry("task entry").get("subtaskIndex").is_none());
    assert_eq!(entry("sub entry, \"q\"")["subtaskIndex"], 1);
    assert_eq!(entry("by user")["author"], Value::Null);
}

// Ported from project-export.test.ts "leaves out trashed subtasks and their entries; counts match"
#[tokio::test]
async fn leaves_out_trashed_subtasks_and_their_entries() {
    let fx = seeded().await;
    let env = fx.main_json().await;
    assert_eq!(env["counts"]["subtasks"], 5);
    let a = task(&env, "A open");
    let titles: Vec<&str> = a["subtasks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["title"].as_str().unwrap())
        .collect();
    assert_eq!(titles, ["one", "two", "three", "four", "five;semi"]);
    assert!(
        !a["noteEntries"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["body"] == "gone entry")
    );
}

// Ported from project-export.test.ts "exports comments oldest first, without deleted ones; [] when none"
#[tokio::test]
async fn exports_live_comments_oldest_first() {
    let fx = seeded().await;
    let env = fx.main_json().await;
    let bodies: Vec<&str> = task(&env, "A open")["comments"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["body"].as_str().unwrap())
        .collect();
    assert_eq!(bodies, ["first", "last, \"q\"\nnl"]);
    assert_eq!(task(&env, "A open")["comments"][0]["author"], "alice");
    assert_eq!(task(&env, "B done")["comments"], json!([]));
}

// Ported from project-export.test.ts "documents only with the flag"
#[tokio::test]
async fn documents_only_with_the_flag() {
    let fx = seeded().await;
    assert!(
        task(&fx.main_json().await, "A open")
            .get("documents")
            .is_none()
    );
    let with = fx
        .json(fx.main(), &opts(ExportScope::All, true, true))
        .await;
    assert_eq!(
        task(&with, "A open")["documents"],
        json!([{"name": "spec.md", "content": "v2, \"x\"\nline"}])
    );
    assert_eq!(
        task(&with, "B done")["documents"],
        json!([{"name": "a.txt", "content": "only"}])
    );
    assert_eq!(task(&with, "C archived")["documents"], json!([]));
}

// Ported from project-export.test.ts "has a stable key order"
#[tokio::test]
async fn has_a_stable_key_order() {
    let fx = seeded().await;
    let (empty, big) = (
        fx.ids["empty"].as_str().unwrap(),
        fx.ids["big"].as_str().unwrap(),
    );
    let text = fx
        .render(
            empty,
            ExportTaskFormat::Json,
            &ProjectExportOptions::default(),
        )
        .await;
    let parsed: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(
        keys(&parsed),
        [
            "format",
            "version",
            "exportedAt",
            "generator",
            "project",
            "scope",
            "includeArchived",
            "counts",
            "labels",
            "milestones",
            "relations",
            "tasks"
        ]
    );
    let big = fx.json(big, &ProjectExportOptions::default()).await;
    assert_eq!(
        keys(&big["tasks"][0]),
        [
            "ref",
            "key",
            "title",
            "description",
            "status",
            "priority",
            "estimate",
            "archived",
            "labels",
            "milestone",
            "blockedBy",
            "parentRef",
            "dueDate",
            "position",
            "createdAt",
            "updatedAt",
            "completedAt",
            "assignee",
            "notes",
            "noteEntries",
            "comments",
            "summary",
            "links",
            "externalRef",
            "subtasks",
            "criteria"
        ]
    );
    // Same bytes twice (only `exportedAt` may differ for another clock).
    assert_eq!(
        text,
        fx.render(
            empty,
            ExportTaskFormat::Json,
            &ProjectExportOptions::default()
        )
        .await
    );
    // Appended keys: customFields, sprints, appTypes right before `tasks`.
    let env = fx.main_json().await;
    let k = keys(&env);
    assert_eq!(
        k[k.len() - 4..].to_vec(),
        ["customFields", "sprints", "appTypes", "tasks"]
    );
    assert_eq!(
        k.iter().position(|x| x == "customFields"),
        k.iter().position(|x| x == "relations").map(|i| i + 1)
    );
    let tk = keys(task(&env, "A open"));
    assert_eq!(
        tk[tk.len() - 4..].to_vec(),
        ["criteria", "fields", "sprint", "appType"]
    );
}

// Ported from project-export.test.ts "exports key, parentRef (null out of scope), dueDate and relations among exported tasks"
#[tokio::test]
async fn exports_key_parent_due_date_and_relations() {
    let fx = seeded().await;
    let env = fx.main_json().await;
    assert_eq!(env["project"]["key"], "DEM");
    let a = task(&env, "A open");
    let kid = task(&env, "Kid of A");
    assert_eq!(kid["parentRef"], a["ref"]);
    assert_eq!(a["dueDate"], "2026-11-05");
    assert!(kid["key"].as_str().unwrap().starts_with("DEM-"));
    assert_eq!(a["parentRef"], Value::Null);
    assert_eq!(kid["assignee"], "bob");
    assert_eq!(
        env["relations"],
        json!([
            {"from": kid["ref"], "to": task(&env, "B done")["ref"], "kind": "duplicates"},
            {"from": a["ref"], "to": task(&env, "C archived")["ref"], "kind": "relates"},
        ])
    );
    // Out of scope: the parent (done) is not in an `open` export, nor are the relation targets.
    let open = fx
        .json(fx.main(), &opts(ExportScope::Open, true, false))
        .await;
    assert_eq!(task(&open, "Kid of A")["parentRef"], Value::Null);
    assert_eq!(open["relations"], json!([]));
    let rows = fx.csv(fx.main(), &ProjectExportOptions::default()).await;
    let rk = rows
        .iter()
        .find(|r| col(r, "ref") == kid["ref"].as_str().unwrap())
        .unwrap();
    assert_eq!(col(rk, "parent"), a["ref"].as_str().unwrap());
    assert_eq!(col(rk, "key"), kid["key"].as_str().unwrap());
    let ra = rows
        .iter()
        .find(|r| col(r, "ref") == a["ref"].as_str().unwrap())
        .unwrap();
    assert_eq!(col(ra, "due_date"), "2026-11-05");
}

// Ported from project-export.test.ts "CSV appends key, parent, due_date and criteria after the 22 base columns"
#[test]
fn csv_columns_append_key_parent_due_date_and_criteria() {
    assert_eq!(
        EXPORT_CSV_COLUMNS[21..].to_vec(),
        ["external_ref", "key", "parent", "due_date", "criteria"]
    );
    assert_eq!(EXPORT_CSV_COLUMNS.len(), 26);
}

// Ported from project-export.test.ts "exports acceptance criteria in position order (JSON) and as a `[x] text; [ ] text` cell (CSV)"
#[tokio::test]
async fn exports_acceptance_criteria() {
    let fx = seeded().await;
    let env = fx.main_json().await;
    assert_eq!(
        task(&env, "A open")["criteria"],
        json!([{"text": "first", "done": true}, {"text": "has ; semi", "done": false},
               {"text": "third", "done": true}, {"text": "=formula", "done": false}])
    );
    assert_eq!(task(&env, "B done")["criteria"], json!([]));
    let rows = fx.csv(fx.main(), &ProjectExportOptions::default()).await;
    let ci = EXPORT_CSV_COLUMNS
        .iter()
        .position(|c| *c == "criteria")
        .unwrap();
    assert_eq!(rows[0][ci], "criteria");
    let a = task(&env, "A open")["ref"].as_str().unwrap().to_string();
    assert_eq!(
        col(
            rows.iter().find(|r| col(r, "ref") == a).unwrap(),
            "criteria"
        ),
        "[x] first; [ ] has \\; semi; [x] third; [ ] =formula"
    );
    let b = task(&env, "B done")["ref"].as_str().unwrap().to_string();
    assert_eq!(
        col(
            rows.iter().find(|r| col(r, "ref") == b).unwrap(),
            "criteria"
        ),
        ""
    );
}

// Ported from project-export.test.ts "yields several chunks that join into valid JSON, also for an empty project"
#[tokio::test]
async fn yields_chunks_that_join_into_valid_json() {
    let fx = seeded().await;
    let o = ProjectExportOptions::default();
    let mut stream = fx
        .svc
        .chunks(fx.main(), ExportTaskFormat::Json, &o, None, Some(0))
        .await
        .unwrap();
    let mut n = 0;
    let mut text = String::new();
    while let Some(c) = stream.next_chunk().await.unwrap() {
        n += 1;
        text.push_str(&c);
    }
    assert!(n > 2);
    serde_json::from_str::<Value>(&text).unwrap();
    let empty = fx.ids["empty"].as_str().unwrap();
    let env = fx.json(empty, &o).await;
    assert_eq!(env["tasks"], json!([]));
    assert_eq!(env["counts"], json!({"tasks": 0, "subtasks": 0}));
    assert_eq!(fx.csv(empty, &o).await.len(), 1);
}

// Ported from project-export.test.ts "unknown project is a NotFoundError before any chunk"
#[tokio::test]
async fn unknown_project_is_not_found_before_any_chunk() {
    let (_ctx, svc) = open().await;
    let o = ProjectExportOptions::default();
    assert!(matches!(
        svc.refs("nope", &o).await,
        Err(AwmError::NotFound(_))
    ));
    assert!(matches!(
        svc.chunks("nope", ExportTaskFormat::Json, &o, None, None)
            .await,
        Err(AwmError::NotFound(_))
    ));
}

// Ported from project-export.test.ts "CSV has the base columns, one row per task and parses back"
#[tokio::test]
async fn csv_has_the_base_columns_one_row_per_task() {
    let fx = seeded().await;
    let env = fx.main_json().await;
    let rows = fx.csv(fx.main(), &ProjectExportOptions::default()).await;
    let base: Vec<String> = EXPORT_CSV_COLUMNS.iter().map(|c| c.to_string()).collect();
    assert_eq!(&rows[0][..26], base.as_slice());
    assert_eq!(rows.len(), 10);
    let a = task(&env, "A open")["ref"].as_str().unwrap().to_string();
    let ra = rows.iter().find(|r| col(r, "ref") == a).unwrap();
    assert_eq!(col(ra, "title"), "A open");
    assert_eq!(
        col(ra, "description"),
        "line1\nline2, \"quoted\"\r\nline3\ttab"
    );
    assert_eq!(col(ra, "labels"), "a,b\\;\"c\"; bug; ui");
    assert_eq!(col(ra, "milestone"), "v1");
    assert_eq!(col(ra, "estimate"), "M");
    assert_eq!(col(ra, "archived"), "false");
    assert_eq!(
        col(ra, "subtasks"),
        "[x] one\n[~] two\n[x] three\n[!] four\n[ ] five;semi"
    );
    assert_eq!(col(ra, "files"), "a.ts; b\\;c.ts");
    let b = task(&env, "B done")["ref"].as_str().unwrap().to_string();
    assert_eq!(
        col(
            rows.iter().find(|r| col(r, "ref") == b).unwrap(),
            "blocked_by"
        ),
        a
    );
}

// Ported from project-export.test.ts "guards spreadsheet formulas in text cells"
#[tokio::test]
async fn guards_spreadsheet_formulas() {
    let fx = seeded().await;
    let rows = fx.csv(fx.main(), &ProjectExportOptions::default()).await;
    let row = rows.iter().find(|r| r[1] == "'=SUM(A1)").unwrap();
    assert_eq!(row[2], "'@cmd");
    let row = rows.iter().find(|r| r[1] == "'+1").unwrap();
    assert_eq!(row[2], "'-1");
}

// Ported from project-export.test.ts "pages across the 200-task boundary without losing, duplicating or reordering tasks"
#[tokio::test]
async fn pages_across_the_page_boundary() {
    let (ctx, svc) = open().await;
    exec(
        &ctx,
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p', 'big', 't', 't')",
    )
    .await;
    let total = EXPORT_PAGE_SIZE * 2 + 5;
    let values: Vec<String> = (0..total)
        .map(|i| format!("('t{i:04}', 'p', 'T{i}', {}, 't', 't')", i / 3))
        .collect();
    exec(
        &ctx,
        &format!(
            "INSERT INTO tasks (id, project_id, title, position, created_at, updated_at) VALUES {}",
            values.join(", ")
        ),
    )
    .await;
    let o = ProjectExportOptions::default();
    let env: Value = serde_json::from_str(
        &svc.render("p", ExportTaskFormat::Json, &o, Some(0))
            .await
            .unwrap(),
    )
    .unwrap();
    let refs: Vec<&str> = env["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["ref"].as_str().unwrap())
        .collect();
    assert_eq!(refs.len(), total);
    // Ties of `position` (three tasks each) are broken by id: the order is exactly the id order.
    let mut sorted = refs.clone();
    sorted.sort();
    assert_eq!(refs, sorted);
    assert_eq!(refs.iter().collect::<HashSet<_>>().len(), total);
    let csv = parse_csv(
        &svc.render("p", ExportTaskFormat::Csv, &o, Some(0))
            .await
            .unwrap(),
        None,
    );
    assert_eq!(csv.len(), total + 1);
}

// Ported from project-export.test.ts "exports a subtask-heavy task"
#[tokio::test]
async fn exports_a_subtask_heavy_task() {
    let (ctx, svc) = open().await;
    exec(
        &ctx,
        "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p', 'heavy', 't', 't')",
    )
    .await;
    exec(&ctx, "INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES ('t', 'p', 'many', 't', 't')").await;
    let values: Vec<String> = (0..100)
        .map(|i| format!("('s{i:03}', 't', 's{i}', {i}, 't', 't')"))
        .collect();
    exec(
        &ctx,
        &format!(
            "INSERT INTO subtasks (id, task_id, title, position, created_at, updated_at) VALUES {}",
            values.join(", ")
        ),
    )
    .await;
    let text = svc
        .render(
            "p",
            ExportTaskFormat::Json,
            &ProjectExportOptions::default(),
            Some(0),
        )
        .await
        .unwrap();
    let env: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(env["counts"]["subtasks"], 100);
    let subs = env["tasks"][0]["subtasks"].as_array().unwrap();
    assert_eq!(subs.len(), 100);
    assert_eq!(subs[99]["title"], "s99");
}

// Ported from project-export.test.ts "exports custom field definitions and values (archived fields too); omits both keys without fields"
#[tokio::test]
async fn exports_custom_fields_and_omits_them_without() {
    let fx = seeded().await;
    let env = fx.main_json().await;
    let defs = env["customFields"].as_array().unwrap();
    assert_eq!(
        defs.iter()
            .map(|d| d["name"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["Note", "Severity", "Areas", "Hot", "Old", "Size", "Due"]
    );
    assert_eq!(
        defs[0],
        json!({"name": "Note", "type": "text", "options": [], "required": false, "onCard": true,
                               "inList": false, "filterable": false, "archived": false})
    );
    assert_eq!(
        defs[1]["options"][0],
        json!({"name": "low", "color": "green"})
    );
    assert_eq!(defs[4]["archived"], true);
    assert_eq!(
        task(&env, "A open")["fields"],
        json!({"Note": "=SUM(1)", "Severity": "high", "Areas": ["ui", "a;b"], "Hot": false, "Old": 3, "Size": 2.5, "Due": "2026-05-06"})
    );
    assert_eq!(
        task(&env, "B done")["fields"],
        json!({"Severity": "low", "Size": 1000000})
    );
    assert_eq!(task(&env, "C archived")["fields"], json!({}));
    // Without fields: no `customFields` key, no `fields` on tasks.
    let big = fx
        .json(
            fx.ids["big"].as_str().unwrap(),
            &ProjectExportOptions::default(),
        )
        .await;
    assert!(big.get("customFields").is_none());
    assert!(
        big["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .all(|t| t.get("fields").is_none())
    );
}

// Ported from project-export.test.ts "exports sprints (all states, by start date) and each task sprint name; omits both keys without sprints"
#[tokio::test]
async fn exports_sprints_and_omits_them_without() {
    let fx = seeded().await;
    let env = fx.main_json().await;
    assert_eq!(
        env["sprints"],
        json!([
            {"name": "Sprint 1", "goal": "Old goal", "startDate": "2026-01-01", "endDate": "2026-01-14", "state": "completed"},
            {"name": "Sprint 2", "goal": null, "startDate": "2026-02-01", "endDate": "2026-02-14", "state": "active"},
            {"name": "Sprint 3", "goal": "=cmd", "startDate": "2026-03-01", "endDate": "2026-03-14", "state": "planned"},
        ])
    );
    assert_eq!(task(&env, "A open")["sprint"], "Sprint 2");
    assert_eq!(task(&env, "B done")["sprint"], "Sprint 1");
    assert_eq!(task(&env, "C archived")["sprint"], Value::Null);
    let big = fx
        .json(
            fx.ids["big"].as_str().unwrap(),
            &ProjectExportOptions::default(),
        )
        .await;
    assert!(big.get("sprints").is_none());
    assert!(
        big["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .all(|t| t.get("sprint").is_none())
    );
    let rows = fx
        .csv(
            fx.ids["big"].as_str().unwrap(),
            &ProjectExportOptions::default(),
        )
        .await;
    assert_eq!(rows[0].len(), EXPORT_CSV_COLUMNS.len());
}

// Ported from project-export.test.ts "appends one sprint CSV column after the base columns and before the field: columns" and
// "appends one field:<name> CSV column per definition after the base columns"
#[tokio::test]
async fn csv_appends_sprint_and_field_columns() {
    let fx = seeded().await;
    let rows = fx.csv(fx.main(), &ProjectExportOptions::default()).await;
    let extra: Vec<&str> = rows[0][EXPORT_CSV_COLUMNS.len()..]
        .iter()
        .map(String::as_str)
        .collect();
    assert_eq!(
        extra,
        [
            "sprint",
            "field:Note",
            "field:Severity",
            "field:Areas",
            "field:Hot",
            "field:Old",
            "field:Size",
            "field:Due"
        ]
    );
    assert!(rows.iter().all(|r| r.len() == EXPORT_CSV_COLUMNS.len() + 8));
    let at = |title: &str| {
        rows.iter().find(|r| r[1] == title).unwrap()[EXPORT_CSV_COLUMNS.len()..].to_vec()
    };
    assert_eq!(
        at("A open"),
        [
            "Sprint 2",
            "'=SUM(1)",
            "high",
            "ui; a\\;b",
            "false",
            "3",
            "2.5",
            "2026-05-06"
        ]
    );
    assert_eq!(
        at("B done"),
        ["Sprint 1", "", "low", "", "", "", "1000000", ""]
    );
    assert_eq!(at("C archived"), [""; 8]);
}

// Ported from project-export.test.ts "buildExportTask and exportCsvRow are pure and usable on their own" and
// "guards id cells starting with - and the importer reads them back"
#[test]
fn build_export_task_and_csv_row_are_pure() {
    let src = |id: &str, estimate: Option<Value>, blocked: &[&str]| ExportTaskSource {
        id: id.into(),
        key: None,
        parent_ref: None,
        due_date: None,
        title: "x".into(),
        description: None,
        status: "todo".into(),
        priority: "p1".into(),
        estimate,
        archived_at: None,
        labels: vec![],
        milestone: None,
        blocked_by: blocked.iter().map(|s| s.to_string()).collect(),
        position: 0,
        created_at: "2026-01-01T00:00:00.000Z".into(),
        updated_at: "2026-01-01T00:00:00.000Z".into(),
        completed_at: None,
        assignee: None,
        notes: None,
        note_entries: vec![],
        comments: vec![],
        summary: None,
        files: vec![],
        commits: vec![],
        prs: vec![],
        external_ref: None,
        subtasks: vec![],
        criteria: vec![],
        fields: None,
        sprint: None,
        app_type: None,
        documents: None,
    };
    let t = build_export_task(src("r1", Some(json!(45)), &[]));
    assert_eq!(t.r#ref, "r1");
    let row = export_csv_row(&t, &ExportCsvExtras::default());
    assert_eq!(row.len(), EXPORT_CSV_COLUMNS.len());
    assert_eq!(row[5], "45");
    let t = build_export_task(src("-r1", None, &["-r0"]));
    let row = export_csv_row(&t, &ExportCsvExtras::default());
    assert_eq!(row[0], "'-r1");
    assert_eq!(col(&row, "ref"), "-r1");
    assert_eq!(col(&row, "blocked_by"), "-r0");
    let mut s = src("r2", None, &[]);
    s.summary = Some(
        json!({"changed": "c", "files": [], "remaining": "", "followUps": [], "ownerActions": [{"text": "pay"}],
               "agentId": null, "agentName": null, "createdAt": "x"})
        .to_string(),
    );
    let t = build_export_task(s);
    assert_eq!(
        t.to_json()["summary"],
        json!({"changed": "c", "remaining": "", "followUps": [], "ownerActions": [{"text": "pay"}]})
    );
    let row = export_csv_row(&t, &ExportCsvExtras::default());
    assert_eq!(col(&row, "summary_remaining"), "- Owner: pay");
}

// ---------------------------------------------------------------------------
// Helpers of this port
// ---------------------------------------------------------------------------

#[test]
fn js_number_formatting() {
    for (n, want) in [
        (0.0, "0"),
        (-0.0, "0"),
        (3.0, "3"),
        (-3.0, "-3"),
        (2.5, "2.5"),
        (1_000_000.0, "1000000"),
        (0.1 + 0.2, "0.30000000000000004"),
        (1e21, "1e+21"),
        (1.5e21, "1.5e+21"),
        (123456789012345680000.0, "123456789012345680000"),
        (1e-6, "0.000001"),
        (1e-7, "1e-7"),
        (1.5e-7, "1.5e-7"),
        (-2.5e-10, "-2.5e-10"),
        (9007199254740993.0, "9007199254740992"),
    ] {
        assert_eq!(js_number_string(n), want, "{n}");
    }
}

#[test]
fn pretty_json_matches_js_stringify() {
    let v = json!({"a": [], "b": {}, "c": [1, 2.5, {"d": null}], "e": "x\"\n\u{1}\u{7f}é\u{2028}", "f": 1e21});
    assert_eq!(
        to_pretty(&v),
        "{\n  \"a\": [],\n  \"b\": {},\n  \"c\": [\n    1,\n    2.5,\n    {\n      \"d\": null\n    }\n  ],\n  \"e\": \"x\\\"\\n\\u0001\u{7f}é\u{2028}\",\n  \"f\": 1e+21\n}"
    );
}

#[test]
fn completions_follow_the_latest_transition_to_done() {
    let row = |ty: &str, task: &str, payload: &str, at: &str| {
        (
            ty.to_string(),
            task.to_string(),
            payload.to_string(),
            at.to_string(),
        )
    };
    let rows = vec![
        row(
            "task.created",
            "a",
            r#"{"status":"todo"}"#,
            "2026-01-01T00:00:00.000Z",
        ),
        row(
            "task.status_changed",
            "a",
            r#"{"from":"todo","to":"done"}"#,
            "2026-01-01T00:00:01.000Z",
        ),
        row(
            "task.status_changed",
            "a",
            r#"{"from":"done","to":"in_progress"}"#,
            "2026-01-01T00:00:02.000Z",
        ),
        row(
            "task.status_changed",
            "a",
            r#"{"from":"in_progress","to":"done"}"#,
            "2026-01-01T00:00:03.000Z",
        ),
        row(
            "task.created",
            "b",
            r#"{"status":"done"}"#,
            "2026-01-02T00:00:00.000Z",
        ),
        row(
            "task.created",
            "c",
            r#"{"status":"todo"}"#,
            "2026-01-03T00:00:00.000Z",
        ),
        row(
            "task.status_changed",
            "c",
            r#"{"to":"done"}"#,
            "2026-01-03T00:00:01.000Z",
        ),
        row("task.deleted", "c", "{}", "2026-01-03T00:00:02.000Z"),
        row("task.claimed", "d", "{}", "2026-01-04T00:00:00.000Z"),
        row(
            "task.released",
            "d",
            r#"{"statusTo":"done"}"#,
            "2026-01-04T00:00:01.000Z",
        ),
        row(
            "task.status_changed",
            "e",
            r#"{"from":"done","to":"todo"}"#,
            "2026-01-05T00:00:00.000Z",
        ),
    ];
    let ids: Vec<String> = ["a", "b", "c", "d", "e", "f"].map(String::from).to_vec();
    let got = task_completions(&rows, &ids);
    assert_eq!(
        got.get("a").map(String::as_str),
        Some("2026-01-01T00:00:03.000Z")
    );
    assert_eq!(
        got.get("b").map(String::as_str),
        Some("2026-01-02T00:00:00.000Z")
    );
    assert_eq!(got.get("c"), None, "a deleted track never completes");
    assert_eq!(
        got.get("d").map(String::as_str),
        Some("2026-01-04T00:00:01.000Z")
    );
    assert_eq!(got.get("e"), None, "its last transition left done");
    assert_eq!(
        got.get("f"),
        None,
        "no activity: the caller falls back to createdAt"
    );
}
