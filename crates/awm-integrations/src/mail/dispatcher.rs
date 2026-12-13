//! `mail/dispatcher.ts`: the background sender of the mail outbox (CONTRACT "Email"). Started by boot only when SMTP is
//! configured, in every instance (rows are leased). Wakes when a row is queued (`MailService::on_enqueued`, after the
//! commit) and on a timer at the earliest due row (capped at 30 s, so rows written by the other blue/green colour are
//! picked up). SMTP never runs inside a transaction: `claim_due` (tx) -> send -> `record_attempt` (tx). Prunes hourly.

use super::templates::{
    MailContext, RenderedMail, render_digest_mail, render_message_mail, render_notification_mail,
    render_test_mail,
};
use super::transport::{MailMessage, MailTransport};
use awm_core::errors::AwmError;
use awm_core::log::logger;
use awm_core::services::mail::{MailAttemptResult, MailJob, MailService, Unsubscribe};
use awm_shared::model_d::{MailDelivery, MailKind, MailNotificationItem, ProjectDigest};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use tokio::sync::{Notify, watch};
use tokio::task::AbortHandle;

pub const MAIL_DISPATCH_MAX_IDLE_MS: i64 = 30_000;
/// Longer than the transport's worst case (connect + greeting + socket timeouts of 15 s each).
pub const MAIL_LEASE_MS: i64 = 120_000;
pub const MAIL_PRUNE_INTERVAL_MS: i64 = 60 * 60 * 1000;
/// How long `deliver_now` waits for the first attempt before answering with the row as it is.
pub const MAIL_DELIVER_NOW_WAIT_MS: u64 = 20_000;
/// How long `stop` waits for sends in flight (their leases expire otherwise and they are sent again later).
pub const MAIL_STOP_WAIT_MS: u64 = 5_000;

pub struct MailDispatcherOptions {
    pub transport: Arc<dyn MailTransport>,
    /// Base URL for links in mails, read on every send (`AWM_PUBLIC_URL`, else the server URL once it listens).
    pub public_url: Arc<dyn Fn() -> String + Send + Sync>,
    /// Mails in flight at once.
    pub concurrency: usize,
    pub lease_ms: i64,
    /// Clock in epoch ms (tests).
    pub now: Arc<dyn Fn() -> i64 + Send + Sync>,
}

impl MailDispatcherOptions {
    pub fn new(
        transport: Arc<dyn MailTransport>,
        public_url: Arc<dyn Fn() -> String + Send + Sync>,
    ) -> Self {
        Self {
            transport,
            public_url,
            concurrency: 2,
            lease_ms: MAIL_LEASE_MS,
            now: Arc::new(|| chrono::Utc::now().timestamp_millis()),
        }
    }
}

#[derive(Default)]
struct State {
    running: bool,
    /// Set once `stop` gave up waiting: late results are dropped (the database may be closed).
    closed: bool,
    scheduled: bool,
    /// A claim pass is between its start and the launch of its sends (`idle` must not see the gap).
    ticking: bool,
    last_prune: i64,
    /// In-flight sends by batch id (the value ends when the send is recorded); `by_row` maps a row id to its batch.
    in_flight: HashMap<String, watch::Receiver<bool>>,
    by_row: HashMap<String, String>,
    task: Option<AbortHandle>,
    unsubscribe: Option<Unsubscribe>,
}

struct Inner {
    mail: Arc<MailService>,
    opts: MailDispatcherOptions,
    state: Mutex<State>,
    wake: Notify,
}

#[derive(Clone)]
pub struct MailDispatcher(Arc<Inner>);

/// Renders the mail of a claimed job (pure; `Err` on a payload it cannot render).
pub fn render_job(job: &MailJob, ctx: &MailContext) -> Result<MailMessage, String> {
    let payload = |i: usize| job.rows.get(i).map_or(&Value::Null, |r| &r.payload);
    let rendered: RenderedMail = match job.kind {
        MailKind::Notification => {
            let items: Vec<MailNotificationItem> = job
                .rows
                .iter()
                .map(|r| serde_json::from_value(r.payload.clone()).map_err(|e| e.to_string()))
                .collect::<Result<_, _>>()?;
            render_notification_mail(&items, ctx)
        }
        MailKind::Digest => {
            let d: ProjectDigest =
                serde_json::from_value(payload(0).clone()).map_err(|e| e.to_string())?;
            render_digest_mail(&d, ctx)
        }
        MailKind::Message => render_message_mail(payload(0))?,
        MailKind::Test => render_test_mail(ctx, &job.to_email),
    };
    Ok(MailMessage {
        to: job.to_email.clone(),
        subject: rendered.subject,
        text: rendered.text,
        html: rendered.html,
    })
}

fn error_text(msg: &str) -> String {
    let s = msg.split_whitespace().collect::<Vec<_>>().join(" ");
    if s.is_empty() {
        "send failed".into()
    } else {
        s
    }
}

fn report(what: &str, e: impl std::fmt::Display) {
    logger("mail").error(what, json!({"err": e.to_string()}));
}

impl MailDispatcher {
    pub fn new(mail: Arc<MailService>, opts: MailDispatcherOptions) -> Self {
        Self(Arc::new(Inner {
            mail,
            opts,
            state: Mutex::default(),
            wake: Notify::new(),
        }))
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.0.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn now(&self) -> i64 {
        (self.0.opts.now)()
    }

    /// Starts claiming (once; call from a tokio runtime).
    pub fn start(&self) {
        let mut st = self.state();
        if st.running {
            return;
        }
        st.running = true;
        st.closed = false;
        let me = self.clone();
        st.unsubscribe = Some(self.0.mail.on_enqueued(move || me.kick()));
        let me = self.clone();
        st.task = Some(tokio::spawn(async move { me.run_loop().await }).abort_handle());
        drop(st);
        self.kick();
    }

    /// Stops claiming and waits up to `MAIL_STOP_WAIT_MS` for sends in flight.
    pub async fn stop(&self) {
        let waits: Vec<_> = {
            let mut st = self.state();
            if !st.running {
                return;
            }
            st.running = false;
            if let Some(u) = st.unsubscribe.take() {
                u();
            }
            if let Some(t) = st.task.take() {
                t.abort();
            }
            // The aborted loop never runs the pass a kick had scheduled.
            st.scheduled = false;
            st.ticking = false;
            st.in_flight.values().cloned().collect()
        };
        wait_all(waits, MAIL_STOP_WAIT_MS).await;
        self.state().closed = true;
    }

    /// Schedules a claim pass right away.
    pub fn kick(&self) {
        let mut st = self.state();
        if !st.running || st.scheduled {
            return;
        }
        st.scheduled = true;
        drop(st);
        self.0.wake.notify_one();
    }

    /// Sends this pending row now (the test mail) and returns its state after the first attempt, or as it is when the
    /// dispatcher is not running or the attempt takes longer than `MAIL_DELIVER_NOW_WAIT_MS`.
    pub async fn deliver_now(&self, id: &str) -> Result<MailDelivery, AwmError> {
        if self.state().running {
            let mut rx = {
                let st = self.state();
                st.by_row.get(id).and_then(|b| st.in_flight.get(b)).cloned()
            };
            if rx.is_none()
                && let Some(job) = self
                    .0
                    .mail
                    .claim_by_id(id, self.now(), self.0.opts.lease_ms)
                    .await?
            {
                rx = Some(self.launch(job));
            }
            if let Some(rx) = rx {
                wait_all(vec![rx], MAIL_DELIVER_NOW_WAIT_MS).await;
            }
        }
        self.0.mail.get(id).await
    }

    /// Resolves once nothing is in flight and no pass is scheduled (tests).
    pub async fn idle(&self) {
        loop {
            let busy = {
                let st = self.state();
                !st.in_flight.is_empty() || st.scheduled || st.ticking
            };
            if !busy {
                return;
            }
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    }

    async fn run_loop(&self) {
        loop {
            let wait = self.wait_ms().await;
            let _ = tokio::time::timeout(Duration::from_millis(wait), self.0.wake.notified()).await;
            self.tick().await;
        }
    }

    /// Time to the earliest due row (+5 ms), at most `MAIL_DISPATCH_MAX_IDLE_MS`.
    async fn wait_ms(&self) -> u64 {
        match self.0.mail.next_wake_at().await {
            Ok(Some(next)) => (next - self.now())
                .max(0)
                .saturating_add(5)
                .min(MAIL_DISPATCH_MAX_IDLE_MS) as u64,
            Ok(None) => MAIL_DISPATCH_MAX_IDLE_MS as u64,
            Err(e) => {
                report("mail dispatcher failed", e);
                MAIL_DISPATCH_MAX_IDLE_MS as u64
            }
        }
    }

    async fn tick(&self) {
        self.pass().await;
        self.state().ticking = false;
    }

    async fn pass(&self) {
        let (due_prune, free) = {
            let mut st = self.state();
            st.scheduled = false;
            if !st.running {
                return;
            }
            st.ticking = true;
            let now = self.now();
            let due = now - st.last_prune >= MAIL_PRUNE_INTERVAL_MS;
            if due {
                st.last_prune = now;
            }
            (
                due,
                self.0.opts.concurrency.saturating_sub(st.in_flight.len()),
            )
        };
        let now = self.now();
        if due_prune && let Err(e) = self.0.mail.prune(Some(now)).await {
            report("mail dispatcher failed", e);
        }
        if let Err(e) = self.0.mail.recover_expired_leases(Some(now)).await {
            report("mail dispatcher failed", e);
        }
        if free == 0 {
            return;
        }
        match self.0.mail.claim_due(now, free, self.0.opts.lease_ms).await {
            Ok(jobs) => {
                for job in jobs {
                    self.launch(job);
                }
            }
            Err(e) => report("mail dispatcher failed", e),
        }
    }

    /// Sends the job in the background; the receiver ends when its outcome is recorded.
    fn launch(&self, job: MailJob) -> watch::Receiver<bool> {
        let (tx, rx) = watch::channel(false);
        {
            let mut st = self.state();
            st.in_flight.insert(job.batch_id.clone(), rx.clone());
            for r in &job.rows {
                st.by_row.insert(r.id.clone(), job.batch_id.clone());
            }
        }
        let me = self.clone();
        tokio::spawn(async move {
            let result = me.attempt(&job).await;
            if !me.state().closed
                && let Err(e) =
                    me.0.mail
                        .record_attempt(&job.batch_id, &result, Some(me.now()))
                        .await
            {
                report("mail dispatcher failed", e);
            }
            {
                let mut st = me.state();
                st.in_flight.remove(&job.batch_id);
                for r in &job.rows {
                    st.by_row.remove(&r.id);
                }
            }
            let _ = tx.send(true);
            me.kick();
        });
        rx
    }

    async fn attempt(&self, job: &MailJob) -> MailAttemptResult {
        let ctx = MailContext {
            public_url: (self.0.opts.public_url)(),
        };
        let msg = match render_job(job, &ctx) {
            Ok(m) => m,
            Err(e) => {
                return MailAttemptResult {
                    ok: false,
                    permanent: true,
                    error: Some(format!("render failed: {}", error_text(&e))),
                    message_id: None,
                };
            }
        };
        match self.0.opts.transport.send(&msg).await {
            Ok(message_id) => MailAttemptResult {
                ok: true,
                message_id: Some(message_id),
                ..MailAttemptResult::default()
            },
            Err(e) => MailAttemptResult {
                ok: false,
                permanent: e.permanent,
                error: Some(error_text(&e.message)),
                message_id: None,
            },
        }
    }
}

/// Waits until every sender ended, at most `ms`.
async fn wait_all(rxs: Vec<watch::Receiver<bool>>, ms: u64) {
    let all = async {
        for mut rx in rxs {
            let _ = rx.wait_for(|done| *done).await;
        }
    };
    let _ = tokio::time::timeout(Duration::from_millis(ms), all).await;
}
