//! Query plans of the heavy task lists (AWM-728): `EXPLAIN QUERY PLAN` of the page / count / index / `queryTasks`
//! rollup statements on a migrated DB. Node's plans (same migrations, recorded with better-sqlite3) never scan a real
//! table: the list keys and counts go through a `tasks_project_*` index, the rollups through `task_id` / `parent_id` /
//! primary-key indexes; only `json_each`, the recursive `anc` CTE and constant rows are scanned. These tests hold the
//! Rust statements to the same.

use awm_db::Db;
use awm_db::repo::task_fields::{Bind, SqlFrag, ValuesMode, field_values_sql, sort_key};
use awm_db::repo::task_queries::{self as qrepo, Cursor, IdsOrNone, ListFilter, Order, rollups};
use awm_db::repo::tasks::{INDEX_LABEL_IDS_SQL, INDEX_ROWS_SQL};
use awm_db::sqlx;
use awm_shared::model_d::ServerEvent;

async fn db() -> Db<ServerEvent> {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    db.migrate().await.unwrap();
    db
}

/// The `detail` lines of the statement's plan.
async fn plan(db: &Db<ServerEvent>, sql: &str, binds: &[Bind]) -> Vec<String> {
    let mut q = awm_db::query(sqlx::AssertSqlSafe(format!("EXPLAIN QUERY PLAN {sql}")));
    for b in binds {
        q = match b {
            Bind::Text(s) => q.bind(s.clone()),
            Bind::Num(n) => q.bind(*n),
        };
    }
    q.fetch_all(db.pool())
        .await
        .unwrap_or_else(|e| panic!("{e}: {sql}"))
        .iter()
        .map(|r| r.get::<String, _>("detail"))
        .collect()
}

/// No full scan of a table or index; `json_each`, the `anc` CTE and constant rows may be scanned (as in Node).
fn assert_no_scan(name: &str, plan: &[String]) {
    for line in plan {
        let allowed = !line.starts_with("SCAN ")
            || line.contains("VIRTUAL TABLE")
            || line == "SCAN anc"
            || line == "SCAN CONSTANT ROW";
        assert!(allowed, "{name}: full scan `{line}` in {plan:#?}");
    }
}

fn assert_uses(name: &str, plan: &[String], index: &str) {
    assert!(
        plan.iter().any(|l| l.contains(index)),
        "{name}: expected {index} in {plan:#?}"
    );
}

fn filter(f: ListFilter) -> SqlFrag {
    qrepo::filter_where(&ListFilter {
        project_id: "p".into(),
        ..f
    })
}

#[tokio::test]
async fn list_pages_and_counts_use_the_project_indexes() {
    if crate::on_pg() {
        return; // SQLite-only: EXPLAIN QUERY PLAN.
    }
    let db = db().await;
    let board = Cursor::Board {
        p: 1,
        c: "2026-01-01".into(),
        i: "x".into(),
    };
    let field = sort_key("number", "f1", &[]);
    let cases: Vec<(&str, SqlFrag, Order, Option<Cursor>, &str)> = vec![
        (
            "board by status",
            filter(ListFilter {
                status: vec!["todo".into(), "in_progress".into()],
                ..Default::default()
            }),
            Order::Board,
            None,
            "tasks_project_position_idx",
        ),
        (
            // The keyset condition (ORs over position, created_at, id) stays on a project index.
            "board after cursor",
            filter(ListFilter::default()),
            Order::Board,
            Some(board),
            "tasks_project_",
        ),
        (
            "priority",
            filter(ListFilter::default()),
            Order::Priority,
            None,
            "tasks_project_priority_idx",
        ),
        (
            "due",
            filter(ListFilter::default()),
            Order::Due,
            None,
            "tasks_project_",
        ),
        (
            "field",
            filter(ListFilter::default()),
            Order::Field(field),
            None,
            "tasks_project_",
        ),
        (
            "label",
            filter(ListFilter {
                label: Some(IdsOrNone::Ids(vec!["l1".into()])),
                ..Default::default()
            }),
            Order::Board,
            None,
            "tasks_project_",
        ),
        (
            "parent",
            filter(ListFilter {
                parent: Some("t1".into()),
                ..Default::default()
            }),
            Order::Board,
            None,
            "tasks_project_",
        ),
        (
            "needsInput + orphaned",
            filter(ListFilter {
                needs_input: true,
                orphaned: true,
                ..Default::default()
            }),
            Order::Board,
            None,
            "tasks_project_",
        ),
        (
            "trash",
            filter(ListFilter {
                deleted: true,
                ..Default::default()
            }),
            Order::Deleted,
            None,
            "tasks_project_",
        ),
    ];
    for (name, where_, order, cursor, index) in cases {
        let keys = qrepo::page_keys_sql(&where_, &order, cursor.as_ref(), Some(51));
        let p = plan(&db, &keys.sql, &keys.binds).await;
        assert_no_scan(name, &p);
        assert_uses(name, &p, index);
        let p = plan(&db, &qrepo::count_sql(&where_), &where_.binds).await;
        assert_no_scan(&format!("{name} (total)"), &p);
        assert_uses(&format!("{name} (total)"), &p, "tasks_project_");
    }
}

#[tokio::test]
async fn index_rows_use_the_project_indexes() {
    if crate::on_pg() {
        return; // SQLite-only: EXPLAIN QUERY PLAN.
    }
    let db = db().await;
    let binds = [Bind::Text("p".into()), Bind::Num(0.0)];
    for (name, sql) in [
        ("index rows", INDEX_ROWS_SQL),
        ("index labels", INDEX_LABEL_IDS_SQL),
    ] {
        let p = plan(&db, sql, &binds).await;
        assert_no_scan(name, &p);
        assert_uses(name, &p, "tasks_project_");
    }
}

#[tokio::test]
async fn query_tasks_rollups_search_by_task() {
    if crate::on_pg() {
        return; // SQLite-only: EXPLAIN QUERY PLAN.
    }
    let db = db().await;
    let ids = rollups::ids_json(&["a".into(), "b".into()]);
    let scope = SqlFrag {
        sql: format!("tasks.id {}", rollups::IN_IDS),
        binds: vec![Bind::Text(ids.clone())],
    };
    let cases: Vec<(&str, String, &str)> = vec![
        (
            "task rows",
            rollups::TASK_ROWS_SQL.into(),
            "sqlite_autoindex_tasks_1",
        ),
        (
            "row rollups",
            rollups::row_rollups_sql(),
            "sqlite_autoindex_tasks_1",
        ),
        (
            "subtask counts",
            rollups::SUBTASK_COUNTS_SQL.into(),
            "subtasks_task_idx",
        ),
        (
            "dependencies",
            rollups::DEPENDENCIES_SQL.into(),
            "task_dependencies",
        ),
        (
            "open questions",
            rollups::OPEN_QUESTIONS_SQL.into(),
            "questions",
        ),
        ("labels", rollups::LABELS_SQL.into(), "task_labels"),
        ("criteria", rollups::CRITERIA_SQL.into(), "task_criteria"),
        ("children", rollups::CHILDREN_SQL.into(), "tasks_parent_idx"),
        (
            "time rows",
            rollups::TIME_ROWS_SQL.into(),
            "activity_task_idx",
        ),
        ("effort", rollups::EFFORT_SQL.into(), "subtasks_task_idx"),
        (
            "auto resumes",
            rollups::AUTO_RESUMES_SQL.into(),
            "activity_task_idx",
        ),
        (
            "field values",
            field_values_sql(&scope, ValuesMode::List),
            "sqlite_autoindex_tasks_1",
        ),
    ];
    for (name, sql, index) in cases {
        let p = plan(&db, &sql, &[Bind::Text(ids.clone())]).await;
        assert_no_scan(name, &p);
        assert_uses(name, &p, index);
    }
}
