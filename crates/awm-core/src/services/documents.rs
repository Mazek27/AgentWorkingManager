//! Port of `packages/server/src/services/documents.ts`: task documents (CONTRACT "Documents"): named Markdown attached
//! to a task or subtask, versioned by name. Writes record `document.attached` / `document.deleted` and emit
//! `task.changed`. SQL lives in `awm_db::repo::documents`.

use super::activity::{ActivityService, RecordActivityInput, RecordActivityOptions};
use super::agents::AgentsService;
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::request_user::human_user_columns;
use super::task_events::emit_task_changed;
use crate::errors::{AwmError, DELETED_SUBTASK_HINT, DELETED_TASK_HINT};
use crate::util::{new_id, now};
use awm_db::Tx;
use awm_db::repo::documents as repo;
use awm_db::rows::{DocumentVersionsRow, TaskDocumentsRow};
use awm_db::sqlx::SqliteConnection;
use awm_shared::model_a::ActivityType;
use awm_shared::model_b::{
    AttachDocumentInput, AttachDocumentResult, DOCUMENT_VERSIONS_KEPT, DocumentMeta,
    DocumentVersionMeta, TaskDocument,
};
use awm_shared::model_d::ServerEvent;
use serde_json::{Map, Value, json};

/// A cheap-clone handle (see the porting recipe).
#[derive(Clone)]
pub struct DocumentsService {
    ctx: ServiceContext,
    activity: std::sync::Arc<ActivityService>,
    agents: std::sync::Arc<AgentsService>,
}

impl Service for DocumentsService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
            agents: svc.get::<AgentsService>(),
        }
    }
}

fn obj(v: Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}

fn to_meta(r: TaskDocumentsRow) -> DocumentMeta {
    DocumentMeta {
        id: r.id,
        task_id: r.task_id,
        subtask_id: r.subtask_id,
        name: r.name,
        size: r.size,
        version: r.version,
        agent_id: r.agent_id,
        agent_name: r.agent_name,
        user_id: r.user_id,
        user_name: r.user_name,
        created_at: r.created_at,
        updated_at: r.updated_at,
    }
}

/// STAND-IN (task_queries, AWM-728): `authorOf`: `(agent_id, agent_name, user_id, user_name)` of a row by `actor`.
async fn author_of(
    conn: &mut SqliteConnection,
    actor: &Actor,
) -> Result<
    (
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
    ),
    AwmError,
> {
    let name = match &actor.agent_id {
        Some(id) => awm_db::repo::activity::agent_name(conn, id).await?,
        None => None,
    };
    let (user_id, user_name) = human_user_columns(actor.agent_id.as_deref());
    Ok((actor.agent_id.clone(), name, user_id, user_name))
}

/// STAND-IN (task_queries, AWM-728): `mustGetLiveTaskRef`; returns the project id.
async fn live_task_project(conn: &mut SqliteConnection, id: &str) -> Result<String, AwmError> {
    match repo::task_ref(conn, id).await? {
        None => Err(AwmError::not_found("Task", id, None)),
        Some((_, Some(_))) => Err(AwmError::not_found("Task", id, Some(DELETED_TASK_HINT))),
        Some((project_id, None)) => Ok(project_id),
    }
}

/// STAND-IN (task_queries, AWM-728): `assertLiveSubtaskOf`.
async fn assert_live_subtask_of(
    conn: &mut SqliteConnection,
    task_id: &str,
    subtask_id: &str,
) -> Result<(), AwmError> {
    match repo::subtask_ref(conn, subtask_id).await? {
        Some((t, _)) if t != task_id => Err(AwmError::not_found("Subtask", subtask_id, None)),
        None => Err(AwmError::not_found("Subtask", subtask_id, None)),
        Some((_, Some(_))) => Err(AwmError::not_found(
            "Subtask",
            subtask_id,
            Some(DELETED_SUBTASK_HINT),
        )),
        Some((_, None)) => Ok(()),
    }
}

/// The document while its task (and subtask) are live; `Document not found: <id>` otherwise.
async fn must_get_visible(
    conn: &mut SqliteConnection,
    id: &str,
) -> Result<TaskDocumentsRow, AwmError> {
    let missing = || AwmError::not_found("Document", id, None);
    let row = repo::find(conn, id).await?.ok_or_else(missing)?;
    match repo::task_ref(conn, &row.task_id).await? {
        Some((_, None)) => {}
        _ => return Err(missing()),
    }
    if let Some(s) = &row.subtask_id
        && matches!(repo::subtask_ref(conn, s).await?, Some((_, Some(_))))
    {
        return Err(missing());
    }
    Ok(row)
}

impl DocumentsService {
    /// Heartbeat of the acting agent, after the write committed.
    async fn touch(&self, actor: &Actor) -> Result<(), AwmError> {
        if let Some(id) = &actor.agent_id {
            self.agents.touch(id).await?;
        }
        Ok(())
    }

    /// Attaches `input.content` as document `input.name` of the task, or of its live subtask `subtask_id`. One
    /// IMMEDIATE transaction, so concurrent uploads of one name become consecutive versions. New name: version 1.
    /// Existing name with other content: the current content moves to `document_versions` (the newest
    /// DOCUMENT_VERSIONS_KEPT are kept), version + 1. Identical content: nothing is written, `unchanged: true`. Done /
    /// archived tasks are fine; a missing or deleted task / subtask is NotFound. The size cap is enforced at the
    /// boundary.
    pub async fn attach(
        &self,
        task_id: &str,
        input: AttachDocumentInput,
        actor: &Actor,
    ) -> Result<AttachDocumentResult, AwmError> {
        let (this, task_id, actor_c) = (self.clone(), task_id.to_string(), actor.clone());
        let result = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move { this.attach_in(tx, &task_id, input, &actor_c).await })
            })
            .await?;
        self.touch(actor).await?;
        Ok(result)
    }

    /// `attach` inside the caller's transaction (the tasks service attaches the handoff overflow document this way).
    /// The caller touches the agent.
    pub async fn attach_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        task_id: &str,
        input: AttachDocumentInput,
        actor: &Actor,
    ) -> Result<AttachDocumentResult, AwmError> {
        let project_id = live_task_project(tx.conn(), task_id).await?;
        if let Some(s) = &input.subtask_id {
            assert_live_subtask_of(tx.conn(), task_id, s).await?;
        }
        let subtask_id = input.subtask_id.clone();
        let cur =
            repo::find_by_name(tx.conn(), task_id, subtask_id.as_deref(), &input.name).await?;
        if let Some(c) = cur.as_ref().filter(|c| c.content == input.content) {
            return Ok(AttachDocumentResult {
                meta: to_meta(c.clone()),
                unchanged: true,
            });
        }
        let ts = now();
        let (agent_id, agent_name, user_id, user_name) = author_of(tx.conn(), actor).await?;
        let size = input.content.len() as i64;
        let mut row = TaskDocumentsRow {
            id: new_id(),
            project_id: project_id.clone(),
            task_id: task_id.to_string(),
            subtask_id: subtask_id.clone(),
            name: input.name.clone(),
            content: input.content.clone(),
            size,
            version: 1,
            agent_id,
            agent_name,
            created_at: ts.clone(),
            updated_at: ts.clone(),
            user_id,
            user_name,
        };
        match &cur {
            None => repo::insert(tx.conn(), &row).await?,
            Some(c) => {
                repo::insert_version(
                    tx.conn(),
                    &DocumentVersionsRow {
                        id: new_id(),
                        document_id: c.id.clone(),
                        version: c.version,
                        content: c.content.clone(),
                        size: c.size,
                        agent_id: c.agent_id.clone(),
                        agent_name: c.agent_name.clone(),
                        created_at: c.updated_at.clone(),
                        user_id: c.user_id.clone(),
                        user_name: c.user_name.clone(),
                    },
                )
                .await?;
                row.id = c.id.clone();
                row.created_at = c.created_at.clone();
                row.version = c.version + 1;
                repo::replace_content(tx.conn(), &row).await?;
                repo::prune_versions(tx.conn(), &c.id, DOCUMENT_VERSIONS_KEPT as i64).await?;
            }
        }
        repo::touch_task(tx.conn(), task_id, &ts).await?;
        let mut input = RecordActivityInput::new(
            project_id.clone(),
            ActivityType::DocumentAttached,
            obj(json!({
                "documentId": row.id,
                "name": row.name,
                "size": row.size,
                "version": row.version,
                "subtaskId": row.subtask_id,
            })),
        );
        input.task_id = Some(task_id.to_string());
        input.subtask_id = row.subtask_id.clone();
        input.agent_id = actor.agent_id.clone();
        self.activity
            .record(tx, input, RecordActivityOptions::default())
            .await?;
        emit_task_changed(tx, &project_id, task_id, None, None).await?;
        Ok(AttachDocumentResult {
            meta: to_meta(row),
            unchanged: false,
        })
    }

    /// Metas of a live task's documents (all, or one live subtask's): task-level first, then by subtask id and name.
    pub async fn list(
        &self,
        task_id: &str,
        subtask_id: Option<&str>,
    ) -> Result<Vec<DocumentMeta>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        live_task_project(&mut c, task_id).await?;
        let rows = match subtask_id {
            Some(s) => {
                assert_live_subtask_of(&mut c, task_id, s).await?;
                repo::metas_of_subtask(&mut c, task_id, s).await?
            }
            None => repo::metas(&mut c, task_id).await?,
        };
        Ok(rows.into_iter().map(to_meta).collect())
    }

    /// `TaskDetail.documents`. No liveness check: the trash view shows a deleted task's documents.
    pub async fn for_detail(&self, task_id: &str) -> Result<Vec<DocumentMeta>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        let rows = repo::metas(&mut c, task_id).await?;
        Ok(rows.into_iter().map(to_meta).collect())
    }

    /// The current version, or a kept older `version`; NotFound for a hidden document or a pruned / unknown version.
    pub async fn get(
        &self,
        document_id: &str,
        version: Option<i64>,
    ) -> Result<TaskDocument, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        let doc = must_get_visible(&mut c, document_id).await?;
        let Some(v) = version.filter(|v| *v != doc.version) else {
            let content = doc.content.clone();
            return Ok(TaskDocument {
                meta: to_meta(doc),
                content,
            });
        };
        let old = repo::find_version(&mut c, document_id, v)
            .await?
            .ok_or_else(|| {
                AwmError::not_found("Document version", &format!("{document_id} v{v}"), None)
            })?;
        let mut meta = to_meta(doc);
        meta.version = old.version;
        meta.size = old.size;
        meta.agent_id = old.agent_id;
        meta.agent_name = old.agent_name;
        meta.user_id = old.user_id;
        meta.user_name = old.user_name;
        meta.updated_at = old.created_at;
        Ok(TaskDocument {
            meta,
            content: old.content,
        })
    }

    /// Versions newest first, the current one included (at most DOCUMENT_VERSIONS_KEPT + 1).
    pub async fn versions(&self, document_id: &str) -> Result<Vec<DocumentVersionMeta>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        let doc = must_get_visible(&mut c, document_id).await?;
        let mut out = vec![DocumentVersionMeta {
            version: doc.version,
            size: doc.size,
            agent_id: doc.agent_id,
            agent_name: doc.agent_name,
            user_id: doc.user_id,
            user_name: doc.user_name,
            created_at: doc.updated_at,
        }];
        for o in repo::versions(&mut c, document_id).await? {
            out.push(DocumentVersionMeta {
                version: o.version,
                size: o.size,
                agent_id: o.agent_id,
                agent_name: o.agent_name,
                user_id: o.user_id,
                user_name: o.user_name,
                created_at: o.created_at,
            });
        }
        Ok(out)
    }

    /// Hard delete (versions cascade); records `document.deleted`, bumps the task's `updated_at`, emits
    /// `task.changed`.
    pub async fn delete(&self, document_id: &str, actor: &Actor) -> Result<(), AwmError> {
        let (this, id, actor_c) = (self.clone(), document_id.to_string(), actor.clone());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let doc = must_get_visible(tx.conn(), &id).await?;
                    repo::delete(tx.conn(), &id).await?;
                    repo::touch_task(tx.conn(), &doc.task_id, &now()).await?;
                    let mut input = RecordActivityInput::new(
                        doc.project_id.clone(),
                        ActivityType::DocumentDeleted,
                        obj(json!({
                            "documentId": id,
                            "name": doc.name,
                            "subtaskId": doc.subtask_id,
                        })),
                    );
                    input.task_id = Some(doc.task_id.clone());
                    input.subtask_id = doc.subtask_id.clone();
                    input.agent_id = actor_c.agent_id.clone();
                    this.activity
                        .record(tx, input, RecordActivityOptions::default())
                        .await?;
                    emit_task_changed(tx, &doc.project_id, &doc.task_id, None, None).await
                })
            })
            .await?;
        self.touch(actor).await
    }
}

#[cfg(test)]
mod tests;
