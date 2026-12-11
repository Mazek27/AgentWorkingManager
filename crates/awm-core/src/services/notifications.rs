//! The notification router (`services/notifications.ts`, CONTRACT "Watchers and notifications"): resolves who gets a
//! notification (watchers, direct addressees, `all`-scope subscribers, per-user settings and project overrides, project
//! access), writes the in-app rows, calls the registered channel adapters and queues `notification.changed`. Also the
//! user's feed, read marks, settings and the retention caps.
//!
//! `notify` runs inside the producer's transaction (in a savepoint) and never fails it. It is also the
//! `activity.on_recorded` hook that turns activity rows into notifications (registered in `build`, after auto-watch;
//! the service is built eagerly, `services/eager.rs`). Channels other than the built-in `inApp` register themselves
//! with [`NotificationsService::register_channel`]; the `webhook` one is [`WebhookChannel`].
//!
//! `afterCommit` of Node is `Tx::after_commit` here. SQL lives in `awm_db::repo::notifications`.
//! shortcut: the settings JSON is written with the kinds in `NotifyKind` order (Node: the client's key order); both
//! read back identically.

use super::access::{AccessService, Principal};
use super::activity::{ActivityService, RecordActivityOptions};
use super::agent_cost::locale_compare;
use super::container::{Service, Services};
use super::context::ServiceContext;
use super::request_user::{RequestUser, current_user};
use super::watchers::WatchersService;
use super::webhooks::WebhooksService;
use crate::errors::AwmError;
use crate::log::logger;
use crate::util::{iso, new_id, now};
use crate::webhooks::envelope::NotificationInput;
use awm_db::repo::notifications::{self as repo, Visible};
use awm_db::rows::NotificationsRow;
use awm_db::sqlx::SqliteConnection;
use awm_db::{BoxFut, Tx};
use awm_shared::helpers::notify::{
    ActivityRow, InAppNotification, MarkNotificationsReadInput, MyNotificationSettings,
    NOTIFICATION_FEED_LIMIT_MAX, NotificationChannel, NotificationFeed, NotificationLookup,
    NotificationReason, NotificationScope, NotificationSettings, NotifyKind,
    ProjectNotificationOverride, ProjectOverrideEntry, UnreadCount, default_notification_settings,
    effective_notification_setting, notification_from_activity, notify_kind_meta,
    parse_stored_notification_settings,
};
use awm_shared::model_a::Activity;
use awm_shared::model_d::{ServerEvent, ServerEventType};
use chrono::DateTime;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

/// Read notifications older than this are pruned; unread ones stay (up to the per-user cap).
pub const NOTIFICATION_READ_RETENTION_DAYS: i64 = 30;
/// Newest notifications kept per user.
pub const NOTIFICATION_MAX_PER_USER: i64 = 500;
const GLOBAL_SCOPE: &str = "*";
const DAY_MS: i64 = 24 * 60 * 60 * 1000;

/// Who caused a notification; the actor user (`user_id`) is never notified about their own change.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NotificationActor {
    pub agent_id: Option<String>,
    pub agent_name: Option<String>,
    pub user_id: Option<String>,
    pub user_name: Option<String>,
}

/// One notification for the router. Producers build it and call [`NotificationsService::notify`].
#[derive(Debug, Clone)]
pub struct NotificationEvent {
    pub kind: NotifyKind,
    pub project_id: String,
    pub task_id: Option<String>,
    pub subtask_id: Option<String>,
    /// The activity row behind it, if any (tag `awm-<activityId>` dedupes with the browser path).
    pub activity_id: Option<String>,
    pub actor: NotificationActor,
    /// Users who always get it (question `toUser`, @mention): reason `direct`.
    pub direct_user_ids: Vec<String>,
    pub title: String,
    pub body: String,
    pub url: String,
    pub tag: String,
    /// The new status of a status change (`todo`, `in_progress`, ...).
    pub status: Option<String>,
}

/// A resolved recipient with the channels their settings give this kind.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Recipient {
    pub user_id: String,
    pub user_name: String,
    pub reason: NotificationReason,
    pub channels: Vec<NotificationChannel>,
}

/// A delivery channel other than the built-in `inApp`.
pub trait NotificationChannelAdapter: Send + Sync {
    fn channel(&self) -> NotificationChannel;
    /// Called inside the producer's transaction, in its own savepoint (an error is logged and rolls back only this
    /// delivery). Durable channels insert their outbox row here; others defer side effects with `tx.after_commit`.
    /// `notification_id` is the in-app row of this recipient, `None` when `inApp` is not among their channels.
    fn deliver<'a>(
        &'a self,
        tx: &'a mut Tx<ServerEvent>,
        recipient: &'a Recipient,
        event: &'a NotificationEvent,
        notification_id: Option<&'a str>,
    ) -> BoxFut<'a, Result<(), AwmError>>;
}

/// Removes a registered channel adapter again.
pub type Unregister = Box<dyn FnOnce() + Send>;

/// The `webhook` channel: queues to the recipient's personal webhooks (durable outbox), `webhookChannelAdapter`.
pub struct WebhookChannel(pub Arc<WebhooksService>);

impl NotificationChannelAdapter for WebhookChannel {
    fn channel(&self) -> NotificationChannel {
        NotificationChannel::Webhook
    }

    fn deliver<'a>(
        &'a self,
        tx: &'a mut Tx<ServerEvent>,
        recipient: &'a Recipient,
        event: &'a NotificationEvent,
        _notification_id: Option<&'a str>,
    ) -> BoxFut<'a, Result<(), AwmError>> {
        Box::pin(async move {
            let n = NotificationInput {
                task_id: event.task_id.clone(),
                subtask_id: event.subtask_id.clone(),
                activity_id: event.activity_id.clone(),
                actor_agent_id: event.actor.agent_id.clone(),
                actor_agent_name: event.actor.agent_name.clone(),
                kind: event.kind.as_str().to_string(),
                title: event.title.clone(),
                body: event.body.clone(),
                recipient_user_id: recipient.user_id.clone(),
                recipient_user_name: recipient.user_name.clone(),
                reason: reason_str(recipient.reason).to_string(),
            };
            self.0
                .enqueue_notification_in(tx, &event.project_id, &n)
                .await
                .map(|_| ())
        })
    }
}

/// Query of [`NotificationsService::feed`].
#[derive(Debug, Clone, Default)]
pub struct FeedQuery {
    pub unread: bool,
    /// Only this kind (`unread_count` stays global).
    pub kind: Option<NotifyKind>,
    /// Page size, 1..=100, default 50.
    pub limit: Option<i64>,
    /// A notification id: only older rows (keyset on `created_at`, then insertion order).
    pub before: Option<String>,
}

pub fn reason_str(r: NotificationReason) -> &'static str {
    match r {
        NotificationReason::Direct => "direct",
        NotificationReason::Watching => "watching",
        NotificationReason::Subscribed => "subscribed",
    }
}

#[derive(Clone)]
pub struct NotificationsService {
    ctx: ServiceContext,
    access: Arc<AccessService>,
    adapters: Arc<Mutex<Vec<Arc<dyn NotificationChannelAdapter>>>>,
}

impl Service for NotificationsService {
    fn build(svc: &Services) -> Self {
        // Registered after auto-watch (`activity.onRecorded` order).
        svc.get::<WatchersService>();
        let this = Self {
            ctx: svc.ctx().clone(),
            access: svc.get::<AccessService>(),
            adapters: Arc::default(),
        };
        let hook = this.clone();
        svc.get::<ActivityService>()
            .on_recorded(Arc::new(move |tx, row, opts| {
                let (hook, row) = (hook.clone(), row.clone());
                Box::pin(async move {
                    hook.notify_activity(tx, &row, opts).await;
                    Ok(())
                })
            }));
        this
    }
}

fn changed(project_id: &str, user_id: &str) -> ServerEvent {
    let mut e = ServerEvent::new(ServerEventType::NotificationChanged, project_id);
    e.user_id = Some(user_id.to_string());
    e
}

fn internal(what: &str, v: &str) -> AwmError {
    AwmError::Internal(format!("notifications: bad {what} {v}"))
}

fn to_notification(row: NotificationsRow) -> Result<InAppNotification, AwmError> {
    Ok(InAppNotification {
        kind: NotifyKind::parse(&row.kind).ok_or_else(|| internal("kind", &row.kind))?,
        reason: serde_json::from_value(Value::String(row.reason.clone()))
            .map_err(|_| internal("reason", &row.reason))?,
        id: row.id,
        project_id: row.project_id,
        task_id: row.task_id,
        subtask_id: row.subtask_id,
        activity_id: row.activity_id,
        title: row.title,
        body: row.body,
        url: row.url,
        actor_name: row.actor_name,
        created_at: row.created_at,
        read_at: row.read_at,
    })
}

impl NotificationsService {
    /// Registers a channel adapter (one per channel; `inApp` is built in). The error text is Node's.
    pub fn register_channel(
        &self,
        adapter: Arc<dyn NotificationChannelAdapter>,
    ) -> Result<Unregister, String> {
        let channel = adapter.channel();
        if channel == NotificationChannel::InApp {
            return Err("The inApp channel is built in".into());
        }
        let mut list = self.adapters.lock().unwrap();
        if list.iter().any(|a| a.channel() == channel) {
            return Err(format!(
                "A {} channel is already registered",
                channel.as_str()
            ));
        }
        list.push(adapter.clone());
        let adapters = self.adapters.clone();
        Ok(Box::new(move || {
            adapters
                .lock()
                .unwrap()
                .retain(|a| !Arc::ptr_eq(a, &adapter));
        }))
    }

    /// Pure resolution of the recipients, no writes.
    pub async fn resolve(
        &self,
        conn: &mut SqliteConnection,
        event: &NotificationEvent,
    ) -> Result<Vec<Recipient>, AwmError> {
        let meta = notify_kind_meta(event.kind);
        if let Some(task_id) = &event.task_id
            && !matches!(repo::task_deleted_at(conn, task_id).await?, Some(None))
        {
            return Ok(Vec::new());
        }
        let direct: HashSet<&str> = event.direct_user_ids.iter().map(String::as_str).collect();
        let watching: HashSet<String> = match (&event.task_id, meta.task_scoped) {
            (Some(t), true) => WatchersService::active_watcher_ids_in(conn, t)
                .await?
                .into_iter()
                .collect(),
            _ => HashSet::new(),
        };
        // Every active user is a candidate: a kind set to `all` tasks reaches users who neither watch nor are addressed.
        let candidates = repo::active_users(conn).await?;
        let mut settings: HashMap<
            String,
            (
                Option<NotificationSettings>,
                Option<ProjectNotificationOverride>,
            ),
        > = HashMap::new();
        for row in repo::settings_rows(conn, &event.project_id).await? {
            let parsed = parse_stored_notification_settings(&Value::String(row.settings));
            let entry = settings.entry(row.user_id).or_default();
            if row.scope == GLOBAL_SCOPE {
                entry.0 = Some(NotificationSettings {
                    kinds: parsed.kinds,
                });
            } else {
                entry.1 = Some(parsed);
            }
        }
        let mut out = Vec::new();
        for (id, name) in candidates {
            if event.actor.user_id.as_deref() == Some(id.as_str()) {
                continue;
            }
            let s = settings.get(&id);
            let effective = effective_notification_setting(
                event.kind,
                s.and_then(|s| s.0.as_ref()),
                s.and_then(|s| s.1.as_ref()),
            );
            if effective.muted || effective.channels.is_empty() {
                continue;
            }
            let reason = if direct.contains(id.as_str()) {
                NotificationReason::Direct
            } else if watching.contains(&id) {
                NotificationReason::Watching
            } else if !meta.direct_only && effective.scope == NotificationScope::All {
                NotificationReason::Subscribed
            } else {
                continue;
            };
            // Project access: a user who cannot see the project (restricted, not a member) is never notified about it.
            if !self
                .access
                .user_can_see(conn, Some(&id), &event.project_id)
                .await?
            {
                continue;
            }
            out.push(Recipient {
                user_id: id,
                user_name: name,
                reason,
                channels: effective.channels,
            });
        }
        Ok(out)
    }

    /// Resolves the recipients, writes the in-app rows, calls the channel adapters and queues `notification.changed`.
    /// Call it inside the producer's transaction; it runs in a savepoint and never fails (an error is logged and drops
    /// only the notification). Returns the recipients (empty after an error).
    pub async fn notify(
        &self,
        tx: &mut Tx<ServerEvent>,
        event: &NotificationEvent,
    ) -> Vec<Recipient> {
        let (this, e) = (self.clone(), event.clone());
        let res: Result<Vec<Recipient>, AwmError> = tx
            .nested(|tx| Box::pin(async move { this.route(tx, &e).await }))
            .await;
        match res {
            Ok(r) => r,
            Err(err) => {
                logger("outbox").error(
                    "notification routing failed",
                    json!({ "err": err.message() }),
                );
                Vec::new()
            }
        }
    }

    async fn route(
        &self,
        tx: &mut Tx<ServerEvent>,
        event: &NotificationEvent,
    ) -> Result<Vec<Recipient>, AwmError> {
        let recipients = self.resolve(tx.conn(), event).await?;
        let created_at = now();
        let adapters: Vec<_> = self.adapters.lock().unwrap().clone();
        for r in &recipients {
            let mut notification_id: Option<String> = None;
            if r.channels.contains(&NotificationChannel::InApp) {
                let id = new_id();
                repo::insert(
                    tx.conn(),
                    &NotificationsRow {
                        id: id.clone(),
                        user_id: r.user_id.clone(),
                        project_id: event.project_id.clone(),
                        task_id: event.task_id.clone(),
                        subtask_id: event.subtask_id.clone(),
                        activity_id: event.activity_id.clone(),
                        kind: event.kind.as_str().to_string(),
                        reason: reason_str(r.reason).to_string(),
                        title: event.title.clone(),
                        body: event.body.clone(),
                        url: event.url.clone(),
                        actor_name: event
                            .actor
                            .agent_name
                            .clone()
                            .or_else(|| event.actor.user_name.clone()),
                        created_at: created_at.clone(),
                        read_at: None,
                    },
                )
                .await?;
                tx.emit(changed(&event.project_id, &r.user_id));
                notification_id = Some(id);
            }
            for adapter in &adapters {
                if !r.channels.contains(&adapter.channel()) {
                    continue;
                }
                let (a, r2, e2, nid) = (
                    adapter.clone(),
                    r.clone(),
                    event.clone(),
                    notification_id.clone(),
                );
                let res: Result<(), AwmError> = tx
                    .nested(|tx| {
                        Box::pin(async move { a.deliver(tx, &r2, &e2, nid.as_deref()).await })
                    })
                    .await;
                if let Err(err) = res {
                    logger("outbox").error(
                        "notification channel failed",
                        json!({ "channel": adapter.channel().as_str(), "err": err.message() }),
                    );
                }
            }
        }
        Ok(recipients)
    }

    /// Producer: notifications for activity rows (`activity.on_recorded`). Never fails the recorded write.
    async fn notify_activity(
        &self,
        tx: &mut Tx<ServerEvent>,
        row: &Activity,
        opts: RecordActivityOptions,
    ) {
        let res: Result<(), AwmError> = async {
            let task_title = match &row.task_id {
                Some(t) => repo::task_title(tx.conn(), t).await?,
                None => None,
            };
            let subtask_title = match &row.subtask_id {
                Some(t) => repo::subtask_title(tx.conn(), t).await?,
                None => None,
            };
            let project_name = repo::project_name(tx.conn(), &row.project_id).await?;
            let type_ = serde_json::to_value(row.activity_type)
                .ok()
                .and_then(|v| v.as_str().map(str::to_string))
                .unwrap_or_default();
            let helper_row = ActivityRow {
                id: row.id.clone(),
                type_,
                project_id: row.project_id.clone(),
                task_id: row.task_id.clone(),
                subtask_id: row.subtask_id.clone(),
                agent_name: row.agent_name.clone(),
                user_name: row.user_name.clone(),
                payload: Value::Object(row.payload.clone()),
            };
            let lookup = NotificationLookup {
                task_title,
                subtask_title,
                project_name,
                is_new: opts.is_new,
            };
            let Some(draft) = notification_from_activity(&helper_row, &lookup) else {
                return Ok(());
            };
            let event = NotificationEvent {
                kind: draft.kind,
                project_id: row.project_id.clone(),
                task_id: row.task_id.clone(),
                subtask_id: row.subtask_id.clone(),
                activity_id: Some(row.id.clone()),
                actor: NotificationActor {
                    agent_id: row.agent_id.clone(),
                    agent_name: row.agent_name.clone(),
                    user_id: row.user_id.clone(),
                    user_name: row.user_name.clone(),
                },
                direct_user_ids: draft.direct_user_ids.unwrap_or_default(),
                title: draft.title,
                body: draft.body,
                url: draft.url,
                tag: draft.tag,
                status: draft.status,
            };
            self.notify(tx, &event).await;
            Ok(())
        }
        .await;
        if let Err(err) = res {
            logger("outbox").error(
                "notification producer failed",
                json!({ "err": err.message() }),
            );
        }
    }

    /// Which projects the user's rows are limited to: the projects they currently see (the request's own user keeps an
    /// OAuth token's `project_scope`).
    async fn visible(
        &self,
        conn: &mut SqliteConnection,
        user_id: &str,
    ) -> Result<Visible, AwmError> {
        let principal = match current_user() {
            Some(me) if me.id == user_id => me,
            _ => match awm_db::repo::users::by_id(conn, user_id).await? {
                None => return Ok(Visible::Only(Vec::new())),
                Some(u) => RequestUser {
                    role: serde_json::from_value(Value::String(u.role.clone()))
                        .map_err(|_| internal("role", &u.role))?,
                    id: u.id,
                    name: u.name,
                    project_scope: None,
                },
            },
        };
        let principal: Principal = Some(principal);
        Ok(
            match self
                .access
                .visible_project_ids(conn, Some(&principal))
                .await?
            {
                super::access::VisibleProjects::All => Visible::All,
                super::access::VisibleProjects::Some(ids) => {
                    Visible::Only(ids.into_iter().collect())
                }
            },
        )
    }

    pub async fn unread_count(&self, user_id: &str) -> Result<i64, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        let visible = self.visible(&mut c, user_id).await?;
        Ok(repo::unread_count(&mut c, user_id, &visible).await?)
    }

    /// The user's feed, newest first; `next_before` = id for the next page.
    pub async fn feed(
        &self,
        user_id: &str,
        query: &FeedQuery,
    ) -> Result<NotificationFeed, AwmError> {
        let limit = query
            .limit
            .unwrap_or(50)
            .clamp(1, i64::from(NOTIFICATION_FEED_LIMIT_MAX));
        let mut c = self.ctx.db.pool().acquire().await?;
        let before =
            match &query.before {
                Some(id) => Some(repo::feed_cursor(&mut c, user_id, id).await?.ok_or_else(
                    || AwmError::InvalidInput(format!("Unknown notification id for before: {id}")),
                )?),
                None => None,
            };
        let visible = self.visible(&mut c, user_id).await?;
        let mut rows = repo::feed(
            &mut c,
            user_id,
            query.unread,
            query.kind.map(NotifyKind::as_str),
            before.as_ref(),
            &visible,
            limit + 1,
        )
        .await?;
        let more = rows.len() as i64 > limit;
        rows.truncate(limit as usize);
        let next_before = if more {
            rows.last().map(|r| r.id.clone())
        } else {
            None
        };
        let notifications = rows
            .into_iter()
            .map(to_notification)
            .collect::<Result<Vec<_>, _>>()?;
        Ok(NotificationFeed {
            notifications,
            unread_count: repo::unread_count(&mut c, user_id, &visible).await?,
            next_before,
        })
    }

    /// Marks the given (or all) unread notifications of the user read; emits `notification.changed` per project.
    pub async fn mark_read(
        &self,
        user_id: &str,
        input: &MarkNotificationsReadInput,
    ) -> Result<UnreadCount, AwmError> {
        let ids = match input {
            MarkNotificationsReadInput::Ids { ids } => Some(ids.clone()),
            MarkNotificationsReadInput::All { .. } => None,
        };
        let uid = user_id.to_string();
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    if ids.as_ref().is_some_and(Vec::is_empty) {
                        return Ok(());
                    }
                    let affected = repo::unread_projects(tx.conn(), &uid, ids.as_deref()).await?;
                    if affected.is_empty() {
                        return Ok(());
                    }
                    repo::mark_read(tx.conn(), &uid, ids.as_deref(), &now()).await?;
                    for project_id in affected {
                        tx.emit(changed(&project_id, &uid));
                    }
                    Ok(())
                })
            })
            .await?;
        Ok(UnreadCount {
            unread_count: self.unread_count(user_id).await?,
        })
    }

    pub async fn get_settings(&self, user_id: &str) -> Result<MyNotificationSettings, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        let mut global = NotificationSettings::default();
        let mut projects = Vec::new();
        for row in repo::settings_of_user(&mut c, user_id).await? {
            let parsed = parse_stored_notification_settings(&Value::String(row.settings));
            if row.scope == GLOBAL_SCOPE {
                global = NotificationSettings {
                    kinds: parsed.kinds,
                };
            } else {
                projects.push(ProjectOverrideEntry {
                    project_id: row.scope,
                    override_: parsed,
                });
            }
        }
        projects.sort_by(|a, b| locale_compare(&a.project_id, &b.project_id));
        let visible = self.visible(&mut c, user_id).await?;
        let mut hooks = repo::personal_webhook_projects(&mut c, user_id).await?;
        if let Visible::Only(ids) = &visible {
            hooks.retain(|p| ids.contains(p));
        }
        hooks.sort();
        Ok(MyNotificationSettings {
            global,
            projects,
            defaults: default_notification_settings(),
            personal_webhook_project_ids: Some(hooks),
        })
    }

    /// Replaces the user's global settings.
    pub async fn set_global(
        &self,
        user_id: &str,
        settings: &NotificationSettings,
    ) -> Result<MyNotificationSettings, AwmError> {
        let (uid, doc) = (
            user_id.to_string(),
            json!({ "kinds": settings.kinds }).to_string(),
        );
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    repo::upsert_settings(tx.conn(), &uid, GLOBAL_SCOPE, &doc, &now()).await?;
                    if let Some(project_id) = repo::any_project_id(tx.conn()).await? {
                        tx.emit(changed(&project_id, &uid));
                    }
                    Ok(())
                })
            })
            .await?;
        self.get_settings(user_id).await
    }

    /// 404 for an unknown project or one the request's user cannot see (CONTRACT "Project access").
    async fn must_project(
        &self,
        conn: &mut SqliteConnection,
        project_id: &str,
    ) -> Result<(), AwmError> {
        if !repo::project_exists(conn, project_id).await? {
            return Err(AwmError::not_found("Project", project_id, None));
        }
        self.access.assert_project(conn, project_id, None).await
    }

    /// Replaces the user's override for one project (404 unknown project).
    pub async fn set_project_override(
        &self,
        user_id: &str,
        project_id: &str,
        over: &ProjectNotificationOverride,
    ) -> Result<MyNotificationSettings, AwmError> {
        let (this, uid, pid) = (self.clone(), user_id.to_string(), project_id.to_string());
        let doc = json!({ "kinds": over.kinds, "muted": over.muted }).to_string();
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    this.must_project(tx.conn(), &pid).await?;
                    repo::upsert_settings(tx.conn(), &uid, &pid, &doc, &now()).await?;
                    tx.emit(changed(&pid, &uid));
                    Ok(())
                })
            })
            .await?;
        self.get_settings(user_id).await
    }

    /// Removes the user's override for one project (the global settings apply again); 404 unknown project.
    pub async fn delete_project_override(
        &self,
        user_id: &str,
        project_id: &str,
    ) -> Result<MyNotificationSettings, AwmError> {
        let (this, uid, pid) = (self.clone(), user_id.to_string(), project_id.to_string());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    this.must_project(tx.conn(), &pid).await?;
                    if repo::delete_settings(tx.conn(), &uid, &pid).await? > 0 {
                        tx.emit(changed(&pid, &uid));
                    }
                    Ok(())
                })
            })
            .await?;
        self.get_settings(user_id).await
    }

    /// Retention: deletes read notifications older than `NOTIFICATION_READ_RETENTION_DAYS` and everything beyond the
    /// newest `NOTIFICATION_MAX_PER_USER` per user. Returns the number of rows removed. No events (old rows only).
    pub async fn prune(&self, now_ms: i64) -> Result<u64, AwmError> {
        let cutoff = iso(DateTime::from_timestamp_millis(
            now_ms - NOTIFICATION_READ_RETENTION_DAYS * DAY_MS,
        )
        .unwrap_or_default());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let old = repo::delete_old_read(tx.conn(), &cutoff).await?;
                    let over = repo::delete_over_cap(tx.conn(), NOTIFICATION_MAX_PER_USER).await?;
                    Ok(old + over)
                })
            })
            .await
    }
}

#[cfg(test)]
mod tests;
