use super::*;
use crate::pgtest::with_pg;
use crate::testutil::TempDir;
use std::path::PathBuf;

/// A migrated SQLite file with `statements` applied.
async fn source(dir: &TempDir, statements: &[&str]) -> PathBuf {
    let path = dir.path().join("awm.db");
    let db = crate::Db::<()>::open(&path).await.unwrap();
    db.migrate().await.unwrap();
    for sql in statements {
        sqlx::raw_sql(AssertSqlSafe(*sql))
            .execute(db.sqlite_pool())
            .await
            .unwrap_or_else(|e| panic!("{sql}: {e}"));
    }
    db.pool().close().await;
    path
}

async fn exec(path: &Path, sql: &str) {
    let pool = SqlitePool::connect_with(SqliteConnectOptions::new().filename(path))
        .await
        .unwrap();
    sqlx::raw_sql(AssertSqlSafe(sql))
        .execute(&pool)
        .await
        .unwrap();
    pool.close().await;
}

async fn one<T>(pool: &PgPool, sql: &'static str) -> T
where
    T: Send + Unpin + for<'r> sqlx::Decode<'r, sqlx::Postgres> + sqlx::Type<sqlx::Postgres>,
{
    sqlx::query_scalar(sql)
        .fetch_one(pool)
        .await
        .unwrap_or_else(|e| panic!("{sql}: {e}"))
}

const SEED: &[&str] = &[
    "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p', 'Łódź', 'x', 'x'), ('q', 'Q', 'x', 'x')",
    "UPDATE projects SET budget_usd = 0.1 + 0.2, pr_key_match = 0, review_required = 1 WHERE id = 'p'",
    "INSERT INTO agents (id, name, project_id, registered_at, last_seen_at) VALUES ('a', 'A', 'p', 'x', 'x')",
    // The child has the lower rowid.
    "INSERT INTO tasks (id, project_id, title, description, notes, created_at, updated_at) \
     VALUES ('child', 'p', 'tab\there', 'back\\slash \\N \\. \"q\"' || char(13, 10) || 'line', '', 'x', '2026-01-01T00:00:00.000Z'), \
            ('parent', 'p', '\\N', NULL, NULL, 'x', 'x')",
    "UPDATE tasks SET parent_id = 'parent', files = '[\"a\\\\u0000.rs\"]', summary = '{\"changed\":\"did\\n\\\"it\\\"\",\"remaining\":\"\"}' WHERE id = 'child'",
    "INSERT INTO subtasks (id, task_id, title, created_at, updated_at) VALUES ('s', 'child', 'step', 'x', 'x')",
    "INSERT INTO task_criteria (id, task_id, text, done, created_at, updated_at) VALUES ('c1', 'child', 'yes', 1, 'x', 'x'), ('c0', 'child', 'no', 0, 'x', 'x')",
    "INSERT INTO webhooks (id, project_id, name, url, events, headers, created_at, updated_at) \
     VALUES ('w', 'p', 'W', 'http://x', '[]', '{\"b\": 1,  \"a\": 2}', 'x', 'x')",
    "INSERT INTO messages (id, project_id, text, created_at) VALUES ('m1', 'p', 'one', 'x'), ('m2', 'p', 'two', 'x'), ('m3', 'p', 'three', 'x')",
    // AUTOINCREMENT does not give 3 out again; server_events is empty but not at the start.
    "DELETE FROM messages WHERE id = 'm3'",
    "INSERT INTO server_events (origin, payload, created_at) VALUES ('o', '{}', 'x'), ('o', '{}', 'x')",
    "DELETE FROM server_events",
    "INSERT INTO activity (id, project_id, type, payload, created_at) VALUES ('a1', 'p', 'task.created', '{\"n\":1.50}', 'x')",
];

#[tokio::test]
async fn copies_every_table_and_refuses_a_second_run() {
    with_pg(|pool| async move {
        let dir = TempDir::new("pg-copy");
        let path = source(&dir, SEED).await;
        let copied = copy_to_pg(&path, &pool).await.unwrap();

        // Counts of every table against the source, and search_docs, which the triggers filled.
        let lite = open_source(&path).await.unwrap();
        let names: BTreeSet<&str> = copied.iter().map(|(t, _)| t.as_str()).collect();
        assert_eq!(names.len(), copied.len());
        assert!(names.contains("agent_parks") && !names.contains("search_docs"));
        for table in names.iter().copied().chain(["search_docs"]) {
            let sql = format!("SELECT count(*) FROM {table}");
            let want: i64 = sqlx::query_scalar(AssertSqlSafe(sql.clone()))
                .fetch_one(&lite)
                .await
                .unwrap();
            let got: i64 = sqlx::query_scalar(AssertSqlSafe(sql))
                .fetch_one(&pool)
                .await
                .unwrap();
            assert_eq!(got, want, "{table}");
            if let Some((_, n)) = copied.iter().find(|(t, _)| t == table) {
                assert_eq!(n.rows as i64, want, "{table}");
            }
        }
        const DOCS: &str = "SELECT kind || '|' || ref_id || '|' || title || '|' || body FROM search_docs ORDER BY kind, ref_id";
        let want: Vec<String> = sqlx::query_scalar(DOCS).fetch_all(&lite).await.unwrap();
        let got: Vec<String> = sqlx::query_scalar(DOCS).fetch_all(&pool).await.unwrap();
        assert_eq!(got, want);
        assert!(got.iter().any(|d| d.starts_with("handoff|child|")), "{got:?}");

        let (title, description, updated): (String, String, String) =
            sqlx::query_as("SELECT title, description, updated_at FROM tasks WHERE parent_id = 'parent'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(title, "tab\there");
        assert_eq!(description, "back\\slash \\N \\. \"q\"\r\nline");
        assert_eq!(updated, "2026-01-01T00:00:00.000Z");
        assert_eq!(one::<String>(&pool, "SELECT title FROM tasks WHERE id = 'parent' AND description IS NULL").await, "\\N");
        assert_eq!(one::<String>(&pool, "SELECT files->>0 FROM tasks WHERE id = 'child'").await, "a\\u0000.rs");
        assert_eq!(one::<String>(&pool, "SELECT headers::text FROM webhooks").await, "{\"b\": 1,  \"a\": 2}");
        assert_eq!(one::<f64>(&pool, "SELECT budget_usd FROM projects WHERE NOT pr_key_match AND review_required").await, 0.1 + 0.2);
        assert_eq!(one::<String>(&pool, "SELECT string_agg(id, ',') FROM task_criteria WHERE done").await, "c1");
        // The planner has statistics at once; autovacuum would come late.
        assert!(one::<i64>(&pool, "SELECT count(*) FROM pg_stats WHERE schemaname = current_schema() AND tablename = 'tasks'").await > 0);

        // The numbers go on where SQLite would.
        for (sql, want) in [
            ("INSERT INTO messages (id, project_id, text, created_at) VALUES ('m4', 'p', 'four', 'x') RETURNING seq", 4),
            ("INSERT INTO server_events (origin, payload, created_at) VALUES ('o', '{}', 'x') RETURNING seq", 3),
            ("INSERT INTO tasks (id, project_id, title, created_at, updated_at) VALUES ('t3', 'p', 'T', 'x', 'x') RETURNING rowid", 3),
            ("INSERT INTO sprints (id, project_id, name, start_date, end_date, created_at, updated_at) VALUES ('sp', 'p', 'S', 'x', 'x', 'x', 'x') RETURNING rowid", 1),
        ] {
            assert_eq!(one::<i64>(&pool, sql).await, want, "{sql}");
        }

        let refused = copy_to_pg(&path, &pool).await.unwrap_err().to_string();
        assert!(refused.contains("not empty") && refused.contains("tasks"), "{refused}");
        assert_eq!(one::<i64>(&pool, "SELECT count(*) FROM messages").await, 3);
        lite.close().await;
    })
    .await;
}

#[tokio::test]
async fn refuses_what_postgres_cannot_hold_and_can_be_rerun() {
    with_pg(|pool| async move {
        let dir = TempDir::new("pg-copy-bad");
        let path = source(&dir, SEED).await;
        exec(
            &path,
            "UPDATE tasks SET notes = 'secret' || char(0) WHERE id = 'child'; \
             UPDATE activity SET payload = '{\"secret\":\"\\u0000\"}'; \
             UPDATE webhooks SET events = 'secret', enabled = 7; \
             PRAGMA foreign_keys = OFF; UPDATE task_criteria SET task_id = 'secret'",
        )
        .await;
        let e = copy_to_pg(&path, &pool).await.unwrap_err().to_string();
        for part in [
            "tasks.notes: NUL character in text (1 row(s))",
            "activity.payload: NUL character in JSON",
            "webhooks.events: invalid JSON",
            "webhooks.enabled: boolean that is not 0 or 1",
            "task_criteria: foreign key to a missing row of tasks",
        ] {
            assert!(e.contains(part), "{part} in {e}");
        }
        assert!(!e.contains("secret"), "{e}");

        // Refused by PostgreSQL itself, after other tables were copied.
        exec(
            &path,
            "UPDATE tasks SET notes = ''; UPDATE activity SET payload = '{}'; UPDATE webhooks SET events = '[]', enabled = 1; \
             UPDATE task_criteria SET task_id = 'child'; \
             PRAGMA ignore_check_constraints = ON; UPDATE tasks SET status = 'secret' WHERE id = 'child'",
        )
        .await;
        let e = copy_to_pg(&path, &pool).await.unwrap_err().to_string();
        assert!(e.contains("Copying tasks failed") && e.contains("status"), "{e}");
        assert!(!e.contains("secret"), "{e}");
        assert_eq!(one::<i64>(&pool, "SELECT count(*) FROM projects").await, 0);

        exec(&path, "UPDATE tasks SET status = 'todo'; ALTER TABLE labels ADD COLUMN extra TEXT").await;
        let e = copy_to_pg(&path, &pool).await.unwrap_err().to_string();
        assert!(e.contains("Only in SQLite: labels.extra."), "{e}");

        exec(&path, "ALTER TABLE labels DROP COLUMN extra; DELETE FROM _migrations WHERE id = '0100_agent_parks'").await;
        let e = copy_to_pg(&path, &pool).await.unwrap_err().to_string();
        assert!(e.contains("1 pending migration"), "{e}");

        exec(&path, "INSERT INTO _migrations VALUES ('0100_agent_parks', 'x')").await;
        copy_to_pg(&path, &pool).await.unwrap();
        assert_eq!(one::<i64>(&pool, "SELECT count(*) FROM tasks").await, 2);
    })
    .await;
}

#[tokio::test]
async fn a_changed_or_lost_row_is_noticed_and_nothing_is_kept() {
    with_pg(|pool| async move {
        let dir = TempDir::new("pg-copy-verify");
        let path = source(&dir, SEED).await;
        pg::run_migrations(&pool).await.unwrap();
        let run = async |sql: &'static str| sqlx::raw_sql(sql).execute(&pool).await.unwrap();
        run("CREATE FUNCTION tamper() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN \
               IF NEW.id = 'c0' THEN NEW.done := TRUE; END IF; RETURN NEW; END $$; \
             CREATE FUNCTION tamper_json() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN \
               NEW.payload := jsonb_set(NEW.payload, '{n}', '1.51'); RETURN NEW; END $$; \
             CREATE FUNCTION lose() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN \
               DELETE FROM messages WHERE id = 'm1'; RETURN NULL; END $$; \
             CREATE TRIGGER tamper BEFORE INSERT ON task_criteria FOR EACH ROW EXECUTE FUNCTION tamper(); \
             CREATE TRIGGER tamper BEFORE INSERT ON activity FOR EACH ROW EXECUTE FUNCTION tamper_json(); \
             CREATE TRIGGER lose AFTER INSERT ON messages EXECUTE FUNCTION lose()")
        .await;
        let e = copy_to_pg(&path, &pool).await.unwrap_err().to_string();
        let mut lines: Vec<&str> = e.lines().skip(1).map(str::trim).collect();
        lines.sort_unstable();
        assert_eq!(
            lines,
            [
                "activity: 1 row(s) in SQLite, 1 in PostgreSQL, with other values",
                "messages: 2 row(s) in SQLite, 1 in PostgreSQL",
                "task_criteria: 2 row(s) in SQLite, 2 in PostgreSQL, with other values",
            ],
            "{e}"
        );
        assert_eq!(one::<i64>(&pool, "SELECT count(*) FROM projects").await, 0);

        run("DROP FUNCTION tamper, tamper_json, lose CASCADE").await;
        copy_to_pg(&path, &pool).await.unwrap();
    })
    .await;
}

#[test]
fn the_checksum_sees_values_and_not_their_spelling() {
    let table = |kind| Table {
        name: "t".into(),
        columns: ["a", "b"]
            .map(|name| Column {
                name: name.into(),
                kind,
                nullable: true,
                identity: false,
            })
            .into(),
    };
    let sum = |kind, rows: &[[Option<&str>; 2]]| {
        let mut sum = Sum::default();
        for row in rows {
            let row = row.map(|v| Value::Text(v.map(String::from)));
            sum.add(&table(kind), &row).unwrap();
        }
        sum
    };
    let json = |v| sum(Kind::Jsonb, &[[Some(v), None]]);
    assert_eq!(
        json(r#"{"b":[1e2,-0,1.50],"a":"\u00e9","a":"\u0142"}"#),
        json(r#"{"a": "ł", "b": [100, 0, 1.5]}"#)
    );
    for other in [
        r#"{"a":"ł","b":[0,100,1.5]}"#,
        r#"{"a":"ł","b":[100,0,1.51]}"#,
        r#"{"a":"ł"}"#,
    ] {
        assert_ne!(json(r#"{"a":"ł","b":[100,0,1.5]}"#), json(other), "{other}");
    }
    assert_ne!(json("1"), json("\"1\""));

    let text = |rows: &[[Option<&str>; 2]]| sum(Kind::Text, rows);
    let (x, y) = ([Some("ab"), Some("c")], [Some("a"), Some("bc")]);
    assert_eq!(text(&[x, y]), text(&[y, x]));
    assert_ne!(text(&[x]), text(&[y]));
    assert_ne!(text(&[x, x]), text(&[y, y]));
    assert_ne!(text(&[[None, Some("")]]), text(&[[Some(""), None]]));
    assert_ne!(
        sum(Kind::Json, &[[Some("{ }"), None]]),
        sum(Kind::Json, &[[Some("{}"), None]])
    );
}

#[tokio::test]
async fn refuses_a_database_without_a_utf8_locale() {
    with_pg(|pool| async move {
        let name = format!("{}_c", crate::pgtest::database_name(&pool).await);
        let run = async |sql: String| {
            sqlx::query(AssertSqlSafe(sql))
                .execute(&pool)
                .await
                .unwrap();
        };
        run(format!(
            "CREATE DATABASE {name} TEMPLATE template0 ENCODING 'UTF8' LOCALE 'C'"
        ))
        .await;
        let c = PgPool::connect_with((*pool.connect_options()).clone().database(&name))
            .await
            .unwrap();
        let e = check_target(&mut c.acquire().await.unwrap()).await;
        c.close().await;
        run(format!("DROP DATABASE {name} WITH (FORCE)")).await;
        assert!(e.unwrap_err().to_string().contains("UTF-8 locale"));
    })
    .await;
}
