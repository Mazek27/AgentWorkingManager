//! `task.changed` helpers and event de-duplication (`services/task-events.ts` and the batch loop of
//! `createContext` in `services/context.ts`).

use awm_db::Tx;
use awm_db::repo;
use awm_shared::model_a::Status;
use awm_shared::model_d::{ServerEvent, ServerEventType};
use serde_json::Value;
use std::collections::HashMap;

use crate::errors::AwmError;

/// The task's status (trashed rows included); `None` for a missing row. One primary-key select.
pub async fn task_status_of(
    tx: &mut Tx<ServerEvent>,
    task_id: &str,
) -> Result<Option<Status>, AwmError> {
    let s = repo::tasks::status_of(tx.conn(), task_id).await?;
    Ok(s.and_then(|s| serde_json::from_value(Value::String(s)).ok()))
}

/// Queues `task.changed` for one task with its status (CONTRACT "Events": the web refetches only the Board columns
/// of `status` and `from`). `status` `None` = read from the row (none when the row is gone, the event is then
/// "unknown"); `from` = the status before, sent only when it differs. Every service that emits a task-scoped
/// `task.changed` goes through this, so the event carries the status after the change.
pub async fn emit_task_changed(
    tx: &mut Tx<ServerEvent>,
    project_id: &str,
    task_id: &str,
    status: Option<Status>,
    from: Option<Status>,
) -> Result<(), AwmError> {
    let current = match status {
        Some(s) => Some(s),
        None => task_status_of(tx, task_id).await?,
    };
    let mut e = ServerEvent::new(ServerEventType::TaskChanged, project_id);
    e.task_id = Some(task_id.to_string());
    e.status = current;
    e.from = current.and(from).filter(|f| Some(*f) != current);
    tx.emit(e);
    Ok(())
}

/// Merges two `task.changed` events of the same task queued in one transaction (`later` queued after `earlier`): the
/// merged event has the latest status and, as `from`, the status before the first move (the first one's `from`, else
/// its `status` when that differs from the latest, else the later one's `from`), so the columns the task left and
/// entered both refetch. Either one without `status` (unknown) makes the merged one unknown too. Intermediate
/// statuses inside the transaction were never visible, so they need no refetch.
pub fn merge_task_changed(earlier: &ServerEvent, later: &ServerEvent) -> ServerEvent {
    let mut merged = earlier.clone();
    let (Some(e_status), Some(l_status)) = (earlier.status, later.status) else {
        merged.status = None;
        merged.from = None;
        return merged;
    };
    // `earlier` without `from` may already carry the new status (queued before the status-change event): then the
    // status before is the later one's `from`.
    let before = earlier.from.or(if e_status != l_status {
        Some(e_status)
    } else {
        later.from
    });
    merged.status = Some(l_status);
    merged.from = before.filter(|b| *b != l_status);
    merged
}

/// Dedupe key within one transaction; events with an activity hint are never merged (the key has its row id), nor are
/// `webhook.changed` events of different webhooks, `notification.changed` events of different users, `lease.changed`
/// events of different lease names or `device.changed` events of different devices. `status` / `from` of
/// `task.changed` are not in the key: duplicates of one task merge them ([`merge_task_changed`]).
fn event_key(e: &ServerEvent) -> String {
    let t = serde_json::to_value(e.r#type).ok();
    let f = |o: &Option<String>| o.clone().unwrap_or_default();
    format!(
        "{}|{}|{}|{}|{}|{}|{}|{}|{}|{}",
        t.as_ref().and_then(Value::as_str).unwrap_or_default(),
        e.project_id,
        f(&e.task_id),
        f(&e.subtask_id),
        f(&e.question_id),
        f(&e.webhook_id),
        f(&e.user_id),
        f(&e.name),
        f(&e.device_id),
        e.activity
            .as_ref()
            .map(|a| a.id.as_str())
            .unwrap_or_default(),
    )
}

/// The events of one committed transaction as published: duplicates keep the first one's place, `task.changed` of one
/// task merge their status / from instead.
pub fn dedupe_events(pending: Vec<ServerEvent>) -> Vec<ServerEvent> {
    let mut index: HashMap<String, usize> = HashMap::new();
    let mut batch: Vec<ServerEvent> = Vec::new();
    for e in pending {
        let key = event_key(&e);
        match index.get(&key) {
            None => {
                index.insert(key, batch.len());
                batch.push(e);
            }
            Some(&at) if e.r#type == ServerEventType::TaskChanged && e.task_id.is_some() => {
                batch[at] = merge_task_changed(&batch[at], &e);
            }
            Some(_) => {}
        }
    }
    batch
}

#[cfg(test)]
mod tests {
    use super::*;
    use Status::*;

    fn ev(status: Option<Status>, from: Option<Status>) -> ServerEvent {
        let mut e = ServerEvent::new(ServerEventType::TaskChanged, "p1");
        e.task_id = Some("t1".into());
        e.status = status;
        e.from = from;
        e
    }

    // Ported from task-events.test.ts "mergeTaskChanged".
    #[test]
    fn keeps_the_latest_status_and_the_status_before_the_first_move() {
        assert_eq!(
            merge_task_changed(&ev(Some(Todo), None), &ev(Some(InProgress), Some(Todo))),
            ev(Some(InProgress), Some(Todo))
        );
        assert_eq!(
            merge_task_changed(
                &ev(Some(InProgress), Some(Todo)),
                &ev(Some(Done), Some(InProgress))
            ),
            ev(Some(Done), Some(Todo))
        );
        assert_eq!(
            merge_task_changed(
                &ev(Some(InProgress), Some(Todo)),
                &ev(Some(InProgress), None)
            ),
            ev(Some(InProgress), Some(Todo))
        );
    }

    #[test]
    fn takes_the_later_from_when_the_earlier_one_already_carried_the_new_status() {
        assert_eq!(
            merge_task_changed(&ev(Some(Done), None), &ev(Some(Done), Some(InProgress))),
            ev(Some(Done), Some(InProgress))
        );
    }

    #[test]
    fn drops_from_when_the_task_ends_where_it_started() {
        assert_eq!(
            merge_task_changed(&ev(Some(Done), Some(Todo)), &ev(Some(Todo), Some(Done))),
            ev(Some(Todo), None)
        );
    }

    #[test]
    fn is_unknown_when_either_one_is_unknown() {
        assert_eq!(
            merge_task_changed(&ev(None, None), &ev(Some(Done), Some(Todo))),
            ev(None, None)
        );
        assert_eq!(
            merge_task_changed(&ev(Some(Done), Some(Todo)), &ev(None, None)),
            ev(None, None)
        );
    }

    // Ported from task-events.test.ts "the context merges task.changed of one task queued in one transaction".
    #[test]
    fn dedupe_merges_task_changed_and_keeps_the_first_place() {
        let agent = ServerEvent::new(ServerEventType::AgentChanged, "p1");
        let mut t2 = ev(None, None);
        t2.task_id = Some("t2".into());
        let out = dedupe_events(vec![
            ev(Some(Todo), None),
            agent.clone(),
            ev(Some(InProgress), Some(Todo)),
            t2.clone(),
            agent.clone(),
        ]);
        assert_eq!(out, vec![ev(Some(InProgress), Some(Todo)), agent, t2]);
    }

    #[test]
    fn dedupe_keeps_events_of_different_webhooks_and_activity_ids() {
        let mut a = ServerEvent::new(ServerEventType::WebhookChanged, "p1");
        a.webhook_id = Some("w1".into());
        let mut b = a.clone();
        b.webhook_id = Some("w2".into());
        assert_eq!(
            dedupe_events(vec![a.clone(), b.clone(), a.clone()]),
            vec![a, b]
        );
    }
}
