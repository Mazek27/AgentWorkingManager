//! Query plans of the heavy task lists (AWM-728): `EXPLAIN` of the page / count / index / `queryTasks` rollup statements
//! on a database with the rows of a busy board. The list keys and counts go through a `tasks_project_*` index, the
//! rollups through `task_id` / `parent_id` / primary-key indexes; no table that grows with the tasks is read whole.

use awm_db::Db;
use awm_db::repo::agents::BY_IDS_SQL;
use awm_db::repo::commit_meta::BY_HEADS_SQL;
use awm_db::repo::task_fields::{Bind, SqlFrag, ValuesMode, field_values_sql, sort_key};
use awm_db::repo::task_queries::{self as qrepo, Cursor, IdsOrNone, ListFilter, Order, rollups};
use awm_db::repo::tasks::{INDEX_LABEL_IDS_SQL, INDEX_ROWS_SQL};
use awm_db::sqlx;
use awm_shared::model_d::ServerEvent;

/// The tables with rows: many per project (`p` is one of 20). `pr_statuses` has rows too, but may be read whole: the
/// planner expects 100 links per task, for which a scan of that small table is cheaper.
const GROWING: [&str; 8] = [
    "tasks",
    "subtasks",
    "task_dependencies",
    "task_labels",
    "task_criteria",
    "questions",
    "activity",
    "task_field_values",
];

async fn db() -> Db<ServerEvent> {
    let db: Db<ServerEvent> = awm_db::pgtest::test_db().await;
    let mut conn = db.pool().pg().acquire().await.unwrap();
    // `replica`: no foreign keys and no search triggers, only rows for the planner's statistics.
    sqlx::raw_sql(
        "SET session_replication_role = replica;
         CREATE TEMP TABLE n AS SELECT i, 't' || i AS t, CASE i % 20 WHEN 0 THEN 'p' ELSE 'p' || i % 20 END AS p, \
           to_char(i, 'FM\"2026-01-01T\"00000') AS at FROM generate_series(1, 8000) i;
         INSERT INTO tasks (id, project_id, number, title, description, status, position, parent_id, app_type_id, deleted_at, created_at, updated_at) \
           SELECT t, p, i, t, repeat('x', 1500), (ARRAY['todo', 'in_progress', 'done', 'done'])[1 + i % 4], i, \
           CASE WHEN i % 5 = 0 THEN 't' || i / 5 END, CASE WHEN i % 2 = 0 THEN 'a' || i % 5 END, CASE WHEN i % 50 = 0 THEN at END, at, at FROM n;
         INSERT INTO subtasks (id, task_id, title, position, created_at, updated_at) \
           SELECT t || '-' || k, t, t, k, at, at FROM n, generate_series(1, 3) k;
         INSERT INTO task_dependencies (task_id, depends_on_task_id, created_at) SELECT t, 't' || i / 2, at FROM n;
         INSERT INTO task_labels (task_id, label_id, created_at) SELECT t, 'l' || i % 10, at FROM n;
         INSERT INTO task_criteria (id, task_id, text, created_at, updated_at) SELECT t, t, t, at, at FROM n;
         INSERT INTO questions (id, project_id, task_id, question, status, created_at, updated_at) SELECT t, p, t, repeat('x', 500), \
           CASE WHEN i % 100 = 0 THEN 'open' ELSE 'answered' END, at, at FROM n;
         INSERT INTO activity (id, project_id, task_id, type, created_at) \
           SELECT t || '-' || k, p, t, 'task.updated', at FROM n, generate_series(1, 5) k;
         INSERT INTO pr_statuses (url, repo, number, state, checked_at, fetched_at) \
           SELECT t, 'r', i, 'merged', at, at FROM n;
         INSERT INTO task_field_values (task_id, field_id, updated_at) SELECT t, 'f' || i % 5, at FROM n;
         INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) SELECT t, t, p, at, at FROM n;
         INSERT INTO commit_meta (project_id, sha, source, fetched_at) SELECT p, md5(t) || '00000000', 'plugin', at FROM n;
         RESET session_replication_role;
         ANALYZE",
    )
    .execute(&mut *conn)
    .await
    .unwrap();
    drop(conn);
    db
}

/// Read whole tables and hash them only when nothing else fits: with ids for a page of 100 tasks a scan of these
/// tables looks as cheap to the planner as the lookups, which is right for a small board and hides a missing index.
const LOOKUPS: &[&str] = &["seqscan", "hashjoin", "mergejoin"];

/// The lines of the statement's plan, made without the methods in `off`.
async fn plan(db: &Db<ServerEvent>, off: &[&str], sql: &str, binds: &[Bind]) -> Vec<String> {
    let mut conn = db.pool().acquire().await.unwrap();
    for method in off {
        awm_db::query(sqlx::AssertSqlSafe(format!("SET enable_{method} = off")))
            .execute(&mut conn)
            .await
            .unwrap();
    }
    let mut q = awm_db::query_scalar(sqlx::AssertSqlSafe(format!("EXPLAIN (COSTS OFF) {sql}")));
    for b in binds {
        q = match b {
            Bind::Text(s) => q.bind(s.clone()),
            Bind::Num(n) => q.bind(*n),
        };
    }
    q.fetch_all(&mut conn)
        .await
        .unwrap_or_else(|e| panic!("{e}: {sql}"))
}

/// No growing table is read whole, neither directly nor through an index without a condition.
fn assert_no_scan(name: &str, plan: &[String]) {
    for (i, line) in plan.iter().enumerate() {
        let table = line.split_once(" on ").map_or("", |(_, t)| t);
        if !GROWING.contains(&table.split(' ').next().unwrap()) || line.contains("Bitmap Heap") {
            continue;
        }
        let condition = plan.get(i + 1).is_some_and(|l| l.contains("Index Cond:"));
        assert!(condition, "{name}: full scan `{line}` in {plan:#?}");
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
            "tasks_parent_idx",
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
            "tasks_pkey",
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
        let p = plan(&db, &[], &keys.sql, &keys.binds).await;
        assert_no_scan(name, &p);
        assert_uses(name, &p, index);
        let p = plan(&db, &[], &qrepo::count_sql(&where_), &where_.binds).await;
        assert_no_scan(&format!("{name} (total)"), &p);
        // The total of the other lists has no order or cursor to serve.
        let own = ["tasks_parent_idx", "tasks_pkey"].contains(&index);
        let index = if own { index } else { "tasks_project_" };
        assert_uses(&format!("{name} (total)"), &p, index);
    }
}

#[tokio::test]
async fn index_rows_use_the_project_indexes() {
    let db = db().await;
    let binds = [Bind::Text("p".into())];
    for (name, sql) in [
        ("index rows", INDEX_ROWS_SQL.replace("(? OR", "(FALSE OR")),
        (
            "index labels",
            INDEX_LABEL_IDS_SQL.replace("(? OR", "(FALSE OR"),
        ),
    ] {
        let p = plan(&db, &[], &sql, &binds).await;
        assert_no_scan(name, &p);
        assert_uses(name, &p, "tasks_project_");
    }
}

#[tokio::test]
async fn query_tasks_rollups_search_by_task() {
    let db = db().await;
    let ids = rollups::ids_json(&["a".into(), "b".into()]);
    let scope = SqlFrag {
        sql: format!("tasks.id {}", rollups::IN_IDS),
        binds: vec![Bind::Text(ids.clone())],
    };
    let cases: Vec<(&str, String, &str)> = vec![
        ("task rows", rollups::TASK_ROWS_SQL.into(), "tasks_pkey"),
        ("row rollups", rollups::row_rollups_sql(), "tasks_pkey"),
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
            "tasks_pkey",
        ),
    ];
    for (name, sql, index) in cases {
        let p = plan(&db, LOOKUPS, &sql, &[Bind::Text(ids.clone())]).await;
        assert_no_scan(name, &p);
        assert_uses(name, &p, index);
    }
}

#[tokio::test]
async fn assignees_and_commit_metadata_are_looked_up_by_key() {
    let db = db().await;
    let ids = Bind::Text(rollups::ids_json(&["abcdef1".into(), "abcdef2".into()]));
    let agents = plan(&db, LOOKUPS, BY_IDS_SQL, std::slice::from_ref(&ids)).await;
    assert_uses("assignees", &agents, "agents_pkey");
    let commits = plan(&db, LOOKUPS, BY_HEADS_SQL, &[ids, Bind::Text("p".into())]).await;
    assert_uses("commit metadata", &commits, "commit_meta_pkey");
    // The head is part of the index condition, not a filter over the project's rows.
    assert!(
        commits
            .iter()
            .any(|l| l.contains("Index Cond") && l.contains("sha >=")),
        "{commits:?}"
    );
}

/// With every planner method allowed: a list of ids the planner takes for 100 made it read the whole activity log for
/// one task.
#[tokio::test]
async fn one_task_does_not_read_the_whole_activity_log() {
    let db = db().await;
    let id = Bind::Text(rollups::ids_json(&["t7".into()]));
    for (name, sql) in [
        ("time rows", rollups::TIME_ROWS_SQL),
        ("auto resumes", rollups::AUTO_RESUMES_SQL),
    ] {
        let p = plan(&db, &[], sql, std::slice::from_ref(&id)).await;
        assert_no_scan(name, &p);
    }
}
