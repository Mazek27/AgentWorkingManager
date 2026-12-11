//! Note entries (`services/note-entries.ts`, CONTRACT "Note entries"): one row per add_note / release_task note.
//! Writes record no activity and emit nothing themselves: `tasks.add_note` / `tasks.release` record `note.added` and
//! emit `task.changed` in the same `ctx.mutate`.

use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::request_user::human_user_columns;
use crate::errors::{AwmError, DELETED_SUBTASK_HINT, DELETED_TASK_HINT};
use crate::util::{new_id, now};
use awm_db::Tx;
use awm_db::repo::note_entries::{self as repo, Cursor};
use awm_db::rows::NoteEntriesRow;
use awm_db::sqlx::SqliteConnection;
use awm_shared::model_b::{NOTE_ENTRIES_IN_DETAIL, NoteEntry};
use awm_shared::model_c::{ListNoteEntriesQuery, NoteEntriesPage};
use awm_shared::model_d::ServerEvent;

#[derive(Clone)]
pub struct NoteEntriesService {
    ctx: ServiceContext,
}

impl Service for NoteEntriesService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
        }
    }
}

/// The note entries of a TaskDetail: the newest `NOTE_ENTRIES_IN_DETAIL` visible ones (oldest first) and the count of
/// all.
#[derive(Debug, Clone, PartialEq)]
pub struct NoteEntriesDetail {
    pub note_entries: Vec<NoteEntry>,
    pub note_entries_total: i64,
}

fn to_entry(r: NoteEntriesRow) -> NoteEntry {
    NoteEntry {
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

/// NotFound unless the task exists and is live (with the restore hint when it is in the trash).
async fn must_get_live_task(conn: &mut SqliteConnection, task_id: &str) -> Result<(), AwmError> {
    match repo::task_deleted_at(conn, task_id).await? {
        None => Err(AwmError::not_found("Task", task_id, None)),
        Some(Some(_)) => Err(AwmError::not_found(
            "Task",
            task_id,
            Some(DELETED_TASK_HINT),
        )),
        Some(None) => Ok(()),
    }
}

/// NotFound unless `subtask_id` is a live subtask of `task_id`.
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

impl NoteEntriesService {
    /// Inserts one entry, created `at` (ISO; default now). The task must be live and `subtask_id` a live subtask of
    /// it (NotFound with the restore hint otherwise). Call it inside the caller's `ctx.mutate`.
    pub async fn add(
        &self,
        tx: &mut Tx<ServerEvent>,
        task_id: &str,
        text: &str,
        subtask_id: Option<&str>,
        actor: &Actor,
        at: Option<&str>,
    ) -> Result<NoteEntry, AwmError> {
        must_get_live_task(tx.conn(), task_id).await?;
        if let Some(sid) = subtask_id {
            assert_live_subtask_of(tx.conn(), task_id, sid).await?;
        }
        let agent_name = match &actor.agent_id {
            Some(id) => repo::agent_name(tx.conn(), id).await?,
            None => None,
        };
        let (user_id, user_name) = human_user_columns(actor.agent_id.as_deref());
        let row = NoteEntriesRow {
            id: new_id(),
            task_id: task_id.to_string(),
            subtask_id: subtask_id.map(str::to_string),
            body: text.to_string(),
            agent_id: actor.agent_id.clone(),
            agent_name,
            created_at: at.map_or_else(now, str::to_string),
            user_id,
            user_name,
        };
        repo::insert(tx.conn(), &row).await?;
        Ok(to_entry(row))
    }

    /// `add` in a transaction of its own, for a caller that is not inside one.
    pub async fn add_standalone(
        &self,
        task_id: &str,
        text: &str,
        subtask_id: Option<&str>,
        actor: &Actor,
        at: Option<&str>,
    ) -> Result<NoteEntry, AwmError> {
        let this = self.clone();
        let (task_id, text, actor) = (task_id.to_string(), text.to_string(), actor.clone());
        let (subtask_id, at) = (subtask_id.map(str::to_string), at.map(str::to_string));
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    this.add(
                        tx,
                        &task_id,
                        &text,
                        subtask_id.as_deref(),
                        &actor,
                        at.as_deref(),
                    )
                    .await
                })
            })
            .await
    }

    /// Entries of a live task, newest first; `before` (exclusive) pages back, `subtask_id` limits to one live
    /// subtask. `total` counts every visible entry of the filter, ignoring `before`. Read-only.
    pub async fn list(
        &self,
        task_id: &str,
        query: &ListNoteEntriesQuery,
    ) -> Result<NoteEntriesPage, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        must_get_live_task(&mut c, task_id).await?;
        let sid = query.subtask_id.as_deref();
        if let Some(sid) = sid {
            assert_live_subtask_of(&mut c, task_id, sid).await?;
        }
        // The cursor must be an entry of the task.
        let cursor: Option<Cursor> = match query.before_id.as_deref() {
            Some(id) => Some(
                repo::cursor_of(&mut c, task_id, id)
                    .await?
                    .ok_or_else(|| AwmError::not_found("Note entry", id, None))?,
            ),
            None => None,
        };
        let rows = repo::page(
            &mut c,
            task_id,
            sid,
            query.before.as_deref(),
            cursor.as_ref(),
            query.limit,
        )
        .await?;
        Ok(NoteEntriesPage {
            entries: rows.into_iter().map(to_entry).collect(),
            total: repo::total(&mut c, task_id, sid).await?,
        })
    }

    /// TaskDetail fields. No liveness check: the trash view shows a deleted task's entries.
    pub async fn for_detail(&self, task_id: &str) -> Result<NoteEntriesDetail, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        let mut rows = repo::page(
            &mut c,
            task_id,
            None,
            None,
            None,
            NOTE_ENTRIES_IN_DETAIL as i64,
        )
        .await?;
        rows.reverse();
        Ok(NoteEntriesDetail {
            note_entries: rows.into_iter().map(to_entry).collect(),
            note_entries_total: repo::total(&mut c, task_id, None).await?,
        })
    }
}

#[cfg(test)]
mod tests;
