//! Port of `packages/server/src/services/milestone-forecast.ts` (+ the activity read of `milestones.ts` `forecastOf`).
//! [`compute_milestone_forecast`] is pure (CONTRACT "Milestone forecast"): it replays `task.created` /
//! `task.status_changed` / `task.updated {changed: ['milestoneId']}` of the tasks that are or were in the milestone
//! into daily open / done counts (UTC days), the velocity of the last 7 days, a linear `etaDate` and a `risk` against
//! the due date. Any status other than `done` counts as open. [`forecast_of`] reads the inputs from the database.

use crate::errors::AwmError;
use awm_db::repo::milestone_forecast as repo;
use awm_db::sqlx::SqliteConnection;
use awm_shared::model_b::{
    FORECAST_INTRADAY_MAX_HOURS, FORECAST_INTRADAY_STEP_MINUTES, FORECAST_MIN_DATA_DAYS,
    FORECAST_VELOCITY_DAYS, ForecastIdealPoint, ForecastIntradayIdealPoint, MilestoneForecast,
    MilestoneForecastIntraday, MilestoneForecastIntradayPoint, MilestoneForecastPoint,
    MilestoneRisk,
};
use chrono::{DateTime, NaiveDate};
use serde_json::{Map, Value};
use std::collections::HashMap;

const DAY_MS: i64 = 86_400_000;
/// Longest burn-down returned (days); older days are dropped.
const MAX_POINTS: i64 = 366;
/// A projected finish that uses more than this share of the remaining time to the due date is `at_risk`.
const AT_RISK_SHARE: f64 = 0.8;

/// One activity row of a milestone task, ordered by `created_at`, then insertion.
#[derive(Debug, Clone)]
pub struct ForecastRow {
    /// The activity type string (`task.created`, ...).
    pub r#type: String,
    pub task_id: Option<String>,
    pub payload: Map<String, Value>,
    pub created_at: String,
}

/// A live task that is or was in the milestone (the latter found through `task.updated` `milestoneId {from, to}` rows).
#[derive(Debug, Clone)]
pub struct ForecastTask {
    pub id: String,
    pub status: String,
    pub created_at: String,
    pub milestone_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ForecastMilestone {
    pub id: String,
    pub name: String,
    pub due_date: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone)]
pub struct ForecastInput {
    pub milestone: ForecastMilestone,
    pub tasks: Vec<ForecastTask>,
    pub rows: Vec<ForecastRow>,
    /// ms since epoch
    pub now: i64,
}

fn parse_ms(s: &str) -> i64 {
    DateTime::parse_from_rfc3339(s).map_or(0, |d| d.timestamp_millis())
}

fn iso(ms: i64) -> String {
    DateTime::from_timestamp_millis(ms)
        .unwrap_or_default()
        .format("%Y-%m-%dT%H:%M:%S%.3fZ")
        .to_string()
}

fn day_of(ms: i64) -> String {
    iso(ms)[..10].to_string()
}

fn date_ms(date: &str) -> i64 {
    NaiveDate::parse_from_str(date, "%Y-%m-%d")
        .unwrap_or_default()
        .and_hms_opt(0, 0, 0)
        .map_or(0, |d| d.and_utc().timestamp_millis())
}

fn end_of_day(date: &str) -> i64 {
    date_ms(date) + DAY_MS - 1
}

fn add_days(date: &str, n: i64) -> String {
    day_of(date_ms(date) + n * DAY_MS)
}

fn days_between(from: &str, to: &str) -> i64 {
    // Whole days (both are UTC midnights), as the rounded division of the Node code.
    (date_ms(to) - date_ms(from) + DAY_MS / 2).div_euclid(DAY_MS)
}

struct Track {
    /// ms the task counts as part of the milestone
    added_at: i64,
    /// ms it left the milestone (it counts until then); None while it is in
    removed_at: Option<i64>,
    /// done / not-done transitions, ascending
    changes: Vec<(i64, bool)>,
    initial_done: bool,
}

impl Track {
    fn done_at(&self, at: i64) -> bool {
        let mut done = self.initial_done;
        for (t, d) in &self.changes {
            if *t > at {
                break;
            }
            done = *d;
        }
        done
    }
}

fn str_of<'a>(m: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    m.get(key).and_then(Value::as_str)
}

pub fn compute_milestone_forecast(input: &ForecastInput) -> MilestoneForecast {
    let ForecastInput {
        milestone,
        tasks,
        rows,
        now,
    } = input;
    let now = *now;
    let start_ms = parse_ms(&milestone.created_at);
    let today = day_of(now);

    let mut by_task: HashMap<&str, Vec<&ForecastRow>> = HashMap::new();
    for r in rows {
        if let Some(id) = &r.task_id {
            by_task.entry(id).or_default().push(r);
        }
    }

    let tracks: Vec<Track> = tasks
        .iter()
        .map(|task| {
            let own = by_task.get(task.id.as_str()).cloned().unwrap_or_default();
            let mut added_at = parse_ms(&task.created_at);
            let mut removed_at: Option<i64> = None;
            let mut changes = Vec::new();
            let mut initial: Option<String> = None;
            let mut first_from: Option<String> = None;
            for r in own {
                let at = parse_ms(&r.created_at);
                if r.r#type == "task.created" && str_of(&r.payload, "status").is_some() {
                    if initial.is_none() {
                        initial = str_of(&r.payload, "status").map(str::to_string);
                    }
                } else if r.r#type == "task.status_changed" && str_of(&r.payload, "to").is_some() {
                    if first_from.is_none() {
                        first_from = str_of(&r.payload, "from").map(str::to_string);
                    }
                    changes.push((at, str_of(&r.payload, "to") == Some("done")));
                } else if r.r#type == "task.updated"
                    && r.payload
                        .get("changed")
                        .and_then(Value::as_array)
                        .is_some_and(|c| c.iter().any(|v| v == "milestoneId"))
                {
                    match r.payload.get("milestoneId") {
                        // `{from, to}` (milestone ids or null): joining starts the count, leaving ends it. A first row
                        // that leaves this milestone means the task was in it since creation.
                        Some(Value::Object(mv)) => {
                            if str_of(mv, "to") == Some(milestone.id.as_str()) {
                                added_at = at;
                                removed_at = None;
                            } else if str_of(mv, "from") == Some(milestone.id.as_str()) {
                                removed_at = Some(at);
                            }
                        }
                        Some(Value::Array(_)) => {}
                        // Legacy row (no old / new value): the last move counts as the join.
                        _ => added_at = added_at.max(at),
                    }
                }
            }
            // A task currently in this milestone never counts as removed (an old server's legacy row can follow a
            // leave row).
            if task.milestone_id.as_deref() == Some(milestone.id.as_str()) {
                removed_at = None;
            }
            // Rows can be missing (restored board): fall back to the first recorded `from`, else the current status.
            let initial_status = initial
                .or(first_from)
                .unwrap_or_else(|| task.status.clone());
            Track {
                added_at: added_at.max(start_ms),
                removed_at,
                changes,
                initial_done: initial_status == "done",
            }
        })
        .collect();

    let count_at = |at: i64| {
        let (mut total, mut done) = (0i64, 0i64);
        for t in &tracks {
            if t.added_at > at || t.removed_at.is_some_and(|r| r <= at) {
                continue;
            }
            total += 1;
            if t.done_at(at) {
                done += 1;
            }
        }
        (total, done, total - done)
    };

    let start_day = day_of(start_ms);
    let first_day = if start_day > today {
        today.clone()
    } else {
        start_day
    };
    let span_days = days_between(&first_day, &today).min(MAX_POINTS - 1);
    let mut points = Vec::new();
    for i in (0..=span_days).rev() {
        let date = add_days(&today, -i);
        let (total, done, open) = count_at(end_of_day(&date).min(now));
        points.push(MilestoneForecastPoint {
            date,
            total,
            open,
            done,
        });
    }

    // Short milestones also get 30-minute buckets (additive `intraday`, the daily `points` stay as they are).
    let step_ms = FORECAST_INTRADAY_STEP_MINUTES * 60_000;
    let range_start = start_ms.min(now).div_euclid(step_ms) * step_ms;
    let last_bucket = -((-now).div_euclid(step_ms)) * step_ms;
    let due_end = milestone
        .due_date
        .as_deref()
        .map_or(0, |d| date_ms(d) + DAY_MS);
    let range_end = last_bucket.max(due_end);
    let mut intraday = None;
    if range_end - range_start <= FORECAST_INTRADAY_MAX_HOURS * 3_600_000 {
        let mut pts = Vec::new();
        let mut t = range_start;
        while t <= last_bucket {
            let (total, done, open) = count_at(t.min(now));
            pts.push(MilestoneForecastIntradayPoint {
                at: iso(t),
                total,
                open,
                done,
            });
            t += step_ms;
        }
        let ideal = if milestone.due_date.is_some() && due_end > range_start {
            Some(vec![
                ForecastIntradayIdealPoint {
                    at: pts[0].at.clone(),
                    open: pts[0].open,
                },
                ForecastIntradayIdealPoint {
                    at: iso(due_end),
                    open: 0,
                },
            ])
        } else {
            None
        };
        intraday = Some(MilestoneForecastIntraday {
            step_minutes: FORECAST_INTRADAY_STEP_MINUTES,
            points: pts,
            ideal,
            to: iso(range_end),
        });
    }

    let (now_total, _, open) = count_at(now);
    let window = FORECAST_VELOCITY_DAYS.min(points.len() as i64 - 1).max(1);
    let window_start = now - window * DAY_MS;
    // Only tasks that became done while in the milestone count: one that joined already done is not throughput.
    let mut closed = 0i64;
    for t in &tracks {
        if t.added_at > now {
            continue;
        }
        let end = t.removed_at.map_or(now, |r| r.min(now));
        if end <= window_start {
            continue;
        }
        if t.done_at(end) && !t.done_at(window_start.max(t.added_at)) {
            closed += 1;
        }
    }
    let velocity_per_day = closed as f64 / window as f64;

    let eta_date = if open == 0 {
        (now_total > 0).then(|| today.clone())
    } else if velocity_per_day > 0.0 {
        Some(add_days(
            &today,
            (open as f64 / velocity_per_day).ceil() as i64,
        ))
    } else {
        None
    };

    let due = milestone.due_date.clone();
    let mut risk = MilestoneRisk::Ok;
    if let (true, Some(due)) = (open > 0, due.as_deref()) {
        if today.as_str() > due {
            risk = MilestoneRisk::Late;
        } else if let Some(eta) = eta_date.as_deref() {
            if eta > due {
                risk = MilestoneRisk::Late;
            } else {
                let needed = days_between(&today, eta);
                let remaining = days_between(&today, due);
                if needed as f64 > remaining as f64 * AT_RISK_SHARE {
                    risk = MilestoneRisk::AtRisk;
                }
            }
        } else {
            risk = MilestoneRisk::AtRisk;
        }
    }

    let first = &points[0];
    let ideal = due
        .as_deref()
        .filter(|d| *d >= first.date.as_str())
        .map(|d| {
            vec![
                ForecastIdealPoint {
                    date: first.date.clone(),
                    open: first.open,
                },
                ForecastIdealPoint {
                    date: d.to_string(),
                    open: 0,
                },
            ]
        });

    MilestoneForecast {
        milestone_id: milestone.id.clone(),
        name: milestone.name.clone(),
        due_date: due,
        uncertain: (points.len() as i64) < FORECAST_MIN_DATA_DAYS,
        points,
        ideal,
        intraday,
        velocity_per_day,
        open,
        eta_date,
        risk,
        generated_at: iso(now),
    }
}

/// `forecastOf`: the forecast of one milestone from its live tasks' activity (pure read).
pub async fn forecast_of(
    conn: &mut SqliteConnection,
    m: &ForecastMilestone,
    project_id: &str,
    now_ms: i64,
) -> Result<MilestoneForecast, AwmError> {
    // Tasks that left the milestone are found through the `milestoneId {from, to}` of their `task.updated` rows.
    let left = repo::left_task_ids(conn, project_id, &m.id).await?;
    let task_rows = repo::tasks(conn, &m.id, &left).await?;
    let ids: Vec<String> = task_rows.iter().map(|t| t.0.clone()).collect();
    let history = if ids.is_empty() {
        Vec::new()
    } else {
        repo::history(conn, &ids).await?
    };
    let mut rows = Vec::with_capacity(history.len());
    for (kind, task_id, payload, created_at) in history {
        let payload = match serde_json::from_str::<Value>(&payload) {
            Ok(Value::Object(m)) => m,
            _ => Map::new(),
        };
        rows.push(ForecastRow {
            r#type: kind,
            task_id,
            payload,
            created_at,
        });
    }
    let tasks = task_rows
        .into_iter()
        .map(|(id, status, created_at, milestone_id)| ForecastTask {
            id,
            status,
            created_at,
            milestone_id,
        })
        .collect();
    Ok(compute_milestone_forecast(&ForecastInput {
        milestone: m.clone(),
        tasks,
        rows,
        now: now_ms,
    }))
}

#[cfg(test)]
mod tests;
