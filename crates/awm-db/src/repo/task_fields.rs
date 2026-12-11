//! Queries and SQL fragments of the task field values (`services/task-fields.ts`, CONTRACT "Custom fields").
//!
//! The fragments (`sort_key`, the `match_*` conditions, `text_term_match`) are conditions / expressions on a `tasks`
//! row (table name `tasks`, unaliased) with `?` placeholders: [`SqlFrag`] carries the text and its binds in order, so
//! the task-list queries (`task_queries`) can splice them into a statement and bind them. Everything user supplied
//! is a bind; only constants and counts of placeholders are formatted into the text.

use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

/// The value columns of one stored field value (exactly one set for a non-empty value).
#[derive(Debug, Clone, PartialEq, Default)]
pub struct ValueCols {
    pub value_text: Option<String>,
    pub value_num: Option<f64>,
    /// JSON text of a list of option ids.
    pub value_json: Option<String>,
}

/// `(task_id, field_id, field type, value columns)` of a value of a live field.
pub type TaskValueRow = (String, String, String, ValueCols);

/// One bound value of a [`SqlFrag`].
#[derive(Debug, Clone, PartialEq)]
pub enum Bind {
    Text(String),
    Num(f64),
}

/// SQL text with `?` placeholders and the values bound to them, in order.
#[derive(Debug, Clone, PartialEq)]
pub struct SqlFrag {
    pub sql: String,
    pub binds: Vec<Bind>,
}

impl SqlFrag {
    fn new(sql: impl Into<String>, binds: Vec<Bind>) -> Self {
        Self {
            sql: sql.into(),
            binds,
        }
    }

    /// A condition that matches nothing.
    pub fn zero() -> Self {
        Self::new("0", vec![])
    }

    /// `NOT (self)`.
    pub fn negate(self) -> Self {
        Self::new(format!("NOT ({})", self.sql), self.binds)
    }

    /// `((a) AND (b) ..)`; `None` for no parts.
    pub fn and_all(parts: Vec<SqlFrag>) -> Option<Self> {
        if parts.is_empty() {
            return None;
        }
        let sql = parts
            .iter()
            .map(|p| format!("({})", p.sql))
            .collect::<Vec<_>>()
            .join(" AND ");
        Some(Self::new(
            format!("({sql})"),
            parts.into_iter().flat_map(|p| p.binds).collect(),
        ))
    }
}

/// Which live fields `field_values_by_task` returns values of.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ValuesMode {
    /// Fields shown on cards or rows plus every choice and boolean field (board swimlanes group by them).
    List,
    /// Only the choice and boolean fields (the task index).
    Group,
    /// Every live field (the detail).
    All,
}

type ValueRow = (
    String,
    String,
    String,
    Option<String>,
    Option<f64>,
    Option<String>,
);

type StoredRow = (String, Option<String>, Option<f64>, Option<String>);

fn cols_of(t: Option<String>, n: Option<f64>, j: Option<String>) -> ValueCols {
    ValueCols {
        value_text: t,
        value_num: n,
        value_json: j,
    }
}

/// SQL of `field_values_by_task` (binds: `scope.binds`).
pub fn field_values_sql(scope: &SqlFrag, mode: ValuesMode) -> String {
    let groupable = "cf.type IN ('choice', 'boolean')";
    let extra = match mode {
        ValuesMode::List => format!("AND (cf.on_card = 1 OR cf.in_list = 1 OR {groupable})"),
        ValuesMode::Group => format!("AND {groupable}"),
        ValuesMode::All => String::new(),
    };
    // The scope is static text with binds from the task-list repo; `extra` is a constant chosen above.
    format!(
        "SELECT fv.task_id, fv.field_id, cf.type, fv.value_text, fv.value_num, fv.value_json \
         FROM task_field_values fv JOIN tasks ON tasks.id = fv.task_id JOIN custom_fields cf ON cf.id = fv.field_id \
         WHERE ({}) AND cf.archived_at IS NULL {extra}",
        scope.sql
    )
}

/// The values of live (not archived) fields on the tasks matching `scope` (a condition on `tasks`, with its binds).
pub async fn field_values_by_task(
    conn: &mut SqliteConnection,
    scope: &SqlFrag,
    mode: ValuesMode,
) -> R<Vec<TaskValueRow>> {
    let sql = field_values_sql(scope, mode);
    let mut q = sqlx::query_as::<_, ValueRow>(sqlx::AssertSqlSafe(sql));
    for b in &scope.binds {
        q = match b {
            Bind::Text(s) => q.bind(s.clone()),
            Bind::Num(n) => q.bind(*n),
        };
    }
    let rows = q.fetch_all(conn).await?;
    Ok(rows
        .into_iter()
        .map(|(task_id, field_id, ty, t, n, j)| (task_id, field_id, ty, cols_of(t, n, j)))
        .collect())
}

/// Every stored value row of the task (archived fields included): `(field_id, columns)`.
pub async fn stored_values(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> R<Vec<(String, ValueCols)>> {
    let rows: Vec<StoredRow> = sqlx::query_as(
        "SELECT field_id, value_text, value_num, value_json FROM task_field_values WHERE task_id = ?",
    )
    .bind(task_id)
    .fetch_all(conn)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(id, t, n, j)| (id, cols_of(t, n, j)))
        .collect())
}

/// Upserts the task's value of a field.
pub async fn upsert_value(
    conn: &mut SqliteConnection,
    task_id: &str,
    field_id: &str,
    cols: &ValueCols,
    ts: &str,
) -> R<()> {
    sqlx::query(
        "INSERT INTO task_field_values (task_id, field_id, value_text, value_num, value_json, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?) \
         ON CONFLICT (task_id, field_id) DO UPDATE SET value_text = excluded.value_text, \
         value_num = excluded.value_num, value_json = excluded.value_json, updated_at = excluded.updated_at",
    )
    .bind(task_id)
    .bind(field_id)
    .bind(&cols.value_text)
    .bind(cols.value_num)
    .bind(&cols.value_json)
    .bind(ts)
    .execute(conn)
    .await
    .map(|_| ())
}

/// Deletes the task's value of a field.
pub async fn delete_value(conn: &mut SqliteConnection, task_id: &str, field_id: &str) -> R<()> {
    sqlx::query("DELETE FROM task_field_values WHERE task_id = ? AND field_id = ?")
        .bind(task_id)
        .bind(field_id)
        .execute(conn)
        .await
        .map(|_| ())
}

/// Copies every value row of `from_task_id` (archived fields included) to `to_task_id`, stamped `ts`.
pub async fn copy_values(
    conn: &mut SqliteConnection,
    from_task_id: &str,
    to_task_id: &str,
    ts: &str,
) -> R<()> {
    sqlx::query(
        "INSERT INTO task_field_values (task_id, field_id, value_text, value_num, value_json, updated_at) \
         SELECT ?, field_id, value_text, value_num, value_json, ? FROM task_field_values WHERE task_id = ?",
    )
    .bind(to_task_id)
    .bind(ts)
    .bind(from_task_id)
    .execute(conn)
    .await
    .map(|_| ())
}

// ---------------------------------------------------------------------------
// Sorting by a field (`sort=field:<id>` on the paged list)
// ---------------------------------------------------------------------------

/// The JS type of a non-NULL sort key (how the paging cursor reads it).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CursorValue {
    Text,
    Number,
}

/// The per-task sort key of a sortable field.
#[derive(Debug, Clone, PartialEq)]
pub struct SortKey {
    /// An expression on `tasks` (NULL = no value).
    pub expr: SqlFrag,
    /// Compare with `COLLATE NOCASE` (text fields).
    pub collate: bool,
    pub cursor_value: CursorValue,
}

/// Sort key of a field of `field_type` (`text`, `number`, `date`, `choice`, `boolean`) with the ids of its `options`
/// in order: text = `value_text` (compare with NOCASE), date = `value_text` (`YYYY-MM-DD`), number / boolean =
/// `value_num`, choice = the option's index (NULL for an id no longer among them).
pub fn sort_key(field_type: &str, field_id: &str, option_ids: &[String]) -> SortKey {
    let column = if field_type == "number" || field_type == "boolean" {
        "value_num"
    } else {
        "value_text"
    };
    let value = format!(
        "(SELECT sort_fv.{column} FROM task_field_values AS sort_fv WHERE sort_fv.task_id = tasks.id AND sort_fv.field_id = ?)"
    );
    let mut binds = vec![Bind::Text(field_id.to_string())];
    if field_type == "choice" {
        let expr = if option_ids.is_empty() {
            SqlFrag::new("NULL", vec![])
        } else {
            // The option positions are plain integers; the ids are binds.
            let whens: Vec<String> = (0..option_ids.len())
                .map(|i| format!("WHEN ? THEN {i}"))
                .collect();
            binds.extend(option_ids.iter().map(|o| Bind::Text(o.clone())));
            SqlFrag::new(format!("(CASE {value} {} END)", whens.join(" ")), binds)
        };
        return SortKey {
            expr,
            collate: false,
            cursor_value: CursorValue::Number,
        };
    }
    SortKey {
        expr: SqlFrag::new(value, binds),
        collate: field_type == "text",
        cursor_value: if field_type == "text" || field_type == "date" {
            CursorValue::Text
        } else {
            CursorValue::Number
        },
    }
}

// ---------------------------------------------------------------------------
// The `fields` list filter (CONTRACT "Task list filters"): conditions on `tasks`
// ---------------------------------------------------------------------------

fn placeholders(n: usize) -> String {
    vec!["?"; n].join(", ")
}

fn texts(values: &[String]) -> Vec<Bind> {
    values.iter().map(|v| Bind::Text(v.clone())).collect()
}

/// `EXISTS (a value row of the field on the task [AND extra])`; `extra` refers to the alias `match_field`.
pub fn has_value(field_id: &str, extra: Option<SqlFrag>) -> SqlFrag {
    let mut binds = vec![Bind::Text(field_id.to_string())];
    let tail = match extra {
        Some(e) => {
            binds.extend(e.binds);
            format!(" AND {}", e.sql)
        }
        None => String::new(),
    };
    SqlFrag::new(
        format!(
            "EXISTS (SELECT 1 FROM task_field_values AS match_field WHERE match_field.task_id = tasks.id AND match_field.field_id = ?{tail})"
        ),
        binds,
    )
}

/// Task has no value for the field.
pub fn match_none(field_id: &str) -> SqlFrag {
    has_value(field_id, None).negate()
}

/// Task has a value for the field.
pub fn match_any(field_id: &str) -> SqlFrag {
    has_value(field_id, None)
}

/// Choice field: the value is one of the option ids.
pub fn match_choice_in(field_id: &str, values: &[String]) -> SqlFrag {
    let extra = SqlFrag::new(
        format!("match_field.value_text IN ({})", placeholders(values.len())),
        texts(values),
    );
    has_value(field_id, Some(extra))
}

/// Multi-choice field: the value list holds one of the option ids.
pub fn match_multi_in(field_id: &str, values: &[String]) -> SqlFrag {
    // -- dialect: sqlite (json_each over the JSON text of the value; PostgreSQL: jsonb_array_elements_text)
    let extra = SqlFrag::new(
        format!(
            "EXISTS (SELECT 1 FROM json_each(match_field.value_json) AS je WHERE je.value IN ({}))",
            placeholders(values.len())
        ),
        texts(values),
    );
    has_value(field_id, Some(extra))
}

/// Boolean field: `true` = a value of 1; `false` also matches tasks without a value.
pub fn match_bool(field_id: &str, value: bool) -> SqlFrag {
    let is_true = has_value(
        field_id,
        Some(SqlFrag::new("match_field.value_num = 1", vec![])),
    );
    if value { is_true } else { is_true.negate() }
}

/// Number field: a value within `lo..=hi` (either bound optional).
pub fn match_number_range(field_id: &str, lo: Option<f64>, hi: Option<f64>) -> SqlFrag {
    let mut parts = vec![SqlFrag::new("match_field.value_num IS NOT NULL", vec![])];
    if let Some(lo) = lo {
        parts.push(SqlFrag::new(
            "match_field.value_num >= ?",
            vec![Bind::Num(lo)],
        ));
    }
    if let Some(hi) = hi {
        parts.push(SqlFrag::new(
            "match_field.value_num <= ?",
            vec![Bind::Num(hi)],
        ));
    }
    has_value(field_id, SqlFrag::and_all(parts))
}

/// Date field: a value within `min..=max` (`YYYY-MM-DD` strings, either bound optional).
pub fn match_date_range(field_id: &str, min: Option<&str>, max: Option<&str>) -> SqlFrag {
    let mut parts = vec![SqlFrag::new("match_field.value_text IS NOT NULL", vec![])];
    if let Some(min) = min {
        parts.push(SqlFrag::new(
            "match_field.value_text >= ?",
            vec![Bind::Text(min.to_string())],
        ));
    }
    if let Some(max) = max {
        parts.push(SqlFrag::new(
            "match_field.value_text <= ?",
            vec![Bind::Text(max.to_string())],
        ));
    }
    has_value(field_id, SqlFrag::and_all(parts))
}

/// `q` term condition on `tasks`: a value of a live text field of the task matches the LIKE `pattern` (escaped with
/// a backslash).
pub fn text_term_match(pattern: &str) -> SqlFrag {
    SqlFrag::new(
        "EXISTS (SELECT 1 FROM task_field_values AS match_fv JOIN custom_fields AS match_cf ON match_cf.id = match_fv.field_id \
         WHERE match_fv.task_id = tasks.id AND match_cf.type = 'text' AND match_cf.archived_at IS NULL \
         AND match_fv.value_text LIKE ? ESCAPE '\\')",
        vec![Bind::Text(pattern.to_string())],
    )
}
