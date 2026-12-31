//! The grouped rollups of `queryTasks` for a set of task ids: one statement per rollup for the whole list instead of
//! one per task. Every statement takes the ids as one JSON array bind (`jsonb_array_elements_text`, no bind-count
//! limit) and reaches the child tables through their `task_id` index, as Node's `queryTasks` does over its `inArray`
//! scope.

use crate::Conn;
use crate::rows::{ActivityRow, TasksRow};
use awm_shared::model_a::MAX_TASK_DEPTH;

type R<T> = Result<T, sqlx::Error>;

/// The id scope of the rollups: `<col>` is in the JSON array bound to `?`. `ANY(ARRAY(..))`, not `IN (SELECT ..)`: the
/// planner takes the function for 100 rows, and for a join with 100 tasks it read the whole activity log.
pub const IN_IDS: &str = "= ANY(ARRAY(SELECT jsonb_array_elements_text(?::jsonb)))";

/// The JSON array bind of an id list (for `IN_IDS`).
pub fn ids_json(ids: &[String]) -> String {
    serde_json::to_string(ids).expect("strings serialize")
}

/// The task rows of `ids` (any order).
pub const TASK_ROWS_SQL: &str =
    "SELECT * FROM tasks WHERE id = ANY(ARRAY(SELECT jsonb_array_elements_text(?::jsonb)))";

pub async fn task_rows(conn: &mut Conn, ids: &[String]) -> R<Vec<TasksRow>> {
    crate::query_as(TASK_ROWS_SQL)
        .bind(ids_json(ids))
        .fetch_all(conn)
        .await
}

/// The per-row rollups computed in SQL (`queryTasks`' select): key, effective parent, PR count / state / checks and
/// the inherited app type ids.
pub struct RowRollup {
    pub id: String,
    pub key: Option<String>,
    pub live_parent_id: Option<String>,
    pub pr_count: i64,
    pub pr_state: Option<String>,
    pub pr_checks: Option<String>,
    pub epic_app_type_id: Option<String>,
    pub milestone_app_type_id: Option<String>,
}

/// SQL of `row_rollups` (MAX_TASK_DEPTH formatted in).
pub fn row_rollups_sql() -> String {
    let linked = "FROM jsonb_array_elements_text(t.prs) AS j JOIN pr_statuses AS ps ON ps.url = j.value WHERE ps.checked_at IS NOT NULL";
    let has_prs = "(t.prs IS JSON) AND t.prs <> '[]'";
    format!(
        "SELECT t.id, {key} AS key, lp.id AS live_parent_id, \
         CASE WHEN (t.prs IS JSON) THEN jsonb_array_length(t.prs) ELSE 0 END::bigint AS pr_count, \
         CASE WHEN {has_prs} THEN (SELECT CASE \
           WHEN COUNT(*) FILTER (WHERE ps.state = 'open') > 0 THEN 'open' \
           WHEN COUNT(*) FILTER (WHERE ps.state = 'draft') > 0 THEN 'draft' \
           WHEN COUNT(*) FILTER (WHERE ps.state = 'merged') > 0 THEN 'merged' \
           WHEN COUNT(*) > 0 THEN 'closed' END {linked}) END AS pr_state, \
         CASE WHEN {has_prs} THEN (SELECT CASE \
           MAX(CASE ps.checks WHEN 'failure' THEN 3 WHEN 'pending' THEN 2 WHEN 'success' THEN 1 ELSE 0 END) \
           WHEN 3 THEN 'failure' WHEN 2 THEN 'pending' WHEN 1 THEN 'success' WHEN 0 THEN 'none' END \
           {linked} AND ps.state IN ('open', 'draft')) END AS pr_checks, \
         CASE WHEN t.app_type_id IS NULL THEN (WITH RECURSIVE anc(id, d) AS ( \
           SELECT t.parent_id, 1 \
           UNION ALL SELECT p.parent_id, anc.d + 1 FROM tasks p JOIN anc ON p.id = anc.id \
             WHERE p.deleted_at IS NULL AND p.app_type_id IS NULL AND anc.d < {MAX_TASK_DEPTH}) \
           SELECT p.app_type_id FROM anc JOIN tasks p ON p.id = anc.id \
             WHERE p.deleted_at IS NULL AND p.app_type_id IS NOT NULL ORDER BY anc.d LIMIT 1) END AS epic_app_type_id, \
         (SELECT m.app_type_id FROM milestones m WHERE m.id = t.milestone_id) AS milestone_app_type_id \
         FROM tasks t LEFT JOIN tasks lp ON lp.id = t.parent_id AND lp.deleted_at IS NULL \
         WHERE t.id {IN_IDS}",
        key = key_sql!(),
    )
}

pub async fn row_rollups(conn: &mut Conn, ids: &[String]) -> R<Vec<RowRollup>> {
    type Raw = (
        String,
        Option<String>,
        Option<String>,
        i64,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
    );
    let rows: Vec<Raw> = crate::query_as(sqlx::AssertSqlSafe(row_rollups_sql()))
        .bind(ids_json(ids))
        .fetch_all(conn)
        .await?;
    Ok(rows
        .into_iter()
        .map(
            |(id, key, live_parent_id, pr_count, pr_state, pr_checks, epic, milestone)| RowRollup {
                id,
                key,
                live_parent_id,
                pr_count,
                pr_state,
                pr_checks,
                epic_app_type_id: epic,
                milestone_app_type_id: milestone,
            },
        )
        .collect())
}

/// `(task_id, status, model, count)` of the live subtasks (`subtaskCounts`).
pub const SUBTASK_COUNTS_SQL: &str = "SELECT task_id, status, model, COUNT(*) FROM subtasks \
     WHERE task_id = ANY(ARRAY(SELECT jsonb_array_elements_text(?::jsonb))) AND deleted_at IS NULL GROUP BY task_id, status, model";

pub async fn subtask_counts(
    conn: &mut Conn,
    ids: &[String],
) -> R<Vec<(String, String, Option<String>, i64)>> {
    crate::query_as(SUBTASK_COUNTS_SQL)
        .bind(ids_json(ids))
        .fetch_all(conn)
        .await
}

/// `(task_id, prerequisite id, prerequisite status)` of the live prerequisites, edge insertion order
/// (`dependencyState`).
// rowid breaks created_at ties
pub const DEPENDENCIES_SQL: &str = "SELECT d.task_id, t.id, t.status FROM task_dependencies d \
     JOIN tasks t ON t.id = d.depends_on_task_id \
     WHERE d.task_id = ANY(ARRAY(SELECT jsonb_array_elements_text(?::jsonb))) AND t.deleted_at IS NULL ORDER BY d.created_at, d.rowid";

pub async fn dependencies(conn: &mut Conn, ids: &[String]) -> R<Vec<(String, String, String)>> {
    crate::query_as(DEPENDENCIES_SQL)
        .bind(ids_json(ids))
        .fetch_all(conn)
        .await
}

/// `(task_id, open questions)` (`openQuestionCounts`).
pub const OPEN_QUESTIONS_SQL: &str = "SELECT task_id, COUNT(*) FROM questions \
     WHERE task_id = ANY(ARRAY(SELECT jsonb_array_elements_text(?::jsonb))) AND status = 'open' GROUP BY task_id";

pub async fn open_questions(conn: &mut Conn, ids: &[String]) -> R<Vec<(String, i64)>> {
    crate::query_as(OPEN_QUESTIONS_SQL)
        .bind(ids_json(ids))
        .fetch_all(conn)
        .await
}

/// `(task_id, label id, name, color)`, labels by name (`labelsByTask`).
pub const LABELS_SQL: &str = "SELECT tl.task_id, l.id, l.name, l.color FROM task_labels tl \
     JOIN labels l ON l.id = tl.label_id WHERE tl.task_id = ANY(ARRAY(SELECT jsonb_array_elements_text(?::jsonb))) ORDER BY lower(l.name), l.id";

pub async fn labels(conn: &mut Conn, ids: &[String]) -> R<Vec<(String, String, String, String)>> {
    crate::query_as(LABELS_SQL)
        .bind(ids_json(ids))
        .fetch_all(conn)
        .await
}

/// `(task_id, total, done)` of the acceptance criteria (`criteriaCountsByTask`).
pub const CRITERIA_SQL: &str = "SELECT task_id, COUNT(*), COUNT(*) FILTER (WHERE done) FROM task_criteria \
     WHERE task_id = ANY(ARRAY(SELECT jsonb_array_elements_text(?::jsonb))) GROUP BY task_id";

pub async fn criteria(conn: &mut Conn, ids: &[String]) -> R<Vec<(String, i64, i64)>> {
    crate::query_as(CRITERIA_SQL)
        .bind(ids_json(ids))
        .fetch_all(conn)
        .await
}

/// `(parent_id, total, done)` of the live children; archived ones count as done (`childCounts`).
pub const CHILDREN_SQL: &str = "SELECT parent_id, COUNT(*), \
     COALESCE(SUM(CASE WHEN status = 'done' OR archived_at IS NOT NULL THEN 1 ELSE 0 END), 0) FROM tasks \
     WHERE parent_id = ANY(ARRAY(SELECT jsonb_array_elements_text(?::jsonb))) AND deleted_at IS NULL GROUP BY parent_id";

pub async fn children(conn: &mut Conn, ids: &[String]) -> R<Vec<(String, i64, i64)>> {
    crate::query_as(CHILDREN_SQL)
        .bind(ids_json(ids))
        .fetch_all(conn)
        .await
}

/// The task-level activity rows of the actual-time replay, oldest first (`actualByTask`).
// rowid breaks created_at ties
pub const TIME_ROWS_SQL: &str = "SELECT * FROM activity WHERE task_id = ANY(ARRAY(SELECT jsonb_array_elements_text(?::jsonb))) \
     AND subtask_id IS NULL AND type IN ('task.created', 'task.status_changed', 'task.claimed', 'task.released', \
     'task.deleted', 'task.restored') ORDER BY created_at, rowid";

pub async fn time_rows(conn: &mut Conn, ids: &[String]) -> R<Vec<ActivityRow>> {
    crate::query_as(TIME_ROWS_SQL)
        .bind(ids_json(ids))
        .fetch_all(conn)
        .await
}

/// `(task_id, summed effort seconds)` of the live subtasks with effort; NULL sum when none has seconds.
pub const EFFORT_SQL: &str = "SELECT task_id, CAST(sum((effort->>'seconds')::double precision) AS DOUBLE PRECISION) FROM subtasks \
     WHERE task_id = ANY(ARRAY(SELECT jsonb_array_elements_text(?::jsonb))) AND deleted_at IS NULL AND effort IS NOT NULL GROUP BY task_id";

pub async fn effort(conn: &mut Conn, ids: &[String]) -> R<Vec<(String, Option<f64>)>> {
    crate::query_as(EFFORT_SQL)
        .bind(ids_json(ids))
        .fetch_all(conn)
        .await
}

/// `(task_id, count)` of the `task.auto_resumed` rows of the listed tasks that have any.
pub const AUTO_RESUMES_SQL: &str = "SELECT task_id, COUNT(*) FROM activity WHERE type = 'task.auto_resumed' \
     AND task_id = ANY(ARRAY(SELECT jsonb_array_elements_text(?::jsonb))) GROUP BY task_id";

pub async fn auto_resume_attempts(conn: &mut Conn, ids: &[String]) -> R<Vec<(String, i64)>> {
    crate::query_as(AUTO_RESUMES_SQL)
        .bind(ids_json(ids))
        .fetch_all(conn)
        .await
}
