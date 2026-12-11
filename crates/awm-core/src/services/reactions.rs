//! Emoji reactions on comments and messages (`services/reactions.ts`, CONTRACT "Reactions"). A toggle adds the actor's
//! reaction or removes it, records `reaction.toggled` and emits `comment.changed` (comment) or `message.changed`
//! (message) in one `ctx.mutate`.
//!
//! The comments service uses [`viewer_of`], [`ReactionViewer`] and [`ReactionsService::summaries`] (or
//! [`summaries_on`] inside its own transaction) to attach `reactions` to comments.

use super::activity::{ActivityService, RecordActivityInput, RecordActivityOptions};
use super::agents::{AgentsService, agent_project_mismatch};
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::request_user::current_user;
use crate::errors::{AwmError, DELETED_TASK_HINT};
use crate::util::{new_id, now};
use awm_db::repo::reactions as repo;
use awm_db::rows::ReactionsRow;
use awm_db::sqlx::SqliteConnection;
use awm_shared::model_a::{
    ActivityType, REACTION_NAMES_MAX, ReactResult, ReactionEmoji, ReactionSummary,
    ReactionTargetKind,
};
use awm_shared::model_d::{ServerEvent, ServerEventType};
use serde_json::{Map, json};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

/// Whose reactions count as `mine`: an agent, or a human user (`None` = the anonymous local owner).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReactionViewer {
    Agent(String),
    User(Option<String>),
}

/// The viewer of a read: the actor's agent, else the request's user.
pub fn viewer_of(actor: &Actor) -> ReactionViewer {
    match &actor.agent_id {
        Some(id) => ReactionViewer::Agent(id.clone()),
        None => ReactionViewer::User(current_user().map(|u| u.id)),
    }
}

/// `REACTION_EMOJIS` order.
const EMOJIS: [(ReactionEmoji, &str); 4] = [
    (ReactionEmoji::ThumbsUp, "👍"),
    (ReactionEmoji::ThumbsDown, "👎"),
    (ReactionEmoji::CheckMark, "✅"),
    (ReactionEmoji::Eyes, "👀"),
];

pub fn emoji_str(e: ReactionEmoji) -> &'static str {
    EMOJIS.iter().find(|(x, _)| *x == e).map_or("", |(_, s)| s)
}

fn kind_str(k: ReactionTargetKind) -> &'static str {
    match k {
        ReactionTargetKind::Comment => "comment",
        ReactionTargetKind::Message => "message",
    }
}

fn is_mine(row: &ReactionsRow, viewer: &ReactionViewer) -> bool {
    match viewer {
        ReactionViewer::Agent(id) => row.agent_id.as_deref() == Some(id),
        ReactionViewer::User(user) => row.agent_id.is_none() && row.user_id == *user,
    }
}

/// Per-emoji summaries of one target's rows (oldest first), in `REACTION_EMOJIS` order.
fn summarize(rows: &[&ReactionsRow], viewer: &ReactionViewer) -> Vec<ReactionSummary> {
    let mut out = Vec::new();
    for (emoji, s) in EMOJIS {
        let mine: Vec<&&ReactionsRow> = rows.iter().filter(|r| r.emoji == s).collect();
        if mine.is_empty() {
            continue;
        }
        out.push(ReactionSummary {
            emoji,
            count: mine.len() as i64,
            mine: mine.iter().any(|r| is_mine(r, viewer)),
            by: mine
                .iter()
                .take(REACTION_NAMES_MAX)
                .map(|r| r.name.clone().unwrap_or_else(|| "You".to_string()))
                .collect(),
        });
    }
    out
}

/// Summaries per target id (targets without reactions map to `[]`), read on `conn`: the form a service uses inside its
/// own transaction.
pub async fn summaries_on(
    conn: &mut SqliteConnection,
    kind: ReactionTargetKind,
    ids: &[String],
    viewer: &ReactionViewer,
) -> Result<HashMap<String, Vec<ReactionSummary>>, AwmError> {
    let mut seen = HashSet::new();
    let unique: Vec<String> = ids.iter().filter(|i| seen.insert(*i)).cloned().collect();
    let rows = repo::rows_of(conn, kind_str(kind), &unique).await?;
    let mut by_target: HashMap<&str, Vec<&ReactionsRow>> = HashMap::new();
    for r in &rows {
        by_target.entry(r.target_id.as_str()).or_default().push(r);
    }
    Ok(ids
        .iter()
        .map(|id| {
            let rows = by_target.get(id.as_str()).map_or(&[][..], Vec::as_slice);
            (id.clone(), summarize(rows, viewer))
        })
        .collect())
}

#[derive(Clone)]
pub struct ReactionsService {
    ctx: ServiceContext,
    activity: Arc<ActivityService>,
    agents: Arc<AgentsService>,
}

impl Service for ReactionsService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
            agents: svc.get::<AgentsService>(),
        }
    }
}

/// Project and task of a reaction target.
struct Target {
    project_id: String,
    task_id: Option<String>,
}

/// STAND-IN (agents: `assert_in_project` opens its own connection, which would deadlock inside a transaction on a
/// one-connection database): the same check on the transaction's connection.
async fn assert_in_project_in(
    conn: &mut SqliteConnection,
    agent_id: &str,
    project_id: &str,
) -> Result<(), AwmError> {
    let agent = awm_db::repo::agents::get(conn, agent_id)
        .await?
        .ok_or_else(|| AwmError::not_found("Agent", agent_id, None))?;
    if agent.project_id == project_id {
        return Ok(());
    }
    let name = awm_db::repo::agents::project_name(conn, project_id).await?;
    Err(AwmError::Conflict(agent_project_mismatch(
        name.as_deref().unwrap_or(project_id),
    )))
}

impl ReactionsService {
    /// Project and task of a reaction target; NotFound when it is gone, Conflict when it is deleted.
    async fn target_of(
        conn: &mut SqliteConnection,
        kind: ReactionTargetKind,
        id: &str,
        actor: &Actor,
    ) -> Result<Target, AwmError> {
        if kind == ReactionTargetKind::Comment {
            let (task_id, deleted_at) = repo::comment_target(conn, id)
                .await?
                .ok_or_else(|| AwmError::not_found("Comment", id, None))?;
            // STAND-IN (task_queries, AWM-728): mustGetLiveTaskRef
            let (project_id, task_deleted) = repo::task_ref(conn, &task_id)
                .await?
                .ok_or_else(|| AwmError::not_found("Task", &task_id, None))?;
            if task_deleted.is_some() {
                return Err(AwmError::not_found(
                    "Task",
                    &task_id,
                    Some(DELETED_TASK_HINT),
                ));
            }
            if deleted_at.is_some() {
                return Err(AwmError::Conflict("Comment is deleted".into()));
            }
            if let Some(agent_id) = &actor.agent_id {
                assert_in_project_in(conn, agent_id, &project_id).await?;
            }
            return Ok(Target {
                project_id,
                task_id: Some(task_id),
            });
        }
        let (project_id, from, to) = repo::message_target(conn, id)
            .await?
            .ok_or_else(|| AwmError::not_found("Message", id, None))?;
        if let Some(agent_id) = &actor.agent_id {
            assert_in_project_in(conn, agent_id, &project_id).await?;
            // An agent sees broadcasts and its own direct messages only (CONTRACT "Messages").
            let visible = to.is_none()
                || to.as_deref() == Some(agent_id)
                || from.as_deref() == Some(agent_id);
            if !visible {
                return Err(AwmError::not_found("Message", id, None));
            }
        }
        Ok(Target {
            project_id,
            task_id: None,
        })
    }

    /// Summaries per target id (targets without reactions map to `[]`). Read-only.
    pub async fn summaries(
        &self,
        kind: ReactionTargetKind,
        ids: &[String],
        viewer: &ReactionViewer,
    ) -> Result<HashMap<String, Vec<ReactionSummary>>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        summaries_on(&mut c, kind, ids, viewer).await
    }

    /// Adds the actor's `emoji` reaction to a comment or message, or removes it when it is there. An agent must belong
    /// to the target's project (and see the message). Comments of a trashed task: NotFound; deleted comments: Conflict.
    pub async fn toggle(
        &self,
        kind: ReactionTargetKind,
        target_id: &str,
        emoji: ReactionEmoji,
        actor: &Actor,
    ) -> Result<ReactResult, AwmError> {
        let (this, target_id_s, actor_c) = (self.clone(), target_id.to_string(), actor.clone());
        let result = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let (target_id, actor) = (target_id_s, actor_c);
                    let target = Self::target_of(tx.conn(), kind, &target_id, &actor).await?;
                    let agent_id = actor.agent_id.clone();
                    if agent_id.is_none() && actor.is_agent() {
                        return Err(AwmError::Conflict("react needs your agentId".into()));
                    }
                    let user = if agent_id.is_some() {
                        None
                    } else {
                        current_user()
                    };
                    let user_id = user.as_ref().map(|u| u.id.clone());
                    let emoji_s = emoji_str(emoji);
                    let existing = repo::find_by_author(
                        tx.conn(),
                        kind_str(kind),
                        &target_id,
                        emoji_s,
                        agent_id.as_deref(),
                        user_id.as_deref(),
                    )
                    .await?;
                    if let Some(id) = &existing {
                        repo::delete(tx.conn(), id).await?;
                    } else {
                        let name = match &agent_id {
                            Some(a) => repo::agent_name(tx.conn(), a).await?,
                            None => user.as_ref().map(|u| u.name.clone()),
                        };
                        repo::insert(
                            tx.conn(),
                            &ReactionsRow {
                                id: new_id(),
                                project_id: target.project_id.clone(),
                                target_kind: kind_str(kind).to_string(),
                                target_id: target_id.clone(),
                                emoji: emoji_s.to_string(),
                                agent_id: agent_id.clone(),
                                user_id: user_id.clone(),
                                name,
                                created_at: now(),
                            },
                        )
                        .await?;
                    }
                    let added = existing.is_none();
                    let mut payload = Map::new();
                    payload.insert("targetKind".into(), json!(kind_str(kind)));
                    payload.insert("targetId".into(), json!(target_id));
                    payload.insert("emoji".into(), json!(emoji_s));
                    payload.insert("added".into(), json!(added));
                    let mut input = RecordActivityInput::new(
                        target.project_id.clone(),
                        ActivityType::ReactionToggled,
                        payload,
                    );
                    input.task_id = target.task_id.clone();
                    input.agent_id = agent_id.clone();
                    this.activity
                        .record(tx, input, RecordActivityOptions::default())
                        .await?;
                    tx.emit(match kind {
                        ReactionTargetKind::Comment => {
                            let mut e = ServerEvent::new(
                                ServerEventType::CommentChanged,
                                target.project_id.clone(),
                            );
                            e.task_id = target.task_id.clone();
                            e
                        }
                        ReactionTargetKind::Message => ServerEvent::new(
                            ServerEventType::MessageChanged,
                            target.project_id.clone(),
                        ),
                    });
                    let viewer = match &agent_id {
                        Some(a) => ReactionViewer::Agent(a.clone()),
                        None => ReactionViewer::User(user_id.clone()),
                    };
                    let rows =
                        repo::rows_of(tx.conn(), kind_str(kind), std::slice::from_ref(&target_id))
                            .await?;
                    let refs: Vec<&ReactionsRow> = rows.iter().collect();
                    Ok(ReactResult {
                        target_kind: kind,
                        target_id,
                        emoji,
                        added,
                        reactions: summarize(&refs, &viewer),
                    })
                })
            })
            .await?;
        if let Some(a) = &actor.agent_id {
            self.agents.touch(a).await?;
        }
        Ok(result)
    }
}

#[cfg(test)]
#[path = "reactions/tests.rs"]
mod tests;
