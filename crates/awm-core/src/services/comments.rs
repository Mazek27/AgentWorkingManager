//! Task comments (`services/comments.ts`, CONTRACT "Comments"): a flat discussion thread per task, by agents and
//! humans, with `@mentions` of users and agents. Every write is one `ctx.mutate`, records `comment.*` activity (the
//! notification router turns `comment.mentioned` into `mentioned` notifications for the mentioned users), sends each
//! newly mentioned agent a direct message and emits one `comment.changed`. Comments never bump `tasks.updated_at`.
//!
//! In-transaction forms for other services (the Node nested `mutate`): [`CommentsService::add_in`] (what
//! `tasks/update.rs` `add_comment` stands in for: `add(taskId, {body}, actor)`, no heartbeat), `import_many_in`,
//! and the connection-level reads [`for_detail_on`] / [`CommentsService::get_on`].
//!
//! STAND-INs: `authorOf` / `mustGetLiveTaskRef` (task_queries, AWM-728) are the private `author_of` / `live_task` here
//! (the shared ones are private to their services); `messages.post` is `post_in` (it opens its own transaction, and
//! `MessagesService::post` has no in-transaction form), without the sender heartbeat (the comment's own touch covers it).

use super::access::AccessService;
use super::activity::{ActivityService, RecordActivityInput};
use super::agents::AgentsService;
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::reactions::{ReactionViewer, summaries_on, viewer_of};
use super::request_user::{current_user, human_user_columns};
use crate::errors::{AwmError, DELETED_TASK_HINT};
use crate::util::{iso, new_id, now};
use awm_db::Tx;
use awm_db::repo::comments as repo;
use awm_db::rows::{MessagesRow, TaskCommentsRow};
use awm_db::sqlx::SqliteConnection;
use awm_shared::helpers::mentions as parse;
use awm_shared::model_a::{
    ActivityType, MESSAGE_RETENTION_MAX_AGE_DAYS, MESSAGE_RETENTION_MAX_PER_PROJECT,
    ReactionTargetKind,
};
use awm_shared::model_b::{
    AddCommentInput, AddCommentResult, COMMENT_EXCERPT_MAX, COMMENTS_IN_DETAIL, Comment,
    CommentsPage, EditCommentInput, ListCommentsQuery, MentionKind, MentionRef, Mentionable,
};
use awm_shared::model_d::{ServerEvent, ServerEventType, UserRole};
use chrono::{DateTime, Utc};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::sync::Arc;

/// Max chars of the comment excerpt in the direct message to a mentioned agent.
pub const COMMENT_DM_EXCERPT_MAX: usize = 500;
/// Max chars of the whole mention DM (the messages limit).
pub const COMMENT_DM_TEXT_MAX: usize = 2000;

/// JS `s.length > max ? s.slice(0, max - 1) + '…' : s` (`length` counts UTF-16 units).
/// shortcut: a cut that would split a surrogate pair drops the whole character, where JS keeps a lone surrogate.
fn js_clip(s: &str, max: usize) -> String {
    if s.encode_utf16().count() <= max {
        return s.to_string();
    }
    let mut out = String::new();
    let mut units = 0;
    for c in s.chars() {
        units += c.len_utf16();
        if units > max - 1 {
            break;
        }
        out.push(c);
    }
    out.push('…');
    out
}

/// JS `\s` (also what `trim` strips).
fn is_js_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

/// Whitespace collapsed to single spaces, cut to `max` chars (`…` at the end when cut).
pub fn comment_excerpt(body: &str, max: usize) -> String {
    let flat = body
        .split(is_js_space)
        .filter(|p| !p.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    js_clip(&flat, max)
}

fn excerpt(body: &str) -> String {
    comment_excerpt(body, COMMENT_EXCERPT_MAX)
}

/// The DM text a mentioned agent receives (CONTRACT "Comments"), at most COMMENT_DM_TEXT_MAX chars. `thread_id` = the
/// thread root to reply to (the comment itself, or its parent for a reply).
pub fn mention_message_text(
    author: &str,
    task_id: &str,
    title: &str,
    body: &str,
    thread_id: &str,
) -> String {
    let text = format!(
        "You were mentioned by {author} in a comment on task #{task_id} \"{title}\": {}. \
         Reply with add_comment (taskId {task_id}, replyTo {thread_id}); list_comments shows the thread.",
        comment_excerpt(body, COMMENT_DM_EXCERPT_MAX)
    );
    js_clip(&text, COMMENT_DM_TEXT_MAX)
}

fn kind_str(k: MentionKind) -> &'static str {
    match k {
        MentionKind::User => "user",
        MentionKind::Agent => "agent",
    }
}

fn to_ref(r: parse::MentionRef) -> MentionRef {
    MentionRef {
        kind: match r.kind {
            parse::MentionKind::User => MentionKind::User,
            parse::MentionKind::Agent => MentionKind::Agent,
        },
        id: r.id,
        name: r.name,
    }
}

fn to_parse_ref(r: &MentionRef) -> parse::MentionRef {
    parse::MentionRef {
        kind: match r.kind {
            MentionKind::User => parse::MentionKind::User,
            MentionKind::Agent => parse::MentionKind::Agent,
        },
        id: r.id.clone(),
        name: r.name.clone(),
    }
}

fn refs_json(refs: &[MentionRef]) -> Value {
    serde_json::to_value(refs).unwrap_or(Value::Null)
}

fn changed_event(project_id: &str, task_id: &str) -> ServerEvent {
    let mut e = ServerEvent::new(ServerEventType::CommentChanged, project_id);
    e.task_id = Some(task_id.to_string());
    e
}

/// A live task of a comment: id, project, title.
struct TaskRef {
    id: String,
    project_id: String,
    title: String,
}

/// STAND-IN (task_queries): `mustGetLiveTaskRef` + title; NotFound with the restore hint when it is trashed.
async fn live_task(conn: &mut SqliteConnection, id: &str) -> Result<TaskRef, AwmError> {
    match repo::task_ref(conn, id).await? {
        None => Err(AwmError::not_found("Task", id, None)),
        Some((_, _, Some(_))) => Err(AwmError::not_found("Task", id, Some(DELETED_TASK_HINT))),
        Some((project_id, title, None)) => Ok(TaskRef {
            id: id.to_string(),
            project_id,
            title,
        }),
    }
}

type Author = (
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
);

/// STAND-IN (task_queries): `authorOf`: `(agent_id, agent_name, user_id, user_name)` of a row written by `actor`.
async fn author_of(conn: &mut SqliteConnection, actor: &Actor) -> Result<Author, AwmError> {
    let name = match &actor.agent_id {
        Some(id) => awm_db::repo::activity::agent_name(conn, id).await?,
        None => None,
    };
    let (user_id, user_name) = human_user_columns(actor.agent_id.as_deref());
    Ok((actor.agent_id.clone(), name, user_id, user_name))
}

/// Mention refs per comment id, in insertion (= parse) order.
async fn mentions_of(
    conn: &mut SqliteConnection,
    ids: &[String],
) -> Result<HashMap<String, Vec<MentionRef>>, AwmError> {
    let mut map: HashMap<String, Vec<MentionRef>> = HashMap::new();
    for (comment_id, kind, id, name) in repo::mentions_of(conn, ids).await? {
        let kind = if kind == "user" {
            MentionKind::User
        } else {
            MentionKind::Agent
        };
        map.entry(comment_id)
            .or_default()
            .push(MentionRef { kind, id, name });
    }
    Ok(map)
}

/// Rows as comments: deleted ones are placeholders without mentions and reactions.
async fn to_comments(
    conn: &mut SqliteConnection,
    rows: Vec<TaskCommentsRow>,
    viewer: &ReactionViewer,
) -> Result<Vec<Comment>, AwmError> {
    let live: Vec<String> = rows
        .iter()
        .filter(|r| r.deleted_at.is_none())
        .map(|r| r.id.clone())
        .collect();
    let mut mentions = mentions_of(conn, &live).await?;
    let mut reactions = summaries_on(conn, ReactionTargetKind::Comment, &live, viewer).await?;
    Ok(rows
        .into_iter()
        .map(|r| {
            let gone = r.deleted_at.is_some();
            Comment {
                mentions: if gone {
                    Vec::new()
                } else {
                    mentions.remove(&r.id).unwrap_or_default()
                },
                reactions: if gone {
                    Vec::new()
                } else {
                    reactions.remove(&r.id).unwrap_or_default()
                },
                id: r.id,
                task_id: r.task_id,
                parent_comment_id: r.parent_comment_id,
                body: r.body,
                agent_id: r.agent_id,
                agent_name: r.agent_name,
                user_id: r.user_id,
                user_name: r.user_name,
                created_at: r.created_at,
                edited_at: r.edited_at,
                deleted_at: r.deleted_at,
            }
        })
        .collect())
}

async fn must_get_row(conn: &mut SqliteConnection, id: &str) -> Result<TaskCommentsRow, AwmError> {
    repo::find(conn, id)
        .await?
        .ok_or_else(|| AwmError::not_found("Comment", id, None))
}

async fn total_of(conn: &mut SqliteConnection, task_id: &str) -> Result<i64, AwmError> {
    Ok(repo::total(conn, task_id).await?)
}

/// TaskDetail fields: the newest COMMENTS_IN_DETAIL not-deleted comments (oldest first) and their count. No liveness
/// check: the trash view shows a deleted task's comments.
pub async fn for_detail_on(
    conn: &mut SqliteConnection,
    task_id: &str,
) -> Result<(Vec<Comment>, i64), AwmError> {
    let rows = repo::page(conn, task_id, true, None, COMMENTS_IN_DETAIL as i64).await?;
    let mut comments = to_comments(conn, rows, &viewer_of(&Actor::default())).await?;
    comments.reverse();
    Ok((comments, total_of(conn, task_id).await?))
}

/// The author's own mention ref (dropped from the mentions: no self-notification).
fn is_author(r: &MentionRef, row: &TaskCommentsRow) -> bool {
    match &row.agent_id {
        Some(a) => r.kind == MentionKind::Agent && &r.id == a,
        None => r.kind == MentionKind::User && row.user_id.as_deref() == Some(r.id.as_str()),
    }
}

/// Whether `actor` wrote `row`: the same agent, or a human with the same named user (both none = anonymous owner).
fn actor_is_author(row: &TaskCommentsRow, actor: &Actor) -> bool {
    if actor.is_agent() {
        return actor.agent_id.is_some() && row.agent_id == actor.agent_id;
    }
    row.agent_id.is_none() && row.user_id == current_user().map(|u| u.id)
}

#[derive(Clone)]
pub struct CommentsService {
    ctx: ServiceContext,
    access: Arc<AccessService>,
    activity: Arc<ActivityService>,
    agents: Arc<AgentsService>,
}

impl Service for CommentsService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            access: svc.get::<AccessService>(),
            activity: svc.get::<ActivityService>(),
            agents: svc.get::<AgentsService>(),
        }
    }
}

impl CommentsService {
    /// Active users (who can see the project) plus the project's agents that were not removed.
    async fn candidates_of(
        &self,
        conn: &mut SqliteConnection,
        project_id: &str,
    ) -> Result<Vec<MentionRef>, AwmError> {
        let mut out = Vec::new();
        for (id, name) in repo::active_users(conn).await? {
            if self
                .access
                .user_can_see(conn, Some(&id), project_id)
                .await?
            {
                out.push(MentionRef {
                    kind: MentionKind::User,
                    id,
                    name,
                });
            }
        }
        for (id, name) in repo::live_agents(conn, project_id).await? {
            out.push(MentionRef {
                kind: MentionKind::Agent,
                id,
                name,
            });
        }
        Ok(out)
    }

    /// STAND-IN (messages): `messages.post({projectId, text, toAgentId}, sender)` inside the caller's transaction.
    async fn post_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        project_id: &str,
        to_agent_id: &str,
        sender_agent_id: Option<&str>,
        text: &str,
    ) -> Result<(), AwmError> {
        let recipient = awm_db::repo::agents::get(tx.conn(), to_agent_id)
            .await?
            .ok_or_else(|| AwmError::not_found("Agent", to_agent_id, None))?;
        if recipient.project_id != project_id {
            return Err(AwmError::Conflict(format!(
                "Recipient {to_agent_id} belongs to another project"
            )));
        }
        let sender = match sender_agent_id {
            Some(id) => Some(
                awm_db::repo::agents::get(tx.conn(), id)
                    .await?
                    .ok_or_else(|| AwmError::not_found("Agent", id, None))?,
            ),
            None => None,
        };
        let human = if sender.is_some() {
            None
        } else {
            current_user()
        };
        let from_name = sender
            .as_ref()
            .map(|s| s.name.clone())
            .or_else(|| human.as_ref().map(|h| h.name.clone()));
        let row = awm_db::repo::messages::insert(
            tx.conn(),
            &MessagesRow {
                seq: 0,
                id: new_id(),
                project_id: project_id.to_string(),
                from_agent_id: sender.as_ref().map(|s| s.id.clone()),
                from_name,
                to_agent_id: Some(recipient.id.clone()),
                to_name: Some(recipient.name.clone()),
                text: text.to_string(),
                created_at: now(),
                from_user_id: human.as_ref().map(|h| h.id.clone()),
            },
        )
        .await?;
        let day_ms = 24.0 * 60.0 * 60.0 * 1000.0;
        let cutoff =
            Utc::now().timestamp_millis() - (MESSAGE_RETENTION_MAX_AGE_DAYS as f64 * day_ms) as i64;
        let cutoff = iso(DateTime::from_timestamp_millis(cutoff).unwrap_or_default());
        awm_db::repo::messages::delete_older(tx.conn(), project_id, &cutoff).await?;
        awm_db::repo::messages::delete_beyond_newest(
            tx.conn(),
            project_id,
            MESSAGE_RETENTION_MAX_PER_PROJECT,
        )
        .await?;
        let mut payload = Map::new();
        payload.insert("messageId".into(), json!(row.id));
        payload.insert("toAgentId".into(), json!(row.to_agent_id));
        payload.insert("toName".into(), json!(row.to_name));
        payload.insert("text".into(), json!(js_clip(&row.text, 200)));
        let mut rec = RecordActivityInput::new(project_id, ActivityType::MessagePosted, payload);
        rec.agent_id = sender.map(|s| s.id);
        self.activity.record(tx, rec, Default::default()).await?;
        tx.emit(ServerEvent::new(
            ServerEventType::MessageChanged,
            project_id,
        ));
        Ok(())
    }

    /// Stores new mentions of a comment, records `comment.mentioned` and DMs each mentioned agent (inside the
    /// transaction). The DM sender is the commenting agent (a human or an agent of another project = no sender).
    async fn notify_mentions(
        &self,
        tx: &mut Tx<ServerEvent>,
        task: &TaskRef,
        row: &TaskCommentsRow,
        fresh: &[MentionRef],
    ) -> Result<(), AwmError> {
        if fresh.is_empty() {
            return Ok(());
        }
        let at = now();
        for m in fresh {
            repo::insert_mention(
                tx.conn(),
                &row.id,
                kind_str(m.kind),
                &m.id,
                &m.name,
                &task.id,
                &at,
            )
            .await?;
        }
        let mut payload = Map::new();
        payload.insert("commentId".into(), json!(row.id));
        payload.insert("excerpt".into(), json!(excerpt(&row.body)));
        payload.insert("mentions".into(), refs_json(fresh));
        let mut rec = RecordActivityInput::new(
            task.project_id.clone(),
            ActivityType::CommentMentioned,
            payload,
        );
        rec.task_id = Some(task.id.clone());
        rec.agent_id = row.agent_id.clone();
        self.activity.record(tx, rec, Default::default()).await?;
        let author = row
            .agent_name
            .clone()
            .or_else(|| row.user_name.clone())
            .unwrap_or_else(|| "a human".to_string());
        let sender = match &row.agent_id {
            Some(a) => match awm_db::repo::agents::get(tx.conn(), a).await? {
                Some(ag) if ag.project_id == task.project_id => Some(a.clone()),
                _ => None,
            },
            None => None,
        };
        let thread = row.parent_comment_id.as_deref().unwrap_or(&row.id);
        let text = mention_message_text(&author, &task.id, &task.title, &row.body, thread);
        for m in fresh {
            if m.kind != MentionKind::Agent || row.agent_id.as_deref() == Some(m.id.as_str()) {
                continue;
            }
            self.post_in(tx, &task.project_id, &m.id, sender.as_deref(), &text)
                .await?;
        }
        Ok(())
    }

    /// The parent of a reply: a live top-level comment of the same task. NotFound for an unknown id, Conflict for a
    /// comment of another task, a reply (one level only) or a deleted comment.
    async fn reply_parent_of(
        conn: &mut SqliteConnection,
        task_id: &str,
        parent_id: &str,
    ) -> Result<String, AwmError> {
        let parent = must_get_row(conn, parent_id).await?;
        if parent.task_id != task_id {
            return Err(AwmError::Conflict(
                "replyTo must be a comment of the same task".into(),
            ));
        }
        if let Some(root) = &parent.parent_comment_id {
            return Err(AwmError::Conflict(format!(
                "Comment {parent_id} is a reply; reply to its thread {root} instead"
            )));
        }
        if parent.deleted_at.is_some() {
            return Err(AwmError::Conflict(
                "Cannot reply to a deleted comment".into(),
            ));
        }
        Ok(parent.id)
    }

    async fn touch(&self, actor: &Actor) -> Result<(), AwmError> {
        if let Some(id) = &actor.agent_id {
            self.agents.touch(id).await?;
        }
        Ok(())
    }

    /// Adds a comment to a live task (NotFound with the restore hint for a trashed one), resolves its mentions (the
    /// author itself dropped), records `comment.added` (+ `comment.mentioned` when it mentions anyone), DMs the
    /// mentioned agents and emits `comment.changed`. `unresolved_mentions` = `@tokens` that matched nobody.
    pub async fn add(
        &self,
        task_id: &str,
        input: &AddCommentInput,
        actor: &Actor,
    ) -> Result<AddCommentResult, AwmError> {
        let (this, task_id, input, actor_c) = (
            self.clone(),
            task_id.to_string(),
            input.clone(),
            actor.clone(),
        );
        let result = self
            .ctx
            .mutate(|tx| Box::pin(async move { this.add_in(tx, &task_id, &input, &actor_c).await }))
            .await?;
        self.touch(actor).await?;
        Ok(result)
    }

    /// [`CommentsService::add`] inside the caller's transaction (no heartbeat of the acting agent: the caller's
    /// own write covers it).
    pub async fn add_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        task_id: &str,
        input: &AddCommentInput,
        actor: &Actor,
    ) -> Result<AddCommentResult, AwmError> {
        let task = live_task(tx.conn(), task_id).await?;
        let parent = match &input.parent_comment_id {
            Some(p) => Some(Self::reply_parent_of(tx.conn(), &task.id, p).await?),
            None => None,
        };
        let (agent_id, agent_name, user_id, user_name) = author_of(tx.conn(), actor).await?;
        let row = repo::insert(
            tx.conn(),
            &TaskCommentsRow {
                id: new_id(),
                task_id: task.id.clone(),
                body: input.body.clone(),
                agent_id,
                agent_name,
                user_id,
                user_name,
                created_at: now(),
                edited_at: None,
                deleted_at: None,
                parent_comment_id: parent.clone(),
            },
        )
        .await?;
        let candidates = self.candidates_of(tx.conn(), &task.project_id).await?;
        let parsed = parse::parse_mentions(
            &row.body,
            &candidates.iter().map(to_parse_ref).collect::<Vec<_>>(),
        );
        let mentions: Vec<MentionRef> = parsed
            .mentions
            .into_iter()
            .map(to_ref)
            .filter(|m| !is_author(m, &row))
            .collect();
        let mut payload = Map::new();
        payload.insert("commentId".into(), json!(row.id));
        payload.insert("excerpt".into(), json!(excerpt(&row.body)));
        payload.insert("mentions".into(), refs_json(&mentions));
        if let Some(p) = &parent {
            payload.insert("parentCommentId".into(), json!(p));
        }
        let mut rec =
            RecordActivityInput::new(task.project_id.clone(), ActivityType::CommentAdded, payload);
        rec.task_id = Some(task.id.clone());
        rec.agent_id = row.agent_id.clone();
        self.activity.record(tx, rec, Default::default()).await?;
        self.notify_mentions(tx, &task, &row, &mentions).await?;
        tx.emit(changed_event(&task.project_id, &task.id));
        let mut comment = to_comments(tx.conn(), vec![row], &viewer_of(actor))
            .await?
            .remove(0);
        comment.mentions = mentions;
        Ok(AddCommentResult {
            comment,
            unresolved_mentions: parsed.unresolved,
        })
    }

    /// Import path (CONTRACT "Export and import"): inserts `bodies` as comments of a live task in order, authored by
    /// `actor` (the importer). No mention parsing, no `comment_mentions`, no `comment.*` activity, no DMs; emits one
    /// `comment.changed`. Returns the number inserted.
    pub async fn import_many(
        &self,
        task_id: &str,
        bodies: &[String],
        actor: &Actor,
    ) -> Result<usize, AwmError> {
        if bodies.is_empty() {
            return Ok(0);
        }
        let (this, task_id, bodies, actor) = (
            self.clone(),
            task_id.to_string(),
            bodies.to_vec(),
            actor.clone(),
        );
        self.ctx
            .mutate(|tx| {
                Box::pin(async move { this.import_many_in(tx, &task_id, &bodies, &actor).await })
            })
            .await
    }

    /// [`CommentsService::import_many`] inside the caller's transaction.
    pub async fn import_many_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        task_id: &str,
        bodies: &[String],
        actor: &Actor,
    ) -> Result<usize, AwmError> {
        if bodies.is_empty() {
            return Ok(0);
        }
        let task = live_task(tx.conn(), task_id).await?;
        let (agent_id, agent_name, user_id, user_name) = author_of(tx.conn(), actor).await?;
        let at = now();
        for body in bodies {
            repo::insert(
                tx.conn(),
                &TaskCommentsRow {
                    id: new_id(),
                    task_id: task.id.clone(),
                    body: body.clone(),
                    agent_id: agent_id.clone(),
                    agent_name: agent_name.clone(),
                    user_id: user_id.clone(),
                    user_name: user_name.clone(),
                    created_at: at.clone(),
                    edited_at: None,
                    deleted_at: None,
                    parent_comment_id: None,
                },
            )
            .await?;
        }
        tx.emit(changed_event(&task.project_id, &task.id));
        Ok(bodies.len())
    }

    /// One comment (a deleted one as its placeholder) read on `conn`. NotFound for an unknown id.
    pub async fn get_on(
        &self,
        conn: &mut SqliteConnection,
        comment_id: &str,
    ) -> Result<Comment, AwmError> {
        let row = must_get_row(conn, comment_id).await?;
        Ok(to_comments(conn, vec![row], &viewer_of(&Actor::default()))
            .await?
            .remove(0))
    }

    /// One comment (a deleted one as its placeholder). NotFound for an unknown id. Read-only.
    pub async fn get(&self, comment_id: &str) -> Result<Comment, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        self.get_on(&mut c, comment_id).await
    }

    /// Comments of a live task, newest first, deleted ones as placeholders (`body` '', no mentions); `before_id`
    /// (exclusive) pages back. `total` counts the not-deleted comments. Read-only.
    pub async fn list(
        &self,
        task_id: &str,
        query: &ListCommentsQuery,
        actor: &Actor,
    ) -> Result<CommentsPage, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        live_task(&mut c, task_id).await?;
        let before = match &query.before_id {
            Some(id) => Some(
                repo::cursor(&mut c, task_id, id)
                    .await?
                    .ok_or_else(|| AwmError::not_found("Comment", id, None))?,
            ),
            None => None,
        };
        let rows = repo::page(&mut c, task_id, false, before.as_ref(), query.limit).await?;
        let comments = to_comments(&mut c, rows, &viewer_of(actor)).await?;
        Ok(CommentsPage {
            comments,
            total: total_of(&mut c, task_id).await?,
        })
    }

    /// TaskDetail fields (see [`for_detail_on`]). Read-only.
    pub async fn for_detail(&self, task_id: &str) -> Result<(Vec<Comment>, i64), AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        for_detail_on(&mut c, task_id).await
    }

    /// Edits a comment (the author only; Conflict otherwise, and for a deleted one). Sets `edited_at`, stores and
    /// notifies only the mentions the new body adds (removed ones keep their rows), records `comment.edited` and emits
    /// `comment.changed`. An unchanged body is a no-op.
    pub async fn edit(
        &self,
        comment_id: &str,
        input: &EditCommentInput,
        actor: &Actor,
    ) -> Result<Comment, AwmError> {
        let (this, id, input, actor_c) = (
            self.clone(),
            comment_id.to_string(),
            input.clone(),
            actor.clone(),
        );
        let comment = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let current = must_get_row(tx.conn(), &id).await?;
                    let task = live_task(tx.conn(), &current.task_id).await?;
                    if !actor_is_author(&current, &actor_c) {
                        return Err(AwmError::Conflict(
                            "Only the author can edit a comment".into(),
                        ));
                    }
                    if current.deleted_at.is_some() {
                        return Err(AwmError::Conflict("Comment is deleted".into()));
                    }
                    let viewer = viewer_of(&actor_c);
                    if current.body == input.body {
                        return Ok(to_comments(tx.conn(), vec![current], &viewer)
                            .await?
                            .remove(0));
                    }
                    let row = repo::set_body(tx.conn(), &id, &input.body, &now()).await?;
                    let known: Vec<(MentionKind, String)> =
                        mentions_of(tx.conn(), std::slice::from_ref(&row.id))
                            .await?
                            .remove(&row.id)
                            .unwrap_or_default()
                            .into_iter()
                            .map(|m| (m.kind, m.id))
                            .collect();
                    let candidates = this.candidates_of(tx.conn(), &task.project_id).await?;
                    let added: Vec<MentionRef> = parse::parse_mentions(
                        &row.body,
                        &candidates.iter().map(to_parse_ref).collect::<Vec<_>>(),
                    )
                    .mentions
                    .into_iter()
                    .map(to_ref)
                    .filter(|m| !is_author(m, &row) && !known.contains(&(m.kind, m.id.clone())))
                    .collect();
                    let mut payload = Map::new();
                    payload.insert("commentId".into(), json!(row.id));
                    payload.insert("excerpt".into(), json!(excerpt(&row.body)));
                    payload.insert("addedMentions".into(), refs_json(&added));
                    let mut rec = RecordActivityInput::new(
                        task.project_id.clone(),
                        ActivityType::CommentEdited,
                        payload,
                    );
                    rec.task_id = Some(task.id.clone());
                    rec.agent_id = row.agent_id.clone();
                    this.activity.record(tx, rec, Default::default()).await?;
                    this.notify_mentions(tx, &task, &row, &added).await?;
                    tx.emit(changed_event(&task.project_id, &task.id));
                    Ok(to_comments(tx.conn(), vec![row], &viewer).await?.remove(0))
                })
            })
            .await?;
        self.touch(actor).await?;
        Ok(comment)
    }

    /// Soft-deletes a comment (`deleted_at`, `body` ''; its mention rows stay): the author, or a human admin
    /// (`byAdmin` when it is not the author); Conflict otherwise. Records `comment.deleted` and emits
    /// `comment.changed`; an already deleted comment is a no-op.
    pub async fn remove(&self, comment_id: &str, actor: &Actor) -> Result<Comment, AwmError> {
        let (this, id, actor_c) = (self.clone(), comment_id.to_string(), actor.clone());
        let comment = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let current = must_get_row(tx.conn(), &id).await?;
                    let task = live_task(tx.conn(), &current.task_id).await?;
                    let own = actor_is_author(&current, &actor_c);
                    // The anonymous local owner (no request user) counts as admin, like http/auth.ts and invites.
                    let user = current_user();
                    let admin = !actor_c.is_agent()
                        && user.as_ref().is_none_or(|u| u.role == UserRole::Admin);
                    if !own && !admin {
                        return Err(AwmError::Conflict(
                            "Only the author or an admin can delete a comment".into(),
                        ));
                    }
                    let viewer = viewer_of(&actor_c);
                    if current.deleted_at.is_some() {
                        return Ok(to_comments(tx.conn(), vec![current], &viewer)
                            .await?
                            .remove(0));
                    }
                    let row = repo::soft_delete(tx.conn(), &id, &now()).await?;
                    let mut payload = Map::new();
                    payload.insert("commentId".into(), json!(row.id));
                    payload.insert("byAdmin".into(), json!(!own));
                    let mut rec = RecordActivityInput::new(
                        task.project_id.clone(),
                        ActivityType::CommentDeleted,
                        payload,
                    );
                    rec.task_id = Some(task.id.clone());
                    rec.agent_id = actor_c.agent_id.clone();
                    this.activity.record(tx, rec, Default::default()).await?;
                    tx.emit(changed_event(&task.project_id, &task.id));
                    Ok(to_comments(tx.conn(), vec![row], &viewer).await?.remove(0))
                })
            })
            .await?;
        self.touch(actor).await?;
        Ok(comment)
    }

    /// Who can be `@mentioned` in the project (composer suggestions): active users who can see it (detail = role),
    /// then its agents that were not removed, live ones first (detail = role, or "stale"). NotFound for an unknown
    /// project. Read-only.
    pub async fn mentionables(&self, project_id: &str) -> Result<Vec<Mentionable>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        if !repo::project_exists(&mut c, project_id).await? {
            return Err(AwmError::not_found("Project", project_id, None));
        }
        let mut out = Vec::new();
        for (id, name, role) in repo::mentionable_users(&mut c).await? {
            if self
                .access
                .user_can_see(&mut c, Some(&id), project_id)
                .await?
            {
                out.push(Mentionable {
                    mention: MentionRef {
                        kind: MentionKind::User,
                        id,
                        name,
                    },
                    detail: Some(role),
                });
            }
        }
        for (id, name, role, stale_at) in repo::mentionable_agents(&mut c, project_id).await? {
            out.push(Mentionable {
                mention: MentionRef {
                    kind: MentionKind::Agent,
                    id,
                    name,
                },
                detail: if stale_at.is_some() {
                    Some("stale".to_string())
                } else {
                    role
                },
            });
        }
        Ok(out)
    }
}

#[cfg(test)]
#[path = "comments/tests.rs"]
mod tests;
