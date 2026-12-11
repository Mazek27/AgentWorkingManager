//! Notes history (`services/note-versions.ts`, CONTRACT "Notes history"): the previous text of task / subtask notes,
//! saved by `tasks.update` / `subtasks.update` when notes are replaced or cleared. `add_note` appends are never
//! versioned. No activity, no events: the caller's `task.changed` / `subtask.changed` is the invalidation signal.

use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::request_user::human_user_columns;
use crate::errors::AwmError;
use crate::util::{new_id, now};
use awm_db::Tx;
use awm_db::repo::note_versions as repo;
use awm_db::rows::NoteVersionsRow;
use awm_shared::model_c::{NOTE_VERSIONS_PER_TARGET, NoteVersion};
use awm_shared::model_d::ServerEvent;
use serde_json::{Map, Value};

/// Whose notes a version belongs to: the task's own (`subtask_id` `None`) or one of its subtasks.
#[derive(Debug, Clone, Copy)]
pub struct NoteTarget<'a> {
    pub task_id: &'a str,
    pub subtask_id: Option<&'a str>,
}

#[derive(Clone)]
pub struct NoteVersionsService {
    ctx: ServiceContext,
}

impl Service for NoteVersionsService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
        }
    }
}

/// Time-travel undo data of a `task.updated` / `subtask.updated` row (CONTRACT "Time travel"): `before` = the replaced
/// values of `keys` in `cur`. Notes text never goes into the activity log: a replaced non-blank text is referenced as
/// `notesVersionId` (the version `snapshot` just wrote); a blank / null one is kept in `before.notes`.
pub fn undo_data(
    cur: &Map<String, Value>,
    keys: &[&str],
    notes_version_id: Option<&str>,
) -> Map<String, Value> {
    let before: Map<String, Value> = keys
        .iter()
        .filter(|k| **k != "notes" || notes_version_id.is_none())
        .map(|k| {
            (
                (*k).to_string(),
                cur.get(*k).cloned().unwrap_or(Value::Null),
            )
        })
        .collect();
    let mut out = Map::new();
    if !before.is_empty() {
        out.insert("before".into(), Value::Object(before));
    }
    if let Some(id) = notes_version_id {
        out.insert("notesVersionId".into(), Value::String(id.to_string()));
    }
    out
}

fn to_version(r: NoteVersionsRow) -> NoteVersion {
    NoteVersion {
        id: r.id,
        task_id: r.task_id,
        subtask_id: r.subtask_id,
        body: r.body,
        agent_id: r.agent_id,
        agent_name: r.agent_name,
        user_id: r.user_id,
        user_name: r.user_name,
        created_at: r.created_at,
    }
}

impl NoteVersionsService {
    /// Saves `previous` as a version of `target`'s notes and prunes the target to the newest
    /// `NOTE_VERSIONS_PER_TARGET` rows; returns the version id. No-op (`None`) when `previous` is `None` or blank.
    /// Runs inside the caller's `ctx.mutate` (same transaction as the notes write, so a failing update rolls the
    /// snapshot back).
    pub async fn snapshot(
        &self,
        tx: &mut Tx<ServerEvent>,
        target: NoteTarget<'_>,
        previous: Option<&str>,
        actor: &Actor,
    ) -> Result<Option<String>, AwmError> {
        let Some(previous) = previous.filter(|p| !p.trim().is_empty()) else {
            return Ok(None);
        };
        let agent_name = match &actor.agent_id {
            Some(id) => repo::agent_name(tx.conn(), id).await?,
            None => None,
        };
        let (user_id, user_name) = human_user_columns(actor.agent_id.as_deref());
        let row = NoteVersionsRow {
            id: new_id(),
            task_id: target.task_id.to_string(),
            subtask_id: target.subtask_id.map(str::to_string),
            body: previous.to_string(),
            agent_id: actor.agent_id.clone(),
            agent_name,
            created_at: now(),
            user_id,
            user_name,
        };
        repo::insert(tx.conn(), &row).await?;
        repo::prune(
            tx.conn(),
            target.task_id,
            target.subtask_id,
            NOTE_VERSIONS_PER_TARGET as i64,
        )
        .await?;
        Ok(Some(row.id))
    }

    /// `snapshot` in a transaction of its own, for a caller that is not inside one.
    pub async fn snapshot_standalone(
        &self,
        target: NoteTarget<'_>,
        previous: Option<&str>,
        actor: &Actor,
    ) -> Result<Option<String>, AwmError> {
        let (this, actor) = (self.clone(), actor.clone());
        let (task_id, subtask_id) = (
            target.task_id.to_string(),
            target.subtask_id.map(str::to_string),
        );
        let previous = previous.map(str::to_string);
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let target = NoteTarget {
                        task_id: &task_id,
                        subtask_id: subtask_id.as_deref(),
                    };
                    this.snapshot(tx, target, previous.as_deref(), &actor).await
                })
            })
            .await
    }

    /// The text of version `id` (time travel), `None` when it is gone (pruned, or its task purged).
    pub async fn body(&self, id: &str) -> Result<Option<String>, AwmError> {
        let mut c = self.conn().await?;
        Ok(repo::body(&mut c, id).await?)
    }

    /// Versions of the task's own notes (no `subtask_id`) or of one subtask's notes, newest first (`limit` default
    /// `NOTE_VERSIONS_PER_TARGET`). NotFound for an unknown task, or a subtask that is missing or belongs to another
    /// task.
    pub async fn list(
        &self,
        task_id: &str,
        subtask_id: Option<&str>,
        limit: Option<i64>,
    ) -> Result<Vec<NoteVersion>, AwmError> {
        let mut c = self.conn().await?;
        if !repo::task_exists(&mut c, task_id).await? {
            return Err(AwmError::not_found("Task", task_id, None));
        }
        if let Some(sid) = subtask_id
            && repo::subtask_task_id(&mut c, sid).await?.as_deref() != Some(task_id)
        {
            return Err(AwmError::not_found("Subtask", sid, None));
        }
        let limit = limit.unwrap_or(NOTE_VERSIONS_PER_TARGET as i64);
        let rows = repo::list(&mut c, task_id, subtask_id, limit).await?;
        Ok(rows.into_iter().map(to_version).collect())
    }

    async fn conn(
        &self,
    ) -> Result<awm_db::sqlx::pool::PoolConnection<awm_db::sqlx::Sqlite>, AwmError> {
        Ok(self.ctx.db.pool().acquire().await?)
    }
}

#[cfg(test)]
mod tests;
