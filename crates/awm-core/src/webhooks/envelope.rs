//! `packages/server/src/webhooks/envelope.ts`: the envelope (version 1) of every delivery (CONTRACT "Webhooks").
//!
//! The Node builders read the task / subtask rows themselves; here the caller (the async webhooks service) looks them
//! up and passes them as [`EntityRow`]s, so the builders stay pure. The envelope keeps `data` in insertion order
//! (`serde_json` `preserve_order`), which is the order of the JSON bytes sent for the `json` format.

use awm_shared::model_a::Activity;
use awm_shared::model_c::RESTORE_AFFECTED_TASKS_MAX;
use awm_shared::model_d::{IdName, webhook_limits};
use serde_json::{Map, Value, json};

use super::js::{clip, stringify, utf16_len};
use crate::services::activity::without_undo_data;

/// `{ id, title, status }` of a task or subtask; `status` is null for a deleted one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entity {
    pub id: String,
    pub title: String,
    pub status: Option<String>,
}

/// A task or subtask row as the builders need it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EntityRow {
    pub title: String,
    pub status: String,
    /// `deletedAt` is set (in the trash).
    pub deleted: bool,
}

/// `WebhookEnvelope` (not `awm_shared`'s, whose `data` is a `BTreeMap` and would sort the keys).
#[derive(Debug, Clone, PartialEq)]
pub struct Envelope {
    /// An activity type, `ping`, `project.digest` or `notification`.
    pub event: String,
    pub activity_id: Option<String>,
    pub occurred_at: String,
    pub project: IdName,
    pub task: Option<Entity>,
    pub subtask: Option<Entity>,
    pub agent: Option<IdName>,
    pub data: Map<String, Value>,
    pub url: Option<String>,
}

fn opt_str(s: &Option<String>) -> Value {
    s.as_ref().map_or(Value::Null, |s| json!(s))
}

impl Entity {
    fn to_value(&self) -> Value {
        json!({"id": self.id, "title": self.title, "status": opt_str(&self.status)})
    }
    fn from_value(v: &Value) -> Option<Entity> {
        let v = v.as_object()?;
        Some(Entity {
            id: v.get("id")?.as_str()?.to_string(),
            title: v.get("title")?.as_str()?.to_string(),
            status: v.get("status").and_then(Value::as_str).map(str::to_string),
        })
    }
}

fn id_name(v: &Value) -> Option<IdName> {
    let v = v.as_object()?;
    Some(IdName {
        id: v.get("id")?.as_str()?.to_string(),
        name: v.get("name")?.as_str()?.to_string(),
    })
}

impl Envelope {
    /// The JSON object in the field order of the Node builders.
    pub fn to_value(&self) -> Value {
        json!({
            "version": 1,
            "event": self.event,
            "activityId": opt_str(&self.activity_id),
            "occurredAt": self.occurred_at,
            "project": {"id": self.project.id, "name": self.project.name},
            "task": self.task.as_ref().map_or(Value::Null, Entity::to_value),
            "subtask": self.subtask.as_ref().map_or(Value::Null, Entity::to_value),
            "agent": self.agent.as_ref().map_or(Value::Null, |a| json!({"id": a.id, "name": a.name})),
            "data": self.data,
            "url": opt_str(&self.url),
        })
    }

    /// `JSON.stringify(envelope)`: the body of the `json` format.
    pub fn to_json(&self) -> String {
        stringify(&self.to_value())
    }

    /// Reads a stored envelope; `None` when a required field is missing or has the wrong type.
    pub fn from_value(v: &Value) -> Option<Envelope> {
        let v = v.as_object()?;
        let entity = |k: &str| v.get(k).filter(|x| !x.is_null()).map(Entity::from_value);
        Some(Envelope {
            event: v.get("event")?.as_str()?.to_string(),
            activity_id: v
                .get("activityId")
                .and_then(Value::as_str)
                .map(str::to_string),
            occurred_at: v.get("occurredAt")?.as_str()?.to_string(),
            project: id_name(v.get("project")?)?,
            task: entity("task").map(|e| e.ok_or(())).transpose().ok()?,
            subtask: entity("subtask").map(|e| e.ok_or(())).transpose().ok()?,
            agent: match v.get("agent").filter(|x| !x.is_null()) {
                Some(a) => Some(id_name(a)?),
                None => None,
            },
            data: v.get("data")?.as_object()?.clone(),
            url: v.get("url").and_then(Value::as_str).map(str::to_string),
        })
    }
}

/// Copy of `value` with every string longer than `max` UTF-16 units cut to `max` (ending in `…`).
pub fn truncate_strings(value: &Value, max: usize, depth: usize) -> Value {
    match value {
        Value::String(s) => Value::String(if utf16_len(s) > max {
            clip(s, max)
        } else {
            s.clone()
        }),
        _ if depth > 8 => value.clone(),
        Value::Array(a) => Value::Array(
            a.iter()
                .map(|v| truncate_strings(v, max, depth + 1))
                .collect(),
        ),
        Value::Object(m) => Value::Object(
            m.iter()
                .map(|(k, v)| (k.clone(), truncate_strings(v, max, depth + 1)))
                .collect(),
        ),
        _ => value.clone(),
    }
}

fn truncate_data(data: Map<String, Value>) -> Map<String, Value> {
    let max = webhook_limits::ENVELOPE_STRING_MAX as usize;
    data.into_iter()
        .map(|(k, v)| (k, truncate_strings(&v, max, 1)))
        .collect()
}

/// JS `encodeURIComponent`.
fn encode_uri_component(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// UI link: the task page, else the project page; None without a public URL.
pub fn ui_url(public_url: Option<&str>, project_id: &str, task_id: Option<&str>) -> Option<String> {
    let base = public_url.filter(|u| !u.is_empty())?.trim_end_matches('/');
    let project = format!("{base}/projects/{}", encode_uri_component(project_id));
    Some(match task_id.filter(|t| !t.is_empty()) {
        Some(t) => format!("{project}/tasks/{}", encode_uri_component(t)),
        None => project,
    })
}

/// Keeps the serialised envelope within `ENVELOPE_MAX_BYTES` by dropping `data` when needed.
fn cap_size(mut env: Envelope) -> Envelope {
    if env.to_json().len() > webhook_limits::ENVELOPE_MAX_BYTES as usize {
        env.data = Map::from_iter([("truncated".to_string(), Value::Bool(true))]);
    }
    env
}

/// Keys of a `project.restored` row a webhook gets: never `backupPath` (a local server path).
const RESTORED_WEBHOOK_KEYS: [&str; 7] = [
    "at",
    "changes",
    "tasks",
    "subtasks",
    "counts",
    "affectedTasks",
    "affectedTasksTotal",
];

/// `data` of an activity row's envelope: the payload without undo data; a `project.restored` row is cut to its summary
/// (whitelisted keys, `affectedTasks` capped at `RESTORE_AFFECTED_TASKS_MAX`).
pub fn webhook_data(activity_type: &str, payload: &Map<String, Value>) -> Map<String, Value> {
    let data = without_undo_data(payload);
    if activity_type != "project.restored" {
        return data;
    }
    let mut out = Map::new();
    for k in RESTORED_WEBHOOK_KEYS {
        if let Some(v) = data.get(k) {
            out.insert(k.to_string(), v.clone());
        }
    }
    if let Some(Value::Array(a)) = out.get_mut("affectedTasks") {
        a.truncate(RESTORE_AFFECTED_TASKS_MAX);
    }
    out
}

fn title_from(payload: &Map<String, Value>) -> Option<String> {
    payload
        .get("title")
        .and_then(Value::as_str)
        .map(str::to_string)
}

/// Envelope of an activity row: current task / subtask title and status. A deleted task or subtask (in the trash, or
/// purged by now: `None`) keeps its id with its title (the payload title once purged, if any) and `status: null`; a
/// subtask of a trashed task counts as deleted.
pub fn build_envelope(
    row: &Activity,
    project: &IdName,
    public_url: Option<&str>,
    task: Option<&EntityRow>,
    subtask: Option<&EntityRow>,
) -> Envelope {
    let event = event_of(row);
    let mut task_out = None;
    let mut subtask_out = None;
    let mut task_deleted = false;
    if let Some(id) = &row.task_id {
        let fallback = if row.subtask_id.is_some() {
            None
        } else {
            title_from(&row.payload)
        };
        task_deleted = task.is_none_or(|t| t.deleted);
        task_out = Some(match task.filter(|t| !t.deleted) {
            Some(t) => Entity {
                id: id.clone(),
                title: t.title.clone(),
                status: Some(t.status.clone()),
            },
            None => Entity {
                id: id.clone(),
                title: task
                    .map(|t| t.title.clone())
                    .or(fallback)
                    .unwrap_or_else(|| "(deleted task)".into()),
                status: None,
            },
        });
    }
    if let Some(id) = &row.subtask_id {
        subtask_out = Some(match subtask.filter(|s| !s.deleted && !task_deleted) {
            Some(s) => Entity {
                id: id.clone(),
                title: s.title.clone(),
                status: Some(s.status.clone()),
            },
            None => Entity {
                id: id.clone(),
                title: subtask
                    .map(|s| s.title.clone())
                    .or_else(|| title_from(&row.payload))
                    .unwrap_or_else(|| "(deleted subtask)".into()),
                status: None,
            },
        });
    }
    let data = truncate_data(webhook_data(&event, &row.payload));
    cap_size(Envelope {
        event,
        activity_id: Some(row.id.clone()),
        occurred_at: row.created_at.clone(),
        project: project.clone(),
        task: task_out,
        subtask: subtask_out,
        agent: row.agent_id.as_ref().map(|id| IdName {
            id: id.clone(),
            name: row.agent_name.clone().unwrap_or_else(|| id.clone()),
        }),
        data,
        url: ui_url(public_url, &project.id, row.task_id.as_deref()),
    })
}

fn event_of(row: &Activity) -> String {
    serde_json::to_value(row.activity_type)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default()
}

/// Envelope of a "Send test" delivery (`event: 'ping'`).
pub fn ping_envelope(project: &IdName, public_url: Option<&str>, at: &str) -> Envelope {
    Envelope {
        event: "ping".into(),
        activity_id: None,
        occurred_at: at.into(),
        project: project.clone(),
        task: None,
        subtask: None,
        agent: None,
        data: Map::from_iter([("message".to_string(), json!("AWM test"))]),
        url: ui_url(public_url, &project.id, None),
    }
}

/// `counts` of a `project.digest` delivery (`reviewFindings` = the board review's total, 0 without review settings).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct DigestCounts {
    pub closed: i64,
    pub opened: i64,
    pub blocked: i64,
    pub open_questions: i64,
    pub orphaned: i64,
    pub in_review: i64,
    pub overdue: i64,
    pub review_findings: i64,
}

/// What a `project.digest` delivery carries in `data` (the structured report stays behind the REST endpoint).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DigestDeliveryData {
    pub since: String,
    pub until: String,
    pub counts: DigestCounts,
    pub markdown: String,
}

/// Envelope of a `project.digest` delivery; no activity row, no task.
pub fn digest_envelope(
    project: &IdName,
    public_url: Option<&str>,
    at: &str,
    data: &DigestDeliveryData,
) -> Envelope {
    let c = &data.counts;
    let data = json!({
        "since": data.since,
        "until": data.until,
        "counts": {
            "closed": c.closed, "opened": c.opened, "blocked": c.blocked, "openQuestions": c.open_questions,
            "orphaned": c.orphaned, "inReview": c.in_review, "overdue": c.overdue,
            "reviewFindings": c.review_findings,
        },
        "markdown": data.markdown,
    });
    cap_size(Envelope {
        event: "project.digest".into(),
        activity_id: None,
        occurred_at: at.into(),
        project: project.clone(),
        task: None,
        subtask: None,
        agent: None,
        data: data.as_object().cloned().unwrap_or_default(),
        url: ui_url(public_url, &project.id, None),
    })
}

/// The routed notification of `notificationEnvelope` (the fields of `NotificationEvent` and `Recipient` it reads).
#[derive(Debug, Clone, Default)]
pub struct NotificationInput {
    pub task_id: Option<String>,
    pub subtask_id: Option<String>,
    /// The activity row behind it (None for other producers).
    pub activity_id: Option<String>,
    pub actor_agent_id: Option<String>,
    pub actor_agent_name: Option<String>,
    pub kind: String,
    pub title: String,
    pub body: String,
    pub recipient_user_id: String,
    pub recipient_user_name: String,
    pub reason: String,
}

/// Envelope of a `notification` delivery to a personal webhook: the routed notification for its recipient. An unknown
/// task / subtask (`None`) is left out; a trashed one keeps its title with `status: null`.
pub fn notification_envelope(
    project: &IdName,
    public_url: Option<&str>,
    at: &str,
    n: &NotificationInput,
    task: Option<&EntityRow>,
    subtask: Option<&EntityRow>,
) -> Envelope {
    let entity = |id: &Option<String>, row: Option<&EntityRow>| {
        let (id, row) = (id.as_ref()?, row?);
        Some(Entity {
            id: id.clone(),
            title: row.title.clone(),
            status: (!row.deleted).then(|| row.status.clone()),
        })
    };
    let data = json!({
        "kind": n.kind,
        "title": n.title,
        "body": n.body,
        "reason": n.reason,
        "recipient": {"id": n.recipient_user_id, "name": n.recipient_user_name},
    });
    cap_size(Envelope {
        event: "notification".into(),
        activity_id: n.activity_id.clone(),
        occurred_at: at.into(),
        project: project.clone(),
        task: entity(&n.task_id, task),
        subtask: entity(&n.subtask_id, subtask),
        agent: n.actor_agent_id.as_ref().map(|id| IdName {
            id: id.clone(),
            name: n.actor_agent_name.clone().unwrap_or_else(|| id.clone()),
        }),
        data: truncate_data(data.as_object().cloned().unwrap_or_default()),
        url: ui_url(public_url, &project.id, n.task_id.as_deref()),
    })
}
