//! Which approved task a slot takes next, and the claim (`worker/pick.ts`, CONTRACT "Claiming"). The list comes from
//! `GET /api/projects/:pid/tasks?label=<marker>&status=todo,in_progress`; the server re-checks every rule on claim.

use super::api::{WorkerApi, http_status};
use crate::client::CliError;
use awm_shared::model_a::{PRIORITIES, Status, TaskWithCounts};
use awm_shared::model_b::ClaimTaskResult;
use chrono::{DateTime, Utc};
use std::collections::HashSet;

/// Why a task is a candidate for the agent (shown by `--dry-run`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CandidateReason {
    Mine,
    Orphaned,
    Unassigned,
}

impl CandidateReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Mine => "mine",
            Self::Orphaned => "orphaned",
            Self::Unassigned => "unassigned",
        }
    }
}

/// None = not for this agent now. A task with an open question waits for its answer: a run could only ask again.
pub fn candidate_reason(task: &TaskWithCounts, mine: &HashSet<String>) -> Option<CandidateReason> {
    takeable(task, mine).filter(|_| task.open_questions == 0)
}

/// The refs of the tasks that only an open question keeps from being candidates.
pub fn waiting_for_answer(tasks: &[TaskWithCounts], mine: &HashSet<String>) -> Vec<String> {
    tasks
        .iter()
        .filter(|t| t.open_questions > 0 && takeable(t, mine).is_some())
        .map(|t| t.key.clone().unwrap_or_else(|| t.id.clone()))
        .collect()
}

fn takeable(task: &TaskWithCounts, mine: &HashSet<String>) -> Option<CandidateReason> {
    if !matches!(task.status, Status::Todo | Status::InProgress)
        || !task.is_ready
        || task.archived_at.is_some()
        || task.deleted_at.is_some()
    {
        return None;
    }
    match &task.assigned_agent_id {
        None => Some(CandidateReason::Unassigned),
        Some(a) if mine.contains(a) => Some(CandidateReason::Mine),
        Some(_) if task.orphaned && !parked(task) => Some(CandidateReason::Orphaned),
        Some(_) => None,
    }
}

/// A park with a deadline still ahead: the wait may still be running, so a run must not start again (as `autoResume`).
// shortcut: any agent's park counts (autoResume: the assignee's agent tree only, which the list does not carry);
// fetch the agents' parents if an unrelated park ever holds a task back.
fn parked(task: &TaskWithCounts) -> bool {
    task.parked.iter().flatten().any(|p| {
        DateTime::parse_from_rfc3339(&p.deadline).is_ok_and(|deadline| deadline > Utc::now())
    })
}

/// Tasks the agent may take, best first: its own (a send-back from review, or a run interrupted earlier), then by
/// priority (`p0` first), then board position. Keeps only ready `todo` / `in_progress` tasks that are unassigned,
/// the agent's own or orphaned (held by a stale agent, not parked); `in_review`, `blocked` and `done` never qualify.
/// `mine` may hold several ids (`--dry-run` lists for every slot of this host).
pub fn pick_candidates(tasks: &[TaskWithCounts], mine: &HashSet<String>) -> Vec<TaskWithCounts> {
    let rank = |t: &TaskWithCounts| {
        usize::from(
            !t.assigned_agent_id
                .as_ref()
                .is_some_and(|a| mine.contains(a)),
        )
    };
    let prio = |t: &TaskWithCounts| {
        let p = serde_json::to_value(t.priority).ok();
        PRIORITIES
            .iter()
            .position(|s| p.as_ref().and_then(|v| v.as_str()) == Some(s))
            .unwrap_or(PRIORITIES.len())
    };
    let mut out: Vec<TaskWithCounts> = tasks
        .iter()
        .filter(|t| candidate_reason(t, mine).is_some())
        .cloned()
        .collect();
    out.sort_by(|a, b| {
        rank(a)
            .cmp(&rank(b))
            .then(prio(a).cmp(&prio(b)))
            .then(a.position.cmp(&b.position))
            .then(a.created_at.cmp(&b.created_at))
    });
    out
}

#[derive(Debug)]
pub struct ClaimOutcome {
    pub task: ClaimTaskResult,
    /// The claimed task was held by a stale agent (candidate reason 'orphaned'): the session starts with recovery.
    pub recover: bool,
    /// Candidates skipped because the claim conflicted (409) or the task vanished (404): (task id, reason).
    #[allow(dead_code)]
    // the loop logs them through `claim_next`'s callback; kept for callers and tests
    pub skipped: Vec<(String, String)>,
}

/// The one call of [`WorkerApi`] that `claim_next` needs (so tests can fake it).
#[allow(async_fn_in_trait)]
pub trait Claimer {
    async fn claim(&self, agent_id: &str, task_id: &str) -> Result<ClaimTaskResult, CliError>;
}

impl Claimer for WorkerApi {
    async fn claim(&self, agent_id: &str, task_id: &str) -> Result<ClaimTaskResult, CliError> {
        WorkerApi::claim(self, agent_id, task_id).await
    }
}

/// Claims the first candidate that the server accepts. 409 (held by a live agent, in review, waiting on
/// dependencies, the agent paused / stopping) and 404 (deleted meanwhile) move on to the next one; other errors are
/// returned. `Ok(None)` when none could be claimed.
pub async fn claim_next<C: Claimer>(
    api: &C,
    agent_id: &str,
    candidates: &[TaskWithCounts],
    log: &dyn Fn(&str),
) -> Result<Option<ClaimOutcome>, CliError> {
    let me = HashSet::from([agent_id.to_string()]);
    let mut skipped = Vec::new();
    for c in candidates {
        match api.claim(agent_id, &c.id).await {
            Ok(task) => {
                return Ok(Some(ClaimOutcome {
                    task,
                    skipped,
                    recover: candidate_reason(c, &me) == Some(CandidateReason::Orphaned),
                }));
            }
            Err(err) => {
                let status = http_status(&err);
                if status != Some(409) && status != Some(404) {
                    return Err(err);
                }
                log(&format!(
                    "claim {} skipped: {}",
                    c.key.as_deref().unwrap_or(&c.id),
                    err.message
                ));
                skipped.push((c.id.clone(), err.message));
            }
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};
    use std::cell::RefCell;
    use std::sync::atomic::{AtomicI64, Ordering};

    static SEQ: AtomicI64 = AtomicI64::new(0);

    fn task(id: &str, over: Value) -> TaskWithCounts {
        let seq = SEQ.fetch_add(1, Ordering::SeqCst) + 1;
        let mut v = json!({
            "id": id, "projectId": "p", "title": id, "description": null, "status": "todo",
            "assignedAgentId": null, "position": seq,
            "createdAt": format!("2026-01-01T00:00:{seq:02}.000Z"), "updatedAt": "2026-01-01T00:00:00.000Z",
            "dodCheck": null, "archivedAt": null, "externalRef": null, "deletedAt": null, "milestoneId": null,
            "priority": "p2", "estimate": null, "gateCheck": null, "parentId": null, "dueDate": null,
            "sprintId": null, "hasNotes": false, "subtaskCounts": {"total":0,"todo":0,"in_progress":0,"done":0,"blocked":0},
            "assignedAgent": null, "blockedBy": [], "isReady": true, "orphaned": false, "openQuestions": 0,
            "prCount": 0, "labels": [], "actualMinutes": null,
            "criteriaCounts": {"total":0,"done":0}, "childCounts": {"total":0,"done":0},
        });
        for (k, val) in over.as_object().unwrap() {
            v[k] = val.clone();
        }
        serde_json::from_value(v).expect("task json")
    }

    fn me() -> HashSet<String> {
        HashSet::from(["me".to_string()])
    }

    fn ids(v: &[TaskWithCounts]) -> Vec<&str> {
        v.iter().map(|t| t.id.as_str()).collect()
    }

    #[test]
    fn keeps_ready_todo_in_progress_tasks_that_are_unassigned_mine_or_orphaned() {
        let tasks = vec![
            task("free", json!({})),
            task(
                "mine",
                json!({"status": "in_progress", "assignedAgentId": "me"}),
            ),
            task(
                "orphan",
                json!({"status": "in_progress", "assignedAgentId": "dead", "orphaned": true}),
            ),
            task(
                "held",
                json!({"status": "in_progress", "assignedAgentId": "other"}),
            ),
            task("notready", json!({"isReady": false})),
            task(
                "review",
                json!({"status": "in_review", "assignedAgentId": "me"}),
            ),
            task("blocked", json!({"status": "blocked"})),
            task("done", json!({"status": "done"})),
            task(
                "archived",
                json!({"archivedAt": "2026-01-02T00:00:00.000Z"}),
            ),
        ];
        assert_eq!(
            ids(&pick_candidates(&tasks, &me())),
            ["mine", "free", "orphan"]
        );
    }

    #[test]
    fn a_task_with_an_open_question_is_no_candidate_until_it_is_answered() {
        let tasks = vec![
            task("asked", json!({"openQuestions": 1})),
            task("answered", json!({"openQuestions": 0})),
            task("other", json!({"openQuestions": 1, "status": "blocked"})),
        ];
        assert_eq!(ids(&pick_candidates(&tasks, &me())), ["answered"]);
        assert_eq!(waiting_for_answer(&tasks, &me()), ["asked"]);
    }

    #[test]
    fn skips_an_orphaned_task_that_is_parked_until_its_deadline() {
        let orphan = |id: &str, deadline: &str| {
            let park = json!({"agentId": "dead", "agentName": "dead", "subtaskId": null, "kind": "command",
                "target": "t", "since": "2026-01-01T00:00:00Z", "deadline": deadline, "wakeClaimedAt": null});
            task(
                id,
                json!({"status": "in_progress", "assignedAgentId": "dead", "orphaned": true, "parked": [park]}),
            )
        };
        let tasks = vec![
            orphan("running", "2999-01-01T00:00:00Z"),
            orphan("overdue", "2026-01-01T00:00:00Z"),
        ];
        assert_eq!(ids(&pick_candidates(&tasks, &me())), ["overdue"]);
        // The holder's own task stays a candidate (a send-back from review keeps the record).
        let own = HashSet::from(["dead".to_string()]);
        assert_eq!(ids(&pick_candidates(&tasks, &own)), ["running", "overdue"]);
    }

    #[test]
    fn orders_mine_first_then_priority_then_position() {
        let tasks = vec![
            task("p2-early", json!({"priority": "p2", "position": 1})),
            task("p0", json!({"priority": "p0", "position": 9})),
            task("p2-late", json!({"priority": "p2", "position": 5})),
            task(
                "mine-p3",
                json!({"priority": "p3", "position": 99, "assignedAgentId": "me", "status": "in_progress"}),
            ),
            task("p1", json!({"priority": "p1", "position": 3})),
        ];
        assert_eq!(
            ids(&pick_candidates(&tasks, &me())),
            ["mine-p3", "p0", "p1", "p2-early", "p2-late"]
        );
    }

    #[test]
    fn treats_every_id_of_the_set_as_mine() {
        let tasks = vec![
            task(
                "a",
                json!({"assignedAgentId": "slot1", "status": "in_progress"}),
            ),
            task(
                "b",
                json!({"assignedAgentId": "slot2", "status": "in_progress"}),
            ),
        ];
        let both = HashSet::from(["slot1".to_string(), "slot2".to_string()]);
        assert_eq!(ids(&pick_candidates(&tasks, &both)), ["a", "b"]);
        assert_eq!(
            candidate_reason(&tasks[1], &HashSet::from(["slot2".to_string()])),
            Some(CandidateReason::Mine)
        );
        assert_eq!(
            candidate_reason(&tasks[1], &HashSet::from(["slot1".to_string()])),
            None
        );
    }

    /// Fake claimer: id -> error (status, message), else success; records the calls.
    struct Fake {
        errors: Vec<(&'static str, CliError)>,
        calls: RefCell<Vec<(String, String)>>,
    }

    impl Claimer for Fake {
        async fn claim(&self, agent_id: &str, task_id: &str) -> Result<ClaimTaskResult, CliError> {
            self.calls
                .borrow_mut()
                .push((agent_id.into(), task_id.into()));
            if let Some((_, e)) = self.errors.iter().find(|(id, _)| *id == task_id) {
                return Err(e.clone());
            }
            let t = task(task_id, json!({}));
            let mut v = serde_json::to_value(&t).unwrap();
            for k in ["notes", "summary", "effort", "actualSource"] {
                v[k] = json!(null);
            }
            for k in ["noteEntriesTotal", "commentsTotal"] {
                v[k] = json!(0);
            }
            v["subtaskActualMinutes"] = json!({});
            for k in [
                "files",
                "commits",
                "prs",
                "subtasks",
                "criteria",
                "activity",
                "blockedByTasks",
                "blocks",
                "relations",
                "questions",
                "noteEntries",
                "comments",
                "documents",
                "ancestors",
                "children",
            ] {
                v[k] = json!([]);
            }
            Ok(serde_json::from_value(v).unwrap_or_else(|e| panic!("claim json: {e}")))
        }
    }

    fn http(msg: &str, status: u16) -> CliError {
        CliError {
            message: msg.into(),
            exit_code: 1,
            status: Some(status),
        }
    }

    fn fake(errors: Vec<(&'static str, CliError)>) -> Fake {
        Fake {
            errors,
            calls: RefCell::default(),
        }
    }

    #[tokio::test]
    async fn claim_moves_on_after_409_or_404_and_returns_the_first_claimed_task() {
        let api = fake(vec![
            ("a", http("Task is held by x", 409)),
            ("b", http("Task not found", 404)),
        ]);
        let logs = RefCell::new(Vec::<String>::new());
        let cands = [
            task("a", json!({})),
            task("b", json!({})),
            task("c", json!({})),
        ];
        let res = claim_next(&api, "me", &cands, &|l| {
            logs.borrow_mut().push(l.to_string())
        })
        .await
        .unwrap()
        .unwrap();
        assert_eq!(res.task.detail.task.id, "c");
        assert_eq!(
            res.skipped.iter().map(|s| s.0.as_str()).collect::<Vec<_>>(),
            ["a", "b"]
        );
        assert_eq!(api.calls.borrow().len(), 3);
        assert_eq!(api.calls.borrow()[0], ("me".to_string(), "a".to_string()));
        assert!(logs.borrow()[0].contains("Task is held by x"));
    }

    #[tokio::test]
    async fn claim_flags_recover_for_an_orphaned_pick_only() {
        let api = fake(vec![]);
        let log = |_: &str| {};
        let orphan = task("o", json!({"assignedAgentId": "stale", "orphaned": true}));
        assert!(
            claim_next(&api, "me", &[orphan], &log)
                .await
                .unwrap()
                .unwrap()
                .recover
        );
        let free = task("u", json!({}));
        assert!(
            !claim_next(&api, "me", &[free], &log)
                .await
                .unwrap()
                .unwrap()
                .recover
        );
        let own = task("m", json!({"assignedAgentId": "me"}));
        assert!(
            !claim_next(&api, "me", &[own], &log)
                .await
                .unwrap()
                .unwrap()
                .recover
        );
    }

    #[tokio::test]
    async fn claim_returns_none_when_nothing_could_be_claimed() {
        let api = fake(vec![("a", http("Agent worker-h-1 is paused", 409))]);
        let log = |_: &str| {};
        assert!(
            claim_next(&api, "me", &[task("a", json!({}))], &log)
                .await
                .unwrap()
                .is_none()
        );
        assert!(claim_next(&api, "me", &[], &log).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn claim_returns_other_errors() {
        let api = fake(vec![("a", CliError::usage("AWM server not reachable"))]);
        let err = claim_next(&api, "me", &[task("a", json!({}))], &|_| {})
            .await
            .unwrap_err();
        assert!(err.message.contains("not reachable"));
    }
}
