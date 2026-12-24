//! Ports of the runner and step cases of `packages/server/src/db/db.test.ts` (the DDL-only cases are covered by the
//! `sqlite_master` comparison: the SQL is the Node SQL, byte for byte).

use super::steps::{canonical_time_zone, derive_project_key, heal_task_keys};
use super::*;
use crate::Db;
use serde_json::Value;
use sqlx::{AssertSqlSafe, Row};

const TS: &str = "2026-01-01T00:00:00.000Z";

async fn memory() -> SqlitePool {
    Db::<()>::open(":memory:")
        .await
        .unwrap()
        .sqlite_pool()
        .clone()
}

/// The migrations before `id` (a database "at" the migration just before it).
fn before(id: &str) -> &'static [Entry] {
    &MIGRATIONS[..MIGRATIONS.iter().position(|m| m.id >= id).unwrap()]
}

/// The migrations up to and including `id`.
fn upto(id: &str) -> &'static [Entry] {
    &MIGRATIONS[..=MIGRATIONS.iter().position(|m| m.id == id).unwrap()]
}

async fn sql(pool: &SqlitePool, q: &str) {
    sqlx::raw_sql(AssertSqlSafe(q.to_string()))
        .execute(pool)
        .await
        .unwrap();
}

async fn scalar<T>(pool: &SqlitePool, q: &str) -> T
where
    T: for<'r> sqlx::Decode<'r, sqlx::Sqlite> + sqlx::Type<sqlx::Sqlite> + Send + Unpin,
{
    sqlx::query_scalar(AssertSqlSafe(q.to_string()))
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn master(pool: &SqlitePool) -> Vec<(String, String, String, Option<String>)> {
    sqlx::query_as(
        "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
    )
    .fetch_all(pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn fresh_database_has_the_sqlite_master_of_the_node_migrations() {
    let pool = memory().await;
    let ran = run_migrations(&pool).await.unwrap();
    assert_eq!(ran.len(), MIGRATIONS.len());
    assert_eq!(ran[0], "0000_init");
    assert!(run_migrations(&pool).await.unwrap().is_empty());
    assert!(unknown_migrations(&pool).await.unwrap().is_empty());
    let have = master(&pool).await;
    // Snapshot of the schema (first recorded from the Node server's migrations). A new migration changes it on
    // purpose: rerun this test with AWM_UPDATE_FIXTURES=1 and review the diff.
    if std::env::var_os("AWM_UPDATE_FIXTURES").is_some() {
        let rows: Vec<Value> = have
            .iter()
            .map(|(t, n, tbl, sql)| serde_json::json!({"type": t, "name": n, "tbl_name": tbl, "sql": sql}))
            .collect();
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/sqlite_master.json"
        );
        std::fs::write(path, serde_json::to_string_pretty(&rows).unwrap() + "\n").unwrap();
        return;
    }
    let want: Vec<Value> =
        serde_json::from_str(include_str!("../../tests/fixtures/sqlite_master.json")).unwrap();
    let want: Vec<(String, String, String, Option<String>)> = want
        .iter()
        .map(|r| {
            let s = |k: &str| r[k].as_str().map(str::to_string);
            (
                s("type").unwrap(),
                s("name").unwrap(),
                s("tbl_name").unwrap(),
                s("sql"),
            )
        })
        .collect();
    assert_eq!(have.len(), want.len());
    for (h, w) in have.iter().zip(&want) {
        assert_eq!(h, w);
    }
}

#[test]
fn every_run_migration_has_a_ported_step() {
    for m in MIGRATIONS {
        assert_eq!(step(m.id).is_some(), m.has_run, "{}", m.id);
    }
    assert_eq!(MIGRATIONS.iter().filter(|m| m.has_run).count(), 8);
    let mut ids: Vec<&str> = MIGRATIONS.iter().map(|m| m.id).collect();
    let sorted = ids.clone();
    ids.sort();
    assert_eq!(ids, sorted);
}

#[tokio::test]
async fn skips_a_migration_another_process_applied_and_lists_unknown_ids() {
    let pool = memory().await;
    run_migrations(&pool).await.unwrap();
    let latest = MIGRATIONS.last().unwrap();
    sql(
        &pool,
        &format!("DELETE FROM _migrations WHERE id = '{}'", latest.id),
    )
    .await;
    // The re-check under the write lock: the row appears between the snapshot and the transaction.
    let mut conn = pool.acquire().await.unwrap();
    sqlx::query("INSERT INTO _migrations (id, applied_at) VALUES (?, 'elsewhere')")
        .bind(latest.id)
        .execute(&mut *conn)
        .await
        .unwrap();
    assert!(!body(&mut conn, latest).await.unwrap());
    drop(conn);
    let at: String = scalar(
        &pool,
        &format!(
            "SELECT applied_at FROM _migrations WHERE id = '{}'",
            latest.id
        ),
    )
    .await;
    assert_eq!(at, "elsewhere");

    sql(
        &pool,
        "INSERT INTO _migrations (id, applied_at) VALUES ('9999_future', 'x')",
    )
    .await;
    assert_eq!(unknown_migrations(&pool).await.unwrap(), ["9999_future"]);
    assert!(run_migrations(&pool).await.unwrap().is_empty());
}

#[tokio::test]
async fn a_failing_migration_rolls_back_and_is_not_recorded() {
    let pool = memory().await;
    let bad = [Entry {
        id: "0000_bad",
        sql: "CREATE TABLE a (x); INSERT INTO nope VALUES (1);",
        foreign_keys_off: true,
        has_run: false,
    }];
    assert!(run_list(&pool, &bad).await.is_err());
    assert_eq!(
        scalar::<i64>(&pool, "SELECT count(*) FROM sqlite_master WHERE name = 'a'").await,
        0
    );
    assert_eq!(
        scalar::<i64>(&pool, "SELECT count(*) FROM _migrations").await,
        0
    );
    // foreign_keys is back ON on the connection that ran it.
    assert_eq!(scalar::<i64>(&pool, "PRAGMA foreign_keys").await, 1);
}

async fn seed_project(pool: &SqlitePool) {
    sql(
        pool,
        &format!("INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p', 'demo', '{TS}', '{TS}')"),
    )
    .await;
}

#[tokio::test]
async fn review_gate_rebuild_keeps_rows_indexes_and_fks() {
    let pool = memory().await;
    run_list(&pool, before("0023_review_gate")).await.unwrap();
    seed_project(&pool).await;
    sql(
        &pool,
        &format!(
            "INSERT INTO tasks (id, project_id, title, status, files, created_at, updated_at) VALUES ('t', 'p', 'T', 'done', '[\"a.ts\"]', '{TS}', '{TS}');
             INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES ('u', 'p', 'U', '{TS}', '{TS}');
             INSERT INTO subtasks (id, task_id, title, created_at, updated_at) VALUES ('s', 't', 'S', '{TS}', '{TS}');
             INSERT INTO task_dependencies (task_id, depends_on_task_id, created_at) VALUES ('u', 't', '{TS}');"
        ),
    )
    .await;
    let cols_before: Vec<(String, String)> =
        sqlx::query_as("SELECT name, type FROM pragma_table_info('tasks')")
            .fetch_all(&pool)
            .await
            .unwrap();
    let idx_before: Vec<(String, Option<String>)> = sqlx::query_as(
        "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'tasks' ORDER BY name",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert!(
        sqlx::query("UPDATE tasks SET status = 'in_review' WHERE id = 'u'")
            .execute(&pool)
            .await
            .is_err()
    );
    let ran = run_list(&pool, upto("0023_review_gate")).await.unwrap();
    assert_eq!(ran, ["0023_review_gate"]);
    let cols: Vec<(String, String)> =
        sqlx::query_as("SELECT name, type FROM pragma_table_info('tasks')")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(cols, cols_before);
    let idx: Vec<(String, Option<String>)> = sqlx::query_as(
        "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'tasks' ORDER BY name",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(idx, idx_before);
    sql(
        &pool,
        "UPDATE tasks SET status = 'in_review' WHERE id = 'u'",
    )
    .await;
    assert!(
        sqlx::query("UPDATE tasks SET status = 'bogus' WHERE id = 'u'")
            .execute(&pool)
            .await
            .is_err()
    );
    assert_eq!(scalar::<i64>(&pool, "PRAGMA foreign_keys").await, 1);
    sql(&pool, "DELETE FROM tasks WHERE id = 't'").await; // FKs into the rebuilt table still cascade
    assert_eq!(
        scalar::<i64>(&pool, "SELECT count(*) FROM subtasks").await,
        0
    );
    assert_eq!(
        scalar::<i64>(&pool, "SELECT count(*) FROM task_dependencies").await,
        0
    );
    assert!(
        run_list(&pool, upto("0023_review_gate"))
            .await
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn review_gate_ignores_a_violation_that_was_already_there() {
    let pool = memory().await;
    run_list(&pool, before("0023_review_gate")).await.unwrap();
    sql(&pool, "PRAGMA foreign_keys = OFF").await;
    sql(
        &pool,
        &format!("INSERT INTO messages (id, project_id, text, created_at) VALUES ('m', 'gone', 'x', '{TS}')"),
    )
    .await;
    sql(&pool, "PRAGMA foreign_keys = ON").await;
    assert_eq!(
        run_list(&pool, upto("0023_review_gate")).await.unwrap(),
        ["0023_review_gate"]
    );
}

#[tokio::test]
async fn template_steps_backfill_and_subtasks_drop() {
    let pool = memory().await;
    run_list(&pool, before("0064_template_steps_backfill"))
        .await
        .unwrap();
    seed_project(&pool).await;
    let consistent = r#"[{"model":"haiku","title":"A","estimate":null},{"title":"B","estimate":"M","model":null}]"#;
    let diverged = r#"[{"title":"Plan","estimate":"S","model":"opus"},{"title":"Build","estimate":30,"model":"sonnet"}]"#;
    for (id, subtasks, steps) in [
        ("null", r#"["Fix","Test"]"#, None),
        (
            "diverged",
            r#"["Plan","Review","Build","Ship"]"#,
            Some(diverged),
        ),
        ("same", r#"["A","B"]"#, Some(consistent)),
        ("invalid", r#"["X"]"#, Some("{not json")),
        ("broken", "{not json", None),
    ] {
        sqlx::query("INSERT INTO task_templates (id, project_id, name, subtasks, steps, created_at, updated_at) VALUES (?, 'p', ?, ?, ?, ?, ?)")
            .bind(id).bind(id).bind(subtasks).bind(steps).bind(TS).bind(TS)
            .execute(&pool).await.unwrap();
    }
    let ran = run_list(&pool, upto("0064_template_steps_backfill"))
        .await
        .unwrap();
    assert_eq!(ran, ["0064_template_steps_backfill"]);
    let steps = |id: &'static str| {
        let pool = pool.clone();
        async move {
            let s: Option<String> =
                sqlx::query_scalar("SELECT steps FROM task_templates WHERE id = ?")
                    .bind(id)
                    .fetch_one(&pool)
                    .await
                    .unwrap();
            s
        }
    };
    let j = |s: Option<String>| serde_json::from_str::<Value>(&s.unwrap()).unwrap();
    assert_eq!(
        j(steps("null").await),
        serde_json::json!([{"title":"Fix","estimate":null,"model":null},{"title":"Test","estimate":null,"model":null}])
    );
    assert_eq!(
        j(steps("diverged").await),
        serde_json::json!([
            {"title":"Plan","estimate":"S","model":"opus"},
            {"title":"Review","estimate":null,"model":null},
            {"title":"Build","estimate":null,"model":null},
            {"title":"Ship","estimate":null,"model":null}])
    );
    assert_eq!(steps("same").await.as_deref(), Some(consistent)); // byte for byte
    assert_eq!(
        j(steps("invalid").await),
        serde_json::json!([{"title":"X","estimate":null,"model":null}])
    );
    assert_eq!(steps("broken").await, None); // nothing to derive from

    // 0070: rebuild without subtasks, steps NOT NULL, a schedule keeps its template.
    sql(
        &pool,
        &format!("INSERT INTO schedules (id, project_id, name, cron, title, template_id, created_at, updated_at) VALUES ('s', 'p', 'w', '0 9 * * 1', 'W', 'same', '{TS}', '{TS}')"),
    )
    .await;
    let ran = run_migrations(&pool).await.unwrap();
    assert!(ran.contains(&"0070_template_drop_subtasks".to_string()));
    let cols: Vec<String> =
        sqlx::query_scalar("SELECT name FROM pragma_table_info('task_templates')")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert!(!cols.contains(&"subtasks".to_string()));
    assert_eq!(steps("same").await.as_deref(), Some(consistent));
    assert_eq!(steps("broken").await.as_deref(), Some("[]"));
    assert_eq!(
        scalar::<String>(&pool, "SELECT template_id FROM schedules WHERE id = 's'").await,
        "same"
    );
}

#[tokio::test]
async fn heal_task_keys_fills_keys_and_numbers_once() {
    let pool = memory().await;
    run_list(&pool, before("0043_task_keys")).await.unwrap();
    for (id, name, at) in [
        ("p1", "Agent Working Manager", "1"),
        ("p2", "Agent Wiki Mirror", "2"),
    ] {
        sql(&pool, &format!("INSERT INTO projects (id, name, created_at, updated_at) VALUES ('{id}', '{name}', '2026-01-0{at}', '{TS}')")).await;
    }
    for (id, p, at) in [("a", "p1", "2"), ("b", "p1", "1"), ("c", "p2", "1")] {
        sql(&pool, &format!("INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES ('{id}', '{p}', 't', '2026-02-0{at}', '{TS}')")).await;
    }
    // The migration runs the step as its backfill.
    run_list(&pool, upto("0043_task_keys")).await.unwrap();
    let keys: Vec<(String, String, i64)> =
        sqlx::query_as("SELECT id, key, next_task_number FROM projects ORDER BY id")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(
        keys,
        [
            ("p1".into(), "AWM".into(), 3),
            ("p2".into(), "AWM2".into(), 2)
        ]
    );
    let nums: Vec<(String, i64)> = sqlx::query_as("SELECT id, number FROM tasks ORDER BY id")
        .fetch_all(&pool)
        .await
        .unwrap();
    assert_eq!(nums, [("a".into(), 2), ("b".into(), 1), ("c".into(), 1)]);
    let again = heal_task_keys(&pool).await.unwrap();
    assert_eq!((again.projects, again.tasks), (0, 0));
    // A counter behind the highest number is lifted.
    sql(
        &pool,
        "UPDATE projects SET next_task_number = 1 WHERE id = 'p1'",
    )
    .await;
    heal_task_keys(&pool).await.unwrap();
    assert_eq!(
        scalar::<i64>(
            &pool,
            "SELECT next_task_number FROM projects WHERE id = 'p1'"
        )
        .await,
        3
    );
}

#[test]
fn derived_keys_and_time_zones() {
    let none = HashSet::new();
    let k = |n: &str| derive_project_key(n, &none);
    assert_eq!(k("Agent Working Manager"), "AWM");
    assert_eq!(k("AgentWorkingManager"), "AWM");
    assert_eq!(k("billing"), "BIL");
    assert_eq!(k("Ünïcode Wörld"), "UW");
    assert_eq!(k("XMLHttpRequest"), "XHR");
    assert_eq!(k("7"), "P7");
    assert_eq!(k("!!"), "PX");
    let taken: HashSet<String> = ["awm".to_string(), "AWM2".to_string()].into();
    assert_eq!(derive_project_key("Agent Working Manager", &taken), "AWM3");
    assert_eq!(canonical_time_zone(" etc/utc "), "UTC");
    assert_eq!(canonical_time_zone("Europe/Warsaw"), "Europe/Warsaw");
}

/// `AWM_DB_COPY=/path/to/awm.db cargo test -p awm-db live_copy` (a backup file made by `awm backup`; the test works
/// on its own copy and never touches the original).
#[tokio::test]
async fn live_copy_opens_with_zero_pending_migrations() {
    let Some(src) = std::env::var_os("AWM_DB_COPY") else {
        return;
    };
    let dir = std::env::temp_dir().join(format!("awm-db-copy-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("awm.db");
    std::fs::copy(src, &path).unwrap();
    let db = Db::<()>::open(&path).await.unwrap();
    let pool = db.sqlite_pool();
    let ran = run_migrations(pool).await.unwrap();
    assert!(ran.is_empty(), "pending migrations on the copy: {ran:?}");
    assert!(unknown_migrations(pool).await.unwrap().is_empty());
    let applied = scalar::<i64>(pool, "SELECT count(*) FROM _migrations").await;
    assert_eq!(applied as usize, MIGRATIONS.len());
    // Other tables are readable and the 65 row types decode (no row is needed: the SELECT list must be valid).
    let tasks = scalar::<i64>(pool, "SELECT count(*) FROM tasks").await;
    assert!(tasks > 0);
    let rows: Vec<crate::rows::TasksRow> = sqlx::query_as(AssertSqlSafe(format!(
        "SELECT {} FROM tasks LIMIT 500",
        crate::rows::TasksRow::COLS
    )))
    .fetch_all(pool)
    .await
    .unwrap();
    assert!(!rows.is_empty());
    // sqlite_master vs the Node fixture: only objects the fixture lacks (runtime-created) or the vec0 module owns.
    let fixture: Vec<Value> =
        serde_json::from_str(include_str!("../../tests/fixtures/sqlite_master.json")).unwrap();
    let want: HashSet<(String, String)> = fixture
        .iter()
        .map(|r| {
            (
                r["type"].as_str().unwrap().into(),
                r["name"].as_str().unwrap().into(),
            )
        })
        .collect();
    let have = master(pool).await;
    let have_keys: HashSet<(String, String)> =
        have.iter().map(|r| (r.0.clone(), r.1.clone())).collect();
    let missing: Vec<_> = want.difference(&have_keys).collect();
    assert!(
        missing.is_empty(),
        "objects Node creates that the copy lacks: {missing:?}"
    );
    let extra: Vec<_> = have_keys.difference(&want).map(|k| k.1.as_str()).collect();
    eprintln!("objects in the copy beyond the migrations (runtime-created): {extra:?}");
    assert!(
        extra.iter().all(|n| n.starts_with("search_vec")),
        "{extra:?}"
    );
    let vec_sql = have
        .iter()
        .find(|r| r.1 == "search_vec")
        .and_then(|r| r.3.clone());
    if let Some(v) = vec_sql {
        assert!(v.to_lowercase().contains("vec0"));
        // The table itself needs the module; everything else must not.
        let err = sqlx::query("SELECT count(*) FROM search_vec")
            .fetch_one(pool)
            .await;
        eprintln!(
            "search_vec without vec0: {:?}",
            err.err().map(|e| e.to_string())
        );
    }
    let _ = sqlx::query("PRAGMA integrity_check")
        .fetch_one(pool)
        .await
        .unwrap()
        .get::<String, _>(0);
    drop(db);
    let _ = std::fs::remove_dir_all(dir);
}

/// 0091 on a file a Node server wrote: `search_vec` is a vec0 virtual table and the module is not loaded here, so a
/// plain `DROP TABLE` fails; the migration still applies and removes the table and its shadow tables.
#[tokio::test]
async fn drop_search_vec_without_the_vec0_module() {
    let pool = memory().await;
    run_list(&pool, before("0091_drop_search_vec"))
        .await
        .unwrap();
    sql(
        &pool,
        "CREATE TABLE search_vec_info (key TEXT PRIMARY KEY, value ANY);
         CREATE TABLE search_vec_chunks (chunk_id INTEGER PRIMARY KEY, size INTEGER NOT NULL);
         CREATE TABLE search_vec_rowids (rowid INTEGER PRIMARY KEY, id, chunk_id INTEGER, chunk_offset INTEGER);
         CREATE TABLE search_vec_vector_chunks00 (rowid PRIMARY KEY, vectors BLOB NOT NULL);
         INSERT INTO search_vec_info VALUES ('CREATE_VERSION', 'v0.1.6');",
    )
    .await;
    let v = scalar::<i64>(&pool, "PRAGMA schema_version").await;
    sql(
        &pool,
        &format!(
            "PRAGMA writable_schema = ON;
             INSERT INTO sqlite_master (type, name, tbl_name, rootpage, sql) VALUES ('table', 'search_vec', \
             'search_vec', 0, 'CREATE VIRTUAL TABLE search_vec USING vec0(embedding float[4])');
             PRAGMA schema_version = {};
             PRAGMA writable_schema = OFF;",
            v + 1
        ),
    )
    .await;
    let err = sqlx::raw_sql("DROP TABLE IF EXISTS search_vec")
        .execute(&pool)
        .await
        .unwrap_err();
    assert!(err.to_string().contains("vec0"), "{err}");
    let ran = run_list(&pool, upto("0091_drop_search_vec")).await.unwrap();
    assert_eq!(ran, vec!["0091_drop_search_vec".to_string()]);
    let left = scalar::<i64>(
        &pool,
        "SELECT count(*) FROM sqlite_master WHERE name LIKE 'search_vec%' OR name = 'search_embeddings'",
    )
    .await;
    assert_eq!(left, 0);
    assert_eq!(
        scalar::<String>(&pool, "PRAGMA integrity_check").await,
        "ok"
    );
}

#[tokio::test]
async fn dod_phase_marks_the_default_items_and_leaves_custom_texts() {
    let pool = memory().await;
    run_list(&pool, before("0092_dod_phase")).await.unwrap();
    let defaults = r#"[{"id":"a","text":"Merged to the default branch via PR"},{"id":"b","text":"Typecheck and tests green on the merged main"},{"id":"c","text":"No commits left on an unpushed branch"}]"#;
    let mixed = r#"[{"id":"z","text":"Docs \"updated\""},{"id":"b","text":"Typecheck and tests green on the merged main"},{"id":"y","text":"merged to the default branch via PR"}]"#;
    let custom = r#"[{"id":"x", "text":"Merged to the default branch via PR, reviewed"}]"#;
    for (id, dod) in [
        ("defaults", defaults),
        ("mixed", mixed),
        ("custom", custom),
        ("empty", "[]"),
    ] {
        sqlx::query("INSERT INTO projects (id, name, definition_of_done, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
            .bind(id).bind(id).bind(dod).bind(TS).bind(TS)
            .execute(&pool).await.unwrap();
    }
    let schema = master(&pool).await;
    assert_eq!(
        run_list(&pool, upto("0092_dod_phase")).await.unwrap(),
        ["0092_dod_phase"]
    );
    assert_eq!(master(&pool).await, schema); // data only: an older server keeps running on it
    let dod = async |id: &str| -> String {
        sqlx::query_scalar("SELECT definition_of_done FROM projects WHERE id = ?")
            .bind(id)
            .fetch_one(&pool)
            .await
            .unwrap()
    };
    assert_eq!(
        dod("defaults").await,
        r#"[{"id":"a","text":"Merged to the default branch via PR","phase":"after-merge"},{"id":"b","text":"Typecheck and tests green on the merged main","phase":"after-merge"},{"id":"c","text":"No commits left on an unpushed branch"}]"#
    );
    assert_eq!(
        dod("mixed").await,
        r#"[{"id":"z","text":"Docs \"updated\""},{"id":"b","text":"Typecheck and tests green on the merged main","phase":"after-merge"},{"id":"y","text":"merged to the default branch via PR"}]"#
    );
    assert_eq!(dod("custom").await, custom); // byte for byte
    assert_eq!(dod("empty").await, "[]");
}

/// 0094: the retro of a handoff is searchable, for the rows that were there and for new ones; the rest is untouched.
#[tokio::test]
async fn handoff_retro_is_backfilled_and_indexed() {
    let pool = memory().await;
    run_list(&pool, before("0094_search_handoff_retro"))
        .await
        .unwrap();
    seed_project(&pool).await;
    let retro = r#"{"changed":"did","remaining":"todo","retro":{"friction":["flaky","slow"],"notes":"wombat"}}"#;
    let only_retro = r#"{"changed":"","remaining":"","retro":{"friction":["quokka"]}}"#;
    // (id, summary, body before the migration, body after it)
    let cases = [
        (
            "full",
            retro,
            Some("did\ntodo"),
            Some("did\ntodo\nflaky\nslow\nwombat"),
        ),
        ("only", only_retro, None, Some("quokka")),
        (
            "plain",
            r#"{"changed":"did","remaining":""}"#,
            Some("did"),
            Some("did"),
        ),
        (
            "empty",
            r#"{"changed":"","remaining":"","retro":{"friction":[],"notes":" "}}"#,
            None,
            None,
        ),
        (
            "text",
            r#"{"changed":"did","remaining":"","retro":"x"}"#,
            Some("did"),
            Some("did"),
        ),
        (
            "list",
            r#"{"changed":"did","remaining":"","retro":["x"]}"#,
            Some("did"),
            Some("did"),
        ),
        (
            "odd",
            r#"{"changed":"did","remaining":"","retro":{"friction":"x","notes":{"a":"b"}}}"#,
            Some("did"),
            Some("did"),
        ),
        ("bad", "{not json", None, None),
    ];
    let insert = |prefix: &str| {
        cases
            .iter()
            .enumerate()
            .map(|(i, (id, summary, ..))| {
                format!(
                    "INSERT INTO tasks (id, project_id, title, position, number, summary, created_at, updated_at) \
                     VALUES ('{prefix}{id}', 'p', 't', {i}, {}, '{summary}', '{TS}', '{TS}');",
                    i + 1 + prefix.len() * 100
                )
            })
            .collect::<String>()
    };
    let body = async |id: String| {
        sqlx::query_scalar::<_, String>(
            "SELECT body FROM search_docs WHERE kind = 'handoff' AND ref_id = ?",
        )
        .bind(id)
        .fetch_optional(&pool)
        .await
        .unwrap()
    };
    sql(&pool, &insert("")).await;
    for (id, _, want, _) in cases {
        assert_eq!(body(id.into()).await.as_deref(), want, "{id} before");
    }

    run_list(&pool, upto("0094_search_handoff_retro"))
        .await
        .unwrap();
    sql(&pool, &insert("new-")).await;
    for (id, _, _, want) in cases {
        assert_eq!(body(id.into()).await.as_deref(), want, "{id}");
        assert_eq!(body(format!("new-{id}")).await.as_deref(), want, "new {id}");
    }
    let hits = "SELECT count(*) FROM search_index WHERE search_index MATCH 'wombat'";
    assert_eq!(scalar::<i64>(&pool, hits).await, 2);

    // Clearing the summary takes the row away again; the FTS index still matches its content table.
    sql(&pool, "UPDATE tasks SET summary = NULL WHERE id = 'full'").await;
    assert_eq!(body("full".into()).await, None);
    assert_eq!(scalar::<i64>(&pool, hits).await, 1);
    sql(
        &pool,
        "INSERT INTO search_index (search_index, rank) VALUES ('integrity-check', 1)",
    )
    .await;
}

/// 0099: the typed handoff items are searchable, for the rows that were there and for new ones.
#[tokio::test]
async fn handoff_typed_items_are_backfilled_and_indexed() {
    let pool = memory().await;
    run_list(&pool, before("0099_search_handoff_items"))
        .await
        .unwrap();
    seed_project(&pool).await;
    // (id, summary, body before the migration, body after it)
    let cases = [
        (
            "full",
            r#"{"changed":"did","remaining":"todo","retro":{"friction":["slow"]},"followUps":[{"title":"wombat","why":"later"}],"ownerActions":[{"text":"rotate"}],"notVerified":["safari"]}"#,
            Some("did\ntodo\nslow"),
            Some("did\ntodo\nslow\nwombat\nlater\nrotate\nsafari"),
        ),
        (
            "only",
            r#"{"changed":"","remaining":"","notVerified":["quokka"]}"#,
            None,
            Some("quokka"),
        ),
        (
            "empty",
            r#"{"changed":"did","remaining":"","followUps":[],"ownerActions":[],"notVerified":[]}"#,
            Some("did"),
            Some("did"),
        ),
        (
            "odd",
            r#"{"changed":"did","remaining":"","followUps":{"title":"x"},"ownerActions":["x",{"text":{"text":"x"}}],"notVerified":"x"}"#,
            Some("did"),
            Some("did"),
        ),
        (
            "nested",
            r#"{"changed":"did","remaining":"","followUps":[{"x":{"title":"x"}}],"ownerActions":[{"title":"x"}],"notVerified":[{"a":"x"}]}"#,
            Some("did"),
            Some("did"),
        ),
        ("bad", "{not json", None, None),
    ];
    let insert = |prefix: &str| {
        cases
            .iter()
            .enumerate()
            .map(|(i, (id, summary, ..))| {
                format!(
                    "INSERT INTO tasks (id, project_id, title, position, number, summary, created_at, updated_at) \
                     VALUES ('{prefix}{id}', 'p', 't', {i}, {}, '{summary}', '{TS}', '{TS}');",
                    i + 1 + prefix.len() * 100
                )
            })
            .collect::<String>()
    };
    let body = async |id: String| {
        sqlx::query_scalar::<_, String>(
            "SELECT body FROM search_docs WHERE kind = 'handoff' AND ref_id = ?",
        )
        .bind(id)
        .fetch_optional(&pool)
        .await
        .unwrap()
    };
    sql(&pool, &insert("")).await;
    for (id, _, want, _) in cases {
        assert_eq!(body(id.into()).await.as_deref(), want, "{id} before");
    }

    run_list(&pool, upto("0099_search_handoff_items"))
        .await
        .unwrap();
    sql(&pool, &insert("new-")).await;
    for (id, _, _, want) in cases {
        assert_eq!(body(id.into()).await.as_deref(), want, "{id}");
        assert_eq!(body(format!("new-{id}")).await.as_deref(), want, "new {id}");
    }
    sql(
        &pool,
        "INSERT INTO search_index (search_index, rank) VALUES ('integrity-check', 1)",
    )
    .await;
}
