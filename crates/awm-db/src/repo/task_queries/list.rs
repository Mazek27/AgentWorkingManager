//! The task list / page queries of `task-queries.ts` (`taskFilterWhere`, `queryTaskPage`'s keyset, `orphanedTask`,
//! `needsInputTask`): the conditions are SQL text over constants with `?` placeholders, every value is bound.
//! `// -- dialect: sqlite` marks the SQLite-only constructs (rowid, COLLATE NOCASE, LIKE ... ESCAPE).

use crate::Conn;
use crate::repo::task_fields::{Bind, CursorValue, SortKey, SqlFrag};
use awm_shared::model_a::MAX_TASK_DEPTH;
use awm_shared::model_b::TASK_FILTER_MAX_TERMS;
use awm_shared::model_d::NOT_ORPHANABLE_STATUSES;

type R<T> = Result<T, sqlx::Error>;

/// `none`, or a list of ids (the label / app type filters).
#[derive(Debug, Clone, PartialEq)]
pub enum IdsOrNone {
    None,
    Ids(Vec<String>),
}

/// The task list filters as plain values (`taskFilterWhere`). Project-dependent parsing (task keys, field filter
/// clauses) is done by the caller: `parent` is a task id or `none`, `fields` the condition of the field clauses.
#[derive(Debug, Clone, Default)]
pub struct ListFilter {
    pub project_id: String,
    pub status: Vec<String>,
    pub priority: Vec<String>,
    pub label: Option<IdsOrNone>,
    pub app_type: Option<IdsOrNone>,
    pub role: Option<String>,
    pub agent: Option<String>,
    pub milestone: Option<String>,
    pub fields: Option<SqlFrag>,
    pub parent: Option<String>,
    pub epic: bool,
    pub sprint: Option<String>,
    pub updated_from: Option<String>,
    pub updated_to: Option<String>,
    /// `overdue` | `soon` | `none` | `any`, with `today` (`YYYY-MM-DD`) and `soon_to` (today + DUE_SOON_DAYS).
    pub due: Option<String>,
    pub today: String,
    pub soon_to: String,
    pub deleted: bool,
    pub include_archived: bool,
    /// The raw `q` terms (already split on whitespace).
    pub terms: Vec<String>,
    pub orphaned: bool,
    pub needs_input: bool,
}

fn frag(sql: impl Into<String>, binds: Vec<Bind>) -> SqlFrag {
    SqlFrag {
        sql: sql.into(),
        binds,
    }
}

fn text(v: &str) -> Bind {
    Bind::Text(v.to_string())
}

/// `col IN (?, ..)`; matches nothing for an empty list.
fn in_list(col: &str, values: &[String]) -> SqlFrag {
    if values.is_empty() {
        return frag("1 = 0", vec![]);
    }
    frag(
        format!("{col} IN ({})", vec!["?"; values.len()].join(", ")),
        values.iter().map(|v| text(v)).collect(),
    )
}

/// `%term%` for LIKE with `\`, `%` and `_` escaped (use with `ESCAPE '\'`).
pub fn like_pattern(term: &str) -> String {
    let mut out = String::from("%");
    for c in term.chars() {
        if matches!(c, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(c);
    }
    out.push('%');
    out
}

/// The effective app type of the outer `tasks` row: own, else the nearest live typed ancestor, else the milestone's.
fn effective_app_type_sql() -> String {
    format!(
        "COALESCE(tasks.app_type_id, \
         CASE WHEN tasks.app_type_id IS NULL THEN (WITH RECURSIVE anc(id, d) AS ( \
           SELECT tasks.parent_id, 1 \
           UNION ALL SELECT p.parent_id, anc.d + 1 FROM tasks p JOIN anc ON p.id = anc.id \
             WHERE p.deleted_at IS NULL AND p.app_type_id IS NULL AND anc.d < {MAX_TASK_DEPTH}) \
           SELECT p.app_type_id FROM anc JOIN tasks p ON p.id = anc.id \
             WHERE p.deleted_at IS NULL AND p.app_type_id IS NOT NULL ORDER BY anc.d LIMIT 1) END, \
         (SELECT m.app_type_id FROM milestones m WHERE m.id = tasks.milestone_id))"
    )
}

/// An entry / document row whose subtask (if any) is not in the trash.
fn not_on_trashed(subtask_col: &str) -> String {
    format!(
        "({subtask_col} IS NULL OR NOT EXISTS (SELECT 1 FROM subtasks AS trashed_sub \
         WHERE trashed_sub.id = {subtask_col} AND trashed_sub.deleted_at IS NOT NULL))"
    )
}

/// One search term: task title / description / notes, its live subtasks' title / notes, note entry bodies, document
/// name / content (rows of trashed subtasks excluded) or a live text custom field value.
fn term_match(term: &str) -> SqlFrag {
    let p = like_pattern(term);
    // -- dialect: sqlite (LIKE ... ESCAPE, ASCII case-insensitive)
    let like = |col: &str| format!("{col} LIKE ? ESCAPE '\\'");
    let text_field = crate::repo::task_fields::text_term_match(&p);
    let sql = format!(
        "({} OR {} OR {} \
         OR EXISTS (SELECT 1 FROM subtasks AS match_sub WHERE match_sub.task_id = tasks.id \
            AND match_sub.deleted_at IS NULL AND ({} OR {})) \
         OR EXISTS (SELECT 1 FROM note_entries AS match_entry WHERE match_entry.task_id = tasks.id \
            AND {} AND {}) \
         OR EXISTS (SELECT 1 FROM task_documents AS match_doc WHERE match_doc.task_id = tasks.id \
            AND {} AND ({} OR {})) \
         OR {})",
        like("tasks.title"),
        like("tasks.description"),
        like("tasks.notes"),
        like("match_sub.title"),
        like("match_sub.notes"),
        not_on_trashed("match_entry.subtask_id"),
        like("match_entry.body"),
        not_on_trashed("match_doc.subtask_id"),
        like("match_doc.name"),
        like("match_doc.content"),
        text_field.sql
    );
    let mut binds: Vec<Bind> = (0..8).map(|_| Bind::Text(p.clone())).collect();
    binds.extend(text_field.binds);
    frag(sql, binds)
}

/// `orphanedTask`: not done / in review and the assignee is marked stale.
fn orphaned_frag() -> SqlFrag {
    let list = vec!["?"; NOT_ORPHANABLE_STATUSES.len()].join(", ");
    frag(
        format!(
            "(tasks.status NOT IN ({list}) AND EXISTS (SELECT 1 FROM agents \
             WHERE agents.id = tasks.assigned_agent_id AND agents.stale_at IS NOT NULL))"
        ),
        NOT_ORPHANABLE_STATUSES.iter().map(|s| text(s)).collect(),
    )
}

/// `needsInputTask`: the task has open questions.
const NEEDS_INPUT: &str = "EXISTS (SELECT 1 FROM questions WHERE questions.task_id = tasks.id AND questions.status = 'open')";

/// `taskFilterWhere` (+ `orphanedTask` / `needsInputTask` of the paged list): a condition on `tasks`.
pub fn filter_where(f: &ListFilter) -> SqlFrag {
    let mut parts: Vec<SqlFrag> = vec![frag("tasks.project_id = ?", vec![text(&f.project_id)])];
    if !f.status.is_empty() {
        parts.push(in_list("tasks.status", &f.status));
    }
    if !f.priority.is_empty() {
        parts.push(in_list("tasks.priority", &f.priority));
    }
    match &f.label {
        Some(IdsOrNone::None) => parts.push(frag(
            "NOT EXISTS (SELECT 1 FROM task_labels AS match_label WHERE match_label.task_id = tasks.id)",
            vec![],
        )),
        Some(IdsOrNone::Ids(ids)) => {
            let ins = in_list("match_label.label_id", ids);
            parts.push(frag(
                format!(
                    "EXISTS (SELECT 1 FROM task_labels AS match_label WHERE match_label.task_id = tasks.id AND {})",
                    ins.sql
                ),
                ins.binds,
            ));
        }
        None => {}
    }
    match &f.app_type {
        Some(IdsOrNone::None) => parts.push(frag(
            format!("{} IS NULL", effective_app_type_sql()),
            vec![],
        )),
        Some(IdsOrNone::Ids(ids)) => parts.push(in_list(&effective_app_type_sql(), ids)),
        None => {}
    }
    if let Some(role) = &f.role {
        parts.push(frag(
            "EXISTS (SELECT 1 FROM agents WHERE agents.id = tasks.assigned_agent_id AND agents.role = ?)",
            vec![text(role)],
        ));
    }
    if let Some(agent) = &f.agent {
        parts.push(if agent == "none" {
            frag("tasks.assigned_agent_id IS NULL", vec![])
        } else {
            frag("tasks.assigned_agent_id = ?", vec![text(agent)])
        });
    }
    if let Some(m) = &f.milestone {
        parts.push(if m == "none" {
            frag("tasks.milestone_id IS NULL", vec![])
        } else {
            frag("tasks.milestone_id = ?", vec![text(m)])
        });
    }
    if let Some(fields) = &f.fields {
        parts.push(fields.clone());
    }
    if let Some(p) = &f.parent {
        parts.push(if p == "none" {
            frag(
                "(tasks.parent_id IS NULL OR NOT EXISTS (SELECT 1 FROM tasks AS par WHERE par.id = tasks.parent_id AND par.deleted_at IS NULL))",
                vec![],
            )
        } else {
            frag("tasks.parent_id = ?", vec![text(p)])
        });
    }
    if f.epic {
        parts.push(frag(
            "EXISTS (SELECT 1 FROM tasks AS kid WHERE kid.parent_id = tasks.id AND kid.deleted_at IS NULL)",
            vec![],
        ));
    }
    if let Some(s) = &f.sprint {
        parts.push(match s.as_str() {
            "none" => frag("tasks.sprint_id IS NULL", vec![]),
            // No active sprint: the subquery is NULL and `=` matches nothing.
            "active" => frag(
                "tasks.sprint_id = (SELECT sprints.id FROM sprints WHERE sprints.project_id = ? AND sprints.state = 'active')",
                vec![text(&f.project_id)],
            ),
            id => frag("tasks.sprint_id = ?", vec![text(id)]),
        });
    }
    if let Some(v) = f.updated_from.as_deref().filter(|v| !v.is_empty()) {
        parts.push(frag("tasks.updated_at >= ?", vec![text(v)]));
    }
    if let Some(v) = f.updated_to.as_deref().filter(|v| !v.is_empty()) {
        parts.push(frag("tasks.updated_at <= ?", vec![text(v)]));
    }
    if let Some(due) = &f.due {
        let open =
            "tasks.status <> 'done' AND tasks.archived_at IS NULL AND tasks.due_date IS NOT NULL";
        parts.push(match due.as_str() {
            "none" => frag("tasks.due_date IS NULL", vec![]),
            "any" => frag("tasks.due_date IS NOT NULL", vec![]),
            "overdue" => frag(
                format!("({open} AND tasks.due_date < ?)"),
                vec![text(&f.today)],
            ),
            _ => frag(
                format!("({open} AND tasks.due_date >= ? AND tasks.due_date <= ?)"),
                vec![text(&f.today), text(&f.soon_to)],
            ),
        });
    }
    parts.push(frag(
        if f.deleted {
            "tasks.deleted_at IS NOT NULL"
        } else {
            "tasks.deleted_at IS NULL"
        },
        vec![],
    ));
    if !f.include_archived && !f.deleted {
        parts.push(frag("tasks.archived_at IS NULL", vec![]));
    }
    for term in f.terms.iter().take(TASK_FILTER_MAX_TERMS) {
        parts.push(term_match(term));
    }
    if f.orphaned {
        parts.push(orphaned_frag());
    }
    if f.needs_input {
        parts.push(frag(NEEDS_INPUT, vec![]));
    }
    SqlFrag::and_all(parts).expect("the project condition is always there")
}

/// A keyset position (the decoded cursor), see `TaskCursor`.
#[derive(Debug, Clone, PartialEq)]
pub enum Cursor {
    Board {
        p: i64,
        c: String,
        i: String,
    },
    Priority {
        r: String,
        p: i64,
        c: String,
        i: String,
    },
    Due {
        d: Option<String>,
        p: i64,
        c: String,
        i: String,
    },
    Field {
        v: Option<KeyValue>,
        p: i64,
        c: String,
        i: String,
    },
    Deleted {
        d: String,
        r: i64,
    },
}

/// A non-NULL field sort key.
#[derive(Debug, Clone, PartialEq)]
pub enum KeyValue {
    Text(String),
    Num(f64),
}

/// The order of a page; `Field` carries the sort key of the field.
#[derive(Debug, Clone)]
pub enum Order {
    Board,
    Priority,
    Due,
    Field(SortKey),
    Deleted,
}

/// What a page row needs to build its next cursor.
#[derive(Debug, Clone, PartialEq)]
pub struct KeyRow {
    pub id: String,
    pub priority: String,
    pub due_date: Option<String>,
    pub position: i64,
    pub created_at: String,
    pub deleted_at: Option<String>,
    pub rowid: i64,
    pub field_key: Option<KeyValue>,
}

const BOARD_ORDER: &str = "tasks.position, tasks.created_at, tasks.id";

fn board_after(p: i64, c: &str, i: &str) -> SqlFrag {
    frag(
        "(tasks.position > ? OR (tasks.position = ? AND tasks.created_at > ?) \
         OR (tasks.position = ? AND tasks.created_at = ? AND tasks.id > ?))",
        vec![
            Bind::Num(p as f64),
            Bind::Num(p as f64),
            text(c),
            Bind::Num(p as f64),
            text(c),
            text(i),
        ],
    )
}

/// A field sort key compared with its collation; the same expression in ORDER BY and keyset.
fn field_expr(key: &SortKey) -> SqlFrag {
    let sql = if key.collate {
        format!("lower({})", key.expr.sql)
    } else {
        key.expr.sql.clone()
    };
    frag(sql, key.expr.binds.clone())
}

fn key_bind(v: &KeyValue) -> Bind {
    match v {
        KeyValue::Text(s) => text(s),
        KeyValue::Num(n) => Bind::Num(*n),
    }
}

fn after_cursor(cursor: &Cursor, key: Option<&SortKey>) -> SqlFrag {
    match cursor {
        Cursor::Deleted { d, r } => frag(
            // -- dialect: sqlite (rowid)
            "(tasks.deleted_at < ? OR (tasks.deleted_at = ? AND tasks.rowid < ?))",
            vec![text(d), text(d), Bind::Num(*r as f64)],
        ),
        Cursor::Priority { r, p, c, i } => {
            let b = board_after(*p, c, i);
            frag(
                format!("(tasks.priority > ? OR (tasks.priority = ? AND {}))", b.sql),
                [vec![text(r), text(r)], b.binds].concat(),
            )
        }
        Cursor::Due { d: None, p, c, i } => {
            let b = board_after(*p, c, i);
            frag(format!("(tasks.due_date IS NULL AND {})", b.sql), b.binds)
        }
        Cursor::Due {
            d: Some(d),
            p,
            c,
            i,
        } => {
            let b = board_after(*p, c, i);
            frag(
                format!(
                    "(tasks.due_date > ? OR tasks.due_date IS NULL OR (tasks.due_date = ? AND {}))",
                    b.sql
                ),
                [vec![text(d), text(d)], b.binds].concat(),
            )
        }
        Cursor::Field { v, p, c, i } => {
            let k = field_expr(key.expect("a field cursor needs the sort key"));
            let b = board_after(*p, c, i);
            match v {
                None => frag(
                    format!("(({}) IS NULL AND {})", k.sql, b.sql),
                    [k.binds, b.binds].concat(),
                ),
                Some(v) => frag(
                    format!(
                        "(({k}) > {p} OR ({k}) IS NULL OR (({k}) = {p} AND {b}))",
                        k = k.sql,
                        b = b.sql,
                        p = if key.is_some_and(|k| k.collate) {
                            "lower(? COLLATE \"C\")"
                        } else {
                            "?"
                        }
                    ),
                    [
                        k.binds.clone(),
                        vec![key_bind(v)],
                        k.binds.clone(),
                        k.binds,
                        vec![key_bind(v)],
                        b.binds,
                    ]
                    .concat(),
                ),
            }
        }
        Cursor::Board { p, c, i } => board_after(*p, c, i),
    }
}

/// `ORDER BY` text and its binds (field order only).
fn order_by(order: &Order) -> (String, Vec<Bind>) {
    match order {
        Order::Board => (BOARD_ORDER.to_string(), vec![]),
        Order::Priority => (format!("tasks.priority, {BOARD_ORDER}"), vec![]),
        Order::Due => (
            format!("tasks.due_date IS NULL, tasks.due_date, {BOARD_ORDER}"),
            vec![],
        ),
        // -- dialect: sqlite (rowid)
        Order::Deleted => (
            "tasks.deleted_at DESC, tasks.rowid DESC".to_string(),
            vec![],
        ),
        Order::Field(key) => {
            let k = field_expr(key);
            // A choice field without options has no key; PostgreSQL refuses a bare constant in ORDER BY.
            if k.sql == "NULL" {
                return (BOARD_ORDER.to_string(), vec![]);
            }
            (
                format!("({k}) IS NULL, ({k}), {BOARD_ORDER}", k = k.sql),
                [k.binds.clone(), k.binds].concat(),
            )
        }
    }
}

macro_rules! bind_all {
    ($q:expr, $binds:expr) => {{
        let mut q = $q;
        for b in $binds {
            q = match b {
                Bind::Text(s) => q.bind(s.clone()),
                Bind::Num(n) => q.bind(*n),
            };
        }
        q
    }};
}

/// Rows matching `where_` (`total`).
/// SQL of `count` (binds: `where_.binds`).
pub fn count_sql(where_: &SqlFrag) -> String {
    // `where_.sql` is built above from constants; the values are bound.
    format!("SELECT COUNT(*) FROM tasks WHERE {}", where_.sql)
}

pub async fn count(conn: &mut Conn, where_: &SqlFrag) -> R<i64> {
    let sql = count_sql(where_);
    let q = bind_all!(
        crate::query_scalar::<_, i64>(sqlx::AssertSqlSafe(sql)),
        &where_.binds
    );
    q.fetch_one(conn).await
}

/// SQL and binds of `page_keys`.
pub fn page_keys_sql(
    where_: &SqlFrag,
    order: &Order,
    cursor: Option<&Cursor>,
    limit: Option<i64>,
) -> SqlFrag {
    let key = match order {
        Order::Field(k) => Some(k),
        _ => None,
    };
    let (select_key, mut binds) = match key {
        Some(k) => (format!("({})", k.expr.sql), k.expr.binds.clone()),
        None => ("NULL".to_string(), vec![]),
    };
    let mut cond = where_.sql.clone();
    binds.extend(where_.binds.clone());
    if let Some(c) = cursor {
        let a = after_cursor(c, key);
        cond = format!("({cond}) AND ({})", a.sql);
        binds.extend(a.binds);
    }
    let (order_sql, order_binds) = order_by(order);
    binds.extend(order_binds);
    // Bound like Node's: a literal LIMIT makes SQLite prefer (project_id, deleted_at) + a full sort over the
    // project's position index.
    let limit_sql = match limit {
        Some(l) => {
            binds.push(Bind::Num(l as f64));
            " LIMIT ?"
        }
        None => "",
    };
    // Text built from constants and `?` placeholders only.
    let sql = format!(
        "SELECT tasks.id, tasks.priority, tasks.due_date, tasks.position, tasks.created_at, tasks.deleted_at, \
         tasks.rowid AS rid, {select_key} AS field_key FROM tasks WHERE {cond} ORDER BY {order_sql}{limit_sql}"
    );
    frag(sql, binds)
}

/// Keys of the rows matching `where_` and after `cursor`, in `order`, at most `limit` rows when given.
pub async fn page_keys(
    conn: &mut Conn,
    where_: &SqlFrag,
    order: &Order,
    cursor: Option<&Cursor>,
    limit: Option<i64>,
) -> R<Vec<KeyRow>> {
    let key = match order {
        Order::Field(k) => Some(k),
        _ => None,
    };
    let SqlFrag { sql, binds } = page_keys_sql(where_, order, cursor, limit);
    let rows = bind_all!(crate::query(sqlx::AssertSqlSafe(sql)), &binds)
        .fetch_all(conn)
        .await?;
    let kind = key.map(|k| k.cursor_value);
    rows.iter()
        .map(|r| {
            Ok(KeyRow {
                id: r.try_get("id")?,
                priority: r.try_get("priority")?,
                due_date: r.try_get("due_date")?,
                position: r.try_get("position")?,
                created_at: r.try_get("created_at")?,
                deleted_at: r.try_get("deleted_at")?,
                rowid: r.try_get("rid")?,
                field_key: match kind {
                    Some(CursorValue::Text) => r
                        .try_get::<Option<String>>("field_key")?
                        .map(KeyValue::Text),
                    Some(CursorValue::Number) => {
                        r.try_get::<Option<f64>>("field_key")?.map(KeyValue::Num)
                    }
                    None => None,
                },
            })
        })
        .collect()
}

/// The agent's live in_progress tasks, board order (`inProgressOf`).
pub async fn in_progress_refs(
    conn: &mut Conn,
    agent_id: &str,
) -> R<Vec<crate::repo::task_queries::RefRow>> {
    crate::query_as(concat!(
        "SELECT t.id, ",
        key_sql!(),
        " AS key, t.title, t.status FROM tasks t \
         WHERE t.assigned_agent_id = ? AND t.status = 'in_progress' AND t.deleted_at IS NULL \
         ORDER BY t.position, t.created_at, t.id"
    ))
    .bind(agent_id)
    .fetch_all(conn)
    .await
}
