//! Ported from `gates.test.ts` ("formatGateNote ...", "gate check recording", "formatReviewNote", "review recording"):
//! the service-level part. Schema / helper cases (`DEFAULT_PROJECT_GATES`, `staleCommandGates`, `reviewState`, ...)
//! belong to `awm-shared`; REST status codes belong to the route ticket.

use super::*;
use crate::events::EventBus;
use crate::services::agents::{AgentsService, RegisterOptions};
use crate::services::note_entries::NoteEntriesService;
use crate::services::projects::{ProjectsService, UpdateOpts};
use crate::services::tasks::{CreateOpts, TasksService};
use awm_db::Db;
use awm_shared::model_a::{Agent, Project};
use awm_shared::model_c::ListNoteEntriesQuery;
use awm_shared::model_d::ServerEventType;
use std::sync::Mutex;

const SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

struct Fx {
    svc: Arc<GatesService>,
    services: Arc<Services>,
    ctx: ServiceContext,
    events: Arc<Mutex<Vec<ServerEvent>>>,
    project: Project,
    task: String,
}

async fn fx() -> Fx {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    db.migrate().await.unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    let services = Services::new(ctx.clone()).start();
    let project = services
        .get::<ProjectsService>()
        .create(
            serde_json::from_value(json!({"name": "demo"})).unwrap(),
            &Actor::default(),
        )
        .await
        .unwrap();
    let task = services
        .get::<TasksService>()
        .create(
            serde_json::from_value(json!({"projectId": project.id, "title": "Gated"})).unwrap(),
            &Actor::default(),
            CreateOpts::default(),
        )
        .await
        .unwrap()
        .task
        .id;
    events.lock().unwrap().clear();
    Fx {
        svc: services.get::<GatesService>(),
        services,
        ctx,
        events,
        project,
        task,
    }
}

fn gate_input(over: Value) -> RecordGateCheckInput {
    let mut v = json!({
        "step": "push", "sha": SHA, "base": "origin/main", "dirty": false, "mode": "warn",
        "results": [
            {"gate": "size", "status": "pass", "detail": "3 files, 40 lines"},
            {"gate": "test", "status": "fail", "detail": "exit 1"},
        ],
        "outputs": {"test": "FAIL src/a.test.ts"},
    });
    v.as_object_mut()
        .unwrap()
        .extend(over.as_object().unwrap().clone());
    serde_json::from_value(v).unwrap()
}

fn review_input(over: Value) -> ReviewRecordInput {
    let mut v = json!({
        "sha": SHA, "dirty": false, "verdict": "pass", "focus": "security", "model": "opus", "level": "high",
        "counts": {"confirmed": 1, "uncertain": 2, "rejected": 3, "filed": 1}, "maxSeverity": "low",
    });
    v.as_object_mut()
        .unwrap()
        .extend(over.as_object().unwrap().clone());
    serde_json::from_value(v).unwrap()
}

impl Fx {
    async fn stored(&self) -> Option<String> {
        awm_db::query_scalar("SELECT gate_check::text FROM tasks WHERE id = ?")
            .bind(&self.task)
            .fetch_one(self.ctx.db.pool())
            .await
            .unwrap()
    }

    async fn updated_at(&self) -> String {
        awm_db::query_scalar("SELECT updated_at FROM tasks WHERE id = ?")
            .bind(&self.task)
            .fetch_one(self.ctx.db.pool())
            .await
            .unwrap()
    }

    async fn notes(&self, subtask: Option<&str>) -> Vec<(String, String)> {
        let q: ListNoteEntriesQuery =
            serde_json::from_value(subtask.map_or(json!({}), |s| json!({"subtaskId": s}))).unwrap();
        self.services
            .get::<NoteEntriesService>()
            .list(&self.task, &q)
            .await
            .unwrap()
            .entries
            .into_iter()
            .map(|e| (e.id, e.body))
            .collect()
    }

    async fn acts(&self, ty: ActivityType) -> Vec<awm_shared::model_a::Activity> {
        self.services
            .get::<ActivityService>()
            .list_for_project(&self.project.id, 50, None)
            .await
            .unwrap()
            .into_iter()
            .filter(|a| a.activity_type == ty)
            .collect()
    }

    async fn agent(&self) -> Agent {
        self.services
            .get::<AgentsService>()
            .register(
                serde_json::from_value(json!({"name": "rev", "project": "demo"})).unwrap(),
                RegisterOptions::default(),
            )
            .await
            .unwrap()
            .agent
    }
}

fn check_of(over: Value) -> GateCheck {
    let mut v = json!({"checkedAt": "t", "step": "push", "sha": SHA, "base": "origin/main", "dirty": false,
        "mode": "warn", "ok": true, "results": []});
    v.as_object_mut()
        .unwrap()
        .extend(over.as_object().unwrap().clone());
    serde_json::from_value(v).unwrap()
}

fn outputs(v: Value) -> BTreeMap<String, String> {
    serde_json::from_value(v).unwrap()
}

// Ported from gates.test.ts "formatGateNote: summary line, one line per result, fenced tails of failing outputs only"
#[test]
fn format_gate_note_lines_and_fenced_failing_tails() {
    let check = check_of(json!({
        "dirty": true, "mode": "block",
        "results": [
            {"gate": "size", "status": "pass", "detail": "120 lines, 4 files"},
            {"gate": "build", "status": "fail", "detail": "exit 2 in 12 s"},
            {"gate": "test", "status": "skip", "detail": "build failed"},
        ],
    }));
    let note = format_gate_note(
        &check,
        Some(&outputs(
            json!({"build": "error TS2322\n```x```\n", "size": "ignored (passed)"}),
        )),
    );
    assert_eq!(
        note,
        [
            "gates: 1 passed, 1 failed, 1 skipped — HEAD aaaaaaa vs origin/main (push, mode block), uncommitted changes",
            "",
            "- ok size: 120 lines, 4 files",
            "- FAIL build: exit 2 in 12 s",
            "- skip test: build failed",
            "",
            "build output:",
            "",
            "````",
            "error TS2322\n```x```",
            "````",
        ]
        .join("\n")
    );
    let clean = check_of(
        json!({"mode": "block", "results": [{"gate": "size", "status": "pass", "detail": "ok"}]}),
    );
    assert_eq!(
        format_gate_note(&clean, None).lines().next().unwrap(),
        "gates: 1 passed, 0 failed — HEAD aaaaaaa vs origin/main (push, mode block)"
    );
}

// Ported from gates.test.ts "formatGateNote caps the output tails at 6000 chars in total, keeping the end"
#[test]
fn format_gate_note_caps_the_tails_keeping_the_end() {
    let fail = |g: &str| json!({"gate": g, "status": "fail", "detail": "exit 1"});
    let check = check_of(
        json!({"step": "manual", "base": "main", "results": [fail("build"), fail("test")]}),
    );
    let note = format_gate_note(
        &check,
        Some(&outputs(json!({
            "build": format!("{}END1", "x".repeat(5000)),
            "test": format!("{}END2", "y".repeat(5000)),
        }))),
    );
    assert!(note.contains("END1") && note.contains("END2") && note.contains('…'));
    let total: usize = note
        .lines()
        .filter(|l| l.starts_with(['x', 'y', '…']))
        .map(|l| l.encode_utf16().count())
        .sum();
    assert_eq!(total, 6000);
}

// Ported from gates.test.ts "formatReviewNote"
#[test]
fn format_review_note_lines() {
    let mut r = ReviewRecord {
        reviewed_at: "2026-10-13T10:00:00.000Z".into(),
        sha: SHA.into(),
        dirty: false,
        verdict: serde_json::from_value(json!("pass")).unwrap(),
        focus: serde_json::from_value(json!("security")).unwrap(),
        model: serde_json::from_value(json!("opus")).unwrap(),
        level: serde_json::from_value(json!("high")).unwrap(),
        counts: serde_json::from_value(
            json!({"confirmed": 1, "uncertain": 2, "rejected": 3, "filed": 1}),
        )
        .unwrap(),
        max_severity: serde_json::from_value(json!("low")).unwrap(),
        agent_id: None,
    };
    assert_eq!(
        format_review_note(&r),
        [
            "review: pass — HEAD aaaaaaa (security focus, opus, level high)",
            "",
            "- 1 confirmed (1 filed as review: subtasks), 2 uncertain, 3 rejected",
            "- highest confirmed severity: low",
        ]
        .join("\n")
    );
    r.verdict = serde_json::from_value(json!("fail")).unwrap();
    r.dirty = true;
    assert_eq!(
        format_review_note(&r).lines().next().unwrap(),
        "review: FAIL — HEAD aaaaaaa (security focus, opus, level high), uncommitted changes"
    );
}

// Ported from gates.test.ts "gate check recording" > "records: stored on the task, note entry, activity row; ok is
// computed by the server"
#[tokio::test]
async fn record_check_stores_notes_and_records_the_activity() {
    let f = fx().await;
    let before = f.updated_at().await;
    let res = f
        .svc
        .record_check(&f.task, gate_input(json!({})), &Actor::default())
        .await
        .unwrap();
    assert!(!res.unchanged && !res.gate_check.ok);
    let entry_id = res.note_entry_id.clone().unwrap();
    // The stored text is the Node JSON.stringify order: input keys, ok, checkedAt.
    let raw = f.stored().await.unwrap();
    crate::assert_stored_eq!(
        raw,
        format!(
            r#"{{"step":"push","sha":"{SHA}","base":"origin/main","dirty":false,"mode":"warn","results":[{{"gate":"size","status":"pass","detail":"3 files, 40 lines"}},{{"gate":"test","status":"fail","detail":"exit 1"}}],"ok":false,"checkedAt":"{}"}}"#,
            res.gate_check.checked_at
        )
    );
    assert_eq!(f.updated_at().await, before);
    let notes = f.notes(None).await;
    let body = &notes.iter().find(|(id, _)| *id == entry_id).unwrap().1;
    assert!(
        body.contains("gates: 1 passed, 1 failed — HEAD aaaaaaa vs origin/main (push, mode warn)")
    );
    assert!(body.contains("FAIL src/a.test.ts"));
    let acts = f.acts(ActivityType::TaskGateChecked).await;
    crate::assert_stored_eq!(
        serde_json::to_string(&acts[0].payload).unwrap(),
        r#"{"ok":false,"step":"push","sha":"aaaaaaa","base":"origin/main","failed":["test"]}"#
    );
    assert_eq!(acts[0].task_id.as_deref(), Some(f.task.as_str()));
    let mut want = ServerEvent::new(ServerEventType::TaskChanged, &f.project.id);
    want.task_id = Some(f.task.clone());
    want.status = Some(awm_shared::model_a::Status::Todo);
    assert!(f.events.lock().unwrap().contains(&want));
}

// Ported from gates.test.ts "an identical repeat is a no-op; a changed result, sha or dirty flag records again"
#[tokio::test]
async fn record_check_identical_repeat_is_a_noop_and_changes_record_again() {
    let f = fx().await;
    let a = Actor::default();
    let first = f
        .svc
        .record_check(&f.task, gate_input(json!({})), &a)
        .await
        .unwrap();
    let again = f
        .svc
        .record_check(&f.task, gate_input(json!({"outputs": null})), &a)
        .await
        .unwrap();
    assert!(again.unchanged && again.note_entry_id.is_none());
    assert_eq!(again.gate_check.checked_at, first.gate_check.checked_at);
    assert_eq!(f.notes(None).await.len(), 1);
    assert_eq!(f.acts(ActivityType::TaskGateChecked).await.len(), 1);

    let commands = json!({"build": null, "test": "pnpm test"});
    let results = json!([{"gate": "size", "status": "pass", "detail": "3 files, 40 lines"}]);
    for over in [
        json!({"sha": "b".repeat(40)}),
        json!({"dirty": true}),
        json!({"results": results}),
        json!({"commands": commands}),
        json!({"commands": {"build": null, "test": "pnpm test:all"}}),
    ] {
        let r = f
            .svc
            .record_check(&f.task, gate_input(over), &a)
            .await
            .unwrap();
        assert!(!r.unchanged);
        assert_ne!(r.note_entry_id, first.note_entry_id);
    }
    let last: Value = serde_json::from_str(&f.stored().await.unwrap()).unwrap();
    assert_eq!(
        last["commands"],
        json!({"build": null, "test": "pnpm test:all"})
    );
}

// Ported from gates.test.ts "puts the note on a subtask; 404 for an unknown subtask, an unknown or a deleted task"
#[tokio::test]
async fn record_check_puts_the_note_on_a_subtask_and_rejects_unknowns() {
    let f = fx().await;
    let a = Actor::default();
    let sub = f
        .services
        .get::<crate::services::subtasks::SubtasksService>()
        .add(
            &f.task,
            serde_json::from_value(json!({"titles": ["Step"]})).unwrap(),
            &a,
        )
        .await
        .unwrap()
        .remove(0);
    let ok = f
        .svc
        .record_check(&f.task, gate_input(json!({"subtaskId": sub.id})), &a)
        .await
        .unwrap();
    let on_sub: Vec<String> = f
        .notes(Some(&sub.id))
        .await
        .into_iter()
        .map(|(id, _)| id)
        .collect();
    assert_eq!(on_sub, vec![ok.note_entry_id.unwrap()]);
    let act = &f.acts(ActivityType::TaskGateChecked).await[0];
    assert_eq!(act.subtask_id.as_deref(), Some(sub.id.as_str()));

    let bad = f
        .svc
        .record_check(
            &f.task,
            gate_input(json!({"sha": "c".repeat(40), "subtaskId": "nope-nope-nope"})),
            &a,
        )
        .await
        .unwrap_err();
    assert!(matches!(bad, AwmError::NotFound(..)));
    // nothing written by the failed call
    let raw: Value = serde_json::from_str(&f.stored().await.unwrap()).unwrap();
    assert_eq!(raw["sha"], json!(SHA));
    assert!(matches!(
        f.svc
            .record_check("nope", gate_input(json!({})), &a)
            .await
            .unwrap_err(),
        AwmError::NotFound(..)
    ));
    f.services
        .get::<TasksService>()
        .delete(&f.task, &a)
        .await
        .unwrap();
    let gone = f
        .svc
        .record_check(&f.task, gate_input(json!({"sha": "d".repeat(40)})), &a)
        .await
        .unwrap_err();
    assert!(gone.to_string().contains("restore"));
}

// Ported from gates.test.ts "review recording" > "records on a task without a gate check: stub check, note entry,
// activity, agentId from the header"
#[tokio::test]
async fn record_review_creates_a_stub_check_with_the_project_mode() {
    let f = fx().await;
    let agent = f.agent().await;
    f.services
        .get::<ProjectsService>()
        .update(
            &f.project.id,
            serde_json::from_value(json!({"gates": {"mode": "block"}})).unwrap(),
            &Actor::default(),
            UpdateOpts::default(),
        )
        .await
        .unwrap();
    let before = f.updated_at().await;
    let res = f
        .svc
        .record_review(&f.task, review_input(json!({})), &Actor::agent(&agent.id))
        .await
        .unwrap();
    assert!(!res.unchanged);
    let gc = &res.gate_check;
    assert_eq!(
        (
            gc.step,
            gc.sha.as_str(),
            gc.base.as_str(),
            gc.dirty,
            gc.ok,
            gc.results.len()
        ),
        (GateCheckStep::Manual, SHA, "", false, true, 0)
    );
    assert_eq!(enum_str!(gc.mode), "block");
    let review = gc.review.clone().unwrap();
    assert_eq!(review.agent_id.as_deref(), Some(agent.id.as_str()));
    assert_eq!(gc.checked_at, review.reviewed_at);
    // Stored text: the stub's key order of the Node object.
    let raw = f.stored().await.unwrap();
    // `jsonb` does not keep the order of object keys.
    if !crate::on_pg() {
        assert!(raw.starts_with(&format!(
        r#"{{"checkedAt":"{}","step":"manual","sha":"{SHA}","base":"","dirty":false,"mode":"block","ok":true,"results":[],"review":{{"reviewedAt":"#,
        review.reviewed_at
    )));
    }
    assert_eq!(f.updated_at().await, before);
    let notes = f.notes(None).await;
    assert_eq!(notes[0].0, res.note_entry_id.clone().unwrap());
    assert_eq!(notes[0].1, format_review_note(&review));
    let acts = f.acts(ActivityType::TaskReviewRecorded).await;
    crate::assert_stored_eq!(
        serde_json::to_string(&acts[0].payload).unwrap(),
        r#"{"verdict":"pass","sha":"aaaaaaa","focus":"security","model":"opus","confirmed":1,"filed":1}"#
    );
    assert_eq!(acts[0].task_id.as_deref(), Some(f.task.as_str()));
    assert_eq!(acts[0].agent_id.as_deref(), Some(agent.id.as_str()));
}

// Ported from gates.test.ts "an identical repeat is a no-op; a changed sha, verdict, focus, model, counts, dirty or
// maxSeverity records again"
#[tokio::test]
async fn record_review_identical_repeat_is_a_noop_and_changes_record_again() {
    let f = fx().await;
    let a = Actor::default();
    let first = f
        .svc
        .record_review(&f.task, review_input(json!({})), &a)
        .await
        .unwrap();
    let again = f
        .svc
        .record_review(&f.task, review_input(json!({"level": "medium"})), &a)
        .await
        .unwrap();
    assert!(again.unchanged && again.note_entry_id.is_none());
    assert_eq!(again.gate_check, first.gate_check);
    assert_eq!(f.notes(None).await.len(), 1);
    for over in [
        json!({"sha": "b".repeat(40)}),
        json!({"verdict": "fail"}),
        json!({"focus": "any"}),
        json!({"model": "sonnet"}),
        json!({"counts": {"confirmed": 1, "uncertain": 2, "rejected": 3, "filed": 0}}),
        json!({"dirty": true}),
        json!({"maxSeverity": "high"}),
    ] {
        let r = f
            .svc
            .record_review(&f.task, review_input(over.clone()), &a)
            .await
            .unwrap();
        assert!(!r.unchanged, "{over}");
    }
    assert_eq!(f.acts(ActivityType::TaskReviewRecorded).await.len(), 8);
}

// Ported from gates.test.ts "a review keeps the gate results; a later gate check carries the review over"
#[tokio::test]
async fn a_review_keeps_the_gate_results_and_a_later_check_carries_it_over() {
    let f = fx().await;
    let a = Actor::default();
    let check = || {
        gate_input(json!({
            "outputs": null, "base": "origin/main",
            "results": [{"gate": "size", "status": "fail", "detail": "too big"}],
        }))
    };
    f.svc.record_check(&f.task, check(), &a).await.unwrap();
    let stored: Value = serde_json::from_str(&f.stored().await.unwrap()).unwrap();
    let reviewed = f
        .svc
        .record_review(&f.task, review_input(json!({})), &a)
        .await
        .unwrap();
    assert!(!reviewed.gate_check.ok);
    let mut with_review = stored.clone();
    with_review["review"] =
        serde_json::to_value(reviewed.gate_check.review.as_ref().unwrap()).unwrap();
    assert_eq!(
        serde_json::to_value(&reviewed.gate_check).unwrap(),
        with_review
    );

    // An identical gate check is still a no-op; a new one keeps the review.
    assert!(
        f.svc
            .record_check(&f.task, check(), &a)
            .await
            .unwrap()
            .unchanged
    );
    let mut next = check();
    next.sha = "b".repeat(40);
    next.results = vec![];
    let next = f.svc.record_check(&f.task, next, &a).await.unwrap();
    assert!(!next.unchanged);
    assert_eq!(next.gate_check.review, reviewed.gate_check.review);
    let now_stored: Value = serde_json::from_str(&f.stored().await.unwrap()).unwrap();
    assert_eq!(now_stored["sha"], json!("b".repeat(40)));
    assert_eq!(now_stored["ok"], json!(true));
    assert_eq!(now_stored["review"], with_review["review"]);
}

// Ported from gates.test.ts "404 for an unknown or deleted task" (service part)
#[tokio::test]
async fn record_review_rejects_an_unknown_and_a_deleted_task() {
    let f = fx().await;
    let a = Actor::default();
    assert!(matches!(
        f.svc
            .record_review("nope", review_input(json!({})), &a)
            .await
            .unwrap_err(),
        AwmError::NotFound(..)
    ));
    f.services
        .get::<TasksService>()
        .delete(&f.task, &a)
        .await
        .unwrap();
    let gone = f
        .svc
        .record_review(&f.task, review_input(json!({})), &a)
        .await
        .unwrap_err();
    assert!(gone.to_string().contains("restore"));
    assert_eq!(f.stored().await, None);
}
