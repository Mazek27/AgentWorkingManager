//! Due-soon / overdue scanner (`services/due-notifications.ts`; CONTRACT "Due dates", Notifications). One activity row
//! per (task, state, dueDate), recorded by the server itself (`agent_id` null); the notification router and the webhook
//! outbox pick the rows up through `activity.on_recorded`. The leader scheduler loop calls
//! [`DueNotificationsService::fire_due`].

use super::activity::{ActivityService, RecordActivityInput, RecordActivityOptions};
use super::container::{Service, Services};
use super::context::ServiceContext;
use crate::errors::AwmError;
use crate::util::now;
use awm_db::repo::due_notifications as repo;
use awm_shared::model_a::{ActivityType, DUE_OVERDUE_NOTIFY_LOOKBACK_DAYS, DUE_SOON_DAYS};
use chrono::{DateTime, Duration, NaiveDate, Utc};
use serde_json::{Map, json};
use std::sync::Arc;

/// Tasks handled per state and run; the rest follows on the next tick.
pub const DUE_SCAN_LIMIT: i64 = 200;

/// `DueNotificationsConfig`: injectable clock (epoch ms) for tests.
#[derive(Clone, Default)]
pub struct DueNotificationsConfig {
    pub clock: Option<Arc<dyn Fn() -> i64 + Send + Sync>>,
}

/// Task ids notified by one run.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DueRun {
    pub soon: Vec<String>,
    pub overdue: Vec<String>,
}

#[derive(Clone)]
pub struct DueNotificationsService {
    ctx: ServiceContext,
    activity: Arc<ActivityService>,
    clock: Arc<dyn Fn() -> i64 + Send + Sync>,
}

impl Service for DueNotificationsService {
    fn build(svc: &Services) -> Self {
        let cfg = svc.config::<DueNotificationsConfig>();
        Self {
            ctx: svc.ctx().clone(),
            activity: svc.get::<ActivityService>(),
            clock: cfg
                .clock
                .clone()
                .unwrap_or_else(|| Arc::new(|| Utc::now().timestamp_millis())),
        }
    }
}

fn day(d: NaiveDate) -> String {
    d.format("%Y-%m-%d").to_string()
}

fn parse_day(s: &str) -> Result<NaiveDate, AwmError> {
    NaiveDate::parse_from_str(s, "%Y-%m-%d")
        .map_err(|e| AwmError::Internal(format!("bad due date {s}: {e}")))
}

impl DueNotificationsService {
    /// `runDue()` at the injected clock.
    pub async fn fire_due_now(&self) -> Result<DueRun, AwmError> {
        self.fire_due((self.clock)()).await
    }

    /// `runDue(at)`: records `task.due_soon` / `task.overdue` for open tasks not yet notified for their current due
    /// date (`at_ms` = epoch ms); returns the task ids. The scheduler loop calls it on each tick.
    pub async fn fire_due(&self, at_ms: i64) -> Result<DueRun, AwmError> {
        let at: DateTime<Utc> = DateTime::from_timestamp_millis(at_ms)
            .ok_or_else(|| AwmError::Internal(format!("bad time {at_ms}")))?;
        let today = at.date_naive();
        let this = self.clone();
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let mut out = DueRun::default();
                    for soon in [true, false] {
                        let (state, from, to) = if soon {
                            ("soon", today, today + Duration::days(DUE_SOON_DAYS))
                        } else {
                            (
                                "overdue",
                                today - Duration::days(DUE_OVERDUE_NOTIFY_LOOKBACK_DAYS),
                                today - Duration::days(1),
                            )
                        };
                        let rows = repo::candidates(
                            tx.conn(),
                            state,
                            &day(from),
                            &day(to),
                            DUE_SCAN_LIMIT,
                        )
                        .await?;
                        for (id, project_id, due_date) in rows {
                            if !repo::insert(tx.conn(), &id, state, &due_date, &now()).await? {
                                continue;
                            }
                            let due = parse_day(&due_date)?;
                            let mut payload = Map::new();
                            payload.insert("dueDate".into(), json!(due_date));
                            let activity_type = if soon {
                                payload.insert("daysLeft".into(), json!((due - today).num_days()));
                                ActivityType::TaskDueSoon
                            } else {
                                payload
                                    .insert("daysOverdue".into(), json!((today - due).num_days()));
                                ActivityType::TaskOverdue
                            };
                            let mut input =
                                RecordActivityInput::new(project_id, activity_type, payload);
                            input.task_id = Some(id.clone());
                            this.activity
                                .record(tx, input, RecordActivityOptions::default())
                                .await?;
                            if soon {
                                out.soon.push(id);
                            } else {
                                out.overdue.push(id);
                            }
                        }
                    }
                    Ok(out)
                })
            })
            .await
    }
}

#[cfg(test)]
mod tests;
