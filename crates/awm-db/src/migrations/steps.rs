//! The programmatic steps (`run`) of the migrations and the data-healing helpers, ported from
//! `packages/server/src/db/migrations.ts` and `db/task-keys.ts`. Each step runs inside the migration's transaction.

use super::MigrateError;
use crate::BoxFut;
use serde_json::{Map, Value};
use sqlx::{AssertSqlSafe, Connection, SqliteConnection, SqlitePool};
use std::collections::HashSet;
use unicode_normalization::UnicodeNormalization;

type R<T = ()> = Result<T, MigrateError>;

fn fail<T>(m: &str) -> R<T> {
    Err(MigrateError::Failed(m.to_string()))
}

async fn exec(conn: &mut SqliteConnection, sql: &str) -> R {
    sqlx::raw_sql(AssertSqlSafe(sql.to_string()))
        .execute(conn)
        .await?;
    Ok(())
}

async fn column_names(conn: &mut SqliteConnection, table: &str) -> R<Vec<String>> {
    Ok(sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT name FROM pragma_table_info('{table}')"
    )))
    .fetch_all(conn)
    .await?)
}

/// `sql` of the indexes and triggers of `table` (recreated after a rebuild).
async fn dependents(conn: &mut SqliteConnection, table: &str) -> R<Vec<String>> {
    Ok(sqlx::query_scalar(
        "SELECT sql FROM sqlite_master WHERE type IN ('index', 'trigger') AND tbl_name = ? AND sql IS NOT NULL",
    )
    .bind(table)
    .fetch_all(conn)
    .await?)
}

// --- 0023: widen tasks.status CHECK ------------------------------------------------------------------------------

const STATUS_CHECK_V0: &str = "CHECK (status IN ('todo', 'in_progress', 'done', 'blocked'))";
const STATUS_CHECK_V1: &str =
    "CHECK (status IN ('todo', 'in_progress', 'in_review', 'done', 'blocked'))";

/// Length of `CREATE TABLE <tasks quoted or not> (` at the start of `ddl` (case-insensitive), as the Node regex
/// `^CREATE TABLE\s+("tasks"|`tasks`|\[tasks\]|tasks)\s*\(`.
fn create_tasks_prefix(ddl: &str) -> Option<usize> {
    let b = ddl.as_bytes();
    let head = b"CREATE TABLE";
    if b.len() < head.len() || !b[..head.len()].eq_ignore_ascii_case(head) {
        return None;
    }
    let mut i = head.len();
    let ws = |b: &[u8], mut i: usize| {
        while i < b.len() && (b[i] as char).is_ascii_whitespace() {
            i += 1;
        }
        i
    };
    let j = ws(b, i);
    if j == i {
        return None;
    }
    i = j;
    let name = ["\"tasks\"", "`tasks`", "[tasks]", "tasks"]
        .into_iter()
        .find(|n| b.len() >= i + n.len() && b[i..i + n.len()].eq_ignore_ascii_case(n.as_bytes()))?;
    i = ws(b, i + name.len());
    (b.get(i) == Some(&b'(')).then_some(i + 1)
}

pub(super) fn widen_task_status_check(conn: &mut SqliteConnection) -> BoxFut<'_, R> {
    Box::pin(async move {
        let ddl: Option<String> = sqlx::query_scalar(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tasks'",
        )
        .fetch_optional(&mut *conn)
        .await?;
        let Some(ddl) = ddl else {
            return fail("widenTaskStatusCheck: table tasks not found");
        };
        if ddl.contains(STATUS_CHECK_V1) {
            return Ok(());
        }
        if !ddl.contains(STATUS_CHECK_V0) {
            return fail("widenTaskStatusCheck: unexpected tasks.status CHECK");
        }
        let widened = ddl.replacen(STATUS_CHECK_V0, STATUS_CHECK_V1, 1);
        let Some(at) = create_tasks_prefix(&widened) else {
            return fail("widenTaskStatusCheck: unexpected tasks DDL");
        };
        let create = format!("CREATE TABLE tasks_rebuild ({}", &widened[at..]);
        let deps = dependents(conn, "tasks").await?;
        exec(conn, &create).await?;
        exec(conn, "INSERT INTO tasks_rebuild SELECT * FROM tasks").await?;
        exec(conn, "DROP TABLE tasks").await?;
        exec(conn, "ALTER TABLE tasks_rebuild RENAME TO tasks").await?;
        for sql in deps {
            exec(conn, &sql).await?;
        }
        Ok(())
    })
}

// --- 0030: canonical schedule time zones -------------------------------------------------------------------------

/// The standard spelling of a time zone name (`canonicalTimeZone` of `packages/shared/src/cron.ts`).
// shortcut: no tz database here, only the UTC aliases ICU folds to "UTC" (case-insensitive) and a trim; swap for the
// awm-shared helper (AWM-718) once it exists. Live data was canonicalised by the Node run of this migration.
pub fn canonical_time_zone(tz: &str) -> String {
    let name = tz.trim();
    const UTC: [&str; 9] = [
        "utc",
        "etc/utc",
        "gmt",
        "etc/gmt",
        "uct",
        "etc/uct",
        "zulu",
        "etc/zulu",
        "universal",
    ];
    if UTC.iter().any(|u| name.eq_ignore_ascii_case(u)) {
        "UTC".to_string()
    } else {
        name.to_string()
    }
}

pub(super) fn canonicalise_schedule_time_zones(conn: &mut SqliteConnection) -> BoxFut<'_, R> {
    Box::pin(async move {
        for table in ["schedules", "project_digests"] {
            let rows: Vec<(i64, String)> = sqlx::query_as(AssertSqlSafe(format!(
                "SELECT rowid, timezone FROM {table}"
            )))
            .fetch_all(&mut *conn)
            .await?;
            for (id, tz) in rows {
                let canonical = canonical_time_zone(&tz);
                if canonical != tz {
                    sqlx::query(AssertSqlSafe(format!(
                        "UPDATE {table} SET timezone = ? WHERE rowid = ?"
                    )))
                    .bind(canonical)
                    .bind(id)
                    .execute(&mut *conn)
                    .await?;
                }
            }
        }
        Ok(())
    })
}

// --- 0043: task keys ---------------------------------------------------------------------------------------------

/// `deriveProjectKey` of `packages/shared/src/index.ts`: a 2..10 character upper-case key from the project name,
/// unique among `taken` (compared upper-cased). Replace with the awm-shared helper (AWM-718) when it lands.
pub fn derive_project_key(name: &str, taken: &HashSet<String>) -> String {
    let used: HashSet<String> = taken.iter().map(|t| t.to_uppercase()).collect();
    let ascii: Vec<char> = name
        .nfd()
        .filter(|c| !('\u{300}'..='\u{36f}').contains(c))
        .collect();
    // ([a-z])([A-Z]) -> "$1 $2" and ([A-Z]+)([A-Z][a-z]) -> "$1 $2"
    let mut spaced = String::new();
    for (i, &c) in ascii.iter().enumerate() {
        if i > 0 {
            let p = ascii[i - 1];
            let lower_upper = p.is_ascii_lowercase() && c.is_ascii_uppercase();
            let run_end = p.is_ascii_uppercase()
                && c.is_ascii_uppercase()
                && ascii.get(i + 1).is_some_and(|n| n.is_ascii_lowercase());
            if lower_upper || run_end {
                spaced.push(' ');
            }
        }
        spaced.push(c);
    }
    let words: Vec<&str> = spaced
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect();
    let mut base: String = if words.len() > 1 {
        words
            .iter()
            .take(5)
            .filter_map(|w| w.chars().next())
            .collect()
    } else {
        words.first().map_or("", |w| w).chars().take(3).collect()
    };
    base = base.to_uppercase();
    if base.is_empty() {
        base = "PX".into();
    }
    if !base.starts_with(|c: char| c.is_ascii_uppercase()) {
        base = format!("P{base}");
    }
    if base.len() < 2 {
        base.push('X');
    }
    let mut key = base.clone();
    let mut n = 2;
    while used.contains(&key) {
        let suffix = n.to_string();
        let keep: String = base.chars().take(10 - suffix.len()).collect();
        key = format!("{keep}{suffix}");
        n += 1;
    }
    key
}

/// What [`heal_task_keys`] filled.
#[derive(Debug, PartialEq, Eq)]
pub struct Healed {
    pub projects: u64,
    pub tasks: u64,
}

/// `healTaskKeys`: every project without a key gets a derived one, every task without a number the next numbers of
/// its project (creation order), and `projects.next_task_number` is lifted above the highest number in use. Only NULL
/// rows are touched (idempotent). No activity rows, no events. The caller owns the transaction; use
/// [`heal_task_keys`] for a standalone run.
pub async fn heal_task_keys_in(conn: &mut SqliteConnection) -> R<Healed> {
    let (p, t, behind): (i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM projects WHERE key IS NULL),
                (SELECT count(*) FROM tasks WHERE number IS NULL),
                (SELECT count(*) FROM projects p WHERE p.next_task_number <=
                   (SELECT coalesce(max(t.number), 0) FROM tasks t WHERE t.project_id = p.id))",
    )
    .fetch_one(&mut *conn)
    .await?;
    if p == 0 && t == 0 && behind == 0 {
        return Ok(Healed {
            projects: 0,
            tasks: 0,
        });
    }
    let mut taken: HashSet<String> =
        sqlx::query_scalar::<_, String>("SELECT key FROM projects WHERE key IS NOT NULL")
            .fetch_all(&mut *conn)
            .await?
            .into_iter()
            .map(|k| k.to_uppercase())
            .collect();
    let unkeyed: Vec<(String, String)> = sqlx::query_as(
        "SELECT id, name FROM projects WHERE key IS NULL ORDER BY created_at, rowid",
    )
    .fetch_all(&mut *conn)
    .await?;
    let mut healed = Healed {
        projects: 0,
        tasks: 0,
    };
    for (id, name) in unkeyed {
        let key = derive_project_key(&name, &taken);
        taken.insert(key.clone());
        sqlx::query("UPDATE projects SET key = ? WHERE id = ?")
            .bind(key)
            .bind(id)
            .execute(&mut *conn)
            .await?;
        healed.projects += 1;
    }
    let project_ids: Vec<String> =
        sqlx::query_scalar("SELECT id FROM projects ORDER BY created_at, rowid")
            .fetch_all(&mut *conn)
            .await?;
    for pid in project_ids {
        // The last number handed out: the counter, or the highest number in use when the counter is behind.
        let mut last: i64 = sqlx::query_scalar(
            "SELECT max(p.next_task_number - 1, coalesce((SELECT max(t.number) FROM tasks t WHERE t.project_id = p.id), 0))
               FROM projects p WHERE p.id = ?",
        )
        .bind(&pid)
        .fetch_one(&mut *conn)
        .await?;
        let unnumbered: Vec<String> = sqlx::query_scalar(
            "SELECT id FROM tasks WHERE project_id = ? AND number IS NULL ORDER BY created_at, rowid",
        )
        .bind(&pid)
        .fetch_all(&mut *conn)
        .await?;
        for tid in unnumbered {
            last += 1;
            sqlx::query("UPDATE tasks SET number = ? WHERE id = ?")
                .bind(last)
                .bind(tid)
                .execute(&mut *conn)
                .await?;
            healed.tasks += 1;
        }
        sqlx::query(
            "UPDATE projects SET next_task_number = ? WHERE id = ? AND next_task_number <> ?",
        )
        .bind(last + 1)
        .bind(&pid)
        .bind(last + 1)
        .execute(&mut *conn)
        .await?;
    }
    Ok(healed)
}

/// `healTaskKeys` in its own `BEGIN IMMEDIATE` transaction (the server runs it at boot).
pub async fn heal_task_keys(pool: &SqlitePool) -> R<Healed> {
    let mut conn = pool.acquire().await?;
    let mut tx = conn.begin_with("BEGIN IMMEDIATE").await?;
    match heal_task_keys_in(&mut tx).await {
        Ok(h) => {
            tx.commit().await?;
            Ok(h)
        }
        Err(e) => {
            let _ = tx.rollback().await;
            Err(e)
        }
    }
}

pub(super) fn heal_task_keys_step(conn: &mut SqliteConnection) -> BoxFut<'_, R> {
    Box::pin(async move { heal_task_keys_in(conn).await.map(|_| ()) })
}

// --- columns added only when missing ----------------------------------------------------------------------------

async fn add_column_if_missing(
    conn: &mut SqliteConnection,
    table: &str,
    column: &str,
    ddl: &str,
) -> R {
    if !column_names(conn, table).await?.iter().any(|c| c == column) {
        exec(conn, &format!("ALTER TABLE {table} ADD COLUMN {ddl}")).await?;
    }
    Ok(())
}

pub(super) fn add_users_email(conn: &mut SqliteConnection) -> BoxFut<'_, R> {
    Box::pin(add_column_if_missing(conn, "users", "email", "email TEXT"))
}

pub(super) fn add_comment_parent(conn: &mut SqliteConnection) -> BoxFut<'_, R> {
    Box::pin(add_column_if_missing(
        conn,
        "task_comments",
        "parent_comment_id",
        "parent_comment_id TEXT",
    ))
}

pub(super) fn add_app_type_columns(conn: &mut SqliteConnection) -> BoxFut<'_, R> {
    Box::pin(async move {
        for table in ["tasks", "milestones", "task_templates"] {
            add_column_if_missing(
                conn,
                table,
                "app_type_id",
                "app_type_id TEXT REFERENCES app_types(id) ON DELETE SET NULL",
            )
            .await?;
        }
        exec(
            conn,
            "CREATE INDEX IF NOT EXISTS tasks_app_type_idx ON tasks(app_type_id) WHERE app_type_id IS NOT NULL",
        )
        .await
    })
}

// --- 0064 / 0070: template steps ---------------------------------------------------------------------------------

fn parse_json(text: &Option<String>) -> Option<Value> {
    serde_json::from_str(text.as_deref()?).ok()
}

/// `parseJson(...)` of the Node code: `Some(array)` only for a JSON array.
fn parse_array(text: &Option<String>) -> Option<Vec<Value>> {
    match parse_json(text)? {
        Value::Array(a) => Some(a),
        _ => None,
    }
}

/// `backfillTemplateSteps`: writes `task_templates.steps` from `subtasks` where it is missing or its titles diverge.
pub async fn backfill_template_steps(conn: &mut SqliteConnection) -> R {
    let rows: Vec<(String, String, Option<String>)> =
        sqlx::query_as("SELECT id, subtasks, steps FROM task_templates")
            .fetch_all(&mut *conn)
            .await?;
    for (id, subtasks, steps) in rows {
        let Some(titles) = parse_array(&Some(subtasks)) else {
            continue;
        };
        let Some(titles) = titles
            .iter()
            .map(|t| t.as_str())
            .collect::<Option<Vec<&str>>>()
        else {
            continue; // nothing to derive from
        };
        let stored = parse_array(&steps);
        // title of the stored step at i (an array element is an object in JS but has no title)
        let title_at = |i: usize| -> Option<&Value> {
            stored
                .as_ref()?
                .get(i)
                .and_then(|s| s.as_object())
                .and_then(|o| o.get("title"))
        };
        let same_title = |i: usize, t: &str| title_at(i).and_then(|v| v.as_str()) == Some(t);
        if stored.as_ref().is_some_and(|s| s.len() == titles.len())
            && titles.iter().enumerate().all(|(i, t)| same_title(i, t))
        {
            continue; // consistent
        }
        let out: Vec<Value> = titles
            .iter()
            .enumerate()
            .map(|(i, t)| {
                let mut m = Map::new();
                m.insert("title".into(), Value::String((*t).to_string()));
                let at = if same_title(i, t) {
                    stored.as_ref().and_then(|s| s[i].as_object())
                } else {
                    None
                };
                for k in ["estimate", "model"] {
                    let v = at
                        .and_then(|o| o.get(k))
                        .filter(|v| !v.is_null())
                        .cloned()
                        .unwrap_or(Value::Null);
                    m.insert(k.into(), v);
                }
                Value::Object(m)
            })
            .collect();
        sqlx::query("UPDATE task_templates SET steps = ? WHERE id = ?")
            .bind(Value::Array(out).to_string())
            .bind(id)
            .execute(&mut *conn)
            .await?;
    }
    Ok(())
}

pub(super) fn backfill_template_steps_step(conn: &mut SqliteConnection) -> BoxFut<'_, R> {
    Box::pin(backfill_template_steps(conn))
}

const TEMPLATE_COLUMNS_V2: [&str; 12] = [
    "id",
    "project_id",
    "name",
    "description",
    "created_at",
    "updated_at",
    "label_ids",
    "task_description",
    "criteria",
    "priority",
    "estimate",
    "steps",
];

/// `\bsubtasks\b` (ASCII word characters).
fn mentions_subtasks(sql: &str) -> bool {
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    sql.match_indices("subtasks").any(|(i, m)| {
        !sql[..i].chars().next_back().is_some_and(word)
            && !sql[i + m.len()..].chars().next().is_some_and(word)
    })
}

pub(super) fn drop_template_subtasks(conn: &mut SqliteConnection) -> BoxFut<'_, R> {
    Box::pin(async move {
        let cols = column_names(conn, "task_templates").await?;
        if !cols.iter().any(|c| c == "subtasks") {
            return Ok(()); // already rebuilt
        }
        let mut have = cols.clone();
        have.sort();
        let mut want: Vec<&str> = TEMPLATE_COLUMNS_V2.to_vec();
        want.push("subtasks");
        want.sort();
        if have != want {
            return fail(&format!(
                "dropTemplateSubtasks: unexpected task_templates columns {}",
                cols.join(", ")
            ));
        }
        backfill_template_steps(conn).await?;
        let rows: Vec<(String, Option<String>)> =
            sqlx::query_as("SELECT id, steps FROM task_templates")
                .fetch_all(&mut *conn)
                .await?;
        for (id, steps) in rows {
            if parse_array(&steps).is_none() {
                sqlx::query("UPDATE task_templates SET steps = '[]' WHERE id = ?")
                    .bind(id)
                    .execute(&mut *conn)
                    .await?;
            }
        }
        let deps = dependents(conn, "task_templates").await?;
        if deps.iter().any(|s| mentions_subtasks(s)) {
            return fail(
                "dropTemplateSubtasks: an index or trigger on task_templates uses subtasks",
            );
        }
        exec(
            conn,
            "
CREATE TABLE task_templates_rebuild (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE,
  description TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  label_ids TEXT NOT NULL DEFAULT '[]',
  task_description TEXT,
  criteria TEXT NOT NULL DEFAULT '[]',
  priority TEXT,
  estimate TEXT,
  steps TEXT NOT NULL DEFAULT '[]'
)",
        )
        .await?;
        let list = TEMPLATE_COLUMNS_V2.join(", ");
        exec(
            conn,
            &format!(
                "INSERT INTO task_templates_rebuild ({list}) SELECT {list} FROM task_templates"
            ),
        )
        .await?;
        exec(conn, "DROP TABLE task_templates").await?;
        exec(
            conn,
            "ALTER TABLE task_templates_rebuild RENAME TO task_templates",
        )
        .await?;
        for sql in deps {
            exec(conn, &sql).await?;
        }
        Ok(())
    })
}
