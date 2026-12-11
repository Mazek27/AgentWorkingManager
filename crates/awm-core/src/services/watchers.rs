//! Task watchers (`services/watchers.ts`, CONTRACT "Watchers and notifications"). Only named users watch; agents and
//! anonymous requests never do. An explicit Unwatch keeps the row with `unwatched_at` set, so auto-watch never
//! re-adds that user. Watching is a personal setting: no activity rows, only the `watchers.changed` live event.
//!
//! The service registers `activity.on_recorded` (auto-watch), so it is built eagerly (`services/eager.rs`).

use super::activity::ActivityService;
use super::container::{Service, Services};
use super::context::ServiceContext;
use super::request_user::current_user;
use crate::errors::AwmError;
use crate::log::logger;
use crate::util::now;
use awm_db::Tx;
use awm_db::repo::watchers as repo;
use awm_shared::helpers::notify::{TaskWatcher, TaskWatchers, WatchSource};
use awm_shared::model_a::ActivityType;
use awm_shared::model_d::{ServerEvent, ServerEventType};
use serde_json::{Value, json};
use std::sync::Arc;

#[derive(Clone)]
pub struct WatchersService {
    ctx: ServiceContext,
}

impl Service for WatchersService {
    fn build(svc: &Services) -> Self {
        // `activity.onRecorded(autoWatchFromActivity)`
        svc.get::<ActivityService>()
            .on_recorded(Arc::new(|tx, row, _opts| {
                let plan = auto_watch_plan(row);
                Box::pin(async move {
                    if let Some((task_id, user_id, source)) = plan {
                        auto_watch_guarded(tx, &task_id, &user_id, source).await;
                    }
                    Ok(())
                })
            }));
        Self {
            ctx: svc.ctx().clone(),
        }
    }
}

fn source_str(s: WatchSource) -> &'static str {
    match s {
        WatchSource::Manual => "manual",
        WatchSource::Creator => "creator",
        WatchSource::Answer => "answer",
        WatchSource::Asked => "asked",
    }
}

fn source_of(s: &str) -> Result<WatchSource, AwmError> {
    serde_json::from_value(Value::String(s.to_string()))
        .map_err(|e| AwmError::Internal(format!("task_watchers: bad source {s}: {e}")))
}

/// Who an activity row makes a watcher: the creator of a task (a user, not a GitHub import), the user who answers a
/// question and the user a question is addressed to.
fn auto_watch_plan(row: &awm_shared::model_a::Activity) -> Option<(String, String, WatchSource)> {
    let task_id = row.task_id.clone()?;
    let payload = &row.payload;
    match row.activity_type {
        ActivityType::TaskCreated => {
            let external = payload.get("externalRef").is_some_and(|v| {
                !(v.is_null() || v.as_str() == Some("") || v == &json!(false) || v == &json!(0))
            });
            (!external).then_some(())?;
            Some((task_id, row.user_id.clone()?, WatchSource::Creator))
        }
        ActivityType::QuestionAnswered => {
            Some((task_id, row.user_id.clone()?, WatchSource::Answer))
        }
        ActivityType::QuestionAsked => {
            let to = payload.get("toUserId")?.as_str()?.to_string();
            Some((task_id, to, WatchSource::Asked))
        }
        _ => None,
    }
}

/// Never fails the recorded write: the insert runs in a savepoint and an error is logged.
async fn auto_watch_guarded(
    tx: &mut Tx<ServerEvent>,
    task_id: &str,
    user_id: &str,
    source: WatchSource,
) {
    let (t, u) = (task_id.to_string(), user_id.to_string());
    let res: Result<bool, AwmError> = tx
        .nested(|tx| Box::pin(async move { WatchersService::auto_watch(tx, &t, &u, source).await }))
        .await;
    if let Err(err) = res {
        logger("server").error("auto-watch failed", json!({ "err": err.message() }));
    }
}

fn changed(project_id: &str, task_id: &str) -> ServerEvent {
    let mut e = ServerEvent::new(ServerEventType::WatchersChanged, project_id);
    e.task_id = Some(task_id.to_string());
    e
}

/// The signed-in user, or `Conflict` (409) for an anonymous request.
fn signed_in_user() -> Result<super::request_user::RequestUser, AwmError> {
    current_user().ok_or_else(|| AwmError::Conflict("Watching needs a signed-in user".into()))
}

/// The live (not trashed) task's project id, or NotFound.
async fn live_task(
    conn: &mut awm_db::sqlx::SqliteConnection,
    task_id: &str,
) -> Result<String, AwmError> {
    match repo::task_ref(conn, task_id).await? {
        Some((project_id, None)) => Ok(project_id),
        _ => Err(AwmError::not_found("Task", task_id, None)),
    }
}

impl WatchersService {
    /// Active watchers of the task, oldest first; `watching` = the request's user is among them.
    pub async fn list(&self, task_id: &str) -> Result<TaskWatchers, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        live_task(&mut c, task_id).await?;
        let rows = repo::active_rows(&mut c, task_id).await?;
        let me = current_user();
        let watchers = rows
            .into_iter()
            .map(|(user_id, user_name, source, created_at)| {
                Ok(TaskWatcher {
                    user_id,
                    user_name,
                    source: source_of(&source)?,
                    created_at,
                })
            })
            .collect::<Result<Vec<_>, AwmError>>()?;
        Ok(TaskWatchers {
            count: watchers.len() as i64,
            watching: me.is_some_and(|m| watchers.iter().any(|w| w.user_id == m.id)),
            watchers,
        })
    }

    /// Adds `user_id` as a watcher with `source` unless a row exists already (an explicit Unwatch is never undone).
    /// Returns true when a row was inserted. Call it inside `ctx.mutate`.
    pub async fn auto_watch(
        tx: &mut Tx<ServerEvent>,
        task_id: &str,
        user_id: &str,
        source: WatchSource,
    ) -> Result<bool, AwmError> {
        let Some((project_id, _)) = repo::task_ref(tx.conn(), task_id).await? else {
            return Ok(false);
        };
        if !repo::is_active_user(tx.conn(), user_id).await? {
            return Ok(false);
        }
        let n = repo::insert_if_absent(
            tx.conn(),
            task_id,
            user_id,
            &project_id,
            source_str(source),
            &now(),
        )
        .await?;
        if n == 0 {
            return Ok(false);
        }
        tx.emit(changed(&project_id, task_id));
        Ok(true)
    }

    /// The signed-in user watches the task (`source: manual`, clears an earlier Unwatch). 409 anonymous, 404 unknown.
    pub async fn watch(&self, task_id: &str) -> Result<TaskWatchers, AwmError> {
        let user = signed_in_user()?;
        let task_id_owned = task_id.to_string();
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let project_id = live_task(tx.conn(), &task_id_owned).await?;
                    repo::upsert_watch(tx.conn(), &task_id_owned, &user.id, &project_id, &now())
                        .await?;
                    tx.emit(changed(&project_id, &task_id_owned));
                    Ok(())
                })
            })
            .await?;
        self.list(task_id).await
    }

    /// The signed-in user stops watching; the row is kept with `unwatched_at` so auto-watch never re-adds them.
    pub async fn unwatch(&self, task_id: &str) -> Result<TaskWatchers, AwmError> {
        let user = signed_in_user()?;
        let task_id_owned = task_id.to_string();
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let project_id = live_task(tx.conn(), &task_id_owned).await?;
                    repo::upsert_unwatch(tx.conn(), &task_id_owned, &user.id, &project_id, &now())
                        .await?;
                    tx.emit(changed(&project_id, &task_id_owned));
                    Ok(())
                })
            })
            .await?;
        self.list(task_id).await
    }

    /// Ids of the task's active watchers (deactivated users excluded); used by the notification router.
    pub async fn active_watcher_ids(&self, task_id: &str) -> Result<Vec<String>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        Self::active_watcher_ids_in(&mut c, task_id).await
    }

    /// `active_watcher_ids` on a connection (the router runs inside the producer's transaction).
    pub async fn active_watcher_ids_in(
        conn: &mut awm_db::sqlx::SqliteConnection,
        task_id: &str,
    ) -> Result<Vec<String>, AwmError> {
        Ok(repo::active_rows(conn, task_id)
            .await?
            .into_iter()
            .map(|r| r.0)
            .collect())
    }
}

#[cfg(test)]
mod tests;
