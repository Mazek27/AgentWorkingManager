//! Project messages (`services/messages.ts`, CONTRACT "Messages"): broadcasts (no recipient) or direct messages, from
//! agents or the human (UI = null sender). Agents read their unread messages through a per-agent cursor on
//! `messages.seq`. Posting records `message.posted` activity, emits `message.changed` and applies MESSAGE_RETENTION to
//! the project. Reads write only the cursor (no activity, no events).
//!
//! Wiring for `services/eager.rs` (the orchestrator): the agents service has ONE register-tail slot, taken by
//! `TasksService::install_register_tail`. Fill `unread_messages` there with [`MessagesService::unread_count`] (or merge
//! [`MessagesService::register_tail_part`] into the tail).

use super::activity::{ActivityService, RecordActivityInput, RecordActivityOptions};
use super::agents::{AgentsService, RegisterTail};
use super::container::{Service, Services};
use super::context::{Actor, ServiceContext};
use super::message_queries::{self as queries, AgentKey, to_message};
use super::projects::ProjectsService;
use super::reactions::{ReactionsService, viewer_of};
use super::request_user::current_user;
use crate::errors::AwmError;
use crate::util::{iso, new_id, now};
use awm_db::Tx;
use awm_db::repo::message_queries::Slice;
use awm_db::repo::messages::{self as repo, Window};
use awm_db::rows::MessagesRow;
use awm_shared::model_a::{
    Agent, InboxSummary, MESSAGE_RETENTION_MAX_AGE_DAYS, MESSAGE_RETENTION_MAX_PER_PROJECT,
    Message, MessageBrief, Project, READ_MESSAGES_DEFAULT_LIMIT, ReactionTargetKind,
    ReadMessagesResult,
};
use awm_shared::model_c::{
    MarkMessagesReadInput, MarkMessagesReadResult, PostMessageInput, ReadMessagesInput,
    ReadMessagesKind, ReadMessagesMarkRead,
};
use awm_shared::model_d::{ServerEvent, ServerEventType};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, NaiveDate, NaiveDateTime, Utc};
use serde_json::{Map, Value, json};
use std::sync::Arc;

/// Activity payloads carry at most this many characters of the message text.
pub const MESSAGE_ACTIVITY_TEXT_MAX: usize = 200;
/// Default number of messages `list_for_project` returns.
pub const PROJECT_MESSAGES_DEFAULT_LIMIT: i64 = 50;

const DAY_MS: f64 = 24.0 * 60.0 * 60.0 * 1000.0;

/// JS `text.length > max ? text.slice(0, max - 1) + '…' : text`; `length` counts UTF-16 code units.
fn truncate(text: &str, max: usize) -> String {
    if text.encode_utf16().count() <= max {
        return text.to_string();
    }
    let mut out = String::new();
    let mut units = 0;
    for c in text.chars() {
        units += c.len_utf16();
        if units > max - 1 {
            break;
        }
        out.push(c);
    }
    out.push('…');
    out
}

fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

fn iso_of_ms(ms: i64) -> String {
    iso(DateTime::from_timestamp_millis(ms).unwrap_or_default())
}

/// `new Date(since).toISOString()`.
fn since_iso(since: &str) -> Result<String, AwmError> {
    if let Ok(t) = DateTime::parse_from_rfc3339(since) {
        return Ok(iso(t.with_timezone(&Utc)));
    }
    if let Ok(t) = NaiveDateTime::parse_from_str(since, "%Y-%m-%dT%H:%M:%S%.f") {
        return Ok(iso(t.and_utc()));
    }
    if let Ok(d) = NaiveDate::parse_from_str(since, "%Y-%m-%d") {
        return Ok(iso(d.and_hms_opt(0, 0, 0).unwrap_or_default().and_utc()));
    }
    Err(AwmError::InvalidInput("Invalid time value".into()))
}

const INVALID_CURSOR: &str = "Invalid cursor: pass the nextCursor of the previous page";

fn kind_name(k: ReadMessagesKind) -> &'static str {
    match k {
        ReadMessagesKind::Direct => "direct",
        ReadMessagesKind::Broadcast => "broadcast",
        ReadMessagesKind::All => "all",
    }
}

/// `read` paging cursor (opaque to clients: base64url JSON). `b`: the page returns only seq < b (the oldest seq of
/// the previous page). Unread mode (`u`) also carries `t`: the newest seq of the walk's first page, where the read
/// cursor moves once the walk reaches the oldest unread message. Optional `f` (page mode): the agent's read cursor
/// when the walk began. History mode (`s`, `since`) only `b`. Optional `k`: the `kind` filter of the walk.
#[derive(Debug, Clone)]
struct MessageCursor {
    unread_mode: bool,
    b: i64,
    t: i64,
    f: Option<i64>,
}

fn json_int(v: &Value, min: i64) -> Option<i64> {
    let n = v.as_i64().or_else(|| {
        v.as_f64()
            .filter(|f| f.fract() == 0.0 && f.abs() < 9e15)
            .map(|f| f as i64)
    })?;
    (n >= min).then_some(n)
}

/// The cursor for `unread_mode` and `kind`; InvalidInput (400) when it is malformed or of the other mode / kind.
fn decode_cursor(
    raw: &str,
    unread_mode: bool,
    kind: ReadMessagesKind,
) -> Result<MessageCursor, AwmError> {
    let bad = || AwmError::InvalidInput(INVALID_CURSOR.into());
    let bytes = URL_SAFE_NO_PAD
        .decode(raw.trim_end_matches('='))
        .map_err(|_| bad())?;
    let v: Value = serde_json::from_slice(&bytes).map_err(|_| bad())?;
    let obj = v.as_object().ok_or_else(bad)?;
    let m = obj.get("m").and_then(Value::as_str).ok_or_else(bad)?;
    let b = obj.get("b").and_then(|x| json_int(x, 1)).ok_or_else(bad)?;
    let k = match obj.get("k") {
        None => None,
        Some(Value::String(s)) if ["direct", "broadcast", "all"].contains(&s.as_str()) => {
            Some(s.as_str())
        }
        Some(_) => return Err(bad()),
    };
    let cursor = match m {
        "u" => MessageCursor {
            unread_mode: true,
            b,
            t: obj.get("t").and_then(|x| json_int(x, 1)).ok_or_else(bad)?,
            f: match obj.get("f") {
                None => None,
                Some(x) => Some(json_int(x, 0).ok_or_else(bad)?),
            },
        },
        "s" => MessageCursor {
            unread_mode: false,
            b,
            t: 0,
            f: None,
        },
        _ => return Err(bad()),
    };
    if cursor.unread_mode != unread_mode || k.unwrap_or("all") != kind_name(kind) {
        return Err(bad());
    }
    Ok(cursor)
}

fn encode_cursor(m: &str, b: i64, t: i64, f: Option<i64>, kind: ReadMessagesKind) -> String {
    let mut o = Map::new();
    o.insert("m".into(), json!(m));
    o.insert("b".into(), json!(b));
    if m == "u" {
        o.insert("t".into(), json!(t));
        if let Some(f) = f {
            o.insert("f".into(), json!(f));
        }
    }
    if kind != ReadMessagesKind::All {
        o.insert("k".into(), json!(kind_name(kind)));
    }
    URL_SAFE_NO_PAD.encode(Value::Object(o).to_string())
}

/// `post`'s options.
#[derive(Debug, Clone, Default)]
pub struct PostOptions {
    /// Post as the server itself (no agent, no user; `from_name` = this name, e.g. "AWM").
    pub system_name: Option<String>,
}

/// Result of the retention sweep of agent broadcasts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PruneResult {
    pub deleted: u64,
}

#[derive(Clone)]
pub struct MessagesService {
    ctx: ServiceContext,
    activity: Arc<ActivityService>,
    agents: Arc<AgentsService>,
    projects: Arc<ProjectsService>,
    reactions: Arc<ReactionsService>,
}

impl Service for MessagesService {
    fn build(svc: &Services) -> Self {
        Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
            agents: svc.get::<AgentsService>(),
            projects: svc.get::<ProjectsService>(),
            reactions: svc.get::<ReactionsService>(),
        }
    }
}

/// `(id, project_id, name)` of an agent read inside a transaction.
/// STAND-IN (agents): `AgentsService::must_get_in` is private; a pool read would deadlock on a one-connection database.
struct AgentIn {
    id: String,
    project_id: String,
    name: String,
}

impl AgentIn {
    fn key(&self) -> AgentKey<'_> {
        AgentKey {
            id: &self.id,
            project_id: &self.project_id,
        }
    }
}

async fn agent_in(tx: &mut Tx<ServerEvent>, id: &str) -> Result<AgentIn, AwmError> {
    let row = awm_db::repo::agents::get(tx.conn(), id)
        .await?
        .ok_or_else(|| AwmError::not_found("Agent", id, None))?;
    Ok(AgentIn {
        id: row.id,
        project_id: row.project_id,
        name: row.name,
    })
}

/// Deletes the project's messages older than maxAgeDays and beyond the newest maxPerProject (inside a transaction).
async fn prune(tx: &mut Tx<ServerEvent>, project_id: &str, now_ms: i64) -> Result<(), AwmError> {
    let cutoff = iso_of_ms(now_ms - (MESSAGE_RETENTION_MAX_AGE_DAYS as f64 * DAY_MS) as i64);
    repo::delete_older(tx.conn(), project_id, &cutoff).await?;
    repo::delete_beyond_newest(tx.conn(), project_id, MESSAGE_RETENTION_MAX_PER_PROJECT).await?;
    Ok(())
}

impl MessagesService {
    /// Posts a message. Sender = `actor.agent_id` or `input.agent_id` (none = a human: the request's named user, whose
    /// name becomes `from_name`; CONTRACT "Users") and must belong to the project. `to_agent_id` must be another agent
    /// of the same project (omitted = everyone). `opts.system_name` posts as the server itself.
    pub async fn post(
        &self,
        input: PostMessageInput,
        actor: &Actor,
        opts: PostOptions,
    ) -> Result<Message, AwmError> {
        let sender_id = if opts.system_name.is_some() {
            None
        } else {
            actor.agent_id.clone().or_else(|| input.agent_id.clone())
        };
        let this = self.clone();
        let sender_for_tx = sender_id.clone();
        let message = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let project = awm_db::repo::projects::get(tx.conn(), &input.project_id)
                        .await?
                        .ok_or_else(|| AwmError::not_found("Project", &input.project_id, None))?;
                    let sender = match &sender_for_tx {
                        Some(id) => Some(agent_in(tx, id).await?),
                        None => None,
                    };
                    if let Some(s) = &sender
                        && s.project_id != project.id
                    {
                        return Err(AwmError::Conflict(format!(
                            "Agent {} belongs to another project",
                            s.id
                        )));
                    }
                    let recipient = match &input.to_agent_id {
                        Some(id) => Some(agent_in(tx, id).await?),
                        None => None,
                    };
                    if let Some(r) = &recipient
                        && r.project_id != project.id
                    {
                        return Err(AwmError::Conflict(format!(
                            "Recipient {} belongs to another project",
                            r.id
                        )));
                    }
                    if let (Some(r), Some(s)) = (&recipient, &sender)
                        && r.id == s.id
                    {
                        return Err(AwmError::Conflict("Cannot message yourself".into()));
                    }
                    let human = if sender.is_some() || opts.system_name.is_some() {
                        None
                    } else {
                        current_user()
                    };
                    let from_name = sender
                        .as_ref()
                        .map(|s| s.name.clone())
                        .or_else(|| human.as_ref().map(|h| h.name.clone()))
                        .or_else(|| opts.system_name.clone());
                    let row = repo::insert(
                        tx.conn(),
                        &MessagesRow {
                            seq: 0,
                            id: new_id(),
                            project_id: project.id.clone(),
                            from_agent_id: sender.as_ref().map(|s| s.id.clone()),
                            from_name,
                            to_agent_id: recipient.as_ref().map(|r| r.id.clone()),
                            to_name: recipient.as_ref().map(|r| r.name.clone()),
                            text: input.text.clone(),
                            created_at: now(),
                            from_user_id: human.as_ref().map(|h| h.id.clone()),
                        },
                    )
                    .await?;
                    prune(tx, &project.id, now_ms()).await?;
                    let mut payload = Map::new();
                    payload.insert("messageId".into(), json!(row.id));
                    payload.insert("toAgentId".into(), json!(row.to_agent_id));
                    payload.insert("toName".into(), json!(row.to_name));
                    payload.insert(
                        "text".into(),
                        json!(truncate(&row.text, MESSAGE_ACTIVITY_TEXT_MAX)),
                    );
                    let mut rec = RecordActivityInput::new(
                        project.id.clone(),
                        awm_shared::model_a::ActivityType::MessagePosted,
                        payload,
                    );
                    rec.agent_id = sender.as_ref().map(|s| s.id.clone());
                    this.activity
                        .record(tx, rec, RecordActivityOptions::default())
                        .await?;
                    tx.emit(ServerEvent::new(
                        ServerEventType::MessageChanged,
                        project.id.clone(),
                    ));
                    Ok(to_message(row))
                })
            })
            .await?;
        if let Some(id) = &sender_id {
            self.agents.touch(id).await?;
        }
        Ok(message)
    }

    /// One page of messages, oldest first: the newest `limit` of the window, `skipped` = the window's older rows (what
    /// further pages return), `next_cursor` = the cursor for the next, older page (`None` when `skipped` is 0).
    /// Without `since` (unread mode): window = visible messages after the agent's read cursor (and, with `cursor`,
    /// older than the previous page). The read cursor moves (never backwards) only when a page reaches the oldest
    /// unread message (`skipped` 0), to the newest seq of the walk's first page. With `since` (history mode) the read
    /// cursor is never touched. `mark_read` (unread mode only): `Page` moves the cursor to the walk's newest seq at
    /// once and still returns `next_cursor`; `All` does the same without one. `kind` narrows the window in both modes;
    /// "broadcast" never moves the read cursor past an unread direct message. InvalidInput for a malformed cursor
    /// or one of the other mode; NotFound for unknown agents.
    pub async fn read(&self, input: ReadMessagesInput) -> Result<ReadMessagesResult, AwmError> {
        let limit = input.limit.unwrap_or(READ_MESSAGES_DEFAULT_LIMIT);
        let unread_mode = input.since.is_none();
        let kind = input.kind.unwrap_or(ReadMessagesKind::All);
        if input.mark_read.is_some() && input.since.is_some() {
            return Err(AwmError::InvalidInput(
                "markRead applies to unread messages only (omit since)".into(),
            ));
        }
        let agent_id = input.agent_id.clone();
        let result = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let agent = agent_in(tx, &input.agent_id).await?;
                    let cursor = match &input.cursor {
                        Some(raw) => Some(decode_cursor(raw, unread_mode, kind)?),
                        None => None,
                    };
                    let live = queries::cursor_of(tx.conn(), &agent.id).await?;
                    let floor = cursor
                        .as_ref()
                        .filter(|c| c.unread_mode)
                        .and_then(|c| c.f)
                        .unwrap_or(live);
                    let since = match &input.since {
                        Some(s) => Some(since_iso(s)?),
                        None => None,
                    };
                    let window = Window {
                        agent: agent.key(),
                        since: since.as_deref(),
                        floor,
                        before: cursor.as_ref().map(|c| c.b),
                        slice: match kind {
                            ReadMessagesKind::All => Slice::Any,
                            ReadMessagesKind::Direct => Slice::Direct,
                            ReadMessagesKind::Broadcast => Slice::Broadcast,
                        },
                    };
                    let total = repo::window_total(tx.conn(), &window).await?;
                    let mut rows = repo::window_page(tx.conn(), &window, limit).await?;
                    rows.reverse();
                    let skipped = total - rows.len() as i64;
                    let oldest = rows.first().map(|r| r.seq);
                    // The newest seq of the walk: this page's newest on the first page, carried by the cursor later.
                    let top = match &cursor {
                        Some(c) if c.unread_mode => Some(c.t),
                        _ => rows.last().map(|r| r.seq),
                    };
                    let mut next_cursor = None;
                    if skipped > 0
                        && input.mark_read != Some(ReadMessagesMarkRead::All)
                        && let (Some(oldest), Some(top)) = (oldest, top)
                    {
                        // A page-mode walk carries its floor on every later page.
                        let keep_floor = input.mark_read == Some(ReadMessagesMarkRead::Page)
                            || cursor
                                .as_ref()
                                .is_some_and(|c| c.unread_mode && c.f.is_some());
                        next_cursor = Some(if unread_mode {
                            encode_cursor("u", oldest, top, keep_floor.then_some(floor), kind)
                        } else {
                            encode_cursor("s", oldest, 0, None, kind)
                        });
                    }
                    if unread_mode
                        && let Some(top) = top
                        && (next_cursor.is_none() || input.mark_read.is_some())
                    {
                        // A broadcast-only read must never mark an unread direct message read.
                        let oldest_direct = if kind == ReadMessagesKind::Broadcast {
                            queries::oldest_unread_direct_seq(tx.conn(), agent.key()).await?
                        } else {
                            None
                        };
                        let target = oldest_direct.map_or(top, |d| top.min(d - 1));
                        if target > 0 {
                            repo::move_read_cursor(tx.conn(), &agent.id, target).await?;
                        }
                    }
                    Ok(ReadMessagesResult {
                        messages: rows
                            .into_iter()
                            .map(|r| {
                                let m = to_message(r);
                                MessageBrief {
                                    id: m.id,
                                    from_agent_id: m.from_agent_id,
                                    from_user_id: m.from_user_id,
                                    from_name: m.from_name,
                                    to_agent_id: m.to_agent_id,
                                    to_name: m.to_name,
                                    text: m.text,
                                    created_at: m.created_at,
                                    reactions: None,
                                }
                            })
                            .collect(),
                        skipped,
                        next_cursor,
                    })
                })
            })
            .await?;
        self.agents.touch(&agent_id).await?;
        Ok(result)
    }

    /// Marks the agent's messages read up to message `up_to` (must exist and be visible to the agent, else NotFound)
    /// or, without it, up to the newest visible one. The read cursor never moves backwards. `marked` = visible
    /// messages that were unread and are read now, `unread` = what is left. Writes only the cursor.
    pub async fn mark_read(
        &self,
        input: MarkMessagesReadInput,
    ) -> Result<MarkMessagesReadResult, AwmError> {
        let agent_id = input.agent_id.clone();
        let result = self
            .ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let agent = agent_in(tx, &input.agent_id).await?;
                    let before = queries::unread_count_for(tx.conn(), agent.key()).await?;
                    let target = match &input.up_to {
                        Some(id) => Some(
                            repo::visible_seq_of(tx.conn(), agent.key(), id)
                                .await?
                                .ok_or_else(|| AwmError::not_found("Message", id, None))?,
                        ),
                        None => repo::newest_visible_seq(tx.conn(), agent.key()).await?,
                    };
                    if let Some(seq) = target {
                        repo::move_read_cursor(tx.conn(), &agent.id, seq).await?;
                    }
                    let unread = queries::unread_count_for(tx.conn(), agent.key()).await?;
                    Ok(MarkMessagesReadResult {
                        marked: before - unread,
                        unread,
                    })
                })
            })
            .await?;
        self.agents.touch(&agent_id).await?;
        Ok(result)
    }

    /// Unread counts and newest unread messages (hooks): all, "direct" (to the agent or from a human), from humans, and
    /// agent broadcasts. Marks nothing read. NotFound for unknown agents.
    pub async fn inbox(&self, agent_id: &str) -> Result<InboxSummary, AwmError> {
        let agent = self.agents.must_get(agent_id).await?;
        let key = AgentKey {
            id: &agent.id,
            project_id: &agent.project_id,
        };
        let mut c = self.ctx.db.pool().acquire().await?;
        let (unread_direct, latest_direct) = queries::unread_direct_for(&mut c, key).await?;
        Ok(InboxSummary {
            unread: queries::unread_count_for(&mut c, key).await?,
            latest: queries::latest_unread_for(&mut c, key).await?,
            unread_direct,
            unread_human: queries::unread_human_count_for(&mut c, key).await?,
            latest_direct,
            latest_broadcast: queries::unread_broadcast_for(&mut c, key).await?.1,
        })
    }

    pub async fn unread_count(&self, agent_id: &str) -> Result<i64, AwmError> {
        let agent = self.agents.must_get(agent_id).await?;
        let mut c = self.ctx.db.pool().acquire().await?;
        queries::unread_count_for(
            &mut c,
            AgentKey {
                id: &agent.id,
                project_id: &agent.project_id,
            },
        )
        .await
    }

    /// The messages part of a registration's [`RegisterTail`]: `unread_messages`. The agents service has a single
    /// register-tail slot (the tasks service's), so the orchestrator merges this into it.
    pub async fn register_tail_part(
        &self,
        agent: &Agent,
        _project: &Project,
    ) -> Result<RegisterTail, AwmError> {
        Ok(RegisterTail {
            unread_messages: self.unread_count(&agent.id).await?,
            ..RegisterTail::default()
        })
    }

    /// All messages of the project (direct ones included), newest first, with their reactions (the request's user is
    /// the viewer). NotFound for unknown projects.
    pub async fn list_for_project(
        &self,
        project_id: &str,
        limit: i64,
    ) -> Result<Vec<Message>, AwmError> {
        self.projects.must_get(project_id).await?;
        let rows = {
            let mut c = self.ctx.db.pool().acquire().await?;
            repo::list_for_project(&mut c, project_id, limit).await?
        };
        let ids: Vec<String> = rows.iter().map(|m| m.id.clone()).collect();
        let mut reactions = self
            .reactions
            .summaries(
                ReactionTargetKind::Message,
                &ids,
                &viewer_of(&Actor::default()),
            )
            .await?;
        Ok(rows
            .into_iter()
            .map(|r| {
                let id = r.id.clone();
                let mut m = to_message(r);
                m.reactions = Some(reactions.remove(&id).unwrap_or_default());
                m
            })
            .collect())
    }

    /// Applies the retention rules to a project at `now_ms` (also done on every post). Emits nothing.
    pub async fn prune_retention(
        &self,
        project_id: &str,
        now_ms_opt: Option<i64>,
    ) -> Result<(), AwmError> {
        let project_id = project_id.to_string();
        self.ctx
            .mutate(|tx| {
                Box::pin(
                    async move { prune(tx, &project_id, now_ms_opt.unwrap_or_else(now_ms)).await },
                )
            })
            .await
    }

    /// Retention sweep (leader loop): deletes agent broadcasts (from an agent, to nobody) older than `older_than_days`
    /// in every project. Human and direct messages stay. No activity, no bus event.
    pub async fn prune_agent_broadcasts(
        &self,
        older_than_days: f64,
        now_ms_opt: Option<i64>,
    ) -> Result<PruneResult, AwmError> {
        let cutoff =
            iso_of_ms(now_ms_opt.unwrap_or_else(now_ms) - (older_than_days * DAY_MS) as i64);
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    Ok(PruneResult {
                        deleted: repo::delete_agent_broadcasts_older(tx.conn(), &cutoff).await?,
                    })
                })
            })
            .await
    }
}

#[cfg(test)]
#[path = "messages/tests.rs"]
mod tests;
