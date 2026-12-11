//! Email outbox (`services/mail.ts`, CONTRACT "Email"): `mail_deliveries` rows written by the email channel adapter,
//! the digest, the invites and the test route, and the claim / record / recover / prune steps the mail dispatcher
//! runs. The enqueue functions only insert (the `_in` variants are safe inside a producer's transaction) and wake the
//! dispatcher after the commit. No activity rows, no client events: the mail log is a setting, polled by the admin
//! panel. The SMTP transport and the templates are other tickets: [`mail_subject`] only knows the subject lines.

use super::container::{Service, Services};
use super::context::ServiceContext;
use crate::errors::AwmError;
use crate::util::{iso, new_id};
use awm_db::Tx;
use awm_db::repo::mail as repo;
use awm_db::repo::users as users_repo;
use awm_db::rows::{MailDeliveriesRow, UsersRow};
use awm_shared::model_d::{
    MAIL_RETRY_DELAYS_MS, MailDeliveriesPage, MailDeliveriesQuery, MailDelivery, MailKind,
    MailNotificationItem, MailStatus, ProjectDigest, ServerEvent, mail_limits, normalize_email,
    validate_email,
};
use chrono::{DateTime, Utc};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

pub const ERROR_MAX: usize = 500;
pub const USER_DEACTIVATED_ERROR: &str = "user deactivated";
/// Candidate rows read per claim pass (grouped into mails in memory).
const CLAIM_SCAN: i64 = 500;
/// A subject as every template writes it: at most 200 UTF-16 units.
const SUBJECT_MAX: usize = 200;

/// `MailServiceConfig` (+ the `enabled` flag of `ServicesConfig.mail`): the clock (epoch ms) is injectable for tests;
/// `enabled` = SMTP is configured, so the router's `email` channel adapter is registered (`services/eager.rs`).
#[derive(Clone, Default)]
pub struct MailServiceConfig {
    pub now: Option<Arc<dyn Fn() -> i64 + Send + Sync>>,
    pub enabled: bool,
}

/// What `status` shows of the SMTP settings (never credentials).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MailSmtpSummary {
    pub from: String,
    pub host: String,
    pub port: i64,
    pub secure: bool,
}

/// One row of a claimed mail (what the dispatcher renders).
#[derive(Debug, Clone, PartialEq)]
pub struct MailJobRow {
    pub id: String,
    pub kind: MailKind,
    pub project_id: Option<String>,
    pub payload: Value,
}

/// A claimed mail: the rows it sends (one `digest` / `test` / `message` row, or 1..`MAX_ITEMS_PER_MAIL`
/// `notification` rows of one user and address), leased under `batch_id` until `record_attempt`.
#[derive(Debug, Clone, PartialEq)]
pub struct MailJob {
    pub batch_id: String,
    /// `None` for a `message` to an address that is not a user.
    pub user_id: Option<String>,
    pub to_email: String,
    pub kind: MailKind,
    pub rows: Vec<MailJobRow>,
}

/// Outcome of one send of a mail (built by the dispatcher from the transport result).
#[derive(Debug, Clone, Default)]
pub struct MailAttemptResult {
    pub ok: bool,
    pub message_id: Option<String>,
    pub error: Option<String>,
    /// A permanent SMTP error (5xx) or an unrenderable payload: fail at once, no retry.
    pub permanent: bool,
}

/// `enqueueMessage` input: a mail the caller rendered, to any address (user or not).
#[derive(Debug, Clone, Default)]
pub struct EnqueueMessageInput {
    pub to: String,
    pub subject: String,
    pub text: String,
    pub html: String,
    /// The user the mail is for, when it is one (shown in the log; a deactivated user's row fails).
    pub user_id: Option<String>,
    pub project_id: Option<String>,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct EnqueueNotificationOpts<'a> {
    /// Mail it at once instead of after the batching window (`needsInput`, `mentioned`).
    pub immediate: bool,
    pub project_id: Option<&'a str>,
}

/// Outbox rows by state for the metrics endpoint.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MailQueueCounts {
    pub pending: i64,
    pub failed: i64,
}

type Listener = Arc<dyn Fn() + Send + Sync>;
/// Removes a listener again.
pub type Unsubscribe = Box<dyn FnOnce() + Send>;

#[derive(Clone)]
pub struct MailService {
    ctx: ServiceContext,
    clock: Arc<dyn Fn() -> i64 + Send + Sync>,
    listeners: Arc<Mutex<Vec<(u64, Listener)>>>,
    next_listener: Arc<Mutex<u64>>,
}

impl Service for MailService {
    fn build(svc: &Services) -> Self {
        let cfg = svc.config::<MailServiceConfig>();
        Self {
            ctx: svc.ctx().clone(),
            clock: cfg
                .now
                .clone()
                .unwrap_or_else(|| Arc::new(|| Utc::now().timestamp_millis())),
            listeners: Arc::default(),
            next_listener: Arc::default(),
        }
    }
}

/// `new Date(ms).toISOString()`.
pub fn iso_ms(ms: i64) -> String {
    iso(DateTime::from_timestamp_millis(ms).unwrap_or_default())
}

fn parse_ms(s: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|d| d.timestamp_millis())
}

/// JS `text.length > max ? text.slice(0, max - 1) + '…' : text` (UTF-16 units).
fn clip(text: &str, max: usize) -> String {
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

/// `subjectLine` (`mail/templates.ts`): one line (whitespace runs collapsed), trimmed, at most 200 UTF-16 units.
pub fn subject_line(s: &str) -> String {
    let one = s.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut out = String::new();
    let mut units = 0;
    for c in one.chars() {
        units += c.len_utf16();
        if units > SUBJECT_MAX {
            break;
        }
        out.push(c);
    }
    out.trim().to_string()
}

fn kind_str(k: MailKind) -> &'static str {
    match k {
        MailKind::Notification => "notification",
        MailKind::Digest => "digest",
        MailKind::Test => "test",
        MailKind::Message => "message",
    }
}

fn parse_kind(s: &str) -> Result<MailKind, AwmError> {
    serde_json::from_value(Value::String(s.to_string()))
        .map_err(|e| AwmError::Internal(format!("mail_deliveries: bad kind {s:?}: {e}")))
}

/// The subject a row renders to on its own (the log shows it); falls back to the kind for a broken payload.
/// Node renders it through the templates; their subject lines are the only part needed here.
pub fn mail_subject(kind: MailKind, payload: &Value, _to_email: &str) -> String {
    let fallback = || format!("AWM: {}", kind_str(kind));
    match kind {
        MailKind::Notification => payload
            .get("title")
            .and_then(Value::as_str)
            .map_or_else(fallback, |t| subject_line(&format!("AWM: {t}"))),
        MailKind::Digest => payload
            .pointer("/project/name")
            .and_then(Value::as_str)
            .map_or_else(fallback, |n| subject_line(&format!("AWM: {n} digest"))),
        MailKind::Message => payload
            .get("subject")
            .and_then(Value::as_str)
            .map_or_else(fallback, str::to_string),
        MailKind::Test => "AWM: test mail".to_string(),
    }
}

fn payload_value(row: &MailDeliveriesRow) -> Value {
    serde_json::from_str(&row.payload).unwrap_or(Value::Null)
}

/// `userName` is `None` exactly when the row has no user.
fn to_delivery(
    row: &MailDeliveriesRow,
    user_name: Option<String>,
) -> Result<MailDelivery, AwmError> {
    let kind = parse_kind(&row.kind)?;
    let status = serde_json::from_value(Value::String(row.status.clone()))
        .map_err(|e| AwmError::Internal(format!("mail_deliveries: bad status: {e}")))?;
    Ok(MailDelivery {
        id: row.id.clone(),
        user_id: row.user_id.clone(),
        user_name,
        to_email: row.to_email.clone(),
        kind,
        project_id: row.project_id.clone(),
        subject: mail_subject(kind, &payload_value(row), &row.to_email),
        status,
        attempts: row.attempts,
        error: row.error.clone(),
        created_at: row.created_at.clone(),
        sent_at: row.sent_at.clone(),
    })
}

async fn user_of(
    conn: &mut sqlx::SqliteConnection,
    id: &str,
) -> Result<Option<UsersRow>, AwmError> {
    Ok(users_repo::by_id(conn, id).await?)
}

/// Active user with an address, else `None`.
async fn recipient_of(
    conn: &mut sqlx::SqliteConnection,
    id: &str,
) -> Result<Option<(UsersRow, String)>, AwmError> {
    Ok(user_of(conn, id)
        .await?
        .and_then(|u| match (&u.deactivated_at, &u.email) {
            (None, Some(e)) if !e.is_empty() => {
                let e = e.clone();
                Some((u, e))
            }
            _ => None,
        }))
}

impl MailService {
    fn now_ms(&self) -> i64 {
        (self.clock)()
    }

    /// Subscribe to "a row became due or was queued" (the dispatcher kicks a pass); returns the unsubscribe function.
    pub fn on_enqueued(&self, f: impl Fn() + Send + Sync + 'static) -> Unsubscribe {
        let id = {
            let mut n = self.next_listener.lock().unwrap();
            *n += 1;
            *n
        };
        self.listeners.lock().unwrap().push((id, Arc::new(f)));
        let listeners = self.listeners.clone();
        Box::new(move || listeners.lock().unwrap().retain(|(i, _)| *i != id))
    }

    /// Wakes the dispatcher once the surrounding transaction commits (dropped on rollback).
    fn wake(&self, tx: &mut Tx<ServerEvent>) {
        let listeners = self.listeners.clone();
        tx.after_commit(move || {
            let fs: Vec<Listener> = listeners
                .lock()
                .unwrap()
                .iter()
                .map(|(_, f)| f.clone())
                .collect();
            for f in fs {
                f();
            }
        });
    }

    /// `createdAt` = now, `sendAfter` = now + delay: one clock read per row, so the gap is exactly `delay_ms`.
    #[allow(clippy::too_many_arguments)]
    async fn insert(
        &self,
        tx: &mut Tx<ServerEvent>,
        user_id: Option<&str>,
        to_email: &str,
        kind: MailKind,
        project_id: Option<&str>,
        payload: &Value,
        now_ms: i64,
        delay_ms: i64,
    ) -> Result<MailDeliveriesRow, AwmError> {
        let due = iso_ms(now_ms + delay_ms);
        let row = MailDeliveriesRow {
            id: new_id(),
            user_id: user_id.map(str::to_string),
            to_email: to_email.to_string(),
            kind: kind_str(kind).to_string(),
            project_id: project_id.map(str::to_string),
            payload: payload.to_string(),
            status: "pending".into(),
            send_after: due.clone(),
            attempts: 0,
            next_attempt_at: Some(due),
            lease_until: None,
            last_attempt_at: None,
            error: None,
            message_id: None,
            batch_id: None,
            created_at: iso_ms(now_ms),
            sent_at: None,
        };
        repo::insert(tx.conn(), &row).await?;
        self.wake(tx);
        Ok(row)
    }

    /// Queues one routed notification for the user (CONTRACT "Email"). Waits `BATCH_WINDOW_MS` so close events merge
    /// into one mail, unless `immediate`. `None` without a row when the user is unknown, deactivated or has no
    /// address. Only an insert: safe inside the producer's transaction.
    pub async fn enqueue_notification_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        user_id: &str,
        item: &MailNotificationItem,
        opts: EnqueueNotificationOpts<'_>,
    ) -> Result<Option<MailDelivery>, AwmError> {
        let Some((u, email)) = recipient_of(tx.conn(), user_id).await? else {
            return Ok(None);
        };
        let delay = if opts.immediate {
            0
        } else {
            mail_limits::BATCH_WINDOW_MS as i64
        };
        let payload = serde_json::to_value(item).map_err(|e| AwmError::Internal(e.to_string()))?;
        let row = self
            .insert(
                tx,
                Some(&u.id),
                &email,
                MailKind::Notification,
                opts.project_id,
                &payload,
                self.now_ms(),
                delay,
            )
            .await?;
        Ok(Some(to_delivery(&row, Some(u.name))?))
    }

    /// [`Self::enqueue_notification_in`] in its own transaction.
    pub async fn enqueue_notification(
        &self,
        user_id: &str,
        item: &MailNotificationItem,
        opts: EnqueueNotificationOpts<'_>,
    ) -> Result<Option<MailDelivery>, AwmError> {
        let (this, user_id, item, immediate, project_id) = (
            self.clone(),
            user_id.to_string(),
            item.clone(),
            opts.immediate,
            opts.project_id.map(str::to_string),
        );
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let o = EnqueueNotificationOpts {
                        immediate,
                        project_id: project_id.as_deref(),
                    };
                    this.enqueue_notification_in(tx, &user_id, &item, o).await
                })
            })
            .await
    }

    /// Queues the project digest mail for one user (sent at once, its own mail); `None` like `enqueue_notification`.
    pub async fn enqueue_digest_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        user_id: &str,
        project_id: &str,
        digest: &ProjectDigest,
    ) -> Result<Option<MailDelivery>, AwmError> {
        let Some((u, email)) = recipient_of(tx.conn(), user_id).await? else {
            return Ok(None);
        };
        let payload =
            serde_json::to_value(digest).map_err(|e| AwmError::Internal(e.to_string()))?;
        let row = self
            .insert(
                tx,
                Some(&u.id),
                &email,
                MailKind::Digest,
                Some(project_id),
                &payload,
                self.now_ms(),
                0,
            )
            .await?;
        Ok(Some(to_delivery(&row, Some(u.name))?))
    }

    /// [`Self::enqueue_digest_in`] in its own transaction.
    pub async fn enqueue_digest(
        &self,
        user_id: &str,
        project_id: &str,
        digest: &ProjectDigest,
    ) -> Result<Option<MailDelivery>, AwmError> {
        let (this, user_id, project_id, digest) = (
            self.clone(),
            user_id.to_string(),
            project_id.to_string(),
            digest.clone(),
        );
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    this.enqueue_digest_in(tx, &user_id, &project_id, &digest)
                        .await
                })
            })
            .await
    }

    /// Queues a test mail to the user's address (`POST /api/me/email/test`). Conflict without an address or for a
    /// deactivated user, RateLimited within `TEST_COOLDOWN_MS` of the user's previous test mail.
    pub async fn enqueue_test(&self, user_id: &str) -> Result<MailDelivery, AwmError> {
        let (this, user_id) = (self.clone(), user_id.to_string());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let Some(u) = user_of(tx.conn(), &user_id).await? else {
                        return Err(AwmError::not_found("User", &user_id, None));
                    };
                    if u.deactivated_at.is_some() {
                        return Err(AwmError::Conflict("User is deactivated".into()));
                    }
                    let email = match &u.email {
                        Some(e) if !e.is_empty() => e.clone(),
                        _ => return Err(AwmError::Conflict("Add an email address first".into())),
                    };
                    let now_ms = this.now_ms();
                    let last = repo::last_test_created_at(tx.conn(), &user_id).await?;
                    let wait_ms = last
                        .as_deref()
                        .and_then(parse_ms)
                        .map_or(0, |l| l + mail_limits::TEST_COOLDOWN_MS as i64 - now_ms);
                    if wait_ms > 0 {
                        let sec = ((wait_ms + 999) / 1000).max(1) as u64;
                        return Err(AwmError::RateLimited {
                            message: format!("A test mail was sent recently; try again in {sec} s"),
                            retry_after_sec: sec,
                        });
                    }
                    let row = this
                        .insert(
                            tx,
                            Some(&u.id),
                            &email,
                            MailKind::Test,
                            None,
                            &json!({}),
                            now_ms,
                            0,
                        )
                        .await?;
                    to_delivery(&row, Some(u.name))
                })
            })
            .await
    }

    /// Queues a mail the caller rendered (kind `message`) to any address, also one that is not a user (invites). The
    /// address is normalised like a user's (`EmailSchema`), the subject made one line and capped like the templates do;
    /// `text` and `html` are sent as given. Due at once and always a mail of its own; retried, logged and leased like
    /// every row. InvalidInput for a bad address or an empty subject, NotFound for an unknown `user_id`. Only an insert
    /// (the dispatcher wakes after the commit): safe inside the producer's transaction.
    pub async fn enqueue_message_in(
        &self,
        tx: &mut Tx<ServerEvent>,
        input: &EnqueueMessageInput,
    ) -> Result<MailDelivery, AwmError> {
        let to = normalize_email(&input.to);
        if validate_email(&to).is_err() {
            return Err(AwmError::InvalidInput(format!(
                "Invalid email address: {}",
                input.to.chars().take(100).collect::<String>()
            )));
        }
        let subject = subject_line(&input.subject);
        if subject.is_empty() {
            return Err(AwmError::InvalidInput("A mail needs a subject".into()));
        }
        let u = match &input.user_id {
            Some(id) => Some(
                user_of(tx.conn(), id)
                    .await?
                    .ok_or_else(|| AwmError::not_found("User", id, None))?,
            ),
            None => None,
        };
        let payload = json!({"subject": subject, "text": input.text, "html": input.html});
        let row = self
            .insert(
                tx,
                input.user_id.as_deref(),
                &to,
                MailKind::Message,
                input.project_id.as_deref(),
                &payload,
                self.now_ms(),
                0,
            )
            .await?;
        to_delivery(&row, u.map(|u| u.name))
    }

    /// [`Self::enqueue_message_in`] in its own transaction.
    pub async fn enqueue_message(
        &self,
        input: &EnqueueMessageInput,
    ) -> Result<MailDelivery, AwmError> {
        let (this, input) = (self.clone(), input.clone());
        self.ctx
            .mutate(|tx| Box::pin(async move { this.enqueue_message_in(tx, &input).await }))
            .await
    }

    /// Lease the rows under a fresh batch id; returns the job.
    async fn lease(
        &self,
        tx: &mut Tx<ServerEvent>,
        rows: &[&MailDeliveriesRow],
        now_ms: i64,
        lease_ms: i64,
    ) -> Result<MailJob, AwmError> {
        let batch_id = new_id();
        let until = iso_ms(now_ms + lease_ms);
        for r in rows {
            repo::lease(tx.conn(), &r.id, &until, &batch_id).await?;
        }
        let first = rows[0];
        Ok(MailJob {
            batch_id,
            user_id: first.user_id.clone(),
            to_email: first.to_email.clone(),
            kind: parse_kind(&first.kind)?,
            rows: rows
                .iter()
                .map(|r| {
                    Ok(MailJobRow {
                        id: r.id.clone(),
                        kind: parse_kind(&r.kind)?,
                        project_id: r.project_id.clone(),
                        payload: payload_value(r),
                    })
                })
                .collect::<Result<_, AwmError>>()?,
        })
    }

    /// Dispatcher: leases up to `limit` mails of due rows. Notification rows of one user and address merge into one
    /// mail (at most `MAX_ITEMS_PER_MAIL`, oldest first); digest, test and message rows are always a mail of their
    /// own. Due rows of a deactivated user fail ("user deactivated"; rows without a user never do). Atomic
    /// (`BEGIN IMMEDIATE`), so concurrent claimers (blue/green) never get the same row.
    pub async fn claim_due(
        &self,
        now_ms: i64,
        limit: usize,
        lease_ms: i64,
    ) -> Result<Vec<MailJob>, AwmError> {
        if limit == 0 {
            return Ok(vec![]);
        }
        let this = self.clone();
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let rows = repo::claimable(tx.conn(), &iso_ms(now_ms), CLAIM_SCAN).await?;
                    for c in rows.iter().filter(|c| c.deactivated_at.is_some()) {
                        repo::fail_deactivated(tx.conn(), &c.row.id, USER_DEACTIVATED_ERROR)
                            .await?;
                    }
                    let mut groups: Vec<Vec<&MailDeliveriesRow>> = Vec::new();
                    let mut open: HashMap<String, usize> = HashMap::new();
                    for c in rows.iter().filter(|c| c.deactivated_at.is_none()) {
                        let row = &c.row;
                        if row.kind != "notification" {
                            groups.push(vec![row]);
                            continue;
                        }
                        let key = format!("{:?}\n{}", row.user_id, row.to_email);
                        let idx = match open.get(&key) {
                            Some(i) if groups[*i].len() < mail_limits::MAX_ITEMS_PER_MAIL => *i,
                            _ => {
                                groups.push(Vec::new());
                                open.insert(key, groups.len() - 1);
                                groups.len() - 1
                            }
                        };
                        groups[idx].push(row);
                    }
                    let mut jobs = Vec::new();
                    for g in groups.iter().take(limit) {
                        jobs.push(this.lease(tx, g, now_ms, lease_ms).await?);
                    }
                    Ok(jobs)
                })
            })
            .await
    }

    /// Dispatcher (`deliverNow`, the test mail): leases this one row now if it is pending and free; `None` otherwise.
    pub async fn claim_by_id(
        &self,
        id: &str,
        now_ms: i64,
        lease_ms: i64,
    ) -> Result<Option<MailJob>, AwmError> {
        let (this, id) = (self.clone(), id.to_string());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let Some(row) = repo::get(tx.conn(), &id).await? else {
                        return Ok(None);
                    };
                    if row.status != "pending" {
                        return Ok(None);
                    }
                    if row
                        .lease_until
                        .as_deref()
                        .is_some_and(|l| l > iso_ms(now_ms).as_str())
                    {
                        return Ok(None);
                    }
                    Ok(Some(this.lease(tx, &[&row], now_ms, lease_ms).await?))
                })
            })
            .await
    }

    /// Dispatcher: stores the outcome of one send for every pending row of the batch. Success -> `sent`. A temporary
    /// failure goes back to `pending` with backoff (`MAIL_RETRY_DELAYS_MS`) until `MAX_ATTEMPTS`; a permanent one
    /// (5xx), the last attempt or a failed test mail (tried once) -> `failed`.
    pub async fn record_attempt(
        &self,
        batch_id: &str,
        r: &MailAttemptResult,
        now_ms: Option<i64>,
    ) -> Result<(), AwmError> {
        let now_ms = now_ms.unwrap_or_else(|| self.now_ms());
        let (batch_id, r) = (batch_id.to_string(), r.clone());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let ts = iso_ms(now_ms);
                    for row in repo::pending_of_batch(tx.conn(), &batch_id).await? {
                        let attempts = row.attempts + 1;
                        if r.ok {
                            let a = repo::Attempt {
                                status: "sent",
                                attempts,
                                last_attempt_at: &ts,
                                sent_at: Some(&ts),
                                message_id: r.message_id.as_deref().filter(|m| !m.is_empty()),
                                error: None,
                                next_attempt_at: None,
                            };
                            repo::record_attempt(tx.conn(), &row.id, &a).await?;
                            continue;
                        }
                        let error = clip(
                            r.error
                                .as_deref()
                                .filter(|e| !e.is_empty())
                                .unwrap_or("send failed"),
                            ERROR_MAX,
                        );
                        let retry = !r.permanent
                            && row.kind != "test"
                            && attempts < i64::from(mail_limits::MAX_ATTEMPTS);
                        let delay = MAIL_RETRY_DELAYS_MS
                            [(attempts as usize).min(MAIL_RETRY_DELAYS_MS.len()) - 1]
                            as i64;
                        let next = iso_ms(now_ms + delay);
                        let a = repo::Attempt {
                            status: if retry { "pending" } else { "failed" },
                            attempts,
                            last_attempt_at: &ts,
                            sent_at: None,
                            message_id: None,
                            error: Some(&error),
                            next_attempt_at: retry.then_some(next.as_str()),
                        };
                        repo::record_attempt(tx.conn(), &row.id, &a).await?;
                    }
                    Ok(())
                })
            })
            .await
    }

    /// Pending rows whose lease expired (crash, stop) lose lease and batch; returns the count (they are claimable again).
    pub async fn recover_expired_leases(&self, now_ms: Option<i64>) -> Result<u64, AwmError> {
        let at = iso_ms(now_ms.unwrap_or_else(|| self.now_ms()));
        self.ctx
            .mutate(|tx| {
                Box::pin(async move { Ok(repo::recover_expired_leases(tx.conn(), &at).await?) })
            })
            .await
    }

    /// Retention: drops `sent` / `failed` rows older than `RETENTION_DAYS`; returns the count.
    pub async fn prune(&self, now_ms: Option<i64>) -> Result<u64, AwmError> {
        let cutoff = iso_ms(
            now_ms.unwrap_or_else(|| self.now_ms())
                - i64::from(mail_limits::RETENTION_DAYS) * 86_400_000,
        );
        self.ctx
            .mutate(|tx| Box::pin(async move { Ok(repo::prune(tx.conn(), &cutoff).await?) }))
            .await
    }

    /// Earliest time (ms) the dispatcher has work: a due row, or the end of a lease; `None` = nothing pending.
    pub async fn next_wake_at(&self) -> Result<Option<i64>, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        Ok(repo::next_wake_at(&mut c)
            .await?
            .as_deref()
            .and_then(parse_ms))
    }

    /// Outbox rows by state for the metrics endpoint: `pending` and `failed`.
    pub async fn queue_counts(&self) -> Result<MailQueueCounts, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        Ok(MailQueueCounts {
            pending: repo::count_status(&mut c, "pending").await?,
            failed: repo::count_status(&mut c, "failed").await?,
        })
    }

    /// `GET /api/mail`: SMTP settings (never credentials) and outbox counters; `enabled: false` when `cfg` is `None`.
    pub async fn status(&self, cfg: Option<&MailSmtpSummary>) -> Result<MailStatus, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        let since = iso_ms(self.now_ms() - 86_400_000);
        Ok(MailStatus {
            enabled: cfg.is_some(),
            from: cfg.map(|c| c.from.clone()),
            host: cfg.map(|c| c.host.clone()),
            port: cfg.map(|c| c.port),
            secure: cfg.is_some_and(|c| c.secure),
            pending: repo::count_status(&mut c, "pending").await?,
            failed_last24h: repo::failed_since(&mut c, &since).await?,
        })
    }

    /// The mail log, newest first; `before` = an id from the previous page (InvalidInput when unknown).
    pub async fn list(&self, q: &MailDeliveriesQuery) -> Result<MailDeliveriesPage, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        let before = match &q.before {
            Some(id) => Some(repo::cursor_of(&mut c, id).await?.ok_or_else(|| {
                AwmError::InvalidInput(format!("Unknown mail delivery id for before: {id}"))
            })?),
            None => None,
        };
        let status = q.status.map(status_str);
        let limit = i64::from(q.limit);
        let mut rows = repo::list(&mut c, status, before.as_ref(), limit + 1).await?;
        let more = rows.len() as i64 > limit;
        rows.truncate(limit as usize);
        let mut names: HashMap<String, String> = HashMap::new();
        for r in &rows {
            if let Some(u) = &r.user_id
                && !names.contains_key(u)
                && let Some(row) = user_of(&mut c, u).await?
            {
                names.insert(u.clone(), row.name);
            }
        }
        let deliveries = rows
            .iter()
            .map(|r| {
                let name = r
                    .user_id
                    .as_ref()
                    .map(|u| names.get(u).cloned().unwrap_or_default());
                to_delivery(r, name)
            })
            .collect::<Result<Vec<_>, _>>()?;
        Ok(MailDeliveriesPage {
            next_before: if more {
                rows.last().map(|r| r.id.clone())
            } else {
                None
            },
            deliveries,
        })
    }

    /// One row; NotFound when unknown.
    pub async fn get(&self, id: &str) -> Result<MailDelivery, AwmError> {
        let mut c = self.ctx.db.pool().acquire().await?;
        let row = repo::get(&mut c, id)
            .await?
            .ok_or_else(|| AwmError::not_found("Mail delivery", id, None))?;
        let name = match &row.user_id {
            Some(u) => Some(
                user_of(&mut c, u)
                    .await?
                    .map(|u| u.name)
                    .unwrap_or_default(),
            ),
            None => None,
        };
        to_delivery(&row, name)
    }

    /// `failed` -> `pending` now with a fresh attempt budget. A user's notification / digest / test mail goes to the
    /// user's current address; a `message` keeps its address (it was addressed explicitly). NotFound when unknown;
    /// Conflict unless failed, or when the row's user is deactivated or (not a message) has no address any more.
    pub async fn retry(&self, id: &str) -> Result<MailDelivery, AwmError> {
        let (this, id) = (self.clone(), id.to_string());
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let row = repo::get(tx.conn(), &id)
                        .await?
                        .ok_or_else(|| AwmError::not_found("Mail delivery", &id, None))?;
                    if row.status != "failed" {
                        return Err(AwmError::Conflict(format!(
                            "Only failed mails can be retried (status: {})",
                            row.status
                        )));
                    }
                    let mut to_email = row.to_email.clone();
                    let mut user_name = None;
                    if let Some(uid) = &row.user_id {
                        let u = user_of(tx.conn(), uid).await?;
                        let Some(u) = u.filter(|u| u.deactivated_at.is_none()) else {
                            return Err(AwmError::Conflict("User is deactivated".into()));
                        };
                        if row.kind != "message" {
                            match &u.email {
                                Some(e) if !e.is_empty() => to_email = e.clone(),
                                _ => {
                                    return Err(AwmError::Conflict(
                                        "User has no email address".into(),
                                    ));
                                }
                            }
                        }
                        user_name = Some(u.name);
                    }
                    let ts = iso_ms(this.now_ms());
                    repo::reset_for_retry(tx.conn(), &id, &to_email, &ts).await?;
                    this.wake(tx);
                    let updated = repo::get(tx.conn(), &id)
                        .await?
                        .ok_or_else(|| AwmError::not_found("Mail delivery", &id, None))?;
                    to_delivery(&updated, user_name)
                })
            })
            .await
    }
}

fn status_str(s: awm_shared::model_d::MailDeliveryStatus) -> &'static str {
    use awm_shared::model_d::MailDeliveryStatus::*;
    match s {
        Pending => "pending",
        Sent => "sent",
        Failed => "failed",
    }
}

#[cfg(test)]
mod tests;
