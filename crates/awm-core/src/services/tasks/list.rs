//! `TasksService::list` / `page` (CONTRACT "Task list filters", "Pagination"): the filters, sort orders and keyset
//! cursor of `tasks.ts` `list` / `page`; the SQL is in `awm_db::repo::task_queries`, the item building in
//! `task_queries::list`.

use super::TasksService;
use super::update::field_catalog;
use crate::errors::AwmError;
use crate::services::task_fields::field_filter_match;
use crate::services::task_queries::{
    TaskListItems, TaskOrder, decode_task_cursor, list_filter_of, query_task_list, query_task_page,
};
use awm_db::repo::task_queries as qrepo;
use awm_db::sqlx::SqliteConnection;
use awm_shared::model_a::{CustomField, TaskPageSort, TaskSort, is_field_ref};
use awm_shared::model_b::{TaskFilter, TaskListView};
use awm_shared::model_c::TaskPageQuery;

/// A page of tasks in one `view`.
#[derive(Debug, Clone, PartialEq)]
pub struct TaskPageItems {
    pub items: TaskListItems,
    pub next_cursor: Option<String>,
    pub total: i64,
}

/// `fieldRefId`: the field id of a `field:<id>` sort, else `None`.
fn field_ref_id(sort: &TaskPageSort) -> Option<&str> {
    match sort {
        TaskPageSort::Field(f) if is_field_ref(f) => f.strip_prefix("field:"),
        _ => None,
    }
}

impl TasksService {
    /// `withParentRef` + `fieldDefsFor` + `taskFilterWhere`: the repo filter of `filter` in the project.
    async fn list_filter(
        conn: &mut SqliteConnection,
        project_id: &str,
        filter: &TaskFilter,
    ) -> Result<qrepo::ListFilter, AwmError> {
        let parent = match filter.parent.as_deref() {
            Some(p) if !p.is_empty() && p != "none" => Some(Self::resolve_ref_on(conn, p).await?),
            other => other.map(str::to_string),
        };
        let fields = match filter.fields.as_deref() {
            Some(clauses) if !clauses.is_empty() => {
                let defs = field_catalog(conn, project_id, None).await?.0;
                field_filter_match(clauses, &defs)?
            }
            _ => None,
        };
        Ok(list_filter_of(project_id, filter, parent, fields))
    }

    /// The field of `sort=field:<id>`: a live, sortable field of the project, else InvalidInput.
    async fn sort_field_of(
        conn: &mut SqliteConnection,
        project_id: &str,
        field_id: &str,
    ) -> Result<CustomField, AwmError> {
        let catalog = field_catalog(conn, project_id, None).await?.0;
        // Another project's field is unknown here: the catalog holds this project's fields only.
        let field = catalog.into_iter().find(|f| f.id == field_id);
        let Some(field) = field else {
            return Err(AwmError::InvalidInput(format!(
                "Invalid sort: unknown field {field_id}"
            )));
        };
        if field.archived_at.is_some() {
            return Err(AwmError::InvalidInput(format!(
                "Invalid sort: field {} is archived",
                field.name
            )));
        }
        if !field.field_type.is_sortable() {
            return Err(AwmError::InvalidInput(format!(
                "Invalid sort: field {} ({}) cannot be sorted",
                field.name,
                serde_json::to_value(field.field_type)
                    .ok()
                    .and_then(|v| v.as_str().map(str::to_string))
                    .unwrap_or_default()
            )));
        }
        Ok(field)
    }

    /// Tasks matching `filter` (CONTRACT "Task list filters"); NotFound for an unknown project. `deleted: true` lists
    /// only deleted tasks, newest deleted first.
    pub async fn list(
        &self,
        project_id: &str,
        filter: &TaskFilter,
        view: Option<TaskListView>,
    ) -> Result<TaskListItems, AwmError> {
        self.projects.must_get(project_id).await?;
        let mut conn = self.ctx.db.pool().acquire().await?;
        let f = Self::list_filter(&mut conn, project_id, filter).await?;
        query_task_list(&mut conn, &qrepo::filter_where(&f), f.deleted, view).await
    }

    /// One page of the tasks matching `query` (CONTRACT "Pagination"): the list filters plus `orphaned` /
    /// `needs_input` (in SQL, so pages are never thinned), `sort` (board order, priority first, due date first or a
    /// custom field's value first; the trash ignores it), keyset `cursor` (InvalidInput when malformed or from
    /// another sort / field) and the `total` of all matches.
    pub async fn page(
        &self,
        project_id: &str,
        query: &TaskPageQuery,
    ) -> Result<TaskPageItems, AwmError> {
        self.projects.must_get(project_id).await?;
        let mut conn = self.ctx.db.pool().acquire().await?;
        let deleted = query.filter.deleted == Some(true);
        let field = match (deleted, field_ref_id(&query.sort)) {
            (false, Some(id)) => Some(Self::sort_field_of(&mut conn, project_id, id).await?),
            _ => None,
        };
        let order = if deleted {
            TaskOrder::Deleted
        } else if field.is_some() {
            TaskOrder::Field
        } else {
            match &query.sort {
                TaskPageSort::Builtin(TaskSort::Priority) => TaskOrder::Priority,
                TaskPageSort::Builtin(TaskSort::Due) => TaskOrder::Due,
                _ => TaskOrder::Board,
            }
        };
        let mut f = Self::list_filter(&mut conn, project_id, &query.filter).await?;
        f.orphaned = query.orphaned == Some(true);
        f.needs_input = query.needs_input == Some(true);
        let cursor = match &query.cursor {
            Some(raw) => Some(decode_task_cursor(raw, order, field.as_ref())?),
            None => None,
        };
        let (items, next_cursor, total) = query_task_page(
            &mut conn,
            &qrepo::filter_where(&f),
            order,
            query.limit,
            cursor.as_ref(),
            field.as_ref(),
            query.view,
        )
        .await?;
        Ok(TaskPageItems {
            items,
            next_cursor,
            total,
        })
    }
}
